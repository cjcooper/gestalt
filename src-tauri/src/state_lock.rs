//! Unlock State…: remove a stale lock after a run fails with "Error
//! acquiring the state lock", as `tofu force-unlock` would.
//!
//! The S3 backend locks a state in its `dynamodb_table`, in the item whose
//! `LockID` is `<bucket>/<key>`, and with `use_lockfile` also in the S3
//! object `<key>.tflock`. Both hold the lock's info as JSON: its ID, the
//! operation, who took it, when, and with which version. A run that dies or
//! is killed before it ends leaves the lock behind.
//!
//! The check reads both, for the UI to show. The unlock checks again and
//! removes only locks that still have the ID the user confirmed, and each
//! removal is conditional on the lock being unchanged (DynamoDB: the same
//! info; S3: the same ETag).
//!
//! AWS is reached as in [`crate::state_digest`]: the `aws` CLI with the
//! folder's environment and the backend's `profile` and `region`.

use crate::state_digest::{self, Aws, Backend};
use crate::tofu::Runs;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime, State};

const ONLY_S3: &str = "Gestalt can only unlock the state of an s3 backend. Run `tofu force-unlock` with the lock's ID instead.";

/// The lock info tofu stores, as JSON.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
struct LockInfo {
    #[serde(rename = "ID")]
    id: String,
    operation: String,
    info: String,
    who: String,
    version: String,
    created: String,
}

/// A lock held on the state.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldLock {
    /// Where it is held: `dynamodb://<table>/<LockID>` or `s3://<bucket>/<key>.tflock`.
    pub place: String,
    pub id: String,
    /// E.g. `OperationTypePlan`.
    pub operation: String,
    pub who: String,
    pub version: String,
    /// When it was taken (RFC 3339).
    pub created: String,
    pub info: String,
    /// The DynamoDB table it is held in; `None` for the S3 lock object.
    #[serde(skip)]
    table: Option<String>,
    /// Exactly what is stored, to remove it only if unchanged: the info in
    /// the table, the object's ETag in S3.
    #[serde(skip)]
    guard: String,
}

impl HeldLock {
    fn new(place: String, table: Option<String>, raw: &str, guard: String) -> HeldLock {
        // Unreadable info still shows where the lock is; it has no ID to match.
        let i: LockInfo = serde_json::from_str(raw).unwrap_or_default();
        HeldLock { place, id: i.id, operation: i.operation, who: i.who, version: i.version, created: i.created, info: i.info, table, guard }
    }
}

/// What the check found.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockCheck {
    pub bucket: String,
    pub key: String,
    /// The DynamoDB table, if the backend locks there.
    pub table: Option<String>,
    /// Whether the backend also locks with an S3 object (`use_lockfile`).
    pub lockfile: bool,
    pub locks: Vec<HeldLock>,
}

fn lock_object(b: &Backend) -> String {
    format!("{}.tflock", b.key)
}

/// The lock in the table: its stored info, if any.
async fn table_lock(aws: &Aws, b: &Backend, table: &str) -> Result<Option<HeldLock>, String> {
    let lock_id = format!("{}/{}", b.bucket, b.key);
    let key = state_digest::item_key(&lock_id);
    let args = ["dynamodb", "get-item", "--table-name", table, "--key", &key, "--consistent-read"];
    let out = aws.call(&args).await.map_err(|e| format!("Couldn't read the lock from {table}: {e}"))?;
    if out.trim().is_empty() {
        return Ok(None);
    }
    let json: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("Unexpected answer from aws: {e}"))?;
    let Some(item) = json.get("Item") else { return Ok(None) };
    let raw = item.pointer("/Info/S").and_then(|i| i.as_str()).unwrap_or_default();
    Ok(Some(HeldLock::new(format!("dynamodb://{table}/{lock_id}"), Some(table.into()), raw, raw.to_string())))
}

/// The S3 lock object: its content and ETag, if there is one.
async fn object_lock<R: Runtime>(app: &AppHandle<R>, aws: &Aws, b: &Backend) -> Result<Option<HeldLock>, String> {
    let key = lock_object(b);
    let scratch = state_digest::scratch_file(app)?;
    let file = scratch.to_string_lossy();
    let got = aws.call(&["s3api", "get-object", "--bucket", &b.bucket, "--key", &key, &file]).await;
    let bytes = std::fs::read(&scratch);
    let _ = std::fs::remove_file(&scratch);
    let out = match got {
        Ok(out) => out,
        Err(e) if e.contains("NoSuchKey") => return Ok(None),
        Err(e) => return Err(format!("Couldn't read s3://{}/{key}: {e}", b.bucket)),
    };
    let bytes = bytes.map_err(|e| format!("Couldn't read the downloaded lock: {e}"))?;
    let json: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("Unexpected answer from aws: {e}"))?;
    let etag = json.get("ETag").and_then(|e| e.as_str()).unwrap_or_default().to_string();
    Ok(Some(HeldLock::new(format!("s3://{}/{key}", b.bucket), None, &String::from_utf8_lossy(&bytes), etag)))
}

async fn check<R: Runtime>(app: &AppHandle<R>, aws: &Aws, b: &Backend) -> Result<LockCheck, String> {
    let mut locks = Vec::new();
    if b.lockfile {
        locks.extend(object_lock(app, aws, b).await?);
    }
    if let Some(table) = &b.table {
        locks.extend(table_lock(aws, b, table).await?);
    }
    Ok(LockCheck { bucket: b.bucket.clone(), key: b.key.clone(), table: b.table.clone(), lockfile: b.lockfile, locks })
}

/// The locks held on the state of the module in `dir`.
#[tauri::command]
pub async fn state_lock_check<R: Runtime>(app: AppHandle<R>, dir: String) -> Result<LockCheck, String> {
    let (aws, backend) = state_digest::setup(&app, &dir, ONLY_S3).await?;
    check(&app, &aws, &backend).await
}

/// Remove the locks with ID `id` from the state of the module in `dir`.
/// Refused if a tofu command runs in the folder, or no lock has that ID
/// any more. Says what it did.
#[tauri::command]
pub async fn state_lock_remove<R: Runtime>(app: AppHandle<R>, runs: State<'_, Runs>, dir: String, id: String) -> Result<String, String> {
    state_digest::refuse_if_busy(&runs, &dir)?;
    let (aws, backend) = state_digest::setup(&app, &dir, ONLY_S3).await?;
    let now = check(&app, &aws, &backend).await?;
    let (mine, others): (Vec<_>, Vec<_>) = now.locks.into_iter().partition(|l| !id.is_empty() && l.id == id);
    if mine.is_empty() {
        return Err(if others.is_empty() {
            "The state isn't locked any more.".into()
        } else {
            "The lock changed since the check. Check again.".into()
        });
    }
    let mut removed = Vec::new();
    for lock in &mine {
        let failed = |e: String| {
            let done = if removed.is_empty() { String::new() } else { format!(" (removed it from {} already)", removed.join(", ")) };
            format!("Couldn't remove the lock from {}{done}: {e}", lock.place)
        };
        if let Some(table) = &lock.table {
            let key = state_digest::item_key(&format!("{}/{}", backend.bucket, backend.key));
            let info = serde_json::json!({ ":info": { "S": lock.guard } }).to_string();
            let args = [
                "dynamodb", "delete-item", "--table-name", table, "--key", &key,
                "--condition-expression", "Info = :info", "--expression-attribute-values", &info,
            ];
            aws.call(&args).await.map_err(failed)?;
        } else {
            let key = lock_object(&backend);
            let args = ["s3api", "delete-object", "--bucket", &backend.bucket, "--key", &key, "--if-match", &lock.guard];
            aws.call(&args).await.map_err(failed)?;
        }
        removed.push(lock.place.clone());
    }
    let mut done = format!("Removed lock {id} from {}.", removed.join(" and "));
    if !others.is_empty() {
        done.push_str(&format!("\n\nAnother lock is still held, in {}.", others.iter().map(|l| l.place.as_str()).collect::<Vec<_>>().join(" and ")));
    }
    Ok(done)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::cloud::CloudSettings;
    use crate::shell_env::testing::{fake_shell, ipc, script, temp_dir, webview};
    use crate::shell_env::{EnvMap, ShellEnv};
    use serde_json::json;
    use std::path::{Path, PathBuf};
    use tauri::Manager;
    use tauri::async_runtime::block_on;
    use tauri::test::MockRuntime;
    use tauri::utils::config::AppDirectoriesOverride;

    /// Stands in for S3 and DynamoDB, from files in its folder: `tflock` is
    /// the lock object (its ETag in `etag`), `item` get-item's answer for the
    /// lock in the table (see [`Fx::put_item`]), and `fail-get`, `fail-ddb`, `fail-s3-delete`, `fail-ddb-delete`
    /// and `ddb-answer` change what calls do. Every call is logged to `aws.log`.
    fn fake_aws(base: &Path) -> PathBuf {
        let b = base.display();
        script(
            &base.join("aws"),
            &format!(
                r#"echo "$*" >> "{b}/aws.log"
case "$1 $2" in
"s3api get-object")
  if [ -f "{b}/fail-get" ]; then echo "An error occurred (AccessDenied) when calling the GetObject operation" >&2; exit 254; fi
  if [ ! -f "{b}/tflock" ]; then echo "An error occurred (NoSuchKey) when calling the GetObject operation" >&2; exit 254; fi
  [ -f "{b}/no-download" ] || cp "{b}/tflock" "$7"
  if [ -f "{b}/s3-answer" ]; then cat "{b}/s3-answer"; exit 0; fi
  printf '{{"ETag": "%s"}}' "$(cat "{b}/etag" 2>/dev/null)";;
"dynamodb get-item")
  if [ -f "{b}/fail-ddb" ]; then echo "An error occurred (ResourceNotFoundException)" >&2; exit 254; fi
  if [ -f "{b}/ddb-answer" ]; then cat "{b}/ddb-answer"; exit 0; fi
  if [ -f "{b}/item" ]; then cat "{b}/item"; fi;;
"s3api delete-object")
  if [ -f "{b}/fail-s3-delete" ]; then echo "An error occurred (PreconditionFailed)" >&2; exit 254; fi
  rm -f "{b}/tflock";;
"dynamodb delete-item")
  if [ -f "{b}/fail-ddb-delete" ]; then echo "An error occurred (ConditionalCheckFailedException)" >&2; exit 254; fi
  rm -f "{b}/item";;
esac"#
            ),
        )
    }

    const BACKEND: &str = r#"terraform {
  backend "s3" {
    bucket         = "states"
    key            = "rds/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "locks"
    use_lockfile   = true
  }
}
"#;
    const KEY: &str = r#"{"LockID":{"S":"states/rds/terraform.tfstate"}}"#;

    fn info(id: &str) -> String {
        json!({
            "ID": id, "Operation": "OperationTypePlan", "Info": "", "Who": "me@host",
            "Version": "1.13.11", "Created": "2026-12-16T13:58:05.247386Z", "Path": "states/rds/terraform.tfstate",
        })
        .to_string()
    }

    fn held(place: &str, id: &str, guard: &str) -> HeldLock {
        HeldLock {
            place: place.into(),
            id: id.into(),
            operation: "OperationTypePlan".into(),
            who: "me@host".into(),
            version: "1.13.11".into(),
            created: "2026-12-16T13:58:05.247386Z".into(),
            info: String::new(),
            table: place.starts_with("dynamodb://").then(|| "locks".into()),
            guard: guard.into(),
        }
    }

    const IN_S3: &str = "s3://states/rds/terraform.tfstate.tflock";
    const IN_DDB: &str = "dynamodb://locks/states/rds/terraform.tfstate";

    struct Fx {
        app: tauri::App<MockRuntime>,
        base: PathBuf,
        dir: PathBuf,
    }

    impl Fx {
        fn new(name: &str, tf: &str) -> Fx {
            let base = temp_dir(&format!("lock-{name}"));
            let aws = fake_aws(&base);
            let vars = [format!("GESTALT_AWS_BIN={}", aws.display()), "PATH=/bin:/usr/bin".into()];
            let vars: Vec<&str> = vars.iter().map(String::as_str).collect();
            let shell = ShellEnv::with_shell(fake_shell(&base, &vars));
            let dir = base.join("rds");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("main.tf"), tf).unwrap();
            let mut context = tauri::test::mock_context(tauri::test::noop_assets());
            context.config_mut().app.app_directories_override = Some(AppDirectoriesOverride::Root(base.join("appdata")));
            let app = tauri::test::mock_builder()
                .manage(Runs::default())
                .manage(shell)
                .manage(CloudSettings::load(base.join("cloud.json")))
                .build(context)
                .unwrap();
            Fx { app, base, dir }
        }

        fn put(&self, name: &str, content: &str) {
            std::fs::write(self.base.join(name), content).unwrap();
        }

        /// Lock the table with `raw` as the info.
        fn put_item(&self, raw: &str) {
            self.put("item", &json!({ "Item": { "LockID": { "S": "states/rds/terraform.tfstate" }, "Info": { "S": raw } } }).to_string());
        }

        fn has(&self, name: &str) -> bool {
            self.base.join(name).exists()
        }

        fn check(&self) -> Result<LockCheck, String> {
            block_on(state_lock_check(self.app.handle().clone(), self.dir.to_string_lossy().into()))
        }

        fn remove(&self, id: &str) -> Result<String, String> {
            let dir = self.dir.to_string_lossy().into_owned();
            block_on(state_lock_remove(self.app.handle().clone(), self.app.state(), dir, id.into()))
        }

        fn calls(&self) -> Vec<String> {
            let log = self.base.join("aws.log");
            let text = std::fs::read_to_string(&log).unwrap_or_default();
            let _ = std::fs::remove_file(&log);
            text.lines().map(|l| l.replace(" --region us-east-1 --output json --no-cli-pager", "")).collect()
        }
    }

    #[test]
    fn finds_and_removes_a_lock_in_both_places() {
        let fx = Fx::new("both", BACKEND);
        let raw = info("e550");
        fx.put("tflock", &raw);
        fx.put("etag", "\\\"abc\\\"");
        fx.put_item(&raw);
        let found = fx.check().unwrap();
        assert_eq!(
            found,
            LockCheck {
                bucket: "states".into(),
                key: "rds/terraform.tfstate".into(),
                table: Some("locks".into()),
                lockfile: true,
                locks: vec![held(IN_S3, "e550", "\"abc\""), held(IN_DDB, "e550", &raw)],
            }
        );
        // The UI doesn't get the guards.
        let json = serde_json::to_value(&found).unwrap();
        assert_eq!(json["locks"][0].as_object().unwrap().keys().collect::<Vec<_>>(), ["created", "id", "info", "operation", "place", "version", "who"]);
        let calls = fx.calls();
        assert!(calls[0].starts_with("s3api get-object --bucket states --key rds/terraform.tfstate.tflock "), "{calls:?}");
        assert_eq!(calls[1], format!("dynamodb get-item --table-name locks --key {KEY} --consistent-read"));
        // The download doesn't stay behind.
        let scratch = fx.app.path().app_cache_dir().unwrap().join("state-digest");
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        assert_eq!(fx.remove("e550"), Ok(format!("Removed lock e550 from {IN_S3} and {IN_DDB}.")));
        let calls = fx.calls();
        assert_eq!(calls[2], "s3api delete-object --bucket states --key rds/terraform.tfstate.tflock --if-match \"abc\"");
        let guard = json!({ ":info": { "S": raw } }).to_string();
        assert_eq!(
            calls[3],
            format!("dynamodb delete-item --table-name locks --key {KEY} --condition-expression Info = :info --expression-attribute-values {guard}")
        );
        assert!(!fx.has("tflock") && !fx.has("item"));
        assert_eq!(fx.check().unwrap().locks, []);
    }

    #[test]
    fn a_table_alone_and_no_locking() {
        let fx = Fx::new("table", &BACKEND.replace("    use_lockfile   = true\n", ""));
        assert_eq!(fx.check().unwrap().locks, []);
        assert_eq!(fx.calls().len(), 1, "only the table");
        fx.put_item(&info("e550"));
        let found = fx.check().unwrap();
        assert!(!found.lockfile);
        assert_eq!(found.locks, [held(IN_DDB, "e550", &info("e550"))]);

        let fx = Fx::new("none", &BACKEND.replace("    use_lockfile   = true\n", "").replace("    dynamodb_table = \"locks\"\n", ""));
        let found = fx.check().unwrap();
        assert_eq!((found.table, found.lockfile, found.locks), (None, false, vec![]));
        assert!(fx.calls().is_empty());
    }

    #[test]
    fn refuses_when_the_lock_changed_or_tofu_is_running() {
        let fx = Fx::new("changed", BACKEND);
        assert_eq!(fx.remove("e550"), Err("The state isn't locked any more.".into()));
        fx.put_item(&info("f00d"));
        assert_eq!(fx.remove("e550"), Err("The lock changed since the check. Check again.".into()));
        // Unreadable info has no ID, and an empty ID matches nothing.
        fx.put_item("garbage");
        let locks = fx.check().unwrap().locks;
        assert_eq!((locks[0].place.as_str(), locks[0].id.as_str(), locks[0].guard.as_str()), (IN_DDB, "", "garbage"));
        assert_eq!(fx.remove(""), Err("The lock changed since the check. Check again.".into()));

        fx.app.state::<Runs>().mark_busy(&fx.dir);
        let msg = format!("A tofu command is running in {}. Wait for it to finish, or cancel it.", fx.dir.display());
        assert_eq!(fx.remove("e550"), Err(msg));
        assert!(fx.calls().iter().all(|c| c.contains(" get-")), "only reads");
    }

    #[test]
    fn leaves_other_locks_and_reports_failed_removals() {
        let fx = Fx::new("others", BACKEND);
        fx.put("tflock", &info("e550"));
        fx.put_item(&info("f00d"));
        assert_eq!(fx.remove("e550"), Ok(format!("Removed lock e550 from {IN_S3}.\n\nAnother lock is still held, in {IN_DDB}.")));
        assert!(fx.has("item"));

        fx.put("tflock", &info("f00d"));
        fx.put("fail-ddb-delete", "");
        let err = fx.remove("f00d").unwrap_err();
        assert_eq!(err, format!("Couldn't remove the lock from {IN_DDB} (removed it from {IN_S3} already): An error occurred (ConditionalCheckFailedException)"));

        fx.put("tflock", &info("f00d"));
        fx.put("fail-s3-delete", "");
        assert_eq!(fx.remove("f00d").unwrap_err(), format!("Couldn't remove the lock from {IN_S3}: An error occurred (PreconditionFailed)"));
    }

    #[test]
    fn reports_failed_reads() {
        let fx = Fx::new("reads", BACKEND);
        fx.put("fail-get", "");
        assert_eq!(
            fx.check().unwrap_err(),
            "Couldn't read s3://states/rds/terraform.tfstate.tflock: An error occurred (AccessDenied) when calling the GetObject operation"
        );
        std::fs::remove_file(fx.base.join("fail-get")).unwrap();
        fx.put("tflock", &info("e550"));
        fx.put("no-download", "");
        assert!(fx.check().unwrap_err().starts_with("Couldn't read the downloaded lock: "));
        std::fs::remove_file(fx.base.join("no-download")).unwrap();
        fx.put("s3-answer", "not json");
        assert!(fx.check().unwrap_err().starts_with("Unexpected answer from aws: "));
        std::fs::remove_file(fx.base.join("s3-answer")).unwrap();
        std::fs::remove_file(fx.base.join("tflock")).unwrap();
        fx.put("fail-ddb", "");
        assert_eq!(fx.check().unwrap_err(), "Couldn't read the lock from locks: An error occurred (ResourceNotFoundException)");
        // Removing checks again first.
        assert_eq!(fx.remove("e550").unwrap_err(), "Couldn't read the lock from locks: An error occurred (ResourceNotFoundException)");
        std::fs::remove_file(fx.base.join("fail-ddb")).unwrap();
        fx.put("ddb-answer", "not json");
        assert!(fx.check().unwrap_err().starts_with("Unexpected answer from aws: "));
        for empty in ["{}", "\n"] {
            fx.put("ddb-answer", empty);
            assert_eq!(fx.check().unwrap().locks, []);
        }
    }

    #[test]
    fn needs_a_scratch_folder() {
        let fx = Fx::new("scratch", BACKEND);
        let cache = fx.app.path().app_cache_dir().unwrap();
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("state-digest"), "").unwrap();
        assert!(fx.check().is_err());
    }

    #[test]
    fn other_backends_are_refused() {
        let fx = Fx::new("gcs", "terraform {\n  backend \"gcs\" {\n    bucket = \"b\"\n  }\n}\n");
        assert_eq!(fx.check().unwrap_err(), format!("{} uses the \"gcs\" backend. {ONLY_S3}", fx.dir.display()));
    }

    #[test]
    fn commands_report_bad_invocations() {
        let app = tauri::test::mock_builder()
            .manage(Runs::default())
            .manage(ShellEnv::preloaded(EnvMap::new()))
            .manage(CloudSettings::load(temp_dir("lock-ipc").join("cloud.json")))
            .invoke_handler(tauri::generate_handler![state_lock_check, state_lock_remove])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let view = webview(&app);
        assert!(ipc(&view, "state_lock_check", json!({})).unwrap_err().as_str().unwrap().contains("missing required key dir"));
        assert!(ipc(&view, "state_lock_remove", json!({"dir": "/x"})).unwrap_err().as_str().unwrap().contains("missing required key id"));
        let missing = json!("/nonexistent is not a directory");
        assert_eq!(ipc(&view, "state_lock_check", json!({"dir": "/nonexistent"})), Err(missing.clone()));
        assert_eq!(ipc(&view, "state_lock_remove", json!({"dir": "/nonexistent", "id": "e550"})), Err(missing));
    }
}
