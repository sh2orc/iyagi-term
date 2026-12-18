use objc2::{
    define_class, msg_send, rc::Retained, runtime::NSObject, sel, AllocAnyThread, DefinedClass,
};
use objc2_app_kit::{
    NSView, NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceScreensDidWakeNotification,
};
use objc2_core_foundation::CGRect;
use objc2_foundation::{NSNotification, NSObjectProtocol};
use tauri::{AppHandle, Manager};

struct DisplayWakeObserverIvars {
    app: AppHandle,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = DisplayWakeObserverIvars]
    struct DisplayWakeObserver;

    unsafe impl NSObjectProtocol for DisplayWakeObserver {}

    impl DisplayWakeObserver {
        #[unsafe(method(displayDidWake:))]
        fn display_did_wake(&self, _notification: &NSNotification) {
            self.recover_main_window();
            // 디스플레이 재설정은 알림 뒤에도 이어진다. 마지막 bounds를 기준으로
            // 한 번 더 맞춰야 잠금 화면 복귀 직후의 옛 크기가 남지 않는다.
            for delay in [0.25_f64, 1.0] {
                unsafe {
                    let _: () = msg_send![
                        self,
                        performSelector: sel!(recoverAfterDisplayWake:),
                        withObject: std::ptr::null::<NSObject>(),
                        afterDelay: delay
                    ];
                }
            }
        }

        #[unsafe(method(recoverAfterDisplayWake:))]
        fn recover_after_display_wake(&self, _object: *mut NSObject) {
            self.recover_main_window();
        }
    }
);

impl DisplayWakeObserver {
    fn new(app: AppHandle) -> Retained<Self> {
        let observer = Self::alloc().set_ivars(DisplayWakeObserverIvars { app });
        unsafe { msg_send![super(observer), init] }
    }

    fn recover_main_window(&self) {
        recover(&self.ivars().app, "main");
    }
}

pub fn install(app: &AppHandle) {
    let observer = DisplayWakeObserver::new(app.clone());
    let workspace = NSWorkspace::sharedWorkspace();
    let center = workspace.notificationCenter();
    unsafe {
        for name in [
            NSWorkspaceDidWakeNotification,
            NSWorkspaceScreensDidWakeNotification,
        ] {
            center.addObserver_selector_name_object(
                &observer,
                sel!(displayDidWake:),
                Some(name),
                None,
            );
        }
    }
    // 알림 센터는 selector observer를 보유하지 않는다. 앱과 수명이 같은
    // 이 observer 하나만 프로세스 종료까지 유지한다.
    std::mem::forget(observer);
}

pub fn recover(app: &AppHandle, label: &str) {
    let Some(window) = app.get_webview_window(label) else {
        return;
    };
    let _ = window.with_webview(|platform| {
        // SAFETY: Tauri가 macOS에서 반환하는 포인터는 살아 있는 WKWebView다.
        // WKWebView는 NSView이므로 frame·superview·repaint API를 그대로 쓸 수 있다.
        let webview = unsafe { &*platform.inner().cast::<NSView>() };
        let Some(parent) = (unsafe { webview.superview() }) else {
            return;
        };
        let bounds = parent.bounds();
        let frame = webview.frame();
        if frame_needs_repair(frame, bounds) {
            // frame은 부모의 bounds 좌표계에 있다. bounds의 원점이 0이 아닌
            // 경우에도 보이는 영역을 정확히 덮고 반복 복구를 피한다.
            webview.setFrame(bounds);
        }
        // 프레임은 맞는데 합성 결과만 얼어붙은 경우도 있어 항상 다시 그린다.
        webview.setNeedsDisplay(true);
    });
}

fn frame_needs_repair(frame: CGRect, parent_bounds: CGRect) -> bool {
    // 화면 복귀 중 부모 영역이 비어 있으면 기존 프레임을 유지하고 다음 복구 때 맞춘다.
    if parent_bounds.size.width <= 0.0 || parent_bounds.size.height <= 0.0 {
        return false;
    }
    frame.origin.x != parent_bounds.origin.x
        || frame.origin.y != parent_bounds.origin.y
        || frame.size.width != parent_bounds.size.width
        || frame.size.height != parent_bounds.size.height
}

#[cfg(test)]
mod tests {
    use super::frame_needs_repair;
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};

    fn rect(x: f64, y: f64, width: f64, height: f64) -> CGRect {
        CGRect {
            origin: CGPoint { x, y },
            size: CGSize { width, height },
        }
    }

    #[test]
    fn matching_webview_frame_is_left_alone() {
        assert!(!frame_needs_repair(
            rect(0.0, 0.0, 1280.0, 800.0),
            rect(0.0, 0.0, 1280.0, 800.0)
        ));
    }

    #[test]
    fn stale_origin_or_size_is_repaired() {
        let bounds = rect(0.0, 0.0, 1280.0, 800.0);
        assert!(frame_needs_repair(rect(0.0, 0.0, 960.0, 800.0), bounds));
        assert!(frame_needs_repair(rect(0.0, 20.0, 1280.0, 800.0), bounds));
    }

    #[test]
    fn empty_parent_bounds_do_not_collapse_the_webview() {
        let frame = rect(0.0, 0.0, 1280.0, 800.0);
        for (width, height) in [(0.0, 800.0), (1280.0, 0.0), (0.0, 0.0)] {
            assert!(!frame_needs_repair(frame, rect(0.0, 0.0, width, height)));
        }
        assert!(frame_needs_repair(frame, rect(0.0, 0.0, 960.0, 720.0)));
    }

    #[test]
    fn nonzero_parent_bounds_use_the_parent_coordinate_origin() {
        let bounds = rect(10.0, 20.0, 1280.0, 800.0);
        assert!(frame_needs_repair(rect(0.0, 0.0, 1280.0, 800.0), bounds));
        assert!(!frame_needs_repair(bounds, bounds));
    }
}
