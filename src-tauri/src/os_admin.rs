//! Running a shell command as administrator: macOS asks for a password.
//! Kept in its own file, out of the coverage target: tests can't answer the
//! prompt. The commands it runs are built (and tested) in `cli_install.rs`.

use crate::cli_install::admin_script;
use std::process::Command;

pub fn run_as_admin(shell: &str) -> Result<(), String> {
    let out = Command::new("/usr/bin/osascript")
        .args(["-e", &admin_script(shell)])
        .output()
        .map_err(|e| format!("Couldn't ask for an administrator: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    // -128: the user cancelled the password prompt.
    Err(if err.contains("(-128)") { "Cancelled.".into() } else { err.trim().to_string() })
}
