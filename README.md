# Gestalt

Desktop app (Tauri 2 + TypeScript) for running OpenTofu across a folder tree.
Right-click a folder to `tofu plan`, `tofu apply…` (always from a reviewed,
saved plan, with init, plan and apply all in one output pane) or `tofu init`.

To plan a whole branch of the tree, right-click any folder and choose **Plan
All Below…**. It lists every module folder (one with a `main.tf`) in it and
below, then plans them one at a time, each in its own tab; folders whose
state others read (`terraform_remote_state`) go first. Only the first tab
comes forward; the header shows how far it has got, and cancelling the
current plan stops the rest. Nothing is applied. Dotfolders, `node_modules`
and symlinked folders are skipped.

To free disk space, right-click any folder and choose **Clean .terraform
Caches…** to remove every `.terraform` folder in it and below, or use
**Workspace › Clean All .terraform Caches…** for the whole opened folder. The
next plan re-runs `tofu init` to download them again. `.terraform.lock.hcl`
files are left alone: they pin provider versions and belong in version
control.

If `tofu init` fails with "state data in S3 does not have the expected
content", right-click the module folder (or its run's tab) and choose **Fix
State Digest…**. An S3 backend with a `dynamodb_table` keeps the MD5 of the
state object in that table (item `<bucket>/<key>-md5`) and refuses state
that doesn't match. They fall out of step when the state is changed or
deleted outside tofu. Gestalt reads both with the `aws` CLI, using the
folder's cloud settings and the backend's `profile` and `region`. It shows
what it found and, once you confirm, sets the digest to the state's MD5. If
there is no state object, it removes the digest instead (an empty "following
value" in the error means this). The write only goes through if the digest
is still the one it read. Afterwards it offers to plan again. If the state
was deleted by mistake, restore an earlier version in S3 instead.

If a run fails with "Error acquiring the state lock" because an earlier run
died or was killed while holding the lock, right-click the module folder (or
its run's tab) and choose **Unlock State…**. Gestalt reads the lock from the
S3 backend's `dynamodb_table` (item `<bucket>/<key>`) and, with
`use_lockfile`, from the `<key>.tflock` object. It shows the lock's ID,
operation, owner and age. Once you confirm, it removes the lock, as `tofu
force-unlock` would. It only removes locks that still have that ID and are
unchanged since it read them. A plan's lock is safe to remove once its run
has stopped. An apply's run may have stopped partway, so plan afterwards to
see where the state stands. Removing an S3 lock object needs an `aws` CLI
that supports `delete-object --if-match`.

Right-click a file or folder and choose **Move "…" to Trash…** to delete it
(after a confirmation; it goes to the system Trash, so it can be restored).
A symlink is removed as a link: what it points to stays.

Double-click a file in the tree to edit it in its own window, with syntax
highlighting (HCL for `.tf`/`.tfvars`, plus JSON, YAML, Markdown, shell and
more). It's a normal window, so you can switch back to the tree and plan
while it stays open. ⌘S saves (or the Save button in the bar at the top) and
⌘W closes. By default changes also save when you close the window or click
away from it, e.g. back to the folder's window to run a plan; turn that off
under **Settings… › Save automatically** (⌘,) and closing with unsaved
changes asks first. A save is refused if the file changed on disk since you
opened it, unless you choose to overwrite. For a file in a module folder
(one with a `main.tf`), **Plan** in the editor's bar saves the file and plans
in the window it was opened from, which comes forward to show the output.

### Finding things

- **In a run's output**: ⌘F opens a find bar above the output. Matches are
  highlighted (new output too, as it arrives); ⏎ / ⇧⏎ or ⌘G / ⇧⌘G step
  through them, **Aa** matches case, Esc closes.
- **Files by name or path**: ⌘P (or the field at the top of the Files tab).
  Type part of a name, or a path from the opened folder such as
  `envs/prod/`; the folder's contents list first. Tab completes the chosen
  path a folder at a time, ↑ / ↓ choose, ⏎ opens a file in its editor or
  shows a folder in the tree.
- **Text in files**: ⇧⌘F, or **Text in files** under the field. Lines are
  listed by file; ⏎ or a click opens the file at that line. Dotfiles,
  `.terraform`, `node_modules`, binary files and files over 2 MB are skipped.

Right-click the output to copy the selection or all of it (without colour
codes), select all, find, or run the tab's own actions (Plan again, Apply,
Cancel). Right-click a run's tab to plan its folder again (any module's tab:
plan, apply or import), copy its folder's path, show the folder in the tree,
or close it or the other tabs. The tree's menu has **Copy
Path** and **Copy Relative Path**, and **Open** for files.

Symlinks show a link icon in the tree. A linked file (say a shared
`providers.tf` linked into many modules) opens with a warning bar naming the
real file: changes there affect every place that links to it. It still
belongs to the folder you opened it from, so Plan runs there.
Closing a window closes the editor windows opened from it first.

Closing a window or quitting (⌘Q) while tofu is running asks first; going
ahead cancels the runs, and quitting gives tofu a few seconds to stop cleanly.

### Christmas

This build is dressed for Christmas, whatever the date, as are Paddock, Hot
Mess and Subduer; a later release takes it out. The tofu wears a Santa hat
in the app icon, lights run along the toolbar, the window title gets a hat,
and snow falls on the welcome screen as it counts the sleeps until
Christmas. Snow and lights stand still under Reduce motion.

## Development

```sh
pnpm install
pnpm tauri dev
pnpm test               # frontend (Vitest)
pnpm test:rust          # backend (cargo test)
pnpm tauri build        # .app / .dmg in src-tauri/target/release/bundle
pnpm clean:rust         # cargo clean: wipe src-tauri/target
```

### Coverage

Both halves are held at 100%:

```sh
pnpm coverage           # frontend: lines, branches, functions, statements
pnpm coverage:rust      # backend: lines and functions (needs cargo-llvm-cov)
```

The Rust check leaves out only code with nothing to assert on, kept in its own
files for that reason: `main.rs`, `app.rs` (the Tauri builder),
`system_colors/mac.rs` (AppKit calls), `os_trash.rs` (the system Trash call;
what may be deleted is checked in `delete.rs`) and `src/probes/` (manual `#[ignore]`
checks against real repos). New logic belongs elsewhere, under test.

To install a build on macOS, run `scripts/install-mac.sh` from the repo root
(or pass the path of a `.app`). Copying over the old app with `ditto` or `cp`
often leaves Finder and the Dock showing the old icon. The script swaps the
new bundle in and re-registers it with LaunchServices. If Gestalt is kept in
the Dock, it also restarts the Dock. It quits and reopens Gestalt if it was
running, and uses `sudo` only when `/Applications` isn't writable by you.

### Code signing (macOS)

`pnpm tauri build` makes an unsigned app, which Gatekeeper blocks on other
Macs, and leaves the version alone. For a release to hand out, run:

```sh
scripts/build-signed.sh                  # bump patch, sign, notarize, commit + tag
scripts/build-signed.sh --minor          # or --major, or --version 1.2.3
scripts/build-signed.sh --no-bump        # rebuild the current version, no commit
scripts/build-signed.sh --no-notarize    # sign only, no bump (quick local check)
```

It signs with the hardened runtime using your Developer ID Application
certificate, has Apple notarize the app and the dmg, staples the tickets, and
checks the result with `codesign`, `stapler` and `spctl`. Notarizing takes a
few minutes per submission (two: app, then dmg).

The version lives only in `src-tauri/Cargo.toml` (`tauri.conf.json` has none,
so Tauri reads it from there). A bump needs a clean working tree; once
everything passes the script commits `Release v<version>` and tags
`v<version>` (not pushed). If anything fails, the bump is reverted.

Never export `APPLE_SIGNING_IDENTITY` in your shell profile: `pnpm tauri
build` signs whenever it is set.

The release dmg is
`src-tauri/target/release/bundle/dmg/Gestalt_<version>_aarch64.dmg` (Apple
Silicon only; the script refuses to run on an Intel Mac), with
`Gestalt_<version>_aarch64.dmg.sha256` next to it, hashed after stapling.

### Publishing (GitHub release + Homebrew)

This repo is its own Homebrew tap: the cask is
[`Casks/gestalt.rb`](Casks/gestalt.rb), and it installs
`https://github.com/cjcooper/gestalt/releases/download/v<version>/Gestalt_<version>_aarch64.dmg`.
To install:

```sh
brew tap cjcooper/gestalt https://github.com/cjcooper/gestalt
brew install --cask cjcooper/gestalt/gestalt
```

(The URL is needed because the repo isn't named `homebrew-…`.)

To publish, on `main`:

```sh
scripts/build-signed.sh                  # bump, sign, notarize, commit + tag
scripts/publish-release.sh --dry-run     # optional: every check, nothing pushed
scripts/publish-release.sh               # push the tag, create the release, update the cask, push main
```

`publish-release.sh` needs `gh` logged in. It checks that a clean `main` has
the tag `v<version>` in its history, with nothing built into the app changed
since (only `scripts/`, `Casks/`, `README.md` and `.github/` may change); that
the dmg has the right name, matches its `.sha256`, and is notarized and
stapled; and that it holds an arm64 `Gestalt.app` at that version, with the
`gestalt` command the cask links. Then it
pushes the tag, creates the release marked latest (the cask's livecheck
follows the latest release) and downloads the asset again to verify its
SHA-256. Only after that does it set `version` and `sha256` in the cask,
commit it as `chore(cask): gestalt <version>` and push `main`, so the cask on
`main` never names a release that isn't up yet. `--clobber` replaces the
assets of a release that already exists; the cask gets the new dmg's
`sha256` the same way.

Check a cask change with `brew audit --cask --strict cjcooper/gestalt/gestalt`
(after `brew update`, or edit the tapped copy with `brew edit --cask`).

One-time setup:

1. **Certificate.** In Xcode → Settings → Accounts → (team) → Manage
   Certificates, add a **Developer ID Application** certificate (or create it
   at developer.apple.com → Certificates and import it). Only the Account
   Holder can create one. Check it's in the keychain:
   `security find-identity -v -p codesigning`. With more than one, set
   `APPLE_SIGNING_IDENTITY` to the full name.
2. **Notarization credentials**, either:
   - **API key** (recommended): App Store Connect → Users and Access →
     Integrations → App Store Connect API → Team Keys, create a key with the
     Developer role. Save `AuthKey_<KEY_ID>.p8` to
     `~/.appstoreconnect/private_keys/` and set:
     ```sh
     export APPLE_API_KEY=<KEY_ID> APPLE_API_ISSUER=<ISSUER_ID>
     ```
   - **Apple ID**: create an app-specific password at account.apple.com →
     Sign-In and Security, store it in the login keychain, and set:
     ```sh
     security add-generic-password -s gestalt-notarization -a <apple-id> -w
     export APPLE_ID=<apple-id> APPLE_TEAM_ID=<TEAM_ID>
     ```

Making the dmg drives Finder with AppleScript; the first run asks to let your
terminal control Finder. If it fails with "Not authorized to send Apple events
to Finder", allow it in System Settings → Privacy & Security → Automation.

If `pnpm tauri build` fails with "Failed to create app Assets.car … Bad file
descriptor": Tauri runs `actool` with stdin closed, which makes it fail and
leaves Xcode's `ibtoold` daemon broken, so later `actool` runs fail too.
`build-signed.sh` works around it with an `actool` wrapper that supplies
`/dev/null` as stdin. For a plain build, use the wrapper the script leaves in
`src-tauri/target/actool-shim` and restart the daemon:

```sh
killall ibtoold; PATH="$PWD/src-tauri/target/actool-shim:$PATH" pnpm tauri build
```

Never commit the `.p8` key or the password (`*.p8` and `private_keys/` are
git-ignored).

## Opening folders from a terminal

```sh
gestalt ~/src/infra            # open a folder in its own window
gestalt infra/accounts other   # several at once; no argument opens the current folder
```

Each folder gets its own window, with its own runs. If Gestalt is already
running, the folders open as new windows there; a folder that is already open
brings its window forward. **File › Open…** (⌘O) picks a folder the same way:
it opens in the window in front if that has none yet, else in a window of its
own. **Workspace › New Window** (⇧⌘N) opens an empty one.

The `gestalt` command ships inside the app. Installing with Homebrew
(`brew install --cask cjcooper/gestalt/gestalt`) puts it on your PATH, as a
link in Homebrew's `bin` folder, and `brew uninstall` removes it again.
Otherwise put it on your PATH once from
**Settings… › Command line › Install gestalt Command**, which links it at
`/usr/local/bin/gestalt` (asking for an administrator password if that folder
isn't yours), or by hand:

```sh
ln -s /Applications/Gestalt.app/Contents/Resources/cli/gestalt-cli /usr/local/bin/gestalt
```

If the app moves, **Update** there points the link at its new place.

Launched without a folder, the first window opens the first of:

1. `GESTALT_ROOT`, from the app's environment or your login shell
   (e.g. `export GESTALT_ROOT=~/src/infra` in `~/.zshrc`)
2. The folder you opened last

For `pnpm tauri dev`, set it in the gitignored `src-tauri/.cargo/config.toml`:

```toml
[env]
GESTALT_ROOT = "/path/to/infra"
```

## Cloud settings

Each folder can name the cloud account tofu uses there and in every folder
below it: an AWS profile and region, a gcloud configuration and project, an
Azure subscription and tenant. Right-click a folder and choose **Cloud
Settings…**. The choices come from `~/.aws/config` and `~/.aws/credentials`,
`gcloud config configurations` and `az login`. Each field is inherited from
the nearest folder above that sets it, and folders with settings of their own
are marked in the tree.

The opened folder and a repository's top folder can't have a cloud account:
one there would reach every module in the tree, so each part of it has to
name its own. Nothing set above a repository's top applies inside it either.
Settings older versions kept on a repository's top are no longer used; the
dialog for that folder offers to clear them.

Inside a git repository, settings belong to the repository, not one copy of
it: every checkout shares them, so a worktree opened to try a change before
it's merged plans and applies each folder with the same accounts as the main
checkout. To use other accounts in one checkout only (say, a sandbox for a
test worktree), choose **This workspace only** in the dialog: a field set
there wins over the shared setting for that folder, in that checkout alone.

Settings are kept per computer in Gestalt's config folder
(`~/Library/Application Support/com.it-problems.gestalt/cloud.json` on macOS),
by repository and path within it (by folder path outside a repository), never
in the repo, so everyone can use their own profile names. Settings saved by
older versions, by folder path, move to their repository on first launch.

tofu runs with your login shell's environment plus the folder's cloud
settings, which set:

| Setting | Variables |
| --- | --- |
| AWS profile | `AWS_PROFILE` (and removes `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` inherited from the shell, which would win over it) |
| AWS region | `AWS_REGION`, `AWS_DEFAULT_REGION` |
| gcloud configuration | `CLOUDSDK_ACTIVE_CONFIG_NAME` |
| Google Cloud project | `GOOGLE_PROJECT`, `CLOUDSDK_CORE_PROJECT` (default: the configuration's project) |
| Azure subscription | `ARM_SUBSCRIPTION_ID` |
| Azure tenant | `ARM_TENANT_ID` (default: the subscription's tenant) |

Each run's output starts with the settings it used and the folder each came
from.

`.gestalt.env` files are no longer read. A run in a folder that still has one
(in it or above it) stops with an error rather than quietly ignoring an
`AWS_PROFILE` you relied on: set the account in Cloud Settings and delete the
file.

## License

Gestalt is released under the [MIT License](LICENSE), Copyright (c) 2026 it-problems.

### Third-party licenses

Gestalt ships many open-source packages. Their licenses are listed in the
app under **About Gestalt** and in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

After adding, removing or upgrading any Rust or npm dependency, regenerate
both (needs `cargo install cargo-about`) and commit the results:

```sh
node scripts/licenses.mjs          # writes THIRD_PARTY_NOTICES.md and public/third-party-licenses.json
node scripts/licenses.mjs --check  # fails if they're stale
```

A new license kind must be added to `about.toml` on purpose. Adapted content
that isn't a package (e.g. the Lucide icon shapes in `src/icons.ts`) is
credited in `scripts/licenses.mjs`.
