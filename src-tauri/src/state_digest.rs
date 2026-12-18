//! Fix State Digest…: repair the S3 backend's digest after `tofu init` fails
//! with "state data in S3 does not have the expected content".
//!
//! With a `dynamodb_table`, the S3 backend keeps the MD5 of the state object
//! in that table, in the item whose `LockID` is `<bucket>/<key>-md5`, and
//! refuses state whose MD5 differs. The two fall out of step when the state
//! is written or deleted without tofu, or a write is cut short. When there's
//! no state object at all, the error's "following value" is empty.
//!
//! The check reads both; the fix sets the digest to the object's MD5, or
//! removes it when there is no state object (an empty object counts as none,
//! as it does for tofu). The fix checks again first and writes only if
//! nothing changed since the check the user confirmed, and DynamoDB writes
//! only if the digest is still the one it read.
//!
//! AWS is reached through the `aws` CLI with the folder's environment
//! (cloud settings included), so it uses the profiles and SSO sessions tofu
//! does. A backend `profile` or `region` is passed on, as tofu would use it.

use crate::order;
use crate::shell_env::EnvMap;
use crate::tofu::{self, Runs};
use md5::{Digest, Md5};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::process::Command;

/// Where a module's state, its digest and its locks live.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Backend {
    pub bucket: String,
    /// The state object's key, workspace prefix included.
    pub key: String,
    pub table: Option<String>,
    /// `use_lockfile`: tofu also locks with an S3 object, `<key>.tflock`.
    pub lockfile: bool,
    pub region: Option<String>,
    pub profile: Option<String>,
}

/// Backend settings saved by the last `tofu init`, in `.terraform/terraform.tfstate`.
fn initialised(dir: &Path) -> Option<(String, BTreeMap<String, String>)> {
    let text = std::fs::read_to_string(dir.join(".terraform").join("terraform.tfstate")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let backend = json.get("backend")?;
    let kind = backend.get("type")?.as_str()?.to_string();
    let settings = backend
        .get("config")
        .and_then(|c| c.as_object())
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| match v {
            serde_json::Value::String(s) => Some((k.clone(), s.clone())),
            serde_json::Value::Bool(b) => Some((k.clone(), b.to_string())),
            _ => None,
        })
        .collect();
    Some((kind, settings))
}

/// The selected workspace: `TF_WORKSPACE`, else the one `tofu workspace
/// select` saved, else `default`.
fn workspace(dir: &Path, env: &EnvMap) -> String {
    tofu::env_var(env, "TF_WORKSPACE")
        .map(|w| w.to_string_lossy().into_owned())
        .or_else(|| std::fs::read_to_string(dir.join(".terraform").join("environment")).ok())
        .map(|w| w.trim().to_string())
        .filter(|w| !w.is_empty())
        .unwrap_or_else(|| "default".into())
}

/// Why only an s3 backend will do, said when the module uses another.
pub(crate) const DIGEST: &str = "Only the s3 backend keeps a state digest.";

/// The module's S3 backend: its configuration, filled in with what the last
/// init saved (the configuration wins: it's what the next init uses).
fn resolve(dir: &Path, env: &EnvMap, only_s3: &str) -> Result<Backend, String> {
    let (kind, mut settings) = match (order::backend(dir), initialised(dir)) {
        (Some((kind, own)), Some((saved_kind, saved))) if kind == saved_kind => {
            let mut all = saved;
            all.extend(own);
            (kind, all)
        }
        (Some(found), _) | (None, Some(found)) => found,
        (None, None) => return Err(format!("No backend found in {}.", dir.display())),
    };
    if kind != "s3" {
        return Err(format!("{} uses the \"{kind}\" backend. {}", dir.display(), only_s3));
    }
    let mut take = |k: &str| settings.remove(k).filter(|v| !v.is_empty());
    let missing = |k: &str| format!("The s3 backend in {} has no {k} that Gestalt can work out.", dir.display());
    let bucket = take("bucket").ok_or_else(|| missing("bucket"))?;
    let mut key = take("key").ok_or_else(|| missing("key"))?;
    let ws = workspace(dir, env);
    if ws != "default" {
        key = format!("{}/{ws}/{key}", take("workspace_key_prefix").unwrap_or_else(|| "env:".into()));
    }
    let lockfile = take("use_lockfile").is_some_and(|v| v == "true");
    Ok(Backend { bucket, key, table: take("dynamodb_table"), lockfile, region: take("region"), profile: take("profile") })
}

/// The `aws` CLI, run with the folder's environment.
pub(crate) struct Aws {
    bin: PathBuf,
    env: EnvMap,
    /// `--region` / `--profile` from the backend.
    common: Vec<String>,
}

impl Aws {
    /// Run `aws` with `args`: its stdout, or its error message.
    pub async fn call(&self, args: &[&str]) -> Result<String, String> {
        let out = Command::new(&self.bin)
            .args(args)
            .args(&self.common)
            .args(["--output", "json", "--no-cli-pager"])
            .env_clear()
            .envs(&self.env)
            .env("AWS_PAGER", "")
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("Failed to start aws: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }
}

/// The digest item's key, as DynamoDB JSON.
pub(crate) fn item_key(lock_id: &str) -> String {
    serde_json::json!({ "LockID": { "S": lock_id } }).to_string()
}

/// The state object's size and MD5, or `None` if there is none. It is
/// downloaded to `scratch` (outside the repo: state can hold secrets),
/// which is removed afterwards.
async fn state_object(aws: &Aws, b: &Backend, scratch: &Path) -> Result<Option<(u64, String)>, String> {
    let file = scratch.to_string_lossy();
    let got = aws.call(&["s3api", "get-object", "--bucket", &b.bucket, "--key", &b.key, &file]).await;
    let bytes = std::fs::read(scratch);
    let _ = std::fs::remove_file(scratch);
    match got {
        Ok(_) => {
            let bytes = bytes.map_err(|e| format!("Couldn't read the downloaded state: {e}"))?;
            let md5: String = Md5::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
            Ok(Some((bytes.len() as u64, md5)))
        }
        // A missing bucket is an error, not a missing state.
        Err(e) if e.contains("NoSuchKey") => Ok(None),
        Err(e) => Err(format!("Couldn't read s3://{}/{}: {e}", b.bucket, b.key)),
    }
}

/// The digest stored for the state, if any.
async fn stored_digest(aws: &Aws, table: &str, lock_id: &str) -> Result<Option<String>, String> {
    let key = item_key(lock_id);
    let args = ["dynamodb", "get-item", "--table-name", table, "--key", &key, "--consistent-read"];
    let out = aws.call(&args).await.map_err(|e| format!("Couldn't read the digest from {table}: {e}"))?;
    if out.trim().is_empty() {
        return Ok(None);
    }
    let json: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("Unexpected answer from aws: {e}"))?;
    Ok(json.pointer("/Item/Digest/S").and_then(|d| d.as_str()).map(String::from))
}

/// What the check found, for the UI to show and confirm.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigestCheck {
    pub bucket: String,
    pub key: String,
    /// The DynamoDB table; `None` means the backend keeps no digest.
    pub table: Option<String>,
    /// The digest item's `LockID`.
    pub lock_id: String,
    /// The digest in the table, if one is stored.
    pub stored: Option<String>,
    /// The state object's MD5; `None` if it is missing or empty.
    pub actual: Option<String>,
    /// The state object's size; `None` if it is missing.
    pub size: Option<u64>,
}

impl DigestCheck {
    /// Whether tofu refuses the state: a digest is stored and differs.
    fn mismatched(&self) -> bool {
        self.stored.is_some() && self.stored != self.actual
    }
}

/// The `aws` CLI and backend for `dir`.
pub(crate) async fn setup<R: Runtime>(app: &AppHandle<R>, dir: &str, only_s3: &str) -> Result<(Aws, Backend), String> {
    let dir = tofu::require_dir(dir)?;
    let env = tofu::effective_env(app, &dir).await?.vars;
    let backend = resolve(&dir, &env, only_s3)?;
    let bin = tofu::find_bin(&env, "aws", "GESTALT_AWS_BIN")?;
    let mut common = Vec::new();
    if let Some(r) = &backend.region {
        common.extend(["--region".to_string(), r.clone()]);
    }
    if let Some(p) = &backend.profile {
        common.extend(["--profile".to_string(), p.clone()]);
    }
    Ok((Aws { bin, env, common }, backend))
}

/// Scratch files for downloaded state, in the app cache.
pub(crate) fn scratch_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("state-digest");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}-{}.tfstate", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))))
}

async fn check<R: Runtime>(app: &AppHandle<R>, aws: &Aws, b: &Backend) -> Result<DigestCheck, String> {
    let lock_id = format!("{}/{}-md5", b.bucket, b.key);
    let mut found =
        DigestCheck { bucket: b.bucket.clone(), key: b.key.clone(), table: b.table.clone(), lock_id, stored: None, actual: None, size: None };
    let Some(table) = &b.table else { return Ok(found) };
    let object = state_object(aws, b, &scratch_file(app)?).await?;
    found.stored = stored_digest(aws, table, &found.lock_id).await?;
    found.size = object.as_ref().map(|(size, _)| *size);
    found.actual = object.filter(|(size, _)| *size > 0).map(|(_, md5)| md5);
    Ok(found)
}

pub(crate) fn refuse_if_busy(runs: &Runs, dir: &str) -> Result<(), String> {
    if runs.active_dirs().iter().any(|d| d == Path::new(dir)) {
        return Err(format!("A tofu command is running in {dir}. Wait for it to finish, or cancel it."));
    }
    Ok(())
}

/// Compare the state of the module in `dir` with its stored digest.
#[tauri::command]
pub async fn state_digest_check<R: Runtime>(app: AppHandle<R>, dir: String) -> Result<DigestCheck, String> {
    let (aws, backend) = setup(&app, &dir, DIGEST).await?;
    check(&app, &aws, &backend).await
}

/// Set the digest to the state's MD5, or remove it if there's no state, as
/// the check that found `stored` and `actual` showed. Refused if a tofu
/// command runs in the folder, or either changed since. Says what it did.
#[tauri::command]
pub async fn state_digest_fix<R: Runtime>(
    app: AppHandle<R>,
    runs: State<'_, Runs>,
    dir: String,
    stored: Option<String>,
    actual: Option<String>,
) -> Result<String, String> {
    refuse_if_busy(&runs, &dir)?;
    let (aws, backend) = setup(&app, &dir, DIGEST).await?;
    let now = check(&app, &aws, &backend).await?;
    if now.stored != stored || now.actual != actual {
        return Err("The state or its digest changed since the check. Check again.".into());
    }
    let (Some(table), Some(old)) = (&now.table, &now.stored) else {
        return Ok("No digest is stored for this state, so there is nothing to fix.".into());
    };
    if !now.mismatched() {
        return Ok("The digest already matches the state.".into());
    }
    // Write only if the digest is still the one just read.
    let old = serde_json::json!({ ":old": { "S": old } }).to_string();
    let guard = ["--condition-expression", "Digest = :old", "--expression-attribute-values", &old];
    let failed = |e: String| format!("Couldn't update the digest in {table}: {e}");
    match &now.actual {
        Some(md5) => {
            let item = serde_json::json!({ "LockID": { "S": now.lock_id }, "Digest": { "S": md5 } }).to_string();
            let args = [&["dynamodb", "put-item", "--table-name", table, "--item", &item][..], &guard[..]].concat();
            aws.call(&args).await.map_err(failed)?;
            Ok(format!("Set the digest to {md5}, the MD5 of s3://{}/{}.", now.bucket, now.key))
        }
        None => {
            let key = item_key(&now.lock_id);
            let args = [&["dynamodb", "delete-item", "--table-name", table, "--key", &key][..], &guard[..]].concat();
            aws.call(&args).await.map_err(failed)?;
            Ok(format!("Removed the digest: there is no state at s3://{}/{}.", now.bucket, now.key))
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::cloud::{CloudSettings, Scope};
    use crate::shell_env::ShellEnv;
    use crate::shell_env::testing::{fake_shell, ipc, script, temp_dir, webview};
    use serde_json::json;
    use tauri::async_runtime::block_on;
    use tauri::test::MockRuntime;
    use tauri::utils::config::AppDirectoriesOverride;

    /// Stands in for S3 and DynamoDB, from files in its folder: `state` is
    /// the state object, `digest` the stored digest, `ddb-answer` a raw
    /// get-item answer, and `fail-get`, `fail-ddb`, `fail-write` and
    /// `no-download` make calls fail. Every call is logged to `aws.log`.
    fn fake_aws(base: &Path) -> PathBuf {
        let b = base.display();
        script(
            &base.join("aws"),
            &format!(
                r#"echo "profile=${{AWS_PROFILE:-}} pager=$AWS_PAGER $*" >> "{b}/aws.log"
case "$1 $2" in
"s3api get-object")
  if [ -f "{b}/fail-get" ]; then echo "An error occurred (AccessDenied) when calling the GetObject operation" >&2; exit 254; fi
  if [ ! -f "{b}/state" ]; then echo "An error occurred (NoSuchKey) when calling the GetObject operation: The specified key does not exist." >&2; exit 254; fi
  [ -f "{b}/no-download" ] || cp "{b}/state" "$7"
  echo '{{"ContentLength": 1}}';;
"dynamodb get-item")
  if [ -f "{b}/fail-ddb" ]; then echo "An error occurred (ResourceNotFoundException)" >&2; exit 254; fi
  if [ -f "{b}/ddb-answer" ]; then cat "{b}/ddb-answer"; exit 0; fi
  if [ -f "{b}/digest" ]; then printf '{{"Item":{{"Digest":{{"S":"%s"}}}}}}' "$(cat "{b}/digest")"; fi;;
*)
  if [ -f "{b}/fail-write" ]; then echo "An error occurred (ConditionalCheckFailedException)" >&2; exit 254; fi;;
esac"#
            ),
        )
    }

    const BACKEND: &str = r#"terraform {
  backend "s3" {
    bucket         = "states"
    key            = "app/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "locks"
  }
}
"#;
    const LOCK_ID: &str = "states/app/terraform.tfstate-md5";

    struct Fx {
        app: tauri::App<MockRuntime>,
        base: PathBuf,
        dir: PathBuf,
    }

    impl Fx {
        fn new(name: &str, vars: &[&str]) -> Fx {
            let base = temp_dir(&format!("digest-{name}"));
            let aws = fake_aws(&base);
            let mut all = vec![format!("GESTALT_AWS_BIN={}", aws.display()), "PATH=/bin:/usr/bin".into()];
            all.extend(vars.iter().map(|v| v.to_string()));
            let all: Vec<&str> = all.iter().map(String::as_str).collect();
            let shell = ShellEnv::with_shell(fake_shell(&base, &all));
            Fx::with(base, shell, None)
        }

        fn with(base: PathBuf, shell: ShellEnv, app_dir: Option<PathBuf>) -> Fx {
            let dir = base.join("app");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("main.tf"), BACKEND).unwrap();
            let mut context = tauri::test::mock_context(tauri::test::noop_assets());
            let app_dir = app_dir.unwrap_or_else(|| base.join("appdata"));
            context.config_mut().app.app_directories_override = Some(AppDirectoriesOverride::Root(app_dir));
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

        fn drop_file(&self, name: &str) {
            std::fs::remove_file(self.base.join(name)).unwrap();
        }

        fn check(&self) -> Result<DigestCheck, String> {
            block_on(state_digest_check(self.app.handle().clone(), self.dir.to_string_lossy().into()))
        }

        fn fix(&self, stored: Option<&str>, actual: Option<&str>) -> Result<String, String> {
            let dir = self.dir.to_string_lossy().into_owned();
            block_on(state_digest_fix(self.app.handle().clone(), self.app.state(), dir, stored.map(Into::into), actual.map(Into::into)))
        }

        /// The calls made since the last look, without the always-there options.
        fn calls(&self) -> Vec<String> {
            let log = self.base.join("aws.log");
            let text = std::fs::read_to_string(&log).unwrap_or_default();
            let _ = std::fs::remove_file(&log);
            text.lines().map(|l| l.replace(" --output json --no-cli-pager", "")).collect()
        }
    }

    fn md5_of(s: &str) -> String {
        Md5::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
    }

    fn found(stored: Option<&str>, actual: Option<&str>, size: Option<u64>) -> DigestCheck {
        DigestCheck {
            bucket: "states".into(),
            key: "app/terraform.tfstate".into(),
            table: Some("locks".into()),
            lock_id: LOCK_ID.into(),
            stored: stored.map(Into::into),
            actual: actual.map(Into::into),
            size,
        }
    }

    #[test]
    fn md5_is_lowercase_hex() {
        assert_eq!(md5_of(""), "d41d8cd98f00b204e9800998ecf8427e");
    }

    #[test]
    fn finds_a_mismatched_digest_and_sets_it_to_the_states_md5() {
        let fx = Fx::new("set", &[]);
        let state = "{\"version\":4}";
        let md5 = md5_of(state);
        fx.put("state", state);
        fx.put("digest", "0123");
        assert_eq!(fx.check(), Ok(found(Some("0123"), Some(&md5), Some(13))));
        let key = r#"{"LockID":{"S":"states/app/terraform.tfstate-md5"}}"#;
        let calls = fx.calls();
        assert_eq!(calls.len(), 2);
        assert!(calls[0].starts_with("profile= pager= s3api get-object --bucket states --key app/terraform.tfstate "), "{calls:?}");
        assert!(calls[0].ends_with(".tfstate --region us-east-1"), "{calls:?}");
        assert_eq!(calls[1], format!("profile= pager= dynamodb get-item --table-name locks --key {key} --consistent-read --region us-east-1"));
        // The download doesn't stay behind.
        let scratch = fx.app.path().app_cache_dir().unwrap().join("state-digest");
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(), 0);

        let done = fx.fix(Some("0123"), Some(&md5)).unwrap();
        assert_eq!(done, format!("Set the digest to {md5}, the MD5 of s3://states/app/terraform.tfstate."));
        let item = format!(r#"{{"Digest":{{"S":"{md5}"}},"LockID":{{"S":"{LOCK_ID}"}}}}"#);
        let guard = r#"--condition-expression Digest = :old --expression-attribute-values {":old":{"S":"0123"}}"#;
        assert_eq!(
            fx.calls()[2],
            format!("profile= pager= dynamodb put-item --table-name locks --item {item} {guard} --region us-east-1")
        );
    }

    #[test]
    fn removes_the_digest_when_there_is_no_state() {
        let fx = Fx::new("remove", &[]);
        fx.put("digest", "0123");
        assert_eq!(fx.check(), Ok(found(Some("0123"), None, None)));
        // An empty object is no state too.
        fx.put("state", "");
        assert_eq!(fx.check(), Ok(found(Some("0123"), None, Some(0))));
        fx.calls();

        let done = fx.fix(Some("0123"), None).unwrap();
        assert_eq!(done, "Removed the digest: there is no state at s3://states/app/terraform.tfstate.");
        let key = r#"{"LockID":{"S":"states/app/terraform.tfstate-md5"}}"#;
        let guard = r#"--condition-expression Digest = :old --expression-attribute-values {":old":{"S":"0123"}}"#;
        assert_eq!(fx.calls()[2], format!("profile= pager= dynamodb delete-item --table-name locks --key {key} {guard} --region us-east-1"));
    }

    #[test]
    fn writes_nothing_when_nothing_is_wrong() {
        let fx = Fx::new("nothing", &[]);
        let md5 = md5_of("s");
        fx.put("state", "s");
        // No digest stored: tofu checks nothing.
        assert_eq!(fx.fix(None, Some(&md5)), Ok("No digest is stored for this state, so there is nothing to fix.".into()));
        fx.put("digest", &md5);
        assert_eq!(fx.fix(Some(&md5), Some(&md5)), Ok("The digest already matches the state.".into()));
        assert!(fx.calls().iter().all(|c| c.contains(" get-")), "only reads");
    }

    #[test]
    fn refuses_when_things_changed_since_the_check_or_tofu_is_running() {
        let fx = Fx::new("changed", &[]);
        fx.put("state", "s");
        fx.put("digest", "0123");
        assert_eq!(fx.fix(Some("0123"), None), Err("The state or its digest changed since the check. Check again.".into()));
        assert_eq!(fx.fix(Some("4567"), Some(&md5_of("s"))), Err("The state or its digest changed since the check. Check again.".into()));

        fx.app.state::<Runs>().mark_busy(&fx.dir);
        let msg = format!("A tofu command is running in {}. Wait for it to finish, or cancel it.", fx.dir.display());
        assert_eq!(fx.fix(Some("0123"), Some(&md5_of("s"))), Err(msg));
        assert!(fx.calls().iter().all(|c| c.contains(" get-")), "only reads");
    }

    #[test]
    fn reports_failed_writes() {
        let fx = Fx::new("write-fails", &[]);
        fx.put("digest", "0123");
        fx.put("fail-write", "");
        let err = fx.fix(Some("0123"), None).unwrap_err();
        assert_eq!(err, "Couldn't update the digest in locks: An error occurred (ConditionalCheckFailedException)");
    }

    #[test]
    fn reports_failed_reads() {
        let fx = Fx::new("read-fails", &[]);
        fx.put("state", "s");
        fx.put("fail-get", "");
        let err = fx.check().unwrap_err();
        assert_eq!(err, "Couldn't read s3://states/app/terraform.tfstate: An error occurred (AccessDenied) when calling the GetObject operation");
        fx.drop_file("fail-get");

        fx.put("no-download", "");
        assert!(fx.check().unwrap_err().starts_with("Couldn't read the downloaded state: "));
        fx.drop_file("no-download");

        fx.put("fail-ddb", "");
        assert_eq!(fx.check().unwrap_err(), "Couldn't read the digest from locks: An error occurred (ResourceNotFoundException)");
        fx.drop_file("fail-ddb");

        fx.put("ddb-answer", "not json");
        assert!(fx.check().unwrap_err().starts_with("Unexpected answer from aws: "));
        fx.put("ddb-answer", "{}");
        assert_eq!(fx.check().unwrap().stored, None);
        fx.put("ddb-answer", "\n");
        assert_eq!(fx.check().unwrap().stored, None);
    }

    #[test]
    fn a_backend_without_a_table_keeps_no_digest() {
        let fx = Fx::new("no-table", &[]);
        std::fs::write(fx.dir.join("main.tf"), BACKEND.replace("dynamodb_table = \"locks\"", "use_lockfile = true")).unwrap();
        let mut expected = found(None, None, None);
        expected.table = None;
        assert_eq!(fx.check(), Ok(expected));
        assert_eq!(fx.fix(None, None), Ok("No digest is stored for this state, so there is nothing to fix.".into()));
        assert!(fx.calls().is_empty());
    }

    #[test]
    fn uses_the_folders_cloud_settings_and_the_backends_profile() {
        let fx = Fx::new("profile", &[]);
        let values = [("aws.profile".to_string(), "uat-admin".to_string())].into_iter().collect();
        fx.app.state::<CloudSettings>().set(&fx.dir, Scope::Shared, values).unwrap();
        fx.check().unwrap();
        assert!(fx.calls()[0].starts_with("profile=uat-admin "));

        std::fs::write(fx.dir.join("main.tf"), BACKEND.replace("region         = \"us-east-1\"", "profile = \"state\"")).unwrap();
        fx.check().unwrap();
        assert!(fx.calls()[0].ends_with(".tfstate --profile state"));
    }

    #[test]
    fn setup_failures() {
        let fx = Fx::new("setup", &[]);
        let missing = fx.base.join("missing").to_string_lossy().into_owned();
        let err = block_on(state_digest_check(fx.app.handle().clone(), missing.clone())).unwrap_err();
        assert_eq!(err, format!("{missing} is not a directory"));

        std::fs::write(fx.dir.join(".gestalt.env"), "").unwrap();
        assert!(fx.check().unwrap_err().contains(".gestalt.env is no longer read"));
        std::fs::remove_file(fx.dir.join(".gestalt.env")).unwrap();

        std::fs::remove_file(fx.dir.join("main.tf")).unwrap();
        assert_eq!(fx.check(), Err(format!("No backend found in {}.", fx.dir.display())));

        let fx = Fx::new("no-aws", &["GESTALT_AWS_BIN=/nonexistent/aws"]);
        let err = fx.check().unwrap_err();
        assert!(err.contains("Failed to start aws: "), "{err}");

        let empty = temp_dir("digest-empty-path");
        let shell = ShellEnv::preloaded(EnvMap::from([("PATH".into(), empty.into())]));
        let fx = Fx::with(temp_dir("digest-aws-missing"), shell, None);
        assert_eq!(fx.check(), Err("Could not find `aws` on PATH. Set GESTALT_AWS_BIN to its location.".into()));
    }

    #[test]
    fn needs_a_scratch_folder() {
        let base = temp_dir("digest-no-cache");
        let shell = |base: &Path| {
            let aws = fake_aws(base);
            ShellEnv::preloaded(EnvMap::from([("GESTALT_AWS_BIN".into(), aws.into())]))
        };
        // An app cache dir that can't be resolved...
        let fx = Fx::with(base.clone(), shell(&base), Some("$NOPE/x".into()));
        assert!(fx.check().unwrap_err().contains("$NOPE"));
        // ...or created (a file is in the way).
        let app_dir = base.join("app-file");
        std::fs::create_dir_all(&app_dir).unwrap();
        std::fs::write(app_dir.join("caches"), "").unwrap();
        let fx = Fx::with(base.clone(), shell(&base), Some(app_dir));
        assert!(fx.check().is_err());
    }

    fn backend_in(dir: &Path, tf: &str, saved: Option<&str>, env: &[(&str, &str)]) -> Result<Backend, String> {
        let _ = std::fs::remove_dir_all(dir);
        std::fs::create_dir_all(dir.join(".terraform")).unwrap();
        std::fs::write(dir.join("main.tf"), tf).unwrap();
        if let Some(saved) = saved {
            std::fs::write(dir.join(".terraform").join("terraform.tfstate"), saved).unwrap();
        }
        let env: EnvMap = env.iter().map(|(k, v)| (k.into(), v.into())).collect();
        resolve(dir, &env, DIGEST)
    }

    fn s3(bucket: &str, key: &str, table: Option<&str>, region: Option<&str>, profile: Option<&str>) -> Backend {
        let s = |v: Option<&str>| v.map(String::from);
        Backend { bucket: bucket.into(), key: key.into(), table: s(table), lockfile: false, region: s(region), profile: s(profile) }
    }

    #[test]
    fn resolves_the_backend_from_the_configuration_and_the_last_init() {
        let dir = temp_dir("digest-resolve").join("m");
        // The configuration alone.
        assert_eq!(backend_in(&dir, BACKEND, None, &[]), Ok(s3("states", "app/terraform.tfstate", Some("locks"), Some("us-east-1"), None)));

        // What init saved fills in what the configuration leaves out (e.g. -backend-config).
        let saved = r#"{"backend":{"type":"s3","config":{"bucket":"old","key":"k","dynamodb_table":"t","encrypt":true,"profile":""}}}"#;
        let partial = "terraform {\n  backend \"s3\" {\n    bucket = \"new\"\n  }\n}\n";
        assert_eq!(backend_in(&dir, partial, Some(saved), &[]), Ok(s3("new", "k", Some("t"), None, None)));
        // Only init's.
        assert_eq!(backend_in(&dir, "", Some(saved), &[]), Ok(s3("old", "k", Some("t"), None, None)));
        // Booleans count, as text.
        let locking = r#"{"backend":{"type":"s3","config":{"bucket":"b","key":"k","use_lockfile":true,"max_retries":5}}}"#;
        assert!(backend_in(&dir, "", Some(locking), &[]).unwrap().lockfile);
        // A different backend type in the configuration wins outright.
        let gcs = r#"{"backend":{"type":"gcs","config":{"bucket":"g"}}}"#;
        assert_eq!(backend_in(&dir, BACKEND, Some(gcs), &[]).unwrap().bucket, "states");
        // Unreadable saved settings are ignored.
        for bad in ["not json", "{}", r#"{"backend":{}}"#] {
            assert_eq!(backend_in(&dir, BACKEND, Some(bad), &[]).unwrap().bucket, "states");
        }
        assert_eq!(backend_in(&dir, "", Some(r#"{"backend":{"type":"s3"}}"#), &[]), Err(format!("The s3 backend in {} has no bucket that Gestalt can work out.", dir.display())));
    }

    #[test]
    fn workspaces_prefix_the_key() {
        let dir = temp_dir("digest-workspace").join("m");
        let env = [("TF_WORKSPACE", "blue")];
        assert_eq!(backend_in(&dir, BACKEND, None, &env).unwrap().key, "env:/blue/app/terraform.tfstate");
        std::fs::write(dir.join(".terraform").join("environment"), "green\n").unwrap();
        assert_eq!(resolve(&dir, &EnvMap::new(), DIGEST).unwrap().key, "env:/green/app/terraform.tfstate");
        std::fs::write(dir.join(".terraform").join("environment"), "default").unwrap();
        assert_eq!(resolve(&dir, &EnvMap::new(), DIGEST).unwrap().key, "app/terraform.tfstate");

        let custom = BACKEND.replace("region ", "workspace_key_prefix = \"ws\"\n    region ");
        assert_eq!(backend_in(&dir, &custom, None, &env).unwrap().key, "ws/blue/app/terraform.tfstate");
    }

    #[test]
    fn refuses_other_backends_and_incomplete_ones() {
        let dir = temp_dir("digest-other").join("m");
        let local = "terraform {\n  backend \"local\" {}\n}\n";
        let msg = format!("{} uses the \"local\" backend. Only the s3 backend keeps a state digest.", dir.display());
        assert_eq!(backend_in(&dir, local, None, &[]), Err(msg));
        let no_key = "terraform {\n  backend \"s3\" {\n    bucket = \"b\"\n  }\n}\n";
        assert_eq!(backend_in(&dir, no_key, None, &[]), Err(format!("The s3 backend in {} has no key that Gestalt can work out.", dir.display())));
    }

    #[test]
    fn commands_report_bad_invocations() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![state_digest_check, state_digest_fix])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let view = webview(&app);
        let err = ipc(&view, "state_digest_check", json!({})).unwrap_err();
        assert!(err.as_str().unwrap().contains("missing required key dir"), "{err}");
        let err = ipc(&view, "state_digest_fix", json!({"dir": "/x"})).unwrap_err();
        assert!(err.as_str().unwrap().contains("state not managed"), "{err}");

        // Through to the command itself.
        let app = tauri::test::mock_builder()
            .manage(Runs::default())
            .manage(ShellEnv::preloaded(EnvMap::new()))
            .manage(CloudSettings::load(temp_dir("digest-ipc").join("cloud.json")))
            .invoke_handler(tauri::generate_handler![state_digest_check, state_digest_fix])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let view = webview(&app);
        let args = json!({"dir": "/nonexistent", "stored": "a", "actual": null});
        assert_eq!(ipc(&view, "state_digest_fix", args), Err(json!("/nonexistent is not a directory")));
        for bad in [json!({}), json!({"dir": "/x", "stored": 5}), json!({"dir": "/x", "actual": 5})] {
            assert!(ipc(&view, "state_digest_fix", bad).is_err());
        }
        // A missing digest or state may be left out.
        assert_eq!(ipc(&view, "state_digest_fix", json!({"dir": "/nonexistent"})), Err(json!("/nonexistent is not a directory")));
        assert_eq!(ipc(&view, "state_digest_check", json!({"dir": "/nonexistent"})), Err(json!("/nonexistent is not a directory")));
    }
}
