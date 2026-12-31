//! macOS가 앱을 끝낼 때(Dock의 종료, 로그아웃·재시동·시스템 종료)에도 마지막 저장을 마친다.
//!
//! 이 종료는 `terminate:`로 들어와 `RunEvent::ExitRequested`를 거치지 않는다 — tao의 앱
//! 델리게이트에 `applicationShouldTerminate:`가 없어서 AppKit이 묻지 않고 끝낸다. 그러면
//! 페이지가 1초 간격으로 모아 쓰는 창 배치의 마지막 변경과, WebKit이 아직 커밋하지 않은
//! 저장소 쓰기가 사라진다.
//!
//! 그 물음에 답하는 메서드를 델리게이트에 더한다. 물음이 오면 "나중에"(`NSTerminateLater`)로
//! 답하고 페이지에 `iyagi://terminate-requested`를 보낸다. 페이지는 터미널을 남기는 종료와
//! 같은 저장(화면 스냅샷, 보내지 않은 초안, 창 배치)을 한 뒤 `app_quit`을 부르고
//! (`src/features/app/quit.ts`), 그 끝에서 `replyToApplicationShouldTerminate:`로 종료를
//! 이어 간다. 묻지는 않는다 — 터미널은 지금까지의 Dock 종료처럼 데몬에 남는다.
//!
//! - 페이지가 이 요청을 듣는다고 알린 뒤에만 끼어든다(`arm`): 듣지 않는 페이지를 기다리지 않는다.
//! - 페이지가 `LIMIT` 안에 답하지 않으면 그대로 끝낸다.
//! - macOS 밖에서는 아무것도 하지 않는다: 그 플랫폼의 종료는 `ExitRequested`로 들어온다.

/// 웹뷰에 보내는 저장 요청 이벤트 이름(프론트 `features/app/quit.ts`와 동일).
#[cfg(target_os = "macos")]
pub const TERMINATE_REQUESTED_EVENT: &str = "iyagi://terminate-requested";

pub use imp::{arm, resume};

#[cfg(target_os = "macos")]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use std::time::Duration;

    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use tauri::{AppHandle, Emitter, Manager};

    use super::super::QuitState;
    use super::TERMINATE_REQUESTED_EVENT;

    /// 페이지의 저장을 기다리는 상한. 페이지가 차례로 기다리는 상한(화면 스냅샷 1.5초, 보내지
    /// 않은 초안 1초, 업로드 확인 1초, 저장소 커밋 0.75초)과 셸의 저장소 동기화 1초를 더한
    /// 5.25초보다 길다.
    const LIMIT: Duration = Duration::from_secs(6);
    /// `NSApplicationTerminateReply`.
    const TERMINATE_NOW: usize = 1;
    const TERMINATE_LATER: usize = 2;

    static APP: OnceLock<AppHandle> = OnceLock::new();
    /// AppKit이 종료를 이어 갈지 답을 기다리고 있다.
    pub(super) static WAITING: AtomicBool = AtomicBool::new(false);

    fn shared_app() -> *mut AnyObject {
        // SAFETY: 클래스 메서드 호출이다. 공유 인스턴스는 프로세스가 사는 동안 살아 있다.
        unsafe { msg_send![class!(NSApplication), sharedApplication] }
    }

    /// 페이지가 저장 요청을 듣기 시작했다. 처음 한 번만 설치한다.
    pub fn arm(app: &AppHandle) {
        if APP.set(app.clone()).is_err() {
            return;
        }
        let _ = app.run_on_main_thread(install);
        #[cfg(feature = "webdriver-e2e")]
        {
            use tauri::Listener;
            // 시험 빌드만: 화면 없이는 Dock 종료를 낼 수 없어서 페이지 이벤트를 같은 `terminate:`로 바꾼다.
            // 이벤트 루프의 콜백 밖에서 불리도록 런 루프에 맡긴다(Dock 종료도 런 루프에서 들어온다).
            let handle = app.clone();
            app.listen("iyagi://e2e-terminate", move |_| {
                let _ = handle.run_on_main_thread(|| {
                    // SAFETY: 메인 스레드에서 NSApplication에 `terminate:`를 예약한다.
                    unsafe {
                        let _: () = msg_send![
                            shared_app(),
                            performSelector: sel!(terminate:),
                            withObject: std::ptr::null::<AnyObject>(),
                            afterDelay: 0.0f64
                        ];
                    }
                });
            });
        }
    }

    fn install() {
        let selector = sel!(applicationShouldTerminate:);
        let answer: extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize =
            should_terminate;
        // SAFETY: 메인 스레드다. 델리게이트는 tao가 앱이 사는 동안 쥐고 있다. 더하는 메서드는
        // `- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender`
        // 서명(`Q@:@`)과 같은 C 함수다.
        unsafe {
            let delegate: *mut AnyObject = msg_send![shared_app(), delegate];
            if delegate.is_null() {
                return;
            }
            // 이미 답하는 델리게이트(tao가 나중에 구현하면)는 그대로 둔다.
            let answers: bool = msg_send![delegate, respondsToSelector: selector];
            if answers {
                return;
            }
            let class: *const AnyClass = msg_send![delegate, class];
            objc2::ffi::class_addMethod(
                class.cast_mut(),
                selector,
                std::mem::transmute::<
                    extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
                    Imp,
                >(answer),
                c"Q@:@".as_ptr(),
            );
        }
    }

    /// AppKit이 `terminate:`를 받고 끝내도 되는지 묻는다.
    extern "C-unwind" fn should_terminate(
        _this: *mut AnyObject,
        _selector: Sel,
        _sender: *mut AnyObject,
    ) -> usize {
        let Some(app) = APP.get() else {
            return TERMINATE_NOW;
        };
        // 확인 흐름이 승인한 종료는 저장을 이미 마쳤다.
        if app.state::<QuitState>().is_approved() || app.get_webview_window("main").is_none() {
            return TERMINATE_NOW;
        }
        if app.emit(TERMINATE_REQUESTED_EVENT, ()).is_err() {
            return TERMINATE_NOW;
        }
        WAITING.store(true, Ordering::SeqCst);
        let late = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LIMIT).await;
            if resume(&late) {
                tracing::warn!("quit: the page did not finish saving in time — terminating");
            }
        });
        TERMINATE_LATER
    }

    /// 답과 상한 중 먼저 온 쪽만 참을 받는다.
    pub(super) fn take_waiting() -> bool {
        WAITING.swap(false, Ordering::SeqCst)
    }

    /// 기다리던 macOS 종료를 이어 간다. 기다리던 종료가 없으면 거짓이고 아무것도 하지 않는다.
    pub fn resume(app: &AppHandle) -> bool {
        if !take_waiting() {
            return false;
        }
        // AppKit 호출은 메인 스레드에서 한다.
        let _ = app.run_on_main_thread(|| {
            // SAFETY: 메인 스레드에서 `applicationShouldTerminate:`에 미룬 답을 준다.
            unsafe {
                let _: () = msg_send![shared_app(), replyToApplicationShouldTerminate: true];
            }
        });
        true
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn arm(_app: &tauri::AppHandle) {}

    pub fn resume(_app: &tauri::AppHandle) -> bool {
        false
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use std::sync::atomic::Ordering;

    use super::imp::{take_waiting, WAITING};

    #[test]
    fn only_the_first_of_the_answer_and_the_limit_resumes_the_termination() {
        assert!(!take_waiting());
        WAITING.store(true, Ordering::SeqCst);
        assert!(take_waiting());
        assert!(!take_waiting());
    }
}
