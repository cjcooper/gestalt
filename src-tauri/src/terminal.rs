//! Right-click › Open in Terminal: the system's default terminal, opened in a
//! folder. Which one that is, and trying the ways to start it in turn; asking
//! the system and starting it for real live in `os_terminal.rs`.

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
    #[cfg_attr(windows, allow(dead_code))]
    fn new(program: impl Into<OsString>, args: impl IntoIterator<Item = impl Into<OsString>>, wait: bool) -> Self {
        Self { program: program.into(), args: args.into_iter().map(Into::into).collect(), wait }
    }
}

/// The terminal macOS uses when none has been made the default.
#[cfg(target_os = "macos")]
pub const MAC_TERMINAL: &str = "com.apple.Terminal";

/// macOS: the default terminal is the app LaunchServices runs shell
/// executables with (`public.unix-executable`, shell role); a terminal's
/// "make default" setting changes it. `default` is its bundle id, if one is
/// set. Opening the folder with it gives a new window there.
#[cfg(target_os = "macos")]
pub fn launchers(dir: &Path, default: Option<String>) -> Vec<Launcher> {
    let app = default.filter(|id| !id.is_empty()).unwrap_or_else(|| MAC_TERMINAL.into());
    vec![Launcher::new("open", [OsString::from("-b"), app.into(), dir.into()], true)]
}

/// Windows: the command shell (`%ComSpec%`) in a console of its own. A new
/// console opens in the default terminal application (Settings › For
/// developers › Terminal), Windows Terminal or the console host.
#[cfg(windows)]
pub fn launchers(_dir: &Path, comspec: Option<OsString>) -> Vec<Launcher> {
    let shell = comspec.filter(|c| !c.is_empty()).unwrap_or_else(|| "cmd.exe".into());
    vec![Launcher { program: shell, args: vec![], wait: false }]
}

/// Linux and other Unix, by how the default terminal is set, most specific
/// first: the freedesktop default (`xdg-terminal-exec`), the desktop's own
/// setting (`desktop`, see [`desktop_terminal`]), the distribution's
/// (`x-terminal-emulator`), then the user's `$TERMINAL`. Each starts in the
/// folder.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn launchers(_dir: &Path, desktop: Option<String>, terminal_env: Option<OsString>) -> Vec<Launcher> {
    let none: [&str; 0] = [];
    std::iter::once(OsString::from("xdg-terminal-exec"))
        .chain(desktop.filter(|d| !d.is_empty()).map(OsString::from))
        .chain(std::iter::once(OsString::from("x-terminal-emulator")))
        .chain(terminal_env.filter(|t| !t.is_empty()))
        .map(|p| Launcher::new(p, none, false))
        .collect()
}

/// The terminal set in the desktop's settings, for `XDG_CURRENT_DESKTOP`
/// (`current`, e.g. `ubuntu:GNOME`). `read` runs a settings tool and gives
/// its output, `None` when it can't run.
#[cfg(all(unix, not(target_os = "macos")))]
pub fn desktop_terminal(current: &str, read: impl Fn(&str, &[&str]) -> Option<String>) -> Option<String> {
    let gsettings = |schema: &str, key: &str| {
        // A quoted string: 'gnome-terminal'.
        read("gsettings", &["get", schema, key]).map(|v| v.trim().trim_matches('\'').to_string())
    };
    let found = current.split(':').find_map(|desktop| match desktop.to_ascii_uppercase().as_str() {
        "GNOME" | "UNITY" | "BUDGIE" => gsettings("org.gnome.desktop.default-applications.terminal", "exec"),
        "X-CINNAMON" | "CINNAMON" => gsettings("org.cinnamon.desktop.default-applications.terminal", "exec"),
        "MATE" => gsettings("org.mate.applications-terminal", "exec"),
        "KDE" => {
            let args = ["--file", "kdeglobals", "--group", "General", "--key", "TerminalApplication"];
            // Unset means KDE's own.
            read("kreadconfig6", &args).or_else(|| read("kreadconfig5", &args)).map(|t| t.trim().to_string()).map(|t| {
                if t.is_empty() { "konsole".into() } else { t }
            })
        }
        _ => None,
    });
    found.filter(|t| !t.is_empty())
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
    Err(format!("Couldn't find the default terminal to open in {}", dir.display()))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::shell_env::testing::temp_dir;

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_opens_the_default_terminal_at_the_folder() {
        let dir = Path::new("/a b/c");
        let ls = launchers(dir, Some("com.googlecode.iterm2".into()));
        assert_eq!(ls, [Launcher::new("open", ["-b", "com.googlecode.iterm2", "/a b/c"], true)]);
        // None made the default: macOS's own.
        for unset in [None, Some(String::new())] {
            assert_eq!(launchers(dir, unset), [Launcher::new("open", ["-b", "com.apple.Terminal", "/a b/c"], true)]);
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn names(ls: &[Launcher]) -> Vec<String> {
        ls.iter().map(|l| l.program.to_string_lossy().into_owned()).collect()
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unix_tries_the_defaults_most_specific_first() {
        let ls = launchers(Path::new("/x"), Some("tilix".into()), Some("foot".into()));
        assert_eq!(names(&ls), ["xdg-terminal-exec", "tilix", "x-terminal-emulator", "foot"]);
        assert!(ls.iter().all(|l| l.args.is_empty() && !l.wait));
        let ls = launchers(Path::new("/x"), Some("".into()), Some("".into()));
        assert_eq!(names(&ls), ["xdg-terminal-exec", "x-terminal-emulator"]);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn reads_the_desktops_terminal_setting() {
        use std::cell::RefCell;
        let calls = RefCell::new(vec![]);
        let read = |out: Option<&'static str>| {
            let calls = &calls;
            move |tool: &str, args: &[&str]| {
                calls.borrow_mut().push(format!("{tool} {}", args.join(" ")));
                out.map(String::from)
            }
        };
        assert_eq!(desktop_terminal("ubuntu:GNOME", read(Some("'gnome-terminal'\n"))), Some("gnome-terminal".into()));
        assert_eq!(calls.take(), ["gsettings get org.gnome.desktop.default-applications.terminal exec"]);
        assert_eq!(desktop_terminal("X-Cinnamon", read(Some("'tilix'"))), Some("tilix".into()));
        assert_eq!(desktop_terminal("MATE", read(Some("'mate-terminal'"))), Some("mate-terminal".into()));
        assert_eq!(desktop_terminal("GNOME", read(Some("''"))), None);
        calls.take();

        assert_eq!(desktop_terminal("KDE", read(Some("kitty\n"))), Some("kitty".into()));
        assert_eq!(desktop_terminal("KDE", read(Some("\n"))), Some("konsole".into()));
        calls.take();
        assert_eq!(desktop_terminal("KDE", read(None)), None);
        assert_eq!(calls.take().iter().map(|c| c.split(' ').next().unwrap()).collect::<Vec<_>>(), ["kreadconfig6", "kreadconfig5"]);
        assert_eq!(desktop_terminal("sway", read(Some("x"))), None);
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
        assert_eq!(err, format!("Couldn't find the default terminal to open in {}", dir.display()));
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
