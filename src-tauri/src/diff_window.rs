//! Diff windows (`diff.html`): the changes between two commits, opened by
//! double-clicking a row in the Commits tab. Like file editors, each belongs
//! to the workspace window it was opened from: it reads that window's repo
//! and closes with it.

use crate::editor_window;
use crate::windows::{self, Windows};
use tauri::{AppHandle, Manager, Runtime, State, WebviewUrl, WebviewWindowBuilder, Webview};

/// Diff window labels start with this (`capabilities/diff.json` matches it),
/// then the workspace window's label: `diff-<owner>-<hash>`.
pub const LABEL_PREFIX: &str = "diff-";

/// The window label for a range opened from workspace window `owner`:
/// stable, so opening it again finds the window.
pub fn label_for(owner: &str, from: Option<&str>, to: &str) -> String {
    let key = format!("{}..{to}", from.unwrap_or(""));
    // FNV-1a, 64-bit.
    let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    format!("{LABEL_PREFIX}{owner}-{hash:016x}")
}

/// The workspace window a diff window (by label) belongs to.
pub fn owner(label: &str) -> Option<&str> {
    let (owner, hash) = label.strip_prefix(LABEL_PREFIX)?.rsplit_once('-')?;
    (hash.len() == 16 && windows::is_workspace(owner)).then_some(owner)
}

/// Show the changes from commit `from` to `to` in their own window, or bring
/// that window forward if it's open. No `from` for a first commit.
#[tauri::command]
pub fn open_range_diff<R: Runtime>(
    webview: Webview<R>,
    windows: State<'_, Windows>,
    from: Option<String>,
    to: String,
    title: String,
) -> Result<(), String> {
    let app = webview.app_handle();
    let label = webview.label();
    let owner = editor_window::owner(label).or_else(|| owner(label)).unwrap_or(label).to_string();
    windows.workspace_root(&owner).ok_or("No folder is open.")?;
    let label = label_for(&owner, from.as_deref(), &to);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    // The page reads which range to show from here (src/diffWindow.ts).
    let init = format!("window.__GESTALT_DIFF__ = {};", serde_json::json!({ "owner": owner, "from": from, "to": to }));
    create_window(app, &label, &title, init)
}

fn create_window<R: Runtime>(app: &AppHandle<R>, label: &str, title: &str, init: String) -> Result<(), String> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("diff.html".into()))
        .title(title)
        .inner_size(1200.0, 800.0)
        .min_inner_size(520.0, 320.0)
        .initialization_script(init)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Workspace window `owner` closed: close its diff windows (they have
/// nothing to save).
pub fn close_owned<R: Runtime>(app: &AppHandle<R>, owner_label: &str) {
    for window in owned(app, owner_label) {
        let _ = window.destroy();
    }
}

fn owned<R: Runtime>(app: &AppHandle<R>, owner_label: &str) -> Vec<tauri::WebviewWindow<R>> {
    app.webview_windows().into_iter().filter(|(label, _)| owner(label) == Some(owner_label)).map(|(_, w)| w).collect()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::shell_env::testing::temp_dir;

    #[test]
    fn labels_are_stable_distinct_and_valid() {
        let a = label_for("main", Some("abc"), "def");
        assert_eq!(a, label_for("main", Some("abc"), "def"));
        assert_ne!(a, label_for("main", None, "def"));
        assert_ne!(a, label_for("workspace-2", Some("abc"), "def"));
        assert_eq!(a.len(), "diff-main-".len() + 16);
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        assert_eq!(owner(&a), Some("main"));
        assert_eq!(owner(&label_for("workspace-12", None, "x")), Some("workspace-12"));
        for not_a_diff in ["main", "diff-", "diff-main", "diff-main-abc", "diff-about-cbf29ce484222325", "editor-main-cbf29ce484222325"] {
            assert_eq!(owner(not_a_diff), None, "{not_a_diff}");
        }
    }

    #[test]
    fn opens_one_window_per_range_and_closes_with_its_workspace() {
        let root = temp_dir("diff-window");
        let app = tauri::test::mock_builder().build(tauri::test::mock_context(tauri::test::noop_assets())).unwrap();
        app.manage(Windows::default());
        let main = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let open_from = |w: &tauri::Webview<_>, from: Option<&str>, to: &str| {
            open_range_diff(w.clone(), app.state(), from.map(String::from), to.into(), "t".into())
        };

        // No folder open: nothing to diff.
        assert_eq!(open_from(main.as_ref(), None, "abcd").unwrap_err(), "No folder is open.");
        app.state::<Windows>().set_root("main", &root);

        open_from(main.as_ref(), Some("abcd"), "ef01").unwrap();
        let label = label_for("main", Some("abcd"), "ef01");
        let diff = app.get_webview_window(&label).expect("a diff window");
        // Again, from the workspace, the diff window or an editor window: the same window.
        open_from(main.as_ref(), Some("abcd"), "ef01").unwrap();
        open_from(diff.as_ref(), Some("abcd"), "ef01").unwrap();
        let editor = tauri::WebviewWindowBuilder::new(&app, editor_window::label_for("main", "/x"), Default::default()).build().unwrap();
        open_from(editor.as_ref(), Some("abcd"), "ef01").unwrap();
        assert_eq!(app.webview_windows().len(), 3);
        open_from(main.as_ref(), None, "abcd").unwrap();
        assert_eq!(app.webview_windows().len(), 4);

        // Its workspace window's folder is the one it reads.
        assert_eq!(app.state::<Windows>().workspace_root(&label), Some(root.clone()));

        // A window that can't be made (its label is taken) reports why.
        assert!(!create_window(app.handle(), &label, "x", String::new()).unwrap_err().is_empty());

        // Another workspace's diff windows stay; this one's close.
        let other = tauri::WebviewWindowBuilder::new(&app, label_for("workspace-3", None, "x"), Default::default()).build().unwrap();
        let mut closing: Vec<_> = owned(app.handle(), "main").iter().map(|w| w.label().to_string()).collect();
        closing.sort();
        let mut want = vec![label, label_for("main", None, "abcd")];
        want.sort();
        assert_eq!(closing, want);
        assert_eq!(owned(app.handle(), "workspace-3").len(), 1);
        drop(other);
        close_owned(app.handle(), "main");
    }
}
