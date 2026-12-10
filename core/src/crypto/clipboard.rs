use crate::error::{CoreError, CoreResult};

/// Clipboard format names recognized by Windows 11 Clipboard History & Cloud Sync.
pub const FMT_EXCLUDE_FROM_MONITOR: &str = "ExcludeClipboardContentFromMonitorProcessing";
pub const FMT_CAN_INCLUDE_IN_HISTORY: &str = "CanIncludeInClipboardHistory";
pub const FMT_CAN_UPLOAD_TO_CLOUD: &str = "CanUploadClipboardContentToCloud";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardWriteReport {
    pub bytes_written: usize,
    pub cloud_history_excluded: bool,
}

/// Write plaintext text to the Windows clipboard while explicitly setting
/// `ExcludeClipboardContentFromMonitorProcessing` and `CanIncludeInClipboardHistory = 0`
/// so Windows 11 Clipboard History and Cloud Sync never capture de-anonymized PII.
#[cfg(windows)]
pub fn write_cloud_safe_clipboard(text: &str) -> CoreResult<ClipboardWriteReport> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    use windows::Win32::System::Ole::CF_UNICODETEXT;
    use windows::core::PCWSTR;
    use zeroize::Zeroizing;

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    fn alloc_and_copy(bytes: &[u8]) -> CoreResult<HGLOBAL> {
        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes.len())
                .map_err(|e| CoreError::Crypto(format!("GlobalAlloc failed: {e}")))?;
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                let _ = GlobalFree(hmem);
                return Err(CoreError::Crypto("GlobalLock returned null".into()));
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
            let _ = GlobalUnlock(hmem);
            Ok(hmem)
        }
    }

    fn set_clipboard_bytes(format: u32, bytes: &[u8], label: &str) -> CoreResult<()> {
        let hmem = alloc_and_copy(bytes)?;
        // SAFETY: Clipboard is open; on success Windows owns `hmem`. On failure we free it.
        unsafe {
            if let Err(e) = SetClipboardData(format, HANDLE(hmem.0)) {
                let _ = GlobalFree(hmem);
                return Err(CoreError::Crypto(format!(
                    "SetClipboardData({label}) failed: {e}"
                )));
            }
        }
        Ok(())
    }

    fn register_format(name: &str) -> CoreResult<u32> {
        let wide: Vec<u16> = OsStr::new(name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let fmt = unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) };
        if fmt == 0 {
            return Err(CoreError::Crypto(format!(
                "RegisterClipboardFormatW failed for {name}"
            )));
        }
        Ok(fmt)
    }

    let utf16 = Zeroizing::new(
        OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<u16>>(),
    );
    let utf16_bytes = Zeroizing::new(
        utf16
            .iter()
            .flat_map(|w| w.to_le_bytes())
            .collect::<Vec<u8>>(),
    );

    unsafe {
        OpenClipboard(HWND::default())
            .map_err(|e| CoreError::Crypto(format!("OpenClipboard failed: {e}")))?;
    }
    let _guard = ClipboardGuard;

    unsafe {
        EmptyClipboard().map_err(|e| CoreError::Crypto(format!("EmptyClipboard failed: {e}")))?;
    }

    set_clipboard_bytes(
        CF_UNICODETEXT.0 as u32,
        utf16_bytes.as_slice(),
        "CF_UNICODETEXT",
    )?;

    // Exclude from Windows Clipboard History & Cloud Sync monitors.
    let exclude_fmt = register_format(FMT_EXCLUDE_FROM_MONITOR)?;
    set_clipboard_bytes(exclude_fmt, &1u32.to_le_bytes(), FMT_EXCLUDE_FROM_MONITOR)?;

    let history_fmt = register_format(FMT_CAN_INCLUDE_IN_HISTORY)?;
    set_clipboard_bytes(history_fmt, &0u32.to_le_bytes(), FMT_CAN_INCLUDE_IN_HISTORY)?;

    let cloud_fmt = register_format(FMT_CAN_UPLOAD_TO_CLOUD)?;
    set_clipboard_bytes(cloud_fmt, &0u32.to_le_bytes(), FMT_CAN_UPLOAD_TO_CLOUD)?;

    Ok(ClipboardWriteReport {
        bytes_written: text.len(),
        cloud_history_excluded: true,
    })
}

#[cfg(not(windows))]
mod stub {
    use std::sync::{Mutex, OnceLock};

    #[derive(Debug, Clone, Default)]
    pub struct LastClipboardState {
        pub text: String,
        pub exclude_from_monitor: bool,
        pub can_include_in_history: bool,
        pub can_upload_to_cloud: bool,
    }

    static LAST_STATE: OnceLock<Mutex<LastClipboardState>> = OnceLock::new();

    pub fn record(text: &str) {
        let cell = LAST_STATE.get_or_init(|| Mutex::new(LastClipboardState::default()));
        if let Ok(mut guard) = cell.lock() {
            guard.text = text.to_string();
            guard.exclude_from_monitor = true;
            guard.can_include_in_history = false;
            guard.can_upload_to_cloud = false;
        }
    }

    pub fn read_last() -> LastClipboardState {
        let cell = LAST_STATE.get_or_init(|| Mutex::new(LastClipboardState::default()));
        cell.lock().map(|g| g.clone()).unwrap_or_default()
    }
}

#[cfg(not(windows))]
pub use stub::read_last as read_last_test_clipboard;

#[cfg(not(windows))]
pub fn write_cloud_safe_clipboard(text: &str) -> CoreResult<ClipboardWriteReport> {
    if text.len() > 32 * 1024 * 1024 {
        return Err(CoreError::Crypto(
            "Clipboard payload exceeds maximum allowed size".into(),
        ));
    }
    stub::record(text);
    Ok(ClipboardWriteReport {
        bytes_written: text.len(),
        cloud_history_excluded: true,
    })
}
