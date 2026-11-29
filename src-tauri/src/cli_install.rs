//! Settings › Command line: put the bundled `gestalt` command on the PATH, as
//! a link at `/usr/local/bin/gestalt` to `Resources/cli/gestalt-cli` in the
//! app. Where that needs an administrator (the folder isn't the user's), the
//! system asks for a password, see `os_admin.rs`.
//!
//! Only a link to a `gestalt-cli` (this app's, or another copy's, e.g. from
//! an older install) is ever replaced or removed: anything else there is
//! someone else's `gestalt`, and is left alone.

use crate::os_admin;
use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime, State};

/// Where the command goes: on the PATH in every macOS shell (`/etc/paths`).
pub const LINK: &str = "/usr/local/bin/gestalt";
/// The command inside the app's resources (`tauri.conf.json`).
const SOURCE: &str = "cli/gestalt-cli";

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    /// Nothing there.
    Missing,
    /// A link to this app's command.
    Installed,
    /// A link to another copy of the command (another app location).
    Stale,
    /// Something else, which isn't touched.
    Blocked,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    /// Whether this app can install the command: macOS, and the command is
    /// in its resources.
    pub available: bool,
    pub link: String,
    pub state: LinkState,
    /// What the link points to, if it is one.
    pub target: Option<String>,
}

pub fn status(source: &Path, link: &Path) -> CliStatus {
    let target = std::fs::read_link(link).ok();
    let state = match (&target, link.symlink_metadata()) {
        (_, Err(_)) => LinkState::Missing,
        (None, Ok(_)) => LinkState::Blocked,
        (Some(_), _) if same_file(link, source) => LinkState::Installed,
        (Some(t), _) if t.file_name().is_some_and(|n| n == "gestalt-cli") => LinkState::Stale,
        (Some(_), _) => LinkState::Blocked,
    };
    CliStatus {
        available: cfg!(target_os = "macos") && source.is_file(),
        link: link.to_string_lossy().into_owned(),
        state,
        target: target.map(|t| t.to_string_lossy().into_owned()),
    }
}

fn same_file(a: &Path, b: &Path) -> bool {
    matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

fn blocked(link: &Path) -> String {
    format!("{} already exists and isn't Gestalt's. Move it away first.", link.display())
}

/// Runs a shell command as administrator (`os_admin::run_as_admin`).
pub type Elevate<'a> = &'a dyn Fn(&str) -> Result<(), String>;

/// Link `link` to `source`, replacing a stale link. `elevate` runs a shell
/// command as administrator, for when the folder isn't writable.
pub fn install(source: &Path, link: &Path, elevate: Elevate<'_>) -> Result<CliStatus, String> {
    let before = status(source, link);
    if !before.available {
        return Err("This copy of Gestalt can't install the gestalt command.".into());
    }
    match before.state {
        LinkState::Installed => return Ok(before),
        LinkState::Blocked => return Err(blocked(link)),
        LinkState::Missing | LinkState::Stale => {}
    }
    let dir = link.parent().ok_or("no folder to install into")?;
    let admin = format!("mkdir -p {} && ln -sfn {} {}", sh_quote(dir), sh_quote(source), sh_quote(link));
    or_elevate(link_atomically(source, link, dir), "install", link, &admin, elevate)?;
    Ok(status(source, link))
}

/// `done` as is, unless it failed for want of permission: then ask an
/// administrator to run `admin` instead.
fn or_elevate(
    done: std::io::Result<()>,
    what: &str,
    link: &Path,
    admin: &str,
    elevate: Elevate<'_>,
) -> Result<(), String> {
    match done {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::PermissionDenied => elevate(admin),
        Err(e) => Err(format!("Couldn't {what} {}: {e}", link.display())),
    }
}

/// A new link next to `link`, renamed over it: never half-replaced. (A
/// leftover from a failed attempt is replaced by the next.)
fn link_atomically(source: &Path, link: &Path, dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".gestalt-{}", std::process::id()));
    let _ = std::fs::remove_file(&temp);
    std::os::unix::fs::symlink(source, &temp)?;
    std::fs::rename(&temp, link)
}

/// Remove the link if it is Gestalt's (this copy's or another's).
pub fn uninstall(source: &Path, link: &Path, elevate: Elevate<'_>) -> Result<CliStatus, String> {
    match status(source, link).state {
        LinkState::Missing => {}
        LinkState::Blocked => return Err(blocked(link)),
        LinkState::Installed | LinkState::Stale => {
            or_elevate(std::fs::remove_file(link), "remove", link, &format!("rm -f {}", sh_quote(link)), elevate)?;
        }
    }
    Ok(status(source, link))
}

/// `p` as one `/bin/sh` word.
pub fn sh_quote(p: impl AsRef<Path>) -> String {
    format!("'{}'", p.as_ref().to_string_lossy().replace('\'', r"'\''"))
}

/// An AppleScript that runs `shell` as administrator (the system asks for
/// a password).
pub fn admin_script(shell: &str) -> String {
    let escaped = shell.replace('\\', r"\\").replace('"', "\\\"");
    format!("do shell script \"{escaped}\" with administrator privileges")
}

/// Where the command is and where it goes, managed by the app (tests point
/// these elsewhere: never at the developer's own `/usr/local/bin`).
pub struct CliPaths {
    pub source: PathBuf,
    pub link: PathBuf,
}

impl CliPaths {
    pub fn for_app<R: Runtime>(app: &AppHandle<R>) -> Self {
        // No resources folder (only in tests): no command, so nothing to install.
        let dir = app.path().resource_dir().unwrap_or_default();
        let source = if dir.as_os_str().is_empty() { dir } else { dir.join(SOURCE) };
        CliPaths { source, link: PathBuf::from(LINK) }
    }
}

#[tauri::command]
pub fn cli_status(paths: State<'_, CliPaths>) -> CliStatus {
    status(&paths.source, &paths.link)
}

/// Off the main thread (`async`), so waiting for the password prompt doesn't
/// hold the app up.
#[tauri::command(async)]
pub fn cli_install(paths: State<'_, CliPaths>) -> Result<CliStatus, String> {
    install(&paths.source, &paths.link, &os_admin::run_as_admin)
}

#[tauri::command(async)]
pub fn cli_uninstall(paths: State<'_, CliPaths>) -> Result<CliStatus, String> {
    uninstall(&paths.source, &paths.link, &os_admin::run_as_admin)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::shell_env::testing::{ipc, temp_dir, webview};
    use std::cell::RefCell;
    use std::os::unix::fs::{symlink, PermissionsExt};

    /// For where no administrator is needed: fails the call if asked.
    fn never(cmd: &str) -> Result<(), String> {
        Err(format!("asked to elevate: {cmd}"))
    }

    /// A fake app's command, and where its link goes.
    fn setup(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = temp_dir(name);
        let source = base.join("Gestalt.app/cli/gestalt-cli");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "#!/bin/sh\n").unwrap();
        let link = base.join("bin/gestalt");
        (base, source, link)
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn installs_and_uninstalls_the_link() {
        let (base, source, link) = setup("cli-install");
        assert_eq!(status(&source, &link).state, LinkState::Missing);

        let s = install(&source, &link, &never).unwrap();
        assert_eq!((s.available, s.state), (true, LinkState::Installed));
        assert_eq!(s.target, Some(source.to_string_lossy().into_owned()));
        assert_eq!(s.link, link.to_string_lossy());
        // Again: nothing to do.
        assert_eq!(install(&source, &link, &never).unwrap().state, LinkState::Installed);

        assert_eq!(uninstall(&source, &link, &never).unwrap().state, LinkState::Missing);
        assert!(source.is_file());
        // Again: nothing to do.
        assert_eq!(uninstall(&source, &link, &never).unwrap().state, LinkState::Missing);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn replaces_another_copys_link_but_not_someone_elses_command() {
        let (base, source, link) = setup("cli-stale");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();

        // An older install's link, even one whose app is gone.
        symlink("/Old/Gestalt.app/Contents/Resources/cli/gestalt-cli", &link).unwrap();
        assert_eq!(status(&source, &link).state, LinkState::Stale);
        assert_eq!(install(&source, &link, &never).unwrap().state, LinkState::Installed);
        std::fs::remove_file(&link).unwrap();
        symlink("/Old/gestalt-cli", &link).unwrap();
        assert_eq!(uninstall(&source, &link, &never).unwrap().state, LinkState::Missing);

        // Some other link, or a file: left alone.
        symlink("/usr/bin/true", &link).unwrap();
        assert_eq!(status(&source, &link).state, LinkState::Blocked);
        let err = install(&source, &link, &never).unwrap_err();
        assert!(err.contains("isn't Gestalt's"), "{err}");
        assert_eq!(uninstall(&source, &link, &never).unwrap_err(), err);
        std::fs::remove_file(&link).unwrap();
        std::fs::write(&link, "mine").unwrap();
        assert_eq!(status(&source, &link).state, LinkState::Blocked);
        assert!(install(&source, &link, &never).is_err());
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "mine");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn asks_an_administrator_where_the_folder_isnt_writable() {
        let (base, source, link) = setup("cli-admin");
        let bin = link.parent().unwrap();
        std::fs::create_dir_all(bin).unwrap();
        let lock = |mode| std::fs::set_permissions(bin, std::fs::Permissions::from_mode(mode)).unwrap();
        lock(0o555);

        let asked = RefCell::new(Vec::new());
        // The administrator does it (here: unlocking first, as root needn't).
        let admin = |cmd: &str| {
            asked.borrow_mut().push(cmd.to_string());
            lock(0o755);
            let st = std::process::Command::new("/bin/sh").args(["-c", cmd]).status().unwrap();
            lock(0o555);
            if st.success() { Ok(()) } else { Err("failed".into()) }
        };
        assert_eq!(install(&source, &link, &admin).unwrap().state, LinkState::Installed);
        assert_eq!(uninstall(&source, &link, &admin).unwrap().state, LinkState::Missing);
        let q = |p: &Path| sh_quote(p);
        assert_eq!(
            *asked.borrow(),
            [format!("mkdir -p {} && ln -sfn {} {}", q(bin), q(&source), q(&link)), format!("rm -f {}", q(&link))]
        );
        // No leftovers from the attempt without the administrator.
        assert_eq!(std::fs::read_dir(bin).unwrap().count(), 0);

        // Cancelled at the password prompt.
        let cancel = |_: &str| Err("Cancelled.".to_string());
        assert_eq!(install(&source, &link, &cancel).unwrap_err(), "Cancelled.");
        install(&source, &link, &admin).unwrap();
        assert_eq!(uninstall(&source, &link, &cancel).unwrap_err(), "Cancelled.");
        uninstall(&source, &link, &admin).unwrap();
        lock(0o755);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn other_failures_are_reported() {
        let (base, source, _) = setup("cli-fail");
        // The "folder" for the link is a file.
        let file = base.join("file");
        std::fs::write(&file, "").unwrap();
        let link = file.join("gestalt");
        let err = install(&source, &link, &never).unwrap_err();
        assert!(err.starts_with(&format!("Couldn't install {}", link.display())), "{err}");
        // No command in the app (or not macOS): unavailable.
        let s = status(&base.join("missing"), &link);
        assert!(!s.available);
        assert!(install(&base.join("missing"), &base.join("gestalt"), &never).unwrap_err().contains("can't install"));
        assert_eq!(install(&source, Path::new(""), &never).unwrap_err(), "no folder to install into");
        assert_eq!(never("x").unwrap_err(), "asked to elevate: x");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn shell_and_applescript_quoting() {
        assert_eq!(sh_quote("/a b/it's"), r"'/a b/it'\''s'");
        assert_eq!(
            admin_script(r#"ln -s '/a "b"\c' x"#),
            r#"do shell script "ln -s '/a \"b\"\\c' x" with administrator privileges"#
        );
    }

    #[test]
    fn commands_are_invokable_over_ipc() {
        let base = temp_dir("cli-ipc");
        let build = || {
            tauri::test::mock_builder()
                .invoke_handler(tauri::generate_handler![cli_status, cli_install, cli_uninstall])
                .build(tauri::test::mock_context(tauri::test::noop_assets()))
                .unwrap()
        };
        let app = build();
        let real = CliPaths::for_app(app.handle());
        assert_eq!(real.link, Path::new(LINK));
        // A mock app has no resources folder: then no command to install.
        assert!(real.source.ends_with("cli/gestalt-cli") || real.source == Path::new(""));
        assert!(!status(&real.source, &base.join("x")).available);
        let link = base.join("bin/gestalt");
        app.manage(CliPaths { source: base.join("missing"), link: link.clone() });
        let view = webview(&app);
        let none = serde_json::json!({});

        let status = ipc(&view, "cli_status", none.clone()).unwrap();
        assert_eq!(status["link"], link.to_string_lossy().as_ref());
        assert_eq!((&status["state"], &status["available"]), (&"missing".into(), &false.into()));
        assert!(ipc(&view, "cli_install", none.clone()).is_err());
        assert_eq!(ipc(&view, "cli_uninstall", none.clone()).unwrap()["state"], "missing");

        // Without the paths, the commands report an error.
        let view = webview(&build());
        for cmd in ["cli_status", "cli_install", "cli_uninstall"] {
            assert!(ipc(&view, cmd, none.clone()).is_err(), "{cmd}");
        }
        std::fs::remove_dir_all(&base).unwrap();
    }
}
