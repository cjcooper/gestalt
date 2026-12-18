//! The calls that ask the system for its default terminal and start it. Kept
//! in their own file, out of the coverage target: tests can't call them
//! without opening terminal windows on the developer's screen. Which terminal
//! and the checks around it live in `terminal.rs`, under test.

use crate::terminal::{self, Launcher};
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

/// The bundle id of the default terminal: LaunchServices' shell-role handler
/// for `public.unix-executable`, which a terminal's "make default" sets.
#[cfg(target_os = "macos")]
fn mac_default_terminal() -> Option<String> {
    use objc2::rc::Retained;
    use objc2_foundation::NSString;
    use std::ffi::c_void;

    const K_LS_ROLES_SHELL: u32 = 0x0000_0008;
    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        // Deprecated, but the only call that answers for the shell role.
        fn LSCopyDefaultRoleHandlerForContentType(content_type: *const c_void, role: u32) -> *mut c_void;
    }
    let uti = NSString::from_str("public.unix-executable");
    // NSString and CFString are toll-free bridged; "Copy" hands us a +1 reference.
    let id = unsafe { LSCopyDefaultRoleHandlerForContentType(Retained::as_ptr(&uti).cast(), K_LS_ROLES_SHELL) };
    let id = unsafe { Retained::<NSString>::from_raw(id.cast()) }?;
    Some(id.to_string())
}

fn start(l: &Launcher, dir: &Path) -> io::Result<()> {
    let mut cmd = Command::new(&l.program);
    cmd.args(&l.args).current_dir(dir);
    if l.wait {
        let out = cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output()?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(io::Error::other(if msg.is_empty() { out.status.to_string() } else { msg }));
        }
        return Ok(());
    }
    // A console of its own, which opens in the default terminal application.
    // Its standard handles are left alone: set, the shell would use them
    // instead of that console.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }
    #[cfg(not(windows))]
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = cmd.spawn()?;
    // Reap it when the terminal closes, so it doesn't linger as a zombie.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// A settings tool's output, `None` when it can't run or fails.
#[cfg(all(unix, not(target_os = "macos")))]
fn read_setting(tool: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(tool).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

fn default_launchers(dir: &Path) -> Vec<Launcher> {
    #[cfg(target_os = "macos")]
    return terminal::launchers(dir, mac_default_terminal());
    #[cfg(windows)]
    return terminal::launchers(dir, std::env::var_os("ComSpec"));
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let current = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
        let desktop = terminal::desktop_terminal(&current, read_setting);
        terminal::launchers(dir, desktop, std::env::var_os("TERMINAL"))
    }
}

/// Right-click › Open in Terminal: a window of the system's default terminal in `path`.
#[tauri::command]
pub fn open_terminal(path: String) -> Result<(), String> {
    let dir = Path::new(&path);
    terminal::open_in(dir, &default_launchers(dir), &mut start)
}

