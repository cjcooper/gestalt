//! Right-click › Open in Terminal: which terminal to start, and trying them
//! in turn. Starting one for real lives in `os_terminal.rs`.

use std::ffi::OsString;
use std::io;
use std::path::Path;

/// One way to open a terminal window in a folder: run `program` with `args`
/// from that folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launcher {
    pub program: OsString,
    pub args: Vec<OsString>,
    /// Wait for `program` and report its failure: it hands off to the
    /// terminal and exits (`open`). Otherwise it *is* the terminal, left running.
    pub wait: bool,
}

impl Launcher {
    fn new(program: impl Into<OsString>, args: impl IntoIterator<Item = impl Into<OsString>>, wait: bool) -> Self {
        Self { program: program.into(), args: args.into_iter().map(Into::into).collect(), wait }
    }
}

/// macOS: Terminal, given the folder (it opens a new window there).
#[cfg(target_os = "macos")]
pub fn launchers(dir: &Path, _terminal_env: Option<OsString>) -> Vec<Launcher> {
    vec![Launcher::new("open", [OsString::from("-a"), "Terminal".into(), dir.into()], true)]
}

/// Windows: Windows Terminal, else a Command Prompt (`start` gives it a
/// window of its own; it starts in the folder it is run from).
#[cfg(windows)]
pub fn launchers(dir: &Path, _terminal_env: Option<OsString>) -> Vec<Launcher> {
    vec![
        Launcher::new("wt.exe", [OsString::from("-d"), dir.into()], false),
        Launcher::new("cmd.exe", ["/C", "start", "", "cmd.exe"], false),
    ]
}

/// Linux and other Unix: `$TERMINAL`, the Debian alternative, then common
/// terminals, each started in the folder.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn launchers(_dir: &Path, terminal_env: Option<OsString>) -> Vec<Launcher> {
    let none: [&str; 0] = [];
    terminal_env
        .filter(|t| !t.is_empty())
        .into_iter()
        .chain(
            [
                "x-terminal-emulator",
                "gnome-terminal",
                "konsole",
                "xfce4-terminal",
                "kitty",
                "alacritty",
                "wezterm",
                "xterm",
            ]
            .map(OsString::from),
        )
        .map(|p| Launcher::new(p, none, false))
        .collect()
}

/// Open a terminal in `dir`: try each launcher until one starts. One that
/// isn't installed is skipped; any other failure is the answer.
pub fn open_in(dir: &Path, launchers: &[Launcher], start: &mut dyn FnMut(&Launcher, &Path) -> io::Result<()>) -> Result<(), String> {
    if !dir.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    for l in launchers {
        match start(l, dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("Couldn't open a terminal in {}: {e}", dir.display())),
        }
    }
    Err(format!("Couldn't find a terminal to open in {}", dir.display()))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::shell_env::testing::temp_dir;

    #[cfg(not(target_os = "macos"))]
    fn names(ls: &[Launcher]) -> Vec<String> {
        ls.iter().map(|l| l.program.to_string_lossy().into_owned()).collect()
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_opens_terminal_at_the_folder() {
        let ls = launchers(Path::new("/a b/c"), Some("ignored".into()));
        assert_eq!(ls, [Launcher::new("open", ["-a", "Terminal", "/a b/c"], true)]);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unix_tries_terminal_env_first() {
        let ls = launchers(Path::new("/x"), Some("foot".into()));
        assert_eq!(names(&ls)[..3], ["foot", "x-terminal-emulator", "gnome-terminal"]);
        assert!(ls.iter().all(|l| l.args.is_empty() && !l.wait));
        assert_eq!(names(&launchers(Path::new("/x"), Some("".into())))[0], "x-terminal-emulator");
    }

    #[test]
    fn starts_the_first_installed_terminal_in_the_folder() {
        let dir = temp_dir("terminal-ok");
        let ls = [Launcher::new("missing", [""; 0], false), Launcher::new("here", [""; 0], false), Launcher::new("later", [""; 0], false)];
        let mut tried = vec![];
        open_in(&dir, &ls, &mut |l, d| {
            tried.push((l.program.clone(), d.to_path_buf()));
            if l.program == "missing" { Err(io::ErrorKind::NotFound.into()) } else { Ok(()) }
        })
        .unwrap();
        assert_eq!(tried, [("missing".into(), dir.clone()), ("here".into(), dir.clone())]);
    }

    #[test]
    fn reports_a_failed_start_or_no_terminal() {
        let dir = temp_dir("terminal-err");
        let ls = [Launcher::new("broken", [""; 0], false), Launcher::new("later", [""; 0], false)];
        let err = open_in(&dir, &ls, &mut |_, _| Err(io::Error::other("boom"))).unwrap_err();
        assert_eq!(err, format!("Couldn't open a terminal in {}: boom", dir.display()));

        let err = open_in(&dir, &ls, &mut |_, _| Err(io::ErrorKind::NotFound.into())).unwrap_err();
        assert_eq!(err, format!("Couldn't find a terminal to open in {}", dir.display()));
    }

    #[test]
    fn refuses_what_isnt_a_folder() {
        let dir = temp_dir("terminal-file");
        std::fs::write(dir.join("main.tf"), "").unwrap();
        let file = dir.join("main.tf");
        // A terminal that starts, which the folder beside it gets.
        let ls = [Launcher::new("here", [""; 0], false)];
        let mut started = |_: &Launcher, _: &Path| Ok(());
        let err = open_in(&file, &ls, &mut started).unwrap_err();
        assert_eq!(err, format!("{} is not a folder", file.display()));
        open_in(&dir, &ls, &mut started).unwrap();
    }
}
