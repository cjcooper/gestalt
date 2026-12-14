//! "Plan All": every module folder (one holding a `main.tf`, as in the tree
//! and the Commits tab) at or below a folder, in run order, for the UI to
//! plan one after another.

use crate::clean::blocking;
use crate::order;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanAllModule {
    /// Full path, as the tree and `run_plan` use.
    pub path: String,
    /// Relative to the scanned folder (`.` for the folder itself).
    pub rel: String,
    /// Listed folders (relative) whose state this one reads: they come first.
    pub depends_on: Vec<String>,
}

/// Folders never searched: dotfolders (`.terraform`, `.git`...) and
/// dependency folders, as the tree hides them.
fn skipped(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

/// Module folders at or below `dir`, relative to `top`, in path order.
/// Symlinked folders aren't followed: they may loop or lead outside `top`.
fn find(top: &Path, dir: &Path, out: &mut Vec<String>) {
    if crate::fs::is_module(dir) {
        let rel = dir.strip_prefix(top).unwrap_or(dir);
        out.push(if rel.as_os_str().is_empty() { ".".into() } else { rel.to_string_lossy().into_owned() });
    }
    let mut subdirs: Vec<PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()) && !skipped(&e.file_name().to_string_lossy()))
        .map(|e| e.path())
        .collect();
    subdirs.sort();
    for sub in subdirs {
        find(top, &sub, out);
    }
}

/// Every module at or below `dir`, producers before the folders that read
/// their state (see `order`).
pub fn scan(dir: &Path) -> Vec<PlanAllModule> {
    let mut found = Vec::new();
    find(dir, dir, &mut found);
    order::order(dir, &found, &mut HashMap::new())
        .into_iter()
        .map(|(rel, depends_on)| PlanAllModule {
            path: if rel == "." { dir.to_string_lossy().into_owned() } else { dir.join(&rel).to_string_lossy().into_owned() },
            rel,
            depends_on,
        })
        .collect()
}

/// The modules "Plan All" in `dir` would plan, in order.
#[tauri::command]
pub async fn plan_all_scan(dir: String) -> Result<Vec<PlanAllModule>, String> {
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        return Err(format!("{} is not a directory", dir.display()));
    }
    blocking(move || scan(&dir)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("gestalt-plan-all-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    fn module(base: &Path, rel: &str, tf: &str) {
        let dir = base.join(rel);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("main.tf"), tf).unwrap();
    }

    fn backend(key: &str) -> String {
        format!("terraform {{\n  backend \"s3\" {{\n    bucket = \"b\"\n    key    = \"{key}\"\n  }}\n}}\n")
    }

    fn reads(key: &str) -> String {
        format!(
            r#"data "terraform_remote_state" "x" {{
  backend = "s3"
  config = {{
    bucket = "b"
    key    = "{key}"
  }}
}}"#
        )
    }

    #[test]
    fn finds_modules_below_in_dependency_order() {
        let base = tmp("order");
        module(&base, "a-app", &format!("{}\n{}", backend("app"), reads("net")));
        module(&base, "z-net", &backend("net"));
        module(&base, "z-net/nested", "");
        module(&base, ".hidden", "");
        module(&base, "node_modules/x", "");
        module(&base, "plain/.terraform/modules/m", "");
        fs::create_dir_all(base.join("plain/empty")).unwrap();
        fs::write(base.join("plain/README.md"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(base.join("z-net"), base.join("plain/linked")).unwrap();

        let got = scan(&base);
        let rels: Vec<&str> = got.iter().map(|m| m.rel.as_str()).collect();
        assert_eq!(rels, ["z-net", "a-app", "z-net/nested"]);
        assert_eq!(got[1].depends_on, ["z-net"]);
        assert_eq!(got[0].path, base.join("z-net").to_string_lossy());

        // Below a module folder, and with no modules at all.
        assert_eq!(scan(&base.join("z-net")).iter().map(|m| m.rel.as_str()).collect::<Vec<_>>(), [".", "nested"]);
        assert_eq!(scan(&base.join("z-net"))[0].path, base.join("z-net").to_string_lossy());
        assert!(scan(&base.join("plain")).is_empty());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn scan_command() {
        use serde_json::json;
        let base = tmp("cmd");
        module(&base, "app", "");
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![plan_all_scan])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let ipc = |args: serde_json::Value| {
            let request = tauri::webview::InvokeRequest {
                cmd: "plan_all_scan".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            };
            tauri::test::get_ipc_response(&webview, request).map(|b| b.deserialize::<serde_json::Value>().unwrap())
        };

        let got = ipc(json!({ "dir": base })).unwrap();
        assert_eq!(got, json!([{ "path": base.join("app"), "rel": "app", "dependsOn": [] }]));
        let err = ipc(json!({ "dir": base.join("missing") })).unwrap_err();
        assert!(err.as_str().unwrap().contains("is not a directory"), "{err}");
        assert!(ipc(json!({})).is_err());
        fs::remove_dir_all(&base).unwrap();
    }
}
