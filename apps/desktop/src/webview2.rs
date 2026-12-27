pub(crate) fn version_present(status: u32, byte_len: u32) -> bool {
    status == 0 && byte_len > 2
}

#[cfg(windows)]
const MISSING: &str = "WebView2 Runtime is not installed. PiWright cannot open a window without it. Install the Microsoft Edge WebView2 Runtime, then run this installer again.";

#[cfg(windows)]
pub fn require_or_exit() {
    if installed() {
        return;
    }
    tell_missing();
    std::process::exit(1);
}

#[cfg(not(windows))]
pub fn require_or_exit() {}

#[cfg(windows)]
pub fn installed() -> bool {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    const GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let machine = if cfg!(target_arch = "x86_64") || cfg!(target_arch = "aarch64") {
        format!("SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{GUID}")
    } else {
        format!("SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{GUID}")
    };
    reg_sz_present(HKEY_LOCAL_MACHINE, &machine)
        || reg_sz_present(
            HKEY_CURRENT_USER,
            &format!("SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{GUID}"),
        )
}

#[cfg(windows)]
fn reg_sz_present(root: windows_sys::Win32::System::Registry::HKEY, subkey: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
    let sub: Vec<u16> = std::ffi::OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let name: Vec<u16> = std::ffi::OsStr::new("pv")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut byte_len: u32 = 0;
    let status = unsafe {
        RegGetValueW(
            root,
            sub.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    version_present(status, byte_len)
}

#[cfg(windows)]
fn tell_missing() {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONSTOP, MB_OK};
    let text: Vec<u16> = std::ffi::OsStr::new(MISSING)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let caption: Vec<u16> = std::ffi::OsStr::new("PiWright")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_OK | MB_ICONSTOP);
    }
}

#[cfg(test)]
mod tests {
    use super::version_present;

    #[test]
    fn version_present_rejects_missing_and_nul_only() {
        assert!(!version_present(2, 12));
        assert!(!version_present(0, 0));
        assert!(!version_present(0, 2));
        assert!(version_present(0, 4));
    }

    #[test]
    fn installer_skips_webview_bootstrap_signing_and_blockmap() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let conf: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(root.join("tauri.conf.json")).expect("tauri.conf.json"),
        )
        .expect("tauri.conf.json json");
        let bundle = &conf["bundle"];
        assert_eq!(bundle["targets"], serde_json::json!(["nsis"]));
        assert_eq!(bundle["createUpdaterArtifacts"], false);
        assert_eq!(bundle["windows"]["webviewInstallMode"]["type"], "skip");
        assert_eq!(bundle["windows"]["nsis"]["installMode"], "currentUser");
        assert_eq!(bundle["windows"]["nsis"]["installerHooks"], "./windows/hooks.nsh");
        let flat = serde_json::to_string(&conf).expect("conf string");
        assert!(!flat.contains("signCommand"));
        assert!(!flat.contains("certificateThumbprint"));
        assert!(!flat.contains("blockmap"));
        let hooks = std::fs::read_to_string(root.join("windows/hooks.nsh")).expect("hooks");
        let sentence = "WebView2 Runtime is not installed. PiWright cannot open a window without it. Install the Microsoft Edge WebView2 Runtime, then run this installer again.";
        assert!(hooks.contains("{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"));
        assert!(hooks.contains("MessageBox"));
        assert!(hooks.contains("Abort"));
        assert!(hooks.contains("WriteErrorToConsole"));
        assert!(hooks.contains(sentence));
        assert!(!hooks.contains("PiWrightRust"));
        assert!(!hooks.contains("\\PiWright\\"));
        assert!(!hooks.to_lowercase().contains("rmdir"));
        assert!(hooks.contains("5daaa8b0-0d16-5e33-b02e-c7dbac31108e"));
        assert!(hooks.contains("\\PiWright Rust\""));
        assert!(hooks.contains("UninstallString"));
        assert!(hooks.contains("ExecWait '$0 /S'"));
        assert!(hooks.contains("Call PwUninstallPrevious"));
    }
}
