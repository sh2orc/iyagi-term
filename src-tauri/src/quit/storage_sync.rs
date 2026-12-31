//! 종료 직전에 웹뷰 저장소(localStorage)를 디스크에 맞춘다.
//!
//! WKWebView는 localStorage 쓰기를 별도 프로세스에서 0.5초 단위로 묶어 커밋한다. 그 전에
//! 앱이 끝나면 방금 쓴 값(마지막 창 배치, 리비전 기록, 종료 선택)이 사라질 수 있다 —
//! 2026-12-28 실측에서 종료 0.54초 안에 쓴 값의 절반이 사라졌다.
//!
//! 플랫폼별 보장:
//! - macOS: WebKit이 내보내는 C 함수 `WKWebsiteDataStoreSyncLocalStorage`로 열린 묶음을
//!   커밋시키고 그 답을 받은 뒤에 끝낸다. 공개 API가 아니라서 링크하지 않고 실행 중에
//!   찾는다 — 함수가 없는 macOS에서도 앱은 뜨고, 그때는 `supported()`가 거짓이라
//!   프론트가 커밋될 시간을 직접 기다린다(`src/features/app/storageCommit.ts`).
//!   커밋되는 것은 저장소 프로세스가 이미 받은 쓰기다. 페이지에서 가는 중인 쓰기는 이
//!   요청(다른 연결)보다 늦게 닿을 수 있어, 프론트가 `app_quit`을 부르기 전에 도착을
//!   확인한다(같은 파일의 `storageCommitted(true)`). 실제 셸 실측, CPU 부하 중 쓰자마자
//!   종료: 이 모듈이 없으면 12건 중 8건, 도착 확인이 없으면 78건 중 9건이 사라졌고 둘 다
//!   있으면 66건이 모두 남았다.
//! - Linux(WebKitGTK): 같은 0.5초 묶음을 쓰지만 맞추는 API가 없다. 여기서는 아무것도 하지
//!   않고 프론트의 대기가 그대로 남는다.
//! - Windows(WebView2): 맞추는 API가 없고 쓰기는 5초 넘게 묶일 수 있어 프론트의 대기가
//!   덮지 못한다. 남은 쓰기는 앱이 끝난 뒤 WebView2 브라우저 프로세스가 정상 종료하면서
//!   내보내는 데 달려 있다(이 저장소에서 확인하지 않았다).

pub use imp::{supported, then};

#[cfg(target_os = "macos")]
mod imp {
    use std::ffi::c_void;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;

    /// 답을 기다리는 상한. WebKit의 커밋 타이머(0.5초)보다 길어서, 답이 오지 않아도
    /// 타이머 커밋은 이 안에 지나간다.
    const LIMIT: Duration = Duration::from_secs(1);

    /// `void WKWebsiteDataStoreSyncLocalStorage(WKWebsiteDataStoreRef, void* context,
    /// void (*callback)(void* context))` — WebKit `UIProcess/API/C/WKWebsiteDataStoreRef.h`.
    type SyncLocalStorage = unsafe extern "C" fn(*const AnyObject, *mut c_void, Callback);
    type Callback = extern "C" fn(*mut c_void);
    /// 답과 상한 중 먼저 온 쪽이 한 번만 꺼내 부른다.
    pub(super) type Done = Mutex<Option<Box<dyn FnOnce() + Send>>>;

    fn sync_call() -> Option<SyncLocalStorage> {
        let name = c"WKWebsiteDataStoreSyncLocalStorage";
        // SAFETY: 이름은 NUL로 끝나는 문자열이고, 찾은 주소는 위 서명의 C 함수다.
        unsafe {
            let found = libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr());
            (!found.is_null()).then(|| std::mem::transmute::<*mut c_void, SyncLocalStorage>(found))
        }
    }

    /// 이 셸이 종료 직전에 저장소를 맞추는가. 거짓이면 프론트가 직접 기다린다.
    pub fn supported() -> bool {
        sync_call().is_some()
    }

    pub(super) fn finish(done: &Done) {
        let run = done.lock().ok().and_then(|mut slot| slot.take());
        if let Some(run) = run {
            run();
        }
    }

    extern "C" fn synced(context: *mut c_void) {
        // SAFETY: `then`이 `Arc::into_raw`로 넘긴 참조 하나를 돌려받는다. WebKit은 답을 한 번만 부른다.
        let done = unsafe { Arc::from_raw(context.cast_const().cast::<Done>()) };
        finish(&done);
    }

    /// 저장소를 맞춘 뒤 `done`을 부른다. 맞출 수 없거나 답이 늦어도 `done`은 한 번 불린다.
    pub fn then<R: tauri::Runtime>(
        webview: &tauri::Webview<R>,
        done: impl FnOnce() + Send + 'static,
    ) {
        let done: Arc<Done> = Arc::new(Mutex::new(Some(Box::new(done))));
        let Some(sync) = sync_call() else {
            return finish(&done);
        };
        let late = done.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LIMIT).await;
            finish(&late);
        });
        let asked = done.clone();
        // WebKit 호출은 메인 스레드에서 한다.
        let started = webview.with_webview(move |platform| {
            let view = platform.inner().cast::<AnyObject>().cast_const();
            // SAFETY: `inner()`는 살아 있는 WKWebView다. C API의 저장소 참조는 Objective-C
            // 객체와 같은 포인터다(WebKit `API::Object::wrap`). 답은 `synced`가 받는다.
            unsafe {
                let configuration: Retained<AnyObject> = msg_send![view, configuration];
                let store: Retained<AnyObject> = msg_send![&*configuration, websiteDataStore];
                sync(
                    Retained::as_ptr(&store),
                    Arc::into_raw(asked).cast_mut().cast(),
                    synced,
                );
            }
        });
        if started.is_err() {
            finish(&done);
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn supported() -> bool {
        false
    }

    pub fn then<R: tauri::Runtime>(
        _webview: &tauri::Webview<R>,
        done: impl FnOnce() + Send + 'static,
    ) {
        done();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use super::imp::{finish, Done};

    #[test]
    fn exit_runs_once_when_both_the_answer_and_the_limit_arrive() {
        let runs = Arc::new(AtomicUsize::new(0));
        let counted = runs.clone();
        let done: Done = Mutex::new(Some(Box::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
        })));
        finish(&done);
        finish(&done);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn this_macos_still_exports_the_webkit_sync_call() {
        // 실패하면 이 macOS에서는 네이티브 보장이 꺼지고 프론트의 대기만 남는다.
        assert!(super::supported());
    }
}
