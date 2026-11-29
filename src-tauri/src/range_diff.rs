//! The changes between two commits, for a diff window (`diff.html`): the
//! commits in the range, and `git diff` split into one patch per file in the
//! shape the Hunkwork renderer takes (`{ path, previousPath, status, binary,
//! patch }`, where `patch` is the hunks alone, from the first `@@` line).

use crate::git::{self, Commit};
use crate::shell_env::{EnvMap, ShellEnv};
use crate::windows::Windows;
use serde::Serialize;
use std::path::Path;
use tauri::{Runtime, State, Webview};

/// Most commits listed for one range (a long-lived branch merged at last).
const MAX_COMMITS: usize = 500;

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    /// Path from the repo root, on the newer side (the old one if deleted).
    pub path: String,
    /// The path before a rename.
    pub previous_path: Option<String>,
    /// "added", "deleted", "renamed" or "modified".
    pub status: &'static str,
    pub binary: bool,
    /// The file's hunks; empty if only its mode changed (or it's binary).
    pub patch: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeDiff {
    /// Newest first: what `to` has that `from` doesn't.
    pub commits: Vec<Commit>,
    /// More commits than are listed.
    pub more_commits: bool,
    pub files: Vec<FileDiff>,
}

/// A commit id as the Commits tab sends it. Checked so it can't be read as
/// a git option or a revision expression.
fn check_rev(rev: &str) -> Result<&str, String> {
    let ok = (4..=64).contains(&rev.len()) && rev.bytes().all(|b| b.is_ascii_hexdigit());
    ok.then_some(rev).ok_or_else(|| format!("Not a commit id: {rev:?}"))
}

/// The changes from `from` to `to`; with no `from` (a first commit), all of
/// `to` as added.
pub async fn range_diff(dir: &Path, env: &EnvMap, from: Option<&str>, to: &str) -> Result<RangeDiff, String> {
    let to = check_rev(to)?;
    let from = from.map(check_rev).transpose()?;
    // Fixed prefixes whatever the user's diff.noprefix / mnemonicPrefix say,
    // no external diff or textconv drivers, renames paired up.
    let opts = ["--no-color", "--no-ext-diff", "--no-textconv", "-M", "--src-prefix=a/", "--dst-prefix=b/"];
    let diff = match from {
        Some(from) => git::git(dir, env, &[&["diff"], &opts[..], &[from, to, "--"]].concat()).await?,
        None => git::git(dir, env, &[&["diff-tree", "-p", "-r", "--root", "--no-commit-id"], &opts[..], &[to, "--"]].concat()).await?,
    };
    let range = match from {
        Some(from) => format!("{from}..{to}"),
        None => to.to_string(),
    };
    let count = format!("--max-count={}", MAX_COMMITS + 1);
    let log = git::git(dir, env, &["log", "--no-decorate", &count, git::FORMAT, &range, "--"]).await?;
    let mut commits: Vec<Commit> = git::parse_log(&log).into_iter().map(|(c, _)| c).collect();
    let more_commits = commits.len() > MAX_COMMITS;
    commits.truncate(MAX_COMMITS);
    Ok(RangeDiff { commits, more_commits, files: parse_diff(&diff) })
}

/// Split `git diff` output into files.
pub fn parse_diff(out: &str) -> Vec<FileDiff> {
    let mut files = Vec::new();
    let mut current: Option<Vec<&str>> = None;
    for line in out.lines() {
        if line.starts_with("diff --git ") {
            files.extend(current.take().map(|lines| parse_file(&lines)));
        }
        current.get_or_insert_with(Vec::new).push(line);
    }
    files.extend(current.map(|lines| parse_file(&lines)));
    files
}

/// One file's section, from its `diff --git` line on.
fn parse_file(lines: &[&str]) -> FileDiff {
    let body = lines.iter().position(|l| l.starts_with("@@")).unwrap_or(lines.len());
    let (mut old, mut new, mut status, mut binary) = (None, None, "modified", false);
    for line in &lines[..body] {
        if let Some(p) = line.strip_prefix("--- ") {
            old = side_path(p, "a/");
        } else if let Some(p) = line.strip_prefix("+++ ") {
            new = side_path(p, "b/");
        } else if let Some(p) = line.strip_prefix("rename from ") {
            old = Some(unquote(p));
            status = "renamed";
        } else if let Some(p) = line.strip_prefix("rename to ") {
            new = Some(unquote(p));
            status = "renamed";
        } else if line.starts_with("new file mode ") {
            status = "added";
        } else if line.starts_with("deleted file mode ") {
            status = "deleted";
        } else if line.starts_with("Binary files ") || *line == "GIT binary patch" {
            binary = true;
        }
    }
    // A mode change or binary file has no ---/+++ lines: read the header.
    if old.is_none() && new.is_none() {
        new = lines.first().and_then(|l| header_path(l.strip_prefix("diff --git ")?));
    }
    let path = new.clone().or_else(|| old.clone()).unwrap_or_default();
    let previous_path = old.filter(|o| status == "renamed" && *o != path);
    let patch = lines[body..].join("\n");
    FileDiff { path, previous_path, status, binary, patch }
}

/// The path on a `---` / `+++` line: none for /dev/null. Git ends the line
/// with a tab when the path has a space in it.
fn side_path(p: &str, prefix: &str) -> Option<String> {
    let p = unquote(p.strip_suffix('\t').unwrap_or(p));
    p.strip_prefix(prefix).map(String::from)
}

/// `a/<path> b/<path>` with the same path on both sides (no rename, since a
/// rename names both in `rename from` / `rename to` lines).
fn header_path(h: &str) -> Option<String> {
    if h.starts_with('"') {
        // `"a/<path>" "b/<path>"`.
        let (a, b) = h.split_at(h.len() / 2);
        let (a, b) = (unquote(a.trim_end()), unquote(b.trim_start()));
        return (a.strip_prefix("a/")? == b.strip_prefix("b/")?).then(|| b[2..].to_string());
    }
    let (a, b) = h.split_at(h.len().checked_sub(1)? / 2);
    let (a, b) = (a.strip_prefix("a/")?, b.strip_prefix(" b/")?);
    (a == b).then(|| b.to_string())
}

/// A path as git writes it: in double quotes with C escapes if it has
/// control characters, quotes or backslashes (core.quotePath=false keeps
/// other non-ASCII as is).
fn unquote(p: &str) -> String {
    let Some(inner) = p.strip_prefix('"').and_then(|p| p.strip_suffix('"')) else {
        return p.to_string();
    };
    let mut bytes = Vec::with_capacity(inner.len());
    let mut it = inner.bytes().peekable();
    while let Some(b) = it.next() {
        if b != b'\\' {
            bytes.push(b);
            continue;
        }
        match it.next() {
            Some(b'a') => bytes.push(7),
            Some(b'b') => bytes.push(8),
            Some(b't') => bytes.push(b'\t'),
            Some(b'n') => bytes.push(b'\n'),
            Some(b'v') => bytes.push(11),
            Some(b'f') => bytes.push(12),
            Some(b'r') => bytes.push(b'\r'),
            Some(d @ b'0'..=b'7') => {
                let mut n = u32::from(d - b'0');
                for _ in 0..2 {
                    match it.peek() {
                        Some(&d @ b'0'..=b'7') => {
                            n = n * 8 + u32::from(d - b'0');
                            it.next();
                        }
                        _ => break,
                    }
                }
                bytes.push(n as u8);
            }
            Some(other) => bytes.push(other),
            None => bytes.push(b'\\'),
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The diff for a diff window: run in the folder of the workspace window it
/// belongs to.
#[tauri::command]
pub async fn git_range_diff<R: Runtime>(
    webview: Webview<R>,
    shell: State<'_, ShellEnv>,
    windows: State<'_, Windows>,
    from: Option<String>,
    to: String,
) -> Result<RangeDiff, String> {
    let root = windows.workspace_root(webview.label()).ok_or("No folder is open.")?;
    let env = shell.get().await;
    range_diff(&root, &env, from.as_deref(), &to).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    struct Repo(std::path::PathBuf);

    impl Repo {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("gestalt-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let r = Repo(dir);
            r.git(&["init", "-q", "-b", "main"]);
            r
        }

        fn git(&self, args: &[&str]) -> String {
            let out = std::process::Command::new("git")
                .arg("-C")
                .arg(&self.0)
                .args(args)
                .env("GIT_AUTHOR_NAME", "T")
                .env("GIT_AUTHOR_EMAIL", "t@example.com")
                .env("GIT_COMMITTER_NAME", "T")
                .env("GIT_COMMITTER_EMAIL", "t@example.com")
                .stderr(Stdio::null())
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        }

        fn write(&self, path: &str, content: &str) {
            let p = self.0.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, content).unwrap();
        }

        fn commit(&self, msg: &str) -> String {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "--allow-empty", "-m", msg]);
            self.git(&["rev-parse", "HEAD"])
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn summary(files: &[FileDiff]) -> Vec<(&str, Option<&str>, &str, bool)> {
        files.iter().map(|f| (f.path.as_str(), f.previous_path.as_deref(), f.status, f.binary)).collect()
    }

    #[tokio::test]
    async fn a_merge_row_covers_the_whole_merged_branch() {
        let r = Repo::new("range-merge");
        r.write("keep.txt", "one\ntwo\nthree\n");
        r.write("old name.txt", "a fairly long line so the rename is detected\nand another one\n");
        r.write("gone.txt", "bye\n");
        let base = r.commit("base");
        r.git(&["checkout", "-q", "-b", "feature"]);
        r.write("keep.txt", "one\n2\nthree\n");
        r.commit("B");
        r.git(&["mv", "old name.txt", "new name.txt"]);
        r.git(&["rm", "-q", "gone.txt"]);
        r.write("bin.dat", "\0\x01\x02");
        r.commit("C");
        r.git(&["checkout", "-q", "main"]);
        r.git(&["merge", "-q", "--no-ff", "feature", "-m", "Merge feature"]);
        let merge = r.git(&["rev-parse", "HEAD"]);

        let d = range_diff(&r.0, &EnvMap::new(), Some(&base), &merge).await.unwrap();
        let subjects: Vec<&str> = d.commits.iter().map(|c| c.subject.as_str()).collect();
        assert_eq!(subjects, ["Merge feature", "C", "B"]);
        assert!(!d.more_commits);
        assert_eq!(
            summary(&d.files),
            [
                ("bin.dat", None, "added", true),
                ("gone.txt", None, "deleted", false),
                ("keep.txt", None, "modified", false),
                ("new name.txt", Some("old name.txt"), "renamed", false),
            ]
        );
        assert_eq!(d.files[2].patch, "@@ -1,3 +1,3 @@\n one\n-two\n+2\n three");
        assert_eq!(d.files[1].patch, "@@ -1 +0,0 @@\n-bye");
        assert_eq!(d.files[3].patch, "");

        // A first commit: everything in it, added.
        let first = range_diff(&r.0, &EnvMap::new(), None, &base).await.unwrap();
        assert_eq!(first.commits.len(), 1);
        assert!(first.files.iter().all(|f| f.status == "added"));
        assert_eq!(first.files.len(), 3);

        // Ids are checked before anything runs; git's errors come back as is.
        assert!(range_diff(&r.0, &EnvMap::new(), None, "--output=x").await.unwrap_err().contains("Not a commit id"));
        assert!(range_diff(&r.0, &EnvMap::new(), Some("HEAD~1"), &merge).await.is_err());
        assert!(range_diff(&r.0, &EnvMap::new(), Some("abcdef12"), &merge).await.is_err());
        assert!(range_diff(&r.0, &EnvMap::new(), None, "abcdef12").await.is_err());
    }

    #[tokio::test]
    async fn long_ranges_list_only_the_newest_commits() {
        let r = Repo::new("range-long");
        let base = r.commit("base");
        // Commit-tree is quicker than 500 commits through the porcelain.
        let tree = r.git(&["rev-parse", "HEAD^{tree}"]);
        let mut head = base.clone();
        for i in 0..=MAX_COMMITS {
            head = r.git(&["commit-tree", &tree, "-p", &head, "-m", &format!("c{i}")]);
        }
        let d = range_diff(&r.0, &EnvMap::new(), Some(&base), &head).await.unwrap();
        assert_eq!(d.commits.len(), MAX_COMMITS);
        assert!(d.more_commits);
        assert_eq!(d.commits[0].subject, format!("c{MAX_COMMITS}"));
        assert!(d.files.is_empty());
    }

    #[test]
    fn headers_without_hunks() {
        let out = "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n\
                   diff --git \"a/tab\\there\" \"b/tab\\there\"\nold mode 100644\nnew mode 100755\n\
                   diff --git a/x b/y\nold mode 100644\nnew mode 100755\n\
                   diff --git a/img.png b/img.png\nindex 1..2 100644\nBinary files a/img.png and b/img.png differ\n";
        let files = parse_diff(out);
        assert_eq!(
            summary(&files),
            [("run.sh", None, "modified", false), ("tab\there", None, "modified", false), ("", None, "modified", false), ("img.png", None, "modified", true)]
        );
        assert!(parse_diff("").is_empty());
        // Header oddities: no prefixes, or quoted halves that differ.
        assert_eq!(header_path("x"), None);
        assert_eq!(header_path("\"a/p\" \"b/q\""), None);
        assert_eq!(header_path("\"x/p\" \"b/p\""), None);
    }

    #[test]
    fn paths_with_spaces_and_quotes() {
        assert_eq!(side_path("a/has space.txt\t", "a/"), Some("has space.txt".into()));
        assert_eq!(side_path("/dev/null", "a/"), None);
        assert_eq!(side_path("\"b/say \\\"hi\\\"\"", "b/"), Some("say \"hi\"".into()));
        assert_eq!(unquote("plain"), "plain");
        assert_eq!(unquote("\"\\a\\b\\t\\n\\v\\f\\r\\\\\\q\""), "\x07\x08\t\n\x0b\x0c\r\\q");
        // Octal escapes are UTF-8 bytes; up to three digits each.
        assert_eq!(unquote("\"caf\\303\\251\""), "café");
        assert_eq!(unquote("\"\\0018\""), "\x018");
        assert_eq!(unquote("\"\\7x\""), "\x07x");
        assert_eq!(unquote("\"end\\\""), "end\\");
    }

    #[test]
    fn commit_ids_are_checked() {
        for ok in ["abcd", "0123456789abcdefABCDEF", &"f".repeat(64)] {
            assert_eq!(check_rev(ok), Ok(ok));
        }
        for bad in ["abc", "HEAD", "-p", "abcd^", "abcd..ef01", &"f".repeat(65), ""] {
            assert!(check_rev(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn command_runs_in_the_owning_workspace_folder() {
        use tauri::Manager;
        let r = Repo::new("range-command");
        r.write("f", "1\n");
        let a = r.commit("a");
        r.write("f", "2\n");
        let b = r.commit("b");

        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![git_range_diff])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(ShellEnv::preloaded(EnvMap::new()));
        app.manage(Windows::default());
        let label = crate::diff_window::label_for("main", Some(&a), &b);
        let window = tauri::WebviewWindowBuilder::new(&app, &label, Default::default()).build().unwrap();
        let args = serde_json::json!({ "from": a, "to": b });
        assert_eq!(ipc(&window, args.clone()).unwrap_err(), "No folder is open.");
        app.state::<Windows>().set_root("main", &r.0);
        let d = ipc(&window, args).unwrap();
        assert_eq!(d["files"][0]["path"], "f");
        assert_eq!(d["files"][0]["previousPath"], serde_json::Value::Null);
        assert_eq!(d["commits"][0]["subject"], "b");
        assert_eq!(d["moreCommits"], false);
        // Missing arguments or state.
        assert!(ipc(&window, serde_json::json!({})).unwrap_err().as_str().unwrap().contains("missing required key to"));
        let bare = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![git_range_diff])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let w = tauri::WebviewWindowBuilder::new(&bare, "main", Default::default()).build().unwrap();
        assert!(ipc(&w, serde_json::json!({ "to": b })).unwrap_err().as_str().unwrap().contains("state not managed"));
        bare.manage(ShellEnv::preloaded(EnvMap::new()));
        assert!(ipc(&w, serde_json::json!({ "to": b })).unwrap_err().as_str().unwrap().contains("state not managed"));
    }

    fn ipc(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        let request = tauri::webview::InvokeRequest {
            cmd: "git_range_diff".into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        tauri::test::get_ipc_response(webview, request).map(|b| b.deserialize().unwrap())
    }
}
