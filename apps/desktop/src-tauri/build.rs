use std::fs;

const LAUNCHER_COMMANDS: &[&str] = &["launcher_state", "check_server", "add_server", "remove_server", "open_server", "open_local"];

fn main() {
    // The app's version is the one in apps/desktop/package.json, as for the installers (tauri.conf.json), so that
    // releases bump a single number. Cargo.toml's own version is not used.
    println!("cargo:rerun-if-changed=../package.json");
    let package = fs::read_to_string("../package.json").expect("apps/desktop/package.json");
    let package: serde_json::Value = serde_json::from_str(&package).expect("package.json is JSON");
    let version = package["version"].as_str().expect("a version in package.json");
    println!("cargo:rustc-env=NIBLOFT_DESKTOP_VERSION={version}");
    // Generate the app permissions that the launcher capability grants to its local webview.
    let manifest = tauri_build::AppManifest::new().commands(LAUNCHER_COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("build Tauri app and its permissions");
}
