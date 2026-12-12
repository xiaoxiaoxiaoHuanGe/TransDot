use std::{fs, path::{Path, PathBuf}};
use tauri::{AppHandle, Manager};

pub fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app.path().app_local_data_dir().map_err(|err| err.to_string())?;
    prepare_profile(&root, logon_profile_name)
}

fn prepare_profile(
    root: &Path,
    current_logon: impl FnOnce() -> Result<String, String>,
) -> Result<PathBuf, String> {
    let stable = root.join("webview-profile-v1");
    if stable.is_dir() {
        return Ok(stable);
    }
    // v2.0.4 and earlier used WebView2's default EBWebView under this user root.
    // Keep it in place unless v2.0.5 isolated the user's Windows logons.
    let legacy = root.join("logon-profiles");
    if !legacy.is_dir() {
        return Ok(root.to_path_buf());
    }
    // Upgrade only the active Windows logon. Never fall back to an earlier
    // logon's cookies (including the profile from before v2.0.5).
    let current = legacy.join(current_logon()?);
    if current.is_dir() {
        fs::rename(current, &stable).map_err(|err| format!("迁移当前登录资料失败：{err}"))?;
    } else {
        fs::create_dir_all(&stable).map_err(|err| err.to_string())?;
    }
    Ok(stable)
}

#[cfg(windows)]
fn logon_profile_name() -> Result<String, String> {
    use std::{io, mem, ptr};
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        Security::{
            Authentication::Identity::{LsaFreeReturnBuffer, LsaGetLogonSessionData},
            GetTokenInformation, TokenStatistics, TOKEN_QUERY, TOKEN_STATISTICS,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    // WebView2 stores HttpOnly cookies in its native profile. Select the
    // profile before the first request to the configured server.
    unsafe {
        let mut token = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
        let mut stats = mem::MaybeUninit::<TOKEN_STATISTICS>::uninit();
        let mut written = 0;
        let queried = GetTokenInformation(
            token,
            TokenStatistics,
            stats.as_mut_ptr().cast(),
            mem::size_of::<TOKEN_STATISTICS>() as u32,
            &mut written,
        );
        let query_error = (queried == 0).then(io::Error::last_os_error);
        CloseHandle(token);
        if let Some(err) = query_error {
            return Err(err.to_string());
        }

        let id = stats.assume_init().AuthenticationId;
        let mut session = ptr::null_mut();
        let status = LsaGetLogonSessionData(&id, &mut session);
        if status != 0 || session.is_null() {
            return Err(format!("无法读取 Windows 登录会话 ({status:#x})"));
        }
        let logon_time = (*session).LogonTime;
        LsaFreeReturnBuffer(session.cast());
        if logon_time <= 0 {
            return Err("Windows 登录时间无效".into());
        }
        // A LUID can be reused after reboot. Include the actual logon time.
        Ok(format!("{logon_time:016x}-{:08x}{:08x}", id.HighPart as u32, id.LowPart))
    }
}

#[cfg(not(windows))]
fn logon_profile_name() -> Result<String, String> {
    Err("TransDot 桌面端需要 Windows 登录会话".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::{logon_profile_name, prepare_profile};
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    #[test]
    fn upgrade_preserves_the_user_profile_and_never_restores_a_logged_out_session() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("transdot-profile-{nonce}"));
        fs::create_dir(&root).unwrap();
        let current = || Ok("current".to_string());
        let later = || Ok("later".to_string());
        fs::create_dir(root.join("EBWebView")).unwrap();
        assert_eq!(prepare_profile(&root, current).unwrap(), root);

        let legacy = root.join("logon-profiles");
        fs::create_dir_all(legacy.join("old")).unwrap();
        fs::create_dir_all(legacy.join("current")).unwrap();
        fs::write(legacy.join("current").join("sample"), b"current").unwrap();
        let migrated = prepare_profile(&root, current).unwrap();
        assert_ne!(migrated, root);
        assert_eq!(fs::read_to_string(migrated.join("sample")).unwrap(), "current");
        assert_eq!(prepare_profile(&root, later).unwrap(), migrated);
        assert!(legacy.join("old").is_dir());

        let other = root.join("another-user");
        let old = other.join("logon-profiles").join("old");
        fs::create_dir_all(&old).unwrap();
        fs::create_dir(other.join("EBWebView")).unwrap();
        let clean = prepare_profile(&other, current).unwrap();
        assert_ne!(clean, other);
        assert_ne!(clean, old);
        assert!(clean.is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn windows_returns_a_stable_profile_name_for_this_logon() {
        let profile = logon_profile_name().expect("read current Windows logon");
        assert_eq!(profile.len(), 33);
        assert_eq!(profile, logon_profile_name().expect("read the same logon again"));
    }
}
