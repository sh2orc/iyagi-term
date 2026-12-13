#[path = "../build-support/daemon_version.rs"]
mod daemon_version;

fn main() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    daemon_version::emit(&root);

    tauri_build::build();
    // Wry resolves the system camera intent for <input capture> on Android 11+.
    // This grants package visibility only, without app-wide camera access.
    tauri_utils::build::update_android_manifest(
        "iyagi-qr-capture",
        "manifest",
        r#"<queries><intent><action android:name="android.media.action.IMAGE_CAPTURE" /></intent></queries>"#.into(),
    )
    .expect("declare Android QR capture intent");
}
