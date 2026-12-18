//! The one call that actually starts a terminal. Kept in its own file, out
//! of the coverage target: tests can't call it without opening terminal
//! windows on the developer's screen. Which terminal, and the checks around
//! it, live in `terminal.rs`, under test.

use crate::terminal::{self, Launcher};
use std::io;
use std::path::Path;
use std::process::{Command, Stdio};

fn start(l: &Launcher, dir: &Path) -> io::Result<()> {
    let mut cmd = Command::new(&l.program);
    cmd.args(&l.args).current_dir(dir).stdin(Stdio::null()).stdout(Stdio::null());
    if l.wait {
        let out = cmd.stderr(Stdio::piped()).output()?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(io::Error::other(if msg.is_empty() { out.status.to_string() } else { msg }));
        }
        return Ok(());
    }
    let mut child = cmd.stderr(Stdio::null()).spawn()?;
    // Reap it when the terminal closes, so it doesn't linger as a zombie.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Right-click › Open in Terminal: a terminal window in `path`.
#[tauri::command]
pub fn open_terminal(path: String) -> Result<(), String> {
    let dir = Path::new(&path);
    terminal::open_in(dir, &terminal::launchers(dir, std::env::var_os("TERMINAL")), &mut start)
}
