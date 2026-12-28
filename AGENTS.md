# AGENTS.md

Shared instruction file for every coding agent working in this repository (Claude Code, Codex,
Cursor, and anything else that reads `AGENTS.md`; harnesses may be named here, in this intro, and
nowhere else in this file). `CLAUDE.md` points here; there is no second source of truth.

User instructions in the chat ALWAYS win. Everything below is the default for when the user did not
specify otherwise.

---

# 1. The project

**MyPass** is a password manager built on the KeePass **KDBX4** vault format. It is a Rust + Tauri
rewrite of the earlier Swift app: macOS and Windows x64, with a Chromium browser extension
(autofill, TOTP, passkeys). The vault engine is written from scratch in Rust
on RustCrypto primitives; there is no hand-rolled crypto.

## Crates

| Crate | Status | Role |
|---|---|---|
| `mypass-kdbx` | implemented | KDBX4 engine: format pipeline, model, database API, vault file, `FileIo` seam |
| `mypass-core` | implemented | Everything that consumes the model: TOTP, generator and password rules, Public Suffix List, entry matcher, merge engine, WebAuthn passkey ceremonies and the KeePassXC passkey record (`passkey`), payment card numbers, brands and expiry (`card`) |
| `repo-guards` | implemented | Test-only (`publish = false`, never shipped): guard tests for the workspace, CI, docs and scripts |
| `mypass-platform` | macOS and Windows implemented; device unlock and coordinated iCloud access are macOS-only | OS glue behind traits (system events, secure clipboard, secret stores, device unlock, native host registrar, launch at login, keyboard layout, app icon) and `AppPaths`; fakes behind the `test-util` feature, `Unsupported` fallbacks where a platform body has not landed |
| `mypass-sync` | implemented | Secondary-folder sync, hash checkpoints, watcher and coordinated iCloud storage with offline cache and conflict merging |
| `mypass-update` | implemented | GitHub release checks behind the `github` feature; banner-only updates, no automatic installation |
| `mypass-session` | implemented | Vault session, settings, scheduling and the `AppCore` command facade; no Tauri dependency |
| `src/` (Svelte UI) | implemented (stage 2b) | The webview UI: typed API wrapper, stores (`src/lib/stores`), i18n, design kit, the screens (`src/screens`, `src/screens/editors`) and the windows (`src/windows`: main, settings, tray panel) |
| `src-tauri` (package `mypass-app`, lib `mypass_app_lib`) | implemented | The Tauri 2 app shell: the typed commands and events (`tauri-specta`), capabilities, native file dialogs, plugins, tray, global hotkeys, single instance, quit flow, native-side i18n; a workspace member listed explicitly |
| `mypass-bridge` | implemented | Browser bridge protocol, codec, endpoint, relay and loopback server (`server` feature, off for the host); the passkey service (`passkeys`) |
| `mypass-host` | implemented | Native messaging host binary; never links the session, core or KDBX crates |
| `extension/` | implemented | The Chromium extension (Manifest V3 JavaScript, vendored `vendor/jsQR.js`), with its 75 Node suites in `extension/tests/`, run by `scripts/test-extension.sh`; its text lives in `extension/_locales/{en,uk,ru,de}/messages.json` (`chrome.i18n`, read through `shared/i18n.js`, `en` is the default locale), pinned by `tests/locales.test.js` |

## Repo layout

| Path | Contents |
|---|---|
| `Cargo.toml` | Workspace manifest. `members = ["crates/*", "src-tauri"]`; the single `[workspace.dependencies]` version table; `[workspace.lints]` |
| `rust-toolchain.toml` | Pinned toolchain `1.99.1` (components `rustfmt`, `clippy`) |
| `crates/` | The Rust crates listed above |
| `src-tauri/` | The Tauri app shell (`mypass-app`): `tauri.conf.json`, capabilities, the generated app icon sources `icons/source.png` (light, the bundle icon) and `icons/source-dark.png`, the runtime `icons/app-{light,dark}.png` and the bundle icons made from `source.png` |
| `src/lib/bindings.ts` | Generated TypeScript bindings of the Tauri commands; never edited by hand |
| `pnpm-workspace.yaml` | pnpm settings: `allowBuilds: esbuild: false` (esbuild's postinstall is not needed, the platform binary comes as an optional dependency) |
| `package.json`, `pnpm-lock.yaml`, `.nvmrc` | Node and pnpm pins, the exact-pinned npm dependencies and the scripts `dev`, `build`, `check`, `test`, `tauri`; the lockfile is committed |
| `index.html`, `vite.config.ts`, `svelte.config.js`, `tsconfig.json`, `vitest.setup.ts` | The Svelte 5 (runes) + Vite + Vitest toolchain of the UI |
| `src/` | The UI: `main.ts` picks the root for the window label (`windows/`), `lib/` the API wrapper, stores and i18n, `screens/` the screens and editors, `test/` holds the fake backend (type-checked against the bindings), the render helper and the shared source scan `textScan.ts`, `scaffold.test.ts` holds the static source guards, `journey.test.ts`, `a11y.test.ts` and `i18n.audit.test.ts` the journey, accessibility and string-audit suites |
| `scripts/test.sh` | The single local and CI test entry point |
| `scripts/build-host.sh`, `scripts/dev-app.sh` | Build the `mypass-host` sidecar (signed when `MYPASS_SIGNING_IDENTITY` names a certificate SHA-1 on macOS; Windows is unsigned; never ad-hoc), and build and run the app locally with it |
| `scripts/package-macos.sh`, `scripts/verify-bundle.sh`, `scripts/check-host-deps.sh` | arm64 DMG, signed app/host verification and isolated shipped-host dependency check |
| `scripts/bump-version.sh`, `scripts/check-version.sh`, `scripts/package-extension.sh`, `scripts/verify-release-assets.sh` | Version consistency, deterministic extension ZIP and release artifact verification |
| `.github/workflows/release.yml` | Tag-driven macOS signed DMG and Windows unsigned ZIP: full tests, temporary Apple certificate import/cleanup, exact five draft assets verified, publish last |
| `scripts/build-windows.sh`, `scripts/package-windows.sh` | Production x64 MSVC app/sidecar build, deterministic unsigned ZIP and sibling checksum |
| `scripts/test-extension.sh` | Runs every `extension/tests/*.test.js` suite in its own node process (`--list` prints them); part of the `js` part |
| `scripts/make-locked-icons.mjs` | Generates the four locked toolbar PNGs from the shipped key icons. A Node test compares the committed pixels with the generator |
| `scripts/make-app-icons.mjs` | Draws the green key from `scripts/key-shape.mjs` on light and dark app tiles into `src-tauri/icons/`; `pnpm tauri icon src-tauri/icons/source.png` then makes the bundle icons. A Node test compares the committed pixels with the generator |
| `scripts/ui-shots/run.sh` | Dev-only screenshot lab: the real UI on the fake backend and the extension pages on stubbed chrome APIs, in headless Chromium and WebKit, into the git-ignored `scripts/ui-shots/out/`. Its own package and lockfile pin Playwright; nothing of it is in a build |
| `scripts/make-tray-icons.mjs` | Generates the tray icons from `scripts/key-shape.mjs`: the macOS 18 pt @2x template `src-tauri/icons/tray-template.png` and the green Windows `tray-windows.png`. A Node test compares the committed pixels with the generator |
| `scripts/convert-xcstrings.mjs` | One-time converter of the old app's String Catalogs; its output (`src/lib/i18n/locales/{en,uk,ru}.json`, `src-tauri/resources/macos/{en,uk,ru}.lproj/InfoPlist.strings`) is then the hand-edited source of truth; `de.json` and `de.lproj` were written by hand and never went through it |
| `.github/` | Workflows (`ci.yml`, `codeql.yml`), Dependabot config, issue forms, pull request template |
| `RUN.md` | The Ukrainian manual checklist: checks that cannot be automated (tray, quit dialog, hotkey conflicts), the Stage 2b UI walk-through and the Stage 3 browser bridge checklist (M1 to M14) and the Stage 4 passkey checklist (P1 to P16), Stage 5 checks (S1 to S22), cutover (C1 to C10) Stage 6 Windows checks (W1 to W17), the extension popup and page checks (E1 to E12), the person checks (PR1 to PR8), the social sign-in checks (SG1 to SG15), the form fill fixes (FX1 to FX6), the duplicate login checks (D1 to D2), the autofill offer checks (AF1 to AF9), the payment card checks (PC1 to PC9), and the login checks (LG1 to LG4) |
| `docs/implementation/ROADMAP.md` | The only tracked document under `docs/`: unfinished work |
| `LICENSE`, `THIRD_PARTY_NOTICES.md` | Apache-2.0 and the notices for vendored data and linked crates |

## Stage status

Stage 1 (the Rust core: KDBX4 engine, TOTP, generator, Public Suffix List, matcher, merge, atomic
vault file) is implemented.
Stage 2a (the app backend behind the glass: `mypass-platform` macOS bodies, `mypass-session`, the Tauri shell with commands, events, capabilities, tray, hotkeys, single instance and the quit flow) is implemented; its open follow-ups are in `docs/implementation/ROADMAP.md`.
Stage 2b (the Svelte UI: unlock, create and open, the three-pane shell, editors, history and bin, generator, settings window, CSV import, tray panel, themes, uk/ru/en/de) has landed; its manual checks live in `RUN.md`.
Stage 3 (the browser bridge: `mypass-bridge`, the `mypass-host` native messaging host, the Settings Browser pane with pairing and save proposals, and the extension moved into `extension/` with its suites in CI) is implemented apart from the owner's manual checks, which live in `RUN.md`.
Stage 4 (passkeys: the WebAuthn create and get ceremonies in `mypass_core::passkey`, the bridge `PasskeyService`, the app commands and toggle, and the passkey UI) is implemented apart from the owner's manual checks, which live in `RUN.md`.
Stage 5 (iCloud primary storage and relocation, secondary-folder sync, device unlock, per-ceremony passkey presence, launch at login, update checks, signed arm64 packaging and release tooling) is implemented apart from the owner's manual checks in `RUN.md`.
Stage 6 (Windows 10 22H2 and Windows 11, x64: DPAPI stores, registry browser integration, events,
secure clipboard, input layout, launch at login, shell/UI, unsigned ZIP and multi-platform releases)
is implemented apart from the owner checks W1 to W17 in `RUN.md`. Windows Hello is deferred.
Native desktop behavior remains unverified; Windows CI lint/test/app/package coverage does not
prove desktop acceptance. `windows-integration` stays repository-variable-gated and skipped unless
explicitly enabled.
Later stages and deferred release work are listed in `docs/implementation/ROADMAP.md`.

## Build, run, test

Full build and test instructions live in [`BUILD.md`](BUILD.md); the gates an agent runs before
calling a change done:

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
bash scripts/test.sh [--ci] [--only rust|ui|js] [--no-js]   # the full suite
```

UI commands (Node from `.nvmrc`, pnpm from `packageManager`):

```bash
pnpm install --frozen-lockfile   # never edit pnpm-lock.yaml by hand
pnpm tauri dev                   # the app with hot reload (starts `pnpm dev` through tauri.conf.json)
pnpm check                       # svelte-check, warnings are errors
pnpm test                        # Vitest (jsdom), including the static source guards
pnpm build                       # production bundle into dist/
```

- `scripts/test.sh` is the one entry point for humans, agents and CI (`--ci` is the CI mode, see
  `BUILD.md` for every flag).
- The `ui` part runs `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test` and `pnpm build`;
  `--ci` makes a missing node or pnpm a failure, a local run without them prints `ui: NOT RUN`.
- The `js` part runs `node --test scripts/` (the i18n converter and catalog tests; plain Node, nothing
  to install) and the extension suites (`scripts/test-extension.sh`: every `extension/tests/*.test.js` in its own `node` process, `N suites, M failed`; `--list` prints the discovered files). `--no-js` is only for a local machine without
  `node`, and it prints that the JavaScript suites were NOT run. It is never a way to report a change as tested when that change touches `extension/`.
- When adding an extension suite or a `RUN.md` check, update its pin in `crates/repo-guards/tests/extension.rs` or `crates/repo-guards/tests/docs.rs`, respectively.
- Windows: run `cargo` commands from PowerShell, and `scripts/*.sh` from Git Bash.

## Continuous integration

`.github/workflows/ci.yml` runs on pull requests, on pushes to `main` and on manual dispatch, with
`concurrency` that cancels a superseded pull request run (pull requests share one group per ref; runs
on `main` and manual runs each get their own group by run id, so none is cancelled or dropped). The
jobs are independent and run in parallel, so the wall-clock time is the slowest job:

- `lint` is a matrix over `macos-latest` and `windows-latest` (fail-fast off): `cargo clippy
  --workspace --all-targets -- -D warnings` on both (macOS lints the `cfg(unix)` code, Windows the
  `cfg(windows)` code of `crates/mypass-kdbx/src/file.rs`, and both compile the Tauri shell) and
  `cargo fmt --all -- --check` on macOS only. There is no Linux leg: Linux is not a target and the
  Tauri shell needs WebKitGTK system packages there.
- `test` is a matrix over `macos-latest` and `windows-latest` (fail-fast off): only
  `bash scripts/test.sh --ci --only rust`.
- Every cargo job restores `Swatinem/rust-cache` with `cache-on-failure`, and the workflow sets
  `CARGO_PROFILE_DEV_DEBUG=line-tables-only` for smaller, faster builds.
- `changes` is a cheap path filter that gates the crosscompat job.
- `crosscompat` runs on Ubuntu with Python 3.12 and CI-only `pykeepass==4.2.0`, installed in one step
  from `crates/mypass-core/tests/crosscompat/requirements.txt` (the single pin list of the job's Python
  packages): Rust writes / Python reads, then Python writes / Rust reads. It is path-gated on pull requests through
  `changes.outputs.crosscompat` and always runs on main pushes and manual dispatch.
  The env-gated Rust test prints a skip locally unless `MYPASS_PYKEEPASS_VAULT` is set.
  It also runs the passkey oracle (`crates/mypass-core/tests/crosscompat/passkey_oracle_check.sh`, packages
  pinned in `crates/mypass-core/tests/crosscompat/requirements.txt`): the `write_passkey_vectors` example writes our
  create and get responses and a vault; `python3 -I passkey_oracle.py` verifies them with Yubico `fido2`
  (`register_complete`, `authenticate_complete`), `pykeepass` and `cryptography`, and writes a KeePassXC-style vault
  that the env-gated `tests/passkey_pykeepass.rs` reads back. The oracle only verifies; the known-answer vectors are
  pinned in `tests/passkey_vectors.rs`. Locally the script skips with a message when python or a package is absent;
  with `CI=true` (always set in the job) a skip is a failure.
- `js` runs on Ubuntu with Node from `.nvmrc` (`actions/setup-node`): `bash scripts/test.sh --ci
  --only js`, i.e. `node --test scripts/` (the xcstrings converter and the catalog completeness
  tests) and `scripts/test-extension.sh` (the extension suites); built-in runner, no dependencies, no package install. It always runs and must be `success`.
- `ui` runs on Ubuntu with pnpm (`pnpm/action-setup`, `version` equal to `packageManager`) and Node from
  `.nvmrc` with the pnpm cache: `bash scripts/test.sh --ci --only ui`. It has no rust-cache (it never
  runs cargo), always runs and must be `success`.
- `package-smoke` is path-gated on pull requests and runs on main/manual builds: it packages and
  verifies an explicitly unsigned arm64 development build without signing secrets.
- `windows-app` needs `ui` and always builds the production x64 Windows UI, app and native
  messaging sidecar, checks PE architecture/subsystems and host provenance, and runs the app tests.
- `windows-package` is gated by the `package` path filter on pull requests and always runs on
  main/manual builds. It runs offline package tests, builds the unsigned x64 ZIP, verifies and
  extracts it, checks a framed `app_not_running` response from the shipped host, and uploads the
  ZIP and checksum for 7 days. No Windows signing credentials are used.
- `windows-integration` runs only when the repository variable `MYPASS_WINDOWS_INTEGRATION_TESTS`
  is `true`, otherwise it is skipped. The job sets the environment value to `1` and runs statically
  ignored native tests serially through the inventory/accounting runner; an empty selection fails.
  Ordinary Windows tests never opt into real DPAPI, registry or clipboard integration.
- `ci` is the aggregator and the required status check. It needs every other job (`changes`, `lint`,
  `test`, `js`, `ui`, `windows-integration`, `crosscompat`, `package-smoke`, `windows-app`,
  `windows-package`); a gated job may be `skipped`, every other result
  (`lint` and `test` included) must be `success`. A job added later must be wired into it
  (pinned by `ci_aggregator_needs_every_job`).
- `release.yml` runs only for version tags: `release-macos` creates the signed DMG, extension ZIP
  and `SHA256SUMS.txt`; `release-windows` follows it and validates/builds the unsigned Windows ZIP
  and its `.zip.sha256`. `publish` needs both successful producers, downloads exactly five assets
  and verifies both checksum manifests before publishing last. Native OS integration is not run
  by the release job. Apple temporary keychain cleanup remains unconditional; no Windows signing.
  For the first alpha, the owner runs `git tag v0.7.1-alpha.1 && git push origin v0.7.1-alpha.1`
  from the approved version bump. The workflow publishes it as a prerelease without setting Latest
  and requires `APPLE_SIGNING_IDENTITY`, `APPLE_CERTIFICATE` and `APPLE_CERTIFICATE_PASSWORD` for macOS.
- `.github/workflows/codeql.yml` is a separate workflow (push to `main`, weekly, manual; never on pull
  requests) and is not part of `ci`.
- Every `uses:` is pinned to a full commit SHA with the tag in a trailing comment.

CI is a second check that runs after the fact. Run `bash scripts/test.sh` yourself before saying a
change is done.

## Architecture essentials

- **KDBX pipeline.** `Database::open` and `Database::save` compose a chain of small pure modules:
  reader, variant dictionary, headers, KDF, block stream, ciphers, inner stream, XML. All primitives
  come from RustCrypto. KDBX 4.0/4.1 writes; major-4 minor versions are accepted and preserved
  on read/save. KDBX3 returns `UnsupportedVersion`; KDB1 and garbage return `NotKdbx`.
  Password-only composite key in stage 1, no Unicode normalisation.
- **Preserve-KDF rule.** Re-saving an opened vault keeps its cipher, compression, KDF type and KDF
  parameters and its minor version; every save draws a fresh master seed, KDF salt, IV and inner
  stream key from the OS RNG. Fresh vaults use Argon2id (64 MiB, 3 iterations, parallelism 2),
  AES-256-CBC, gzip and a ChaCha20 inner stream.
- **Hostile input.** Limits are named constants in `format/limits.rs` (Argon2 memory, iterations,
  parallelism, salt length, AES-KDF rounds, block length, decompressed size, XML nesting). Parsers
  return `Err` and never panic. Open and save bound gzip decompression and the complete file
  separately. Both count the bytes behind every attachment reference, history included. An edit
  must fit the limits or reduce an existing excess without increasing another. `Database::save`
  refuses to write a vault that exceeds either limit (`VaultTooLarge`). User-initiated open,
  create, unlock and backup validation use the
  standard local KDF limits, including for iCloud files and the migration source. Automatic
  reloads after an external change or save race, secondary sync, iCloud conflict versions and
  migration destination validation use an additional budget. Each budget dimension is the
  larger of the default ceiling and the already authenticated vault's cost for that dimension.
  The default ceilings are 1 GiB Argon2 memory, 4 GiB of memory times iterations, and 300 million
  AES-KDF rounds. Argon2 lane limits are those of the local format. During an explicit iCloud
  open or unlock, the selected main file establishes the budget for conflict versions. After a
  backup restore, readback uses the validated backup's cost as its baseline.
- **Merge.** Two-way merge keyed by UUID. Recording sign-in use leaves the entry's `modified`
  timestamp intact. Merge selects the sign-in fields together by the latest use or editor revision
  independently of entry content. An explicit editor change or clear takes priority over use
  at the same timestamp.
  Last-write-wins lets an editor change or clear inherit a future sign-in timestamp from a
  device with a skewed clock so it can supersede the recorded state.
- **Domain matching.** Always through the Public Suffix List; never suffix heuristics. Credentials
  are offered only on `https` pages: a target whose parsed scheme is not `https` never matches (no
  localhost or IP exception), an `http://` entry is treated as `https://`, and a scheme-less target is
  read as `https`, so callers must pass the full page URL, never a bare host taken from an `http` page.
- **Bundled resources.** The Public Suffix List and the Apple password rules are vendored data files
  under `crates/mypass-core/resources/`, listed in `THIRD_PARTY_NOTICES.md`.
- **`FileIo` seam.** All vault-file I/O goes through the `FileIo` trait (`PlainFileIo` in production,
  `FailingFileIo` under the `test-util` feature in tests). There is no `cfg(test)` failure injection
  in production code. `VaultFile` (in `mypass-kdbx`) wraps atomic saves and conflict detection; `SaveOutcome` reports their result.
  Primary saves and backup restores prefer guarded replacement. On volumes that refuse it before
  touching the vault, they recheck the file digest and atomically rename a synced sibling file.
  Another writer can still commit between that digest check and rename. Secondary sync keeps the
  strict refusal on those volumes.
- **Generated files.** `src/lib/bindings.ts` is generated: regenerate it with
  `cargo test -p mypass-app export_bindings_regenerate -- --ignored` and never edit it (the test
  `bindings_are_up_to_date` fails when it drifts). `src-tauri/tests/commands.snap` lists every
  command, sorted, one per line; a stage that adds or removes a command regenerates it with
  `cargo test -p mypass-app command_snapshot_regenerate -- --ignored` in the same commit
  (`command_snapshot_matches` fails otherwise). A command added or removed also needs a handler in
  `src/test/fakeBackend.ts` and an entry in `src/lib/api.ts`, otherwise `pnpm check` and
  `fake_backend_covers_every_binding_command` fail the `ui` job.
- **Node-free Rust build.** `src-tauri/build.rs` creates a placeholder `dist/index.html` when `dist/`
  is absent, so `cargo test --workspace` never needs Node. `dist/` is git-ignored.
- **Windows manifest.** `src-tauri/build.rs` embeds `src-tauri/windows-app-manifest.xml`
  (Common-Controls v6) into every target of the app package through linker arguments, because
  `tauri-build` alone covers only the bin and the lib test binary then dies with `0xc0000139`.
- **Scheduler seam.** Every timing rule of the session (autosave, auto-lock, clipboard clear,
  retries) runs through `mypass_session::scheduler::Scheduler`: `ThreadScheduler` (one worker
  thread) in production, `ManualScheduler` (manual monotonic and wall clocks) in tests. Production
  code never sleeps for a timing rule.
- **Settings.** `mypass_session::settings::Settings` is the one persisted settings struct (every
  field, struct-level `serde(default)`, one `Default` impl), stored atomically in
  `<config_dir>/settings.json`; a field with a bad value falls back to its default alone (nested
  objects field by field, unknown fields ignored), only a file that is not a JSON object loads as
  defaults and is renamed `settings.json.bad`, and a file that cannot be read is never written over
  (the store runs degraded on defaults).
  The schema is pinned by `crates/mypass-session/tests/snapshots/settings.default.json`.
- **Vault session.** `mypass_session::session::VaultSession` owns the one open vault (`NoVault`,
  `Locked`, `Unlocked`). Edits go through `mutate`, which edits a clone and swaps it in only on
  `Ok` (rollback by construction). Saving (`mypass_session::saving`) is a debounced autosave
  (1 s) that writes outside the session lock, one write at a time (an in-flight flag plus a
  condvar orders autosave, `flush` and `lock`, and its one finish path re-arms the autosave while
  the session is dirty). A changed file within the automatic KDF budget is authenticated and
  adopted wholesale by a clean session (nothing written) or two-way merged into a dirty session
  and then written. The remote save settings are kept, along with remote metadata unless edited
  locally. An over-budget replacement produces a dedicated error and leaves the live contents
  and any pending edits intact. On explicit unlock, reconciliation uses the local-open limits.
  An edit that would nest the XML deeper than the reader accepts is refused when it is made, and
  so is a merge into the live vault, which keeps both versions.
  `flush` is `Ok` only when every edit is on disk. `lock` saves first and keeps the encrypted bytes when that
  save fails: a timer writes them over an unchanged file, otherwise the next unlock merges them,
  and switching vaults first writes them as an `unsaved-*` copy into the backup folder (the
  path when the password was changed elsewhere); observers run after the session lock is released;
  `begin_quit` closes every opening and mutating call with `Quitting` while `lock` and `flush`
  keep working. The master password lives only in the session as a `SecretString`. Tests use `mypass_session::testing::fast_database`
  (Argon2id 8 MiB, 1 pass) so saves stay fast.
- **Backups.** `mypass_session::backups::BackupManager` copies the on-disk vault bytes to
  `<backups_dir>/<vault_id>/backup-<unix_secs>[-<n>].kdbx` before it is overwritten (first write of
  a session always, then per `backupInterval`; once per disk state, so retries of a failed write
  take none, and never when the bytes equal the newest backup), keeps the newest `backupCount`,
  and never blocks a save: a failure is recorded in `last-failure.json` and cleared by the next
  success.
- **Auto-lock and clipboard clear.** `mypass_session::autolock::AutoLock` locks on the idle
  timer, on sleep and screen lock (per settings) and, after `Wake`, when the idle time ran out
  (idle time is the larger of the wall-clock and the monotonic measure, so neither a sleep nor a
  clock set back defeats it). An enabled sleep or screen-lock event immediately revokes in-flight
  vault authentication, including password unlock, open, and create. A popup password counts from
  the bridge's receipt of the request, so its wait behind another attempt is covered. The session
  checks the event sequence under its lock before installing the database. A file already created stays on disk
  and is selected locked once the previous vault's edits are safe. Authentication begun after
  delivery survives the queued event. The event sink records delivery without taking the
  session or settings mutex and schedules the actual lock, which may wait for an in-flight save.
  A lock the session refuses (edits that cannot be encoded for recovery) is retried every 30 s
  until it succeeds or the user is active again. A wake or a settings change keeps the retry.
  `mypass_session::clipboard_service::ClipboardService` always schedules the clear and clears
  only through `clear_if_unchanged`, so a later copy by the user is never wiped.
- **Platform seam.** Everything OS-specific goes through `mypass_platform::Platform` (trait objects,
  built by `mypass_platform::current`) and every on-disk location through `AppPaths`. Tests use
  `mypass_platform::testing::fake_platform()` under the `test-util` feature; no non-ignored test touches the
  real clipboard, Keychain or system notifications.
- **Windows paths and secrets.** Known folders resolve data under `%LOCALAPPDATA%\MyPass`
  (backups, drafts, host, webview2 and `secrets/shared`, `secrets/app`); settings live under
  `%APPDATA%\MyPass`. `MYPASS_WINDOWS_DATA_ROOT` is a debug-only absolute root override for
  isolated tests; release builds ignore it. All locations still come from `AppPaths`.
  DPAPI was chosen over Credential Manager to support bounded file records and protected atomic
  replacement. Current-user DPAPI uses `CRYPTPROTECT_UI_FORBIDDEN`, never machine scope, with
  distinct public entropy `MyPass.shared.v1` and `MyPass.app.v1`; entropy is domain separation,
  not same-user isolation. Protected current-user/SYSTEM DACLs and ownership are checked by
  handle; reparse points and multiply-linked records are refused. Invalid existing ACLs fail
  closed without falling back to plaintext or silently repairing permissions. Recovery is in
  `RUN.md` W6; host Repair cannot repair secret-store ACLs. Legacy plaintext endpoints are
  discarded and freshly published, never trusted or imported. Windows has no device unlock,
  no Windows Hello and no iCloud backend; ordinary master-password unlock remains available.
- **Windows bridge policy.** Before hello, the host checks the exact IPv4 loopback listener PID
  and its current-user SID; HMAC proof still precedes token transmission. This is a same-user
  peer policy, not publisher authentication. Same-user tampering and PID/port reuse remain risks.
  Registry host registration uses both 32-bit and 64-bit views of
  `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.mypass.chromehost` and
  `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.mypass.chromehost` unconditionally;
  `HKCU\Software\Chromium\NativeMessagingHosts\com.mypass.chromehost` requires an installed
  marker. Brave/Vivaldi/Opera fallback is unverified. HKLM is never written. The shared manifest
  points to `%LOCALAPPDATA%\MyPass\host\mypass-host.exe`, copied from `mypass-native-host.exe`.
  Startup publishes the endpoint/server before unconditional background hash repair/registration;
  mapped-image replacement is bounded and preserves the old bytes on failure. Removal touches
  only verified owned registry values/files, suppresses automatic registration for this run,
  and registers again next launch; explicit Repair restores immediately. Removal is settings-only.
- **Windows desktop.** Clipboard history/cloud exclusion formats precede CF_UNICODETEXT.
  `clear_if_unchanged` checks a per-write keyed content digest of UTF-16 text and our exclusion
  marker under the same open clipboard lock; sequence numbers never authorize clearing alone
  (Windows can synthesize formats on close). An identical re-copy retaining our marker may clear.
  Win+V/cloud exclusion needs owner observation. Lock/suspend and conservative display-off events
  feed the scheduler. Launch at login uses the owned MyPass value in
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, a quoted executable and `--autostarted`.
  StartupApproved stays OS-owned: any present/unknown record conservatively requires approval;
  saved intent stays on and moved paths heal without clearing Task Manager disable state.
  Autostart hides to tray only if the tray exists. The custom title bar has no Windows 11 maximize
  snap-layout flyout; keyboard and edge snapping remain available. WebView2 preflight uses the
  safe loader API and a localized native error before runtime creation.
- **Update asset selection.** Only supported OS/architecture pairs advertise updates: macOS arm64
  requires `MyPass-X.Y.Z-macos-arm64.dmg` plus `SHA256SUMS.txt`; Windows x64 requires
  `MyPass-X.Y.Z-windows-x64.zip` plus `MyPass-X.Y.Z-windows-x64.zip.sha256`. A missing payload or
  checksum suppresses availability. Checks inspect asset names, not downloaded checksum contents;
  the banner opens the validated release page and never downloads or installs binaries.
- **File dialogs.** The webview never supplies a path for an attachment, an attachment export or
  a CSV import. The dialogs open from Rust behind `mypass_app_lib::files::FilePicker`: picked
  attachments come back as single-use random tokens that `entry_save` swaps for the real path, the
  CSV chosen for a preview is remembered for one `import_csv_commit`, and `attachment_export`
  opens the save dialog itself. Only vault open and create take a path from the UI. Capabilities
  grant no `fs`, `shell`, `http`, `clipboard-manager` or `global-shortcut` permission to any window
  (pinned by `capabilities_grant_no_fs_shell_or_clipboard_read`).
  A build manifest and per-window command ACLs grant each window only its UI commands.
- **Shell.** Decisions are plain functions, the Tauri glue is thin: `shell.rs` (settings effects, close
  and quit rules, login-item reconcile, `WindowOps`), `tray.rs` (icons and panel materials), `hotkeys.rs`
  (plan, `HotkeyRegistry` seam), `lifecycle.rs` (platform events into auto-lock, the quit flow,
  the external-change watcher, `ShellEffects`) and `bridge.rs` (the browser bridge: pairing window and unlock-focus rules, start and quit, over the `BridgeEvents` seam; `commands/browser.rs` holds the `browser_*` commands) and `i18n.rs` (the shared catalogs, `{0}`
  substitution, English fallback) and `navigation.rs` (a webview may navigate only to the app's own origin) and `app_icon.rs` (the light or dark app icon selected by `appIcon`, with System following the OS appearance: the Dock tile through `Platform::app_icon` on macOS, the window icons on Windows (the small one through Tauri, the big taskbar and Alt+Tab one through `mypass_platform::windows::TaskbarIcon`); Finder, Explorer and pinned shortcuts keep the light bundle icon); only `shell_runtime.rs` touches the runtime. Webviews hold
  `core:event:default`, so no Rust listener acts on a webview-emittable event: every trigger is
  a Rust call (session observer, platform sink, tray, window or run-event callback). The tray
  icon is built in Rust. Left and right button releases on macOS and Windows toggle the same
  panel for application actions. It follows the OS appearance and uses tray-only commands to
  resize and hide. Work for the main
  thread is posted with `run_on_main_thread` and never awaited; callbacks that would lock hand the
  lock to the scheduler (`lock_via_scheduler`). The quit flow (first, when the main window reported a dirty
  editor through `app_set_editor_dirty`, the Quit / Cancel prompt `confirm_discard_edits`, where
  Cancel changes nothing and shows the main window; then `on_exit_requested`: `begin_quit`, then
  `flush_blocking(5 s)`, then `quit_decision`, Cancel re-opens the session) runs on a
  worker because it blocks on a dialog: `ExitRequested` is always prevented and a confirmed exit
  calls `exit` again through `ExitGate`. The effect runner is called off the main thread under the
  settings gate and never takes it.
- **Languages.** The app ships `en`, `uk`, `ru` and `de`: the UI catalogs `src/lib/i18n/locales/<lang>.json`
  (one flat key-to-ICU-message map per language, the same key set and placeholders in every file, every key
  referenced from a `t("literal")` call in `src/` or listed as native-side in `src/i18n.audit.test.ts`), the
  macOS `src-tauri/resources/macos/<lang>.lproj/InfoPlist.strings` bundled through `tauri.macos.conf.json`
  and `CFBundleLocalizations` (`src-tauri/Info.plist`, verified by `scripts/release.py`), and the
  `mypass_session::settings::Language` setting (`system` or one language, typed into `bindings.ts`). The
  fallback chain is the chosen language, then English, then the key itself, in the webview (`t`) and in the
  native shell (`src-tauri/src/i18n.rs`, which embeds the same JSON catalogs). `system` maps the first
  system locale by its primary subtag (`uk*`, `ru*`, `de*` such as de-DE, de-AT, de-CH; anything else is
  English) in both `resolveSystemLanguage` and `i18n::language_for_locale`. A new language means all of those
  places plus the guards. A catalog key nothing references is deleted from every catalog
  (`src/i18n.audit.test.ts`), so the key set only holds live strings. The extension keeps its own
  catalogs.
- **UI.** The Svelte UI talks only through the generated `src/lib/bindings.ts`; tests run on a fake backend
  (`src/test/fakeBackend.ts`) that is type-checked against those bindings. Secrets held by stores are
  cleared on close, save and lock, and the single `{@html}` site renders sanitised markdown. The main
  window reports whether its editor holds unsaved changes (`app_set_editor_dirty`), and the quit flow
  asks before discarding them.
  The main window has no toolbar. `Shell.svelte` lays out three full-height panes, each topped by a
  `PaneHeader` that drags the window. The shell gives it `--inset-left` and `--inset-right`, so the first
  visible pane clears the macOS traffic lights (`trafficLightPosition` in `tauri.macos.conf.json`) and the
  last one the Windows caption buttons. The banners sit at the bottom edge for the same reason.
  `VaultFooter` (Deleted, Lock, Settings) sits under the sidebar, or under the list while the sidebar is
  hidden. Below 900 px the sidebar hides by itself without changing the stored choice.
  List rows carry only what `EntrySummary` holds: for a card the last four digits, brand, parsed
  expiry and unprotected holder. Live codes in the Codes view come from
  `entry_totps`, in batches of up to 256 visible rows (the detail uses `entry_totp`), so the TOTP secret stays
  in Rust. Polling stops while the window is hidden and a code goes at the expiry the backend names.
  The Security badge counts the flagged logins. While Security is open with no entry selected, the detail pane
  holds `SecurityPane.svelte`: a dashboard with one tile per problem the backend reports (reused, weak, no
  password, insecure website) plus possible duplicates, and an "all good" state when there is none. A tile sets
  `navigation.securityFilter`; the list shows only those logins, with a chip that clears the filter, and names
  each row's problems, the filtered one first. Tile counts come from the same rows as the list. Possible
  duplicates have a tile but do not raise the badge, because a duplicate need not be flagged.
  The duplicates tile opens `PossibleDuplicates.svelte`, one pair at a time side by side in the detail pane,
  stacked when the pane is too narrow for two columns (a container query). `entry_duplicate_differences` names
  the withheld fields that differ and answers only for a live duplicate pair; it never returns a value. A value
  is read with `entry_reveal` after a click and dropped on hide, lock, a hidden window, a minute without focus
  and when the pair changes. Merging needs a finished comparison and is bound to what the screen showed: both
  entries, their revisions and groups, and the same unlocked session. Any change in between refuses the merge.
  Shared primitives live in `src/lib/ui` (`Card`, `FieldRow`, `PaneHeader`, `EmptyState`, `Banner` and the
  controls); colours, radii and spacing come only from the tokens in `src/app.css`.
  The editors, settings panes, unlock screens, dialogs and the tray panel are built from the same primitives.
  On Windows a narrow editor header starts below the caption buttons (`--caption-height` from `Shell.svelte`,
  pinned by `src/scaffold.test.ts`; the `windows-editor-restore-*` shots check the geometry).
  Settings → Browser holds the passkey proxy toggle and folds diagnostics: a browser's last report opens by
  itself when it names something to fix, and a failed or stale registration is shown above the fold.
  `browser_proposal_take` is the one command that hands a browser's proposed password to the webview, once, after
  the user opened the proposal; like typed input it may land in an encrypted editor draft. `browser_status` never
  returns a secret or a hash.
- **Settings gate.** Settings are reachable only while the vault is unlocked, enforced in the backend. Every
  settings-window command that reads security-relevant settings or state, changes a setting or runs a pane action
  (`settings_get`, `settings_update`, `settings_login_item_status`, backups, the `browser_*` pane commands,
  `device_unlock_status`, `device_unlock_configure`, the `sync_*` commands, `update_check_now`, `vault_location_*`) calls
  `commands::ensure_unlocked` as its first statement (after `into_secret`) and answers `Locked` or `NoVault`
  otherwise. `acl_tests.rs` classifies every settings-window command as gated or open with a reason and pins the
  gate as the first statement. `SettingsChanged` carries only `PublicSettings` (theme, language, shortcut hints,
  the update flag), also available through `settings_get_public`. Secondary-sync and pairing events carry no
  payload. Unlocked settings panes re-query gated reads. The main window queries `browser_pairing_status`
  in any session state. Unlock screens use the read-only `device_unlock_offer` for the button and its label.
  The main window may list and remove recent vaults on the unlock screen; removal while locked or vault-less
  changes only that list. The settings window shows a placeholder with an `app_show_main` button while locked
  or vault-less, drops the full settings, and refreshes the public snapshot. Settings, device unlock and
  secondary sync discard pane responses from before a lock. Settings updates, secondary disconnects and device
  unlock configuration recheck the original unlocked session at the write.
  - **Residual risk (owner-accepted).** Settings are global app settings, not vault data: anyone with access to the
    OS session can still create or open another vault and change them there, or edit `settings.json`. The gate
    protects against casual access through the UI of a locked app.
- **Touch ID first.** The main window and tray read the live device-unlock offer on show and on the
  payload-free `device-unlock-changed` signal. With live biometrics, the unlock card prompts on show
  when focused, excluding a lock in the foreground until the window is shown again. The popup reads
  `unlockOptions` when opened and on its locked poll, and sends at most one automatic request per
  opening. Automatic requests use the biometrics-only policy. Explicit device-unlock buttons may
  use the broader policy selected by the settings.
  The Rust `PromptCoordinator` keeps the native slot until evaluation returns. A lock, unlock or
  vault switch revokes the result's session authorization independently of the slot. Automatic
  requests also observe `AUTOMATIC_PROMPT_DEBOUNCE` (2 s after a prompt ends).
  The session counts rejected prompts across all surfaces. Three failures require an explicit
  retry or the master password. Terminal device errors suppress device unlock for that locked
  vault. The count and terminal state reset on unlock or vault switch. The popup observes the
  outcome of a prompt from a closed popup through its locked poll.
- **Extension appearance.** `extension/shared/design.js` installs the app's light and dark tokens in
  extension documents and inside closed page roots. `shared/entry-visuals.js` mirrors the desktop
  avatar palette and hash. The extension suites pin both against the app sources. Document pages
  follow the extension appearance setting, and in-page controls follow the system scheme. The
  popup searches across the vault, while site matches come from the active page. The checkout
  approval displays the full page host and recipient host, including nonstandard ports, before the
  card choice. The screenshot lab covers the popup and page sheets in English and German.
- **Browser bridge.** Three hops: the extension talks to `mypass-host` (native messaging, one host process per
  message), the host to the app's loopback server (`127.0.0.1`, `mypass_bridge::server`, thread per connection, no async
  runtime). The host never links the session, core or KDBX crates. Each launch draws a fresh token and port and
  publishes them as an endpoint record in the team-restricted Keychain store for signed macOS
  builds (0600 `AppPaths::secrets_shared` file store for unsigned development); the pairing hashes
  live in the app-only Keychain and the host can never read them. A connection
  starts with a handshake: the host sends a hello with a fresh nonce, the server answers with an HMAC proof over
  the token, and only after the host verified it does the host send a token-bearing request, so a squatter on a stale
  port never receives the token. Unauthenticated connections have an absolute deadline. The gate order is quitting,
  pairing, then locked. Gating `match`es stay exhaustive (no wildcard arm), so a new request type is a compile error
  until it is classified. Team-signed macOS builds store the endpoint in a Keychain item
  trusting the app and host team requirements and register the host inside the running bundle.
  Before sending a token-bearing request the signed host resolves the loopback listener PID via
  libproc and checks its app code requirement with Security guest-by-pid. Unsigned development
  uses the 0600 file store and the Application Support host copy (diagnostics: `developmentFile`),
  retaining the same-user endpoint/host-replacement exposure. Signed-build residuals: PID reuse
  between lookup and verification, and the check-then-create Keychain ACL race; the earlier shared
  Keychain access-group idea was dropped.
  The popup starts pairing automatically and can pair while the vault is locked. A lock transition dismisses
  the code. Paired popups can unlock through the existing app-core password and macOS device-unlock operations.
  From the fifth wrong password the bridge applies an in-memory, monotonic backoff starting at 30 seconds and
  doubling up to 900 seconds. A successful unlock clears it. Popup device unlock permits one prompt
  in flight and ignores requests within two seconds of the last prompt start. macOS enforces its
  own authentication lockout. The popup clears the password field on submit.
  The native host relays raw JSON values through zeroizing buffers, inserting its token without
  decoding the password. The app decodes popup passwords directly into a zeroizing string and
  passes them to the session in a `SecretString`. Serde can retain temporary scratch copies of
  escaped passwords, and browser, OS and standard I/O buffers can retain copies. Logs and reply
  details carry no master password.
  The host handles `launchApp` locally, before the relay handshake. On macOS it prefers the bundle containing
  the registered host. For an installed host copy, the app writes `app-location.json` in `AppPaths::host_dir`.
  On macOS, the host checks the bundle's Info.plist for the MyPass bundle identifier. A same-user process can
  replace the record with a path to another executable with an accepted MyPass name or a bundle claiming
  that identifier, which the host could then launch.
  - **Residual risks.** Pairing while locked requires the code shown by the app and can proceed
    without the master password. Anyone with access to the unlocked OS session can pair another
    browser profile. That profile can access vault data after the owner unlocks and can try
    passwords at the bridge's throttled rate.
- **Social sign-in.** `mypass_session::sign_in` stores the method on a login as the custom fields
  `MyPass.SignIn.provider` (google, facebook, apple, microsoft, github, x, passkey, password),
  `MyPass.SignIn.lastUsed`
  (RFC 3339), `MyPass.SignIn.host` (the page host, when recorded) and `MyPass.SignIn.edited`
  (the revision of an explicit change or clear in the editor). It reads `twitter` as an alias
  of `x`. The bridge requests `recordSocialSignIn` and `getSocialSignIn` (`handlers/social.rs`)
  are paired and refused while locked; https only and PSL-matched like credentials. The bridge
  requires explicit confirmation to set or change a social method or create a root Login titled with the
  registrable domain. With remembering on, a successful passkey get approval records `passkey`
  on the owning entry for the validated origin host. When the bridge returns an HTTPS credential
  response containing a password, it records `password` on the selected Login for the page host.
  Recording happens before the extension attempts to fill the page. Direct credential use records
  a fresh millisecond timestamp. The lookup prefers the exact-host record
  with the latest sign-in timestamp. Click and frame records can refresh the existing method for the same provider
  on the exact host at most once a day. A `source: frame` record follows a trusted pointer over a
  provider's own button frame, e.g. `accounts.google.com`, within 1.5 s before the page lost focus
  to it. With `rememberSocialSignIn` off both answer
  `enabled: false` and nothing is written. The setting reaches the extension in every
  `socialSignIn` reply and in `passkeyProxyStatus.rememberSocialSignIn` while unlocked (the status poll a popup
  open triggers). While locked or vault-less the field is absent and the service worker keeps its cached mirror.
  The service worker mirrors reported values into `chrome.storage.local`, and open pages follow the
  change (off removes the ring and stops reporting, on looks up again), and while it is known off
  page lookups are answered locally for at most a minute before the bridge is asked again. The
  extension (`shared/social-sign-in.js`) records only trusted clicks in the https top frame.
  Clicks without an exact-host match for the same provider stay in the browser profile as
  unconfirmed observations across locks and vault switches. Records expire after 90 days from
  the last click and are capped at 200 hosts. The worker skips hosts on the per-browser never-ask
  list (at most 500 hosts). A click on the provider already confirmed for the exact host drops a
  pending observation for another provider. Turning the setting off clears the observations.
  An enabled, unlocked lookup drops an observation that already matches the confirmed provider
  on the exact host or predates the winning passkey or password use on that host. It returns any
  remaining observation for that host as `unconfirmed`.
  The extension draws a dashed ring for that observation, with trusted-click controls to confirm
  or dismiss it. A confirmed social method or passkey gets a solid ring if its button is found.
  Password fills have no page ring. Both rings use a closed shadow root under
  `<html>` and are scoped to the exact host (the popup can still show a method from another host).
  The confirmed label tries above, below, then the top-right border before hiding when none
  fits, and pages with more than 256 interactive controls show only the ring.
  Confirmations from the ring and popup while locked wait up to 10 minutes in
  `chrome.storage.session` and replay after unlock.
  Turning the setting off or transitioning from unlocked to locked clears the queue.
  Queued confirmations carry no vault binding, and the worker sees lock state only through bridge replies.
  A vault switch that the worker does not observe as a transition from unlocked to locked (within
  one continuous locked period, or while the app was unreachable or restarting) can replay an
  unexpired queued confirmation into the vault that is unlocked next.
  The popup offers Remember, Not now, and Never for this site for a pending observation. Remember
  offers a login picker when several logins match. Not now dismisses the observation and Never
  also adds the exact host to the never-ask list.
  Popup credential summaries carry the provider mark for any listed login with a method. Inline
  summaries carry the mark only when the login's recorded host matches the page host.

  The social save card can appear in a visible HTTPS top-frame document on the exact host after
  a click up to 10 minutes old. A new document can qualify in any tab. The originating document
  can also qualify when focus or visibility returns after the initiating OAuth popup click.
  Storage notices and worker retries wake the page. Each attempt reads the current exact-host
  observation from `chrome.storage.local`, so the newest stored click takes precedence. An OAuth
  return must match its initiating click. The worker checks the exact observation and requires a
  fresh paired, unlocked `getSocialSignIn` reply with remembering enabled, a vault binding and
  `hasMatchingLogin: false`. Any matching Login suppresses the card, including a Login without
  a password or sign-in method. The worker skips hosts on the never-ask list. If the page hides
  during the lookup and declines the show, its next visible attempt rereads storage and repeats
  the lookup while the trigger still qualifies.

  Passkey sheets have first priority, followed by autofill offers and then the social save card.
  A blocked card can retry eligibility when the higher-priority sheet clears. The worker records
  one show per click across tabs after the shared page sheet reports the panel visible. A
  higher-priority sheet can close the card during receipt persistence and the receipt still counts.
  Save and Never for this site require a trusted click and 500 ms of stable visibility. The shared
  guard retires the card if visibility tracking is unavailable or the panel stays unseen for 1.5 s
  after mounting. The card expires after 60 s. Close, Escape and expiry leave the observation
  available in the popup.
  Not now dismisses the observation. Never for this site also adds the exact host to the never-ask
  list. Save sends a paired card confirmation with the binding from the lookup. The bridge
  checks the instance and unlocked vault incarnation under the session lock before updating a
  matching Login or creating a root Login for the site's origin. A Save refused for a locked
  vault or stale binding reports "MyPass is locked" and closes. The observation stays available
  in the popup and the card path never queues a confirmation.

  - **Residual risk (owner-accepted).** The page owns the DOM and can observe the solid ring, the
    dashed ring and its controls. The same host can learn which provider was used there last time.
    Sibling hosts' methods and methods picked in the app are never revealed to a page.
    Page CSS can restyle or hide the dashed ring's controls and lure the user into a trusted click on ✓ (clickjacking).
    The spec deliberately omits a visibility gate because the worst outcome is confirming the provider the user
    actually clicked on that exact host (possibly creating the site's root Login) or dropping that observation,
    with the provider and host fixed by the observation.
  - **Save card residual risk (owner-accepted, 2026-12-06).** The page can observe the host
    inserted under `<html>`. The closed shadow root hides the card contents from ordinary page
    scripts. The insertion reveals that MyPass is unlocked and has no Login matching the site.
    See also the Autofill offer residual risk below, where insertion reveals a matching Login.
  - **Browser-profile plaintext.** Unconfirmed observations store the host, provider and timestamps
    in `chrome.storage.local`. Content scripts can read the map, so a compromised renderer on
    any site could read every host's observations (ordinary page scripts cannot), under the same
    threat model as passkey residual risk 6.
- **Autofill offer.** Settings → Browser owns `offerAutofillSignIn`, enabled by default for new
  settings and upgrades. The paired bridge's read-only, non-activity `getAutofillOffer` lookup uses
  the full HTTPS URL and the Rust credential matcher, projects the titles and usernames of Logins
  with passwords in match order, and qualifies selection handles with the bridge instance and vault
  session. Only an unlocked, enabled reply can show a card. The worker mirrors explicit booleans from paired, unlocked
  status and offer replies to `autofillOfferEnabled` and reloads the mirror at startup. A recent
  disabled value suppresses lookups for up to 60 seconds from the cached check.

  Only the active, visible HTTPS top-frame document can show the card. The content script makes
  one attempt for an unambiguous supported native login form with a native submit control,
  an effective POST method and empty writable credential fields. Trusted edits to text-like fields mark the form from
  `document_start`, including when the edited field is later cleared or replaced. A late SPA form
  can qualify on the first attempt. A background tab or unfocused window defers the attempt once.
  The next trusted focus or visibility event while visible retries only while the same route and
  empty form still qualify. Dismissal, pagehide and changes to an attempted route retire the
  document's offer. Passkey sheets take priority at the worker and in the page.

  The closed shadow root under `<html>` shares the passkey visibility guard. Sign in and persistent
  dismissal require a trusted click and 500 ms of stable visibility, with a 1 CSS px tolerance and
  a 100 ms maximum frame gap. Missing visibility support or no visible panel within 1.5 s retires
  the offer. Sustained occlusion after the panel becomes visible also retires it after 1.5 s.
  The card expires after 60 s and does not take focus on entry. The worker keeps offers
  only in memory, binds them to tab, top frame, document, URL and origin, and consumes each selection
  once. A missing show acknowledgement retires the record after 1 s. Site exceptions persist in
  `autofillOfferNeverHosts` as the newest 500 distinct canonical exact hosts, ignoring ports and
  trailing DNS root dots. The toolbar popup's More menu can clear these exceptions. A failed write
  leaves a localized message with Close for the current document.

  After a valid click, native fill rechecks the instance, session, setting, Login type, nonempty
  password and URL match. Only a correlated reply can write to the captured controls. Checks before
  each write and submission reject edits, replacement controls and routing changes. The offer can
  click the original enabled native submit control on the current form if its effective action is on
  the exact HTTPS origin, its method remains POST and its effective target is the current context.
  An omitted or invalid method defaults to GET, unless the submit control overrides it with POST.
  A recognized same-form OTP field needs a live code for submission. Ambiguous code fields are
  left for manual completion. Field icons, inline and toolbar fills retain their
  own settings and behavior.

  - **Residual risks (owner-accepted).** Before a click, the existing field icon depends on the
    page's fields and local preferences. The offer's host appears only on a match, so a site can passively learn that a matching Login exists. It can observe
    host geometry, which may reveal details about the list. Summary text appears as CSS generated
    content in the closed shadow root, so `window.find()` cannot match it. A compromised renderer
    can read it. The page can remove or cover the card. Occlusion reports lag by about 100 ms plus
    a frame, and the guard can miss motion between samples and pinch zoom that leaves layout
    rectangles unchanged. After a fill,
    the site can read the field values and run handlers. The native form destination check cannot
    constrain those handlers. The exception list reveals opted-out hosts to the browser profile.
  - The worker revokes offers after observing a lock, disable, lost pairing or native transport
    failure. The app does not directly push lock events to the extension, so an already visible card
    can linger until the next status poll, other native reply or expiry. Native checks refuse new
    reads from stale offers after lock or vault replacement. A lock after native resolution cannot
    recall data already resolved. The worker and content script drop replies when they observe a
    revocation or the form intent has expired. If a reply expires after 60 seconds or fails the
    page recheck, the bridge may already have recorded entry use and a password sign-in.

- **Browser login fill and save.** A trusted inline Login choice fills the clicked field and the
  one eligible companion in the same native form, or the nearest unambiguous formless group within
  four ancestors. Each write rechecks the document, route, visible writable control, live role and
  group. A clicked current-password field may have a unique replacement in the same form by id or
  name and role. A companion must be the original control. A nonempty companion is preserved unless
  it still holds the extension's previous fill and has had no trusted edit since. Saved credentials
  never go into new or confirmation password, checkout, or OTP controls through a Login choice.
  Selecting a code from its own icon keeps the separate code-only action. Inline Login selection
  leaves submission to the user. The worker remembers a username-only selection id and source URL
  for 90 seconds, up to 128 tabs in memory. An observed lock or pairing change clears it, and so does
  a trusted edit of the username it filled. The bridge
  promotes the selected account for a password step only when both HTTPS URLs share the same
  PSL-based matching site and the account is still a valid matching Login with a password.
  A toolbar fill goes to the document the popup opened on, also when that document has rewritten its
  URL on the same origin meanwhile. The bridge matches the Login against the URL at the click.
  The visible tab can discover open shadow roots once per second and on debounced mutations. One
  walk inspects at most 4,096 elements across light and shadow DOM, observes up to 24 open roots,
  and descends at most six shadow levels. Detection and fill run within the control's root,
  including the shared checkout, OTP and registration identity classifiers. Closed roots are
  opaque. The inline Unlock action tries the extension toolbar popup in the active, focused tab's
  window, then uses the existing desktop unlock request if Chromium refuses it. The website never
  hosts the master-password input.

  An ordinary sign-in or password change needs a trusted same-form submit gesture, live activation,
  and a password that still matches the last trusted edit or MyPass generator write in that
  control. Each gesture is consumed once. A password change compares the new password, with any
  visible confirmation fields agreeing. The worker keeps a capture for up to 20 seconds and
  checks again when the landing document reports in. It starts at 650 ms and requires a loaded
  document with the password form gone. A visible submitted credential with
  `aria-invalid="true"` or a recognized visible rejection retires the capture.
  The paired, unlocked bridge checks the submit and landing sites against the Public Suffix List
  and compares the submitted password with live URL-matched Logins. Email-like usernames compare
  case-insensitively. A change without a username can resolve to a recent selected Login, the sole
  candidate, or the unique candidate matching the submitted current password. Unchanged values
  and ambiguous matches yield no prompt. An unknown username yields Save. A changed value for a
  unique Login yields Update password. Both decisions bind to the bridge instance and unlocked
  vault incarnation. An update also binds to its entry. No stored credential data comes back.
  The worker keeps the captured values and gives the isolated top-frame script only a sheet id,
  Save or Update, the submitted username, the submit host and a deadline. The page asks on load,
  route change or focus. MyPass mounts the card in a closed shadow root on the verified HTTPS
  landing document, with the password form gone and no recognized rejection. The order is passkey,
  autofill offer, social sign-in, payment card, then password save. Save, Update and Never require
  a trusted click and 500 ms of stable visibility. Not now, Close and Escape can dismiss immediately.
  MyPass offers the page card once, for at most 60 seconds from submit. A navigation, an observed
  lock or unpair, or a higher-priority sheet retires it. The badge and toolbar popup remain as
  fallback. Both surfaces use the same single-use confirmation and recheck the page and binding.
  The desktop editor checks the vault incarnation inside the write, including
  when it restores a binned Login or recreates a purged Login. Updates retain the old values in
  history according to the vault's retention settings.
  Login prompt passwords and bindings stay in the worker's memory, at most 32 prompts for up to
  120 seconds or until the worker stops. Session storage holds only the prompt id, kind, tab and
  expiry. A restart drops all login prompts, including registration prompts, and sweeps their
  metadata and any orphaned badge. Registration retains its signup-success evidence and opener.
  **Never for this site** covers both save and update for the canonical exact HTTPS host
  (`loginSaveNeverHosts`, newest 500). More actions clears it with the other site exceptions.

  - **Residual risk (owner-accepted, 2026-12-28).** The page can observe the card host inserted
    into its DOM. It thereby learns that the submitted password differs from the stored one or
    is not saved. The closed shadow root hides the card contents from normal page scripts.
  - **Other residual risks.** Sites control their sign-in UI and can hide failures or present them
    late or in an unrecognized form. The heuristic can suppress valid submissions. A hostile page
    can induce a real edit and submit. Browser internals and a compromised extension context can
    see captured submissions. The existing autofill offer can reveal a matching Login before
    interaction.

- **Automatic one-time codes.** After a user chooses a Login and MyPass writes its password, the
  next step can receive its authenticator code. The extension's `fillOneTimeCodes` setting defaults
  on. A failed settings read disables automatic codes. The worker takes the opaque `totpHandle`
  out of the bridge reply and waits for the password-write acknowledgement from the intended
  document. A username-only fill records the selected account for the password picker. The next
  password fill is the step that can start a code continuation. Choosing the Login from an OTP
  field's own menu fills that code explicitly and clears the previous continuation.

  `shared/automatic-code.js` keeps up to 128 wait records in worker memory for at most 120 seconds.
  Each belongs to the tab and frame that received the password. A top-level continuation can
  follow same-site navigation. A subframe continuation requires that same frame and a top
  document of the same origin. Closing or replacing the tab, an observed lock, unpairing or
  pairing change, disabling the setting, a newer fill, or a top-level navigation to HTTP or a
  different site according to the worker's host prefilter ends the wait. Before and after a claim,
  the worker checks the browser's live tab, frame, document id and URL. Navigating the claiming
  document while the request is in flight revokes the reply.

  `getAutomaticTotp` consumes a random, bridge-owned grant bound to the paired browser, unlocked
  vault incarnation, entry and source site. The bridge keeps at most 128 grants and expires them
  after 120 seconds on either clock. It requires the same registrable site and a live Login
  matching the destination's full HTTPS URL through the Public Suffix List. A different vault,
  relock, expired grant or repeated request gets no code. The request records no use and does
  not reset the idle timer.

  The page looks for one empty authenticator field across the document and its discovered open
  shadow roots after the filled password step has gone. OTP detection requires positive evidence
  and excludes recognized SMS, email, backup and other unrelated codes. The field must be shown,
  at least 2 by 2 px and in the scrollable area. The finder checks visibility, role, identity
  and trusted edits again before writing. `shared/otp-boxes.js` supports 4 to 8 split boxes. The
  writer rechecks the widget between digits and follows replacements only inside its original
  container and form. MyPass leaves submission and the clipboard alone.

  - **Residual risks.** A hostile page on the matching site can present a convincing code field.
    Its page script can read and submit the code after the write. A compromised content-script
    renderer in the eligible document may claim the one current code. The worker's fast site
    prefilter compares the last two host labels. A navigation through a different registrable
    site under a shared suffix can preserve the pending wait, although the bridge refuses a
    claim on that site. The visibility check does not account for every cover or clipping
    shape. The app does not push desktop locks to the extension, so a lock after the bridge
    answered can race delivery to the document.

- **Address sections and phones.** `shared/form-sections.js` groups fields by autocomplete
  section and purpose, their labels and surrounding legends or headings, local containers,
  then repeated address fields. Both the toolbar and the inline menu fill the chosen section
  only. The fill rechecks the section before each write and skips the “billing same as shipping”
  checkbox. A country change can populate region and dialling-code menus before they are filled.
  `shared/phone-field.js` needs a unique option for the dialling code and uses the entry country
  to distinguish shared options. A valid +1 territory number works with its specific prefix or
  the general +1. A conflicting selected code leaves the phone field alone. Beside a blank dial field, the phone field
  can receive the separately formatted national number. The national number drops a domestic
  trunk prefix and preserves significant zeros such as Italy's. A single phone field gets the
  full stored number.

- **Payment cards.** `mypass_core::card` holds the pure card rules. `extension/shared/payment-card.js`
  mirrors digit normalization, Luhn, the plausible number (12 to 19 digits) and the expiry text
  rules. The brand prefix table lives only in Rust, so every brand the extension shows comes from
  a bridge reply. The paired bridge requests `listCards`, `fillCard`, `cardExists` and `saveCard`
  (`handlers/cards.rs`) are all answered `locked` while locked. Served `listCards`, `fillCard` and
  `saveCard` requests reset the idle timer, a `cardAlreadySaved` reply included; `cardExists` does
  not. `listCards` returns only brand, last four and holder for every live Card entry whose number
  normalizes to digits (cards are not URL-matched), under ids qualified by the bridge instance and
  the vault incarnation. The worker keeps rows with a four-digit tail, at most 50, for the menu.
  `fillCard` resolves an id only in the incarnation that issued it and records entry use only in
  the vault it read, without a sign-in method. The worker accepts a fill reply only with a 12 to
  19 digit number and drops a CVC that is not up to eight digits. Card numbers decode from the
  wire straight into a zeroizing string (`WireCardNumber`, no generic buffering) and are never
  logged or `Debug`-printed.

  One card-field role decision in `shared/card-form.js` (autocomplete tokens first, then en/uk/ru/de
  hints) serves checkout detection, login and registration discovery, the login save capture on
  submit, the autofill offer and every fill sink. Login and registration paths therefore skip
  controls it calls card fields, and each fill target is rechecked right before its write. Form
  reads go past controls that shadow form properties by name. A checkout group is one native card
  number field with an optional holder, expiry (combined or a month and year pair) and CVC in the
  same form or, without a form, in a nearby container. Four adjacent four-digit fields, or three of
  4, 6 and 5 digits, are one split number: the icon sits on the first, a fill writes one part per
  field (a number of another length writes none) and a capture reads the joined digits. Two whole
  number fields, or a split number beside a whole one, form no group. A number field whose label or
  name says gift, loyalty or membership card is no payment card and does not stop the group. A number known only from its label or name (no `cc-*` token) beside a password that is
  not itself a card field is the login of a card portal unless the scope also holds a `cc-*` peer,
  an expiry (a bare Month and Year pair included) or a card code. A masked field labelled with a
  card code word ("CVV (3 digits)") is a card field even without a number field and with conflicting
  login autocomplete. A masked field named with a card code word also qualifies in the absence of
  conflicting autocomplete. A generic "Security code" stays contextual. A birthday's Day, Month
  and Year (its own hints, `bday*` tokens, or a fieldset legend or group label such as Date of birth
  or Geburtsdatum, and their Ukrainian and Russian forms) never become card expiry parts. A
  bare Month and Year whose fieldset or group (otherwise the smallest container holding both)
  also holds a Day control are a date, never card expiry, because a card expiry has no day. A
  fillable explicit combined expiry or a fillable explicit Month and Year pair takes precedence
  over bare date fields; a lone explicit month or year never displaces a usable bare field. For
  competing bare fields, the number's fieldset takes precedence when it supplies a fillable field
  for that role, and a bare combined expiry and a bare Month and Year pair cover each other
  there. The field icon sits in the card number field of an
  HTTPS top-frame group. Its menu lists the cards while unlocked and offers only unlocking while
  locked, and nothing about cards reaches the page before the menu opens. The menu draws each
  card's brand, last four and holder as CSS generated content in its closed shadow root, with an
  `aria-label` on the row, so find-in-page cannot match a card the user did not pick. The worker
  delivers a list or fill reply only under the card authorization it was asked under. An observed
  lock, a pairing change, a native refusal of the current request's pairing or turning
  `showCards` off changes that authorization. A reply that predates the change carries no card
  data (`card_stale`). When the worker sees a lock, it signals top frames to dismiss open picker
  rows and retire pending selections. The signal carries the time the lock was observed, so a
  signal delayed past an unlock closes only rows requested and selections made before that
  lock. A failed tab enumeration leaves the signal pending, and the next locked reply (the
  status refresh included) retries it. Locked, unpaired and disabled card replies also retire
  pending selections. An obsolete fill's `card_stale` reply leaves newer choices pending.
  The chosen card goes to the isolated content
  script, and only the latest choice fills, into the controls captured at the click, while the
  document, URL and group still hold. Fill skips empty or unrepresentable values. The CVC is filled only when the
  entry stores one, and a free-text expiry goes only into a combined field that can hold it.
  `showCards` (default on) gates the icon, the fill and capture, and the autofill settings must
  load successfully first: a failed read keeps cards off.

  No CVC is captured from pages or saved by the extension. The bridge returns a CVC only in a
  `fillCard` reply for an entry that stores one. The content script's password visibility tracking skips the fields the
  card role decision calls card fields, so it never reads or fingerprints a masked CVC. A trusted native submit with live user activation, or a trusted click on
  a recognized localized pay control in the group, captures a plausible number, the holder and an
  `MM/YY` expiry (read from every shape the filler writes, compact `MMYY` and `MMYYYY` included,
  which the Rust expiry parser accepts too). The worker collapses holder whitespace, removes control and format characters,
  and omits the holder if it cannot be saved as a clean line of up to 256 Unicode characters.
  A number unchanged since MyPass filled it is skipped, and the same number is
  captured at most once per two seconds in a document. The worker keeps the newest capture per
  tab, evicting the oldest beyond 20 tabs, in memory and in `chrome.storage.session`
  (`paymentCardPending`, beside the last observed vault state `paymentCardLockState`), never in
  `chrome.storage.local`, and never changes the session storage access level. A capture is dropped on any of these:
  - an observed unlocked-to-locked transition. A capture taken after the worker observed the
    lock survives a locked landing. If the worker last saw the vault unlocked and missed an
    auto-lock before capture, the landing's locked reply drops the capture;
  - a pairing change or `showCards` turning off;
  - closing or replacing the tab;
  - a landing lookup that finds the same capture already saved under its current authorization;
  - a landing on a site in the never list;
  - the visible receipt of its save card;
  - dismissal of a sheet before it was seen;
  - the retirement of a mounted sheet at or after its deadline;
  - 600000 ms after capture (the 10-minute eligibility window is exclusive at its end).

  A landing is a same-tab HTTPS top-frame document or History API change to another origin plus
  path, prefiltered on the last two host labels in JavaScript. A reload, a query or a fragment
  change never counts. The worker then sends `cardExists` with the normalized number over the
  authenticated bridge. Rust decides the same site through the Public Suffix List, falling back to
  the exact host when the list gives no registrable domain. It answers only the same-site flag,
  existence, the site, the brand and, for a new card, a vault binding. The `cardSaveShow` message
  to the isolated content script carries routing and sheet ids, brand, last four, expiry and
  deadlines; number, holder and binding stay in the worker.

  The save card (`shared/card-save-sheet.js`, "Save this card?") mounts through `mountPageSheet`
  in a closed shadow root under `<html>`. Save and Never need a trusted click after 500 ms of
  stable visibility, an unseen panel retires after 1.5 s and the card's actions end 60 s after
  the worker prepares it. Its first visibility receipt consumes the capture, so a card shows at
  most once. A card pushed aside
  before it was seen (`preempted`) keeps the capture and is retried when the higher-priority sheet
  ends. Priority is passkey sheet, autofill offer, social save card, then the card save card. The
  page asks the worker on load, on a route change and on a correlated worker `cardSaveRetry`,
  each at once, and on a trusted focus or visibility return. A route change includes a query or
  fragment rewrite of the same path. The focus and visibility triggers are throttled to once per
  30 s per document. A show declined while hidden or behind a higher-priority sheet keeps one
  trailing retry, which waits until 30 s after the last request. A same-path query or fragment
  rewrite while that retry is pending keeps its throttle window instead of asking at once. Save sends `saveCard` with the binding. The bridge checks it under the session
  lock and answers `cardAlreadySaved` without writing for a live card with the same digits,
  `cardSaveStale` for another vault and `locked` while locked (both shown as "MyPass is locked").
  Otherwise it writes a root Card entry titled `Brand •••• last4` (or `Card •••• last4`) with
  number, holder and expiry and no CVV. Never for this site adds the registrable site, which
  covers its subdomains, to `paymentCardNeverSites` in `chrome.storage.local` (the newest 500
  sites). A capture on such a site is refused. The popup's More menu action **Clear sign-in,
  autofill, password save and card exceptions** clears the list together with the sign-in prompt and
  autofill offer and login save exceptions.

  **Hosted-frame fill.** In the toolbar popup, **Fill card in payment
  frame** appears when the active HTTPS tab has another HTTPS origin in a frame. The popup names
  the top page and the intended recipient separately,
  including nondefault ports, before the trusted card choice. It also names every other origin
  whose frame holds the recipient. It lists cards only in extension UI.
  The discovery message contains only frame routing, a short-lived ticket and its deadline.
  It is sent before reading card authorization and is the same at every vault state. Discovery
  uses the existing all-frame content script, tab and webNavigation access. It refuses non-HTTPS
  URLs anywhere in the ancestor chain, inactive or errored documents and unsupported frame types.
  The target checks its effective origin, Chromium's ancestor origins, visibility and dimensions.
  An opaque sandbox, an inherited-origin URL and an unsupported visibility check fail closed.
  A hosted frame can fill a recognized checkout or a single recognized card control. No capture
  or save runs in a hosted frame.

  The worker keeps one in-memory approval per popup document. It binds the tab, top document,
  ancestor documents, exact frame documents and origins, and the worker's card authorization.
  Only a card offered in that approval can be chosen. The worker consumes the approval once and
  its lifetime is at most 60 seconds. Distinct single-field roles can share one approval only
  among siblings of the same origin and parent document. The popup states how many frames it
  will fill. Each sibling gets only its value, including only a month or only a year for separate
  expiry fields. A CVC is sent only if stored. Mixed origins are distinct choices.

  The worker rechecks the active tab, browser document chain, card setting and authorization
  after card resolution, and checks each recipient's original form and visibility. A fresh
  authenticated card list must still contain the exact incarnation-qualified id before
  delivery. The worker sends values to exact frame and document ids and rejects delivery
  three seconds after starting card resolution. Navigation, observed locks, unpairing and turning
  cards off drop the approval. Cancellation is sent to any chosen recipients with pending work.
  Each recipient consumes its ticket and checks the origin, ancestors, route, original form and
  controls, deadline and a fresh Chromium visibility sample again before each write. Hosted card
  values stay in memory and do not enter extension logs or storage.

  - **Hosted-frame residual risks (owner-accepted, 2026-12-28).** After a write the named
    processor can read and forward its values. A desktop lock or native unpairing after the
    final bridge check can race the write. A cancellation delivered after a write cannot recall
    that value. A cross-origin ancestor
    can change visibility between Chromium's visibility sample and the write. A field that changes
    during the fill may leave earlier writes in place. Closed shadow roots, ambiguous fields and
    pages that withhold ancestor origins can prevent fill.

  - **Residual risks (owner-accepted, 2026-12-19).**
    - After a fill the page reads every filled value, the CVC included when one is stored.
    - The page can observe the save card host inserted under `<html>` after landing (the merchant
      already knows the number; see also the social save card note). The insertion reveals what
      the preceding lookup found: MyPass was unlocked and the card just used was not in the vault.
      That result can be stale by the time the card mounts.
    - The 10-minute window governs eligibility, not deletion. Cleanup relies on an alarm at the
      earliest deadline, a sweep when the worker starts and removal when a landing sees an expired
      capture. If the alarm or a storage write fails, the number can stay in
      `chrome.storage.session` past the cutoff until a later sweep, while it can no longer be
      offered. After the visible receipt the number is held in memory by the worker's sheet
      record. The 60 s deadline, set before the mount, cuts off the card's actions; it does not
      bound retention. The record drops the number when the sheet retires, on an action, a
      navigation, a lock or a scheduled timer callback at the deadline, so it can briefly outlive
      the deadline. A claimed Save also holds its own copy of the number while its native request
      is in flight. Both can extend past the 10-minute cutoff.
    - The session storage access level stays `TRUSTED_CONTEXTS`, so the `chrome.storage.session`
      API is not exposed to content scripts. This is an extension API boundary, not protection
      against a compromised renderer or browser process.
    - The success heuristic can offer a save after a failed payment that still navigated to
      another path of the site.
    - A show declined while the page was hidden or behind a higher-priority sheet can be delayed
      by up to about 30 s by the activation throttle.
  - **Lock state across a worker restart (owner-accepted, 2026-12-20).** The worker persists the
    last vault state it observed as `paymentCardLockState` in `chrome.storage.session`, beside
    `paymentCardPending` and at the same access level. Its first store access after a restart
    restores it, and each transition runs in the capture store's order. An unlocked-to-locked
    transition records `clearing` before removing pending captures and persists `locked` after
    removal succeeds. Store operations retry unfinished cleanup before using or accepting a
    capture, including after a worker restart or a later unlocked reply. A lock observed after a
    restart (for example during a 3-D Secure detour) therefore still clears a capture taken while
    unlocked. Successful
    card lookup, list, fill and save replies provide evidence that the vault was unlocked. The
    worker sees the vault only through bridge replies, so a lock and an unlock that both happen
    while no reply arrives are never observed, and the pending card survives them until it
    expires, the same class as the social sign-in queue note. A restart falls back to the last
    persisted state if writing the initial `clearing` marker or the `unlocked` state fails.
    While the persisted state cannot be read, every store operation fails closed: no capture
    is accepted, offered or kept in memory, and the next operation retries the read. A lock
    observed meanwhile is held in memory and applied to the recovered state, which clears the
    captures unless that state already says `locked`.
    The binding comes from the `cardExists` lookup
    right before the show, so a vault switch the worker did not observe offers the card for, and
    Save writes it into, the vault unlocked at show time.

- **Passkeys.** `mypass_core::passkey` holds the pure parts: request parsing and origin validation (`https` only,
  the rpId must be a registrable suffix of the origin host through the Public Suffix List, no IP literals, no
  localhost exception, so passkeys never work on `localhost`), the ES256 ceremonies (`perform_create`,
  `perform_get`; the key is a `PasskeySigningKey` that is neither `Clone` nor `Debug`), the hand-written emit-only CBOR
  encoder and the KeePassXC-compatible `PasskeyRecord` (the `KPEX_PASSKEY_*` custom fields; the private key is a
  PKCS#8 PEM in a protected field). One `has_passkey` predicate owned by core decides what counts as a passkey for the
  category, counts and badges. The bridge `PasskeyService` (`mypass_bridge::passkeys`) runs two phases: phase one
  (`passkeyCreate`, `passkeyGet`) only lists candidates and parks a pending item in the pending table (120 s TTL,
  16 per kind, no key material); phase two (`passkeyCreateConfirm`, `passkeyGetApprove`) re-resolves everything inside
  one session call. A lock bumps the service epoch, so a phase one that raced a lock never parks, and every phase two
  starts with `vault_matches(db)` (the root UUID recorded in phase one) before any check or write. A create is durable
  before the response (`flush`), and a failed flush rolls the entry back. The `passkey_proxy_enabled` setting (default
  on) detaches the extension's WebAuthn proxy when off. Locking does not detach it: while MyPass is locked the
  proxy stays as it was, and the bridge gate answers passkey ceremonies with `locked`, so the page gets
  `NotAllowedError` "MyPass is locked". The paired status poll still reports whether the proxy is enabled,
  and the extension's app-managed passkey switch is unavailable until MyPass is unlocked.
  - The extension worker owns passkey approval. Under the Task 6 targeting rule, it can show
    the in-page sheet on the sole active, fully loaded tab in the last-focused window when
    its top-frame HTTPS origin exactly matches the validated request origin. The proxy event
    has no message sender. The `webNavigation` permission supplies the top-frame
    `documentId` through `getFrame` and retires the binding on a new top-frame commit through
    `onCommitted`. A content-script action supplies its own sender metadata only after delivery.
    The isolated content script mounts the sheet in a closed shadow root under `<html>`.
    It checks `isTrusted`, and the worker verifies the tab, frame, document, origin, request
    and `sheetId` before accepting an action. The `sheetId` stays in the extension.
    IntersectionObserver v2 tracks occlusion. Approve, save, replace and select require the
    activated button to have reported continuous visibility without detected movement or resizing
    of the button or sheet host for at least 500 ms, including for keyboard-generated clicks.
    While any approval clock is running, each animation frame samples the host and every button
    with a running clock. A geometry change beyond the one-CSS-pixel tolerance restarts that clock.
    A sampling gap over 100 ms restarts all running clocks. Approval requires a recent sample,
    and a click during a stall is refused and re-arms sampling. Entering and leaving a hidden tab
    restart the clocks. Approval is unavailable while hidden.
    Cancel, close and Escape remain available. Unsupported visibility tracking or a sheet that
    never reports visible within 1.5 seconds returns approval to the toolbar popup while the
    ceremony is still pending.
  - Stage 5 closed the missing per-ceremony UV/presence check and broad webview command access:
    per-window ACLs now restrict every command to its intended windows. Every macOS phase two
    verifies device-owner presence before taking the session lock. The
    localized prompt names the validated rpId; cancellation and timeout give `NotAllowedError`.
    UV is set only when that ceremony's presence check succeeded; a platform without presence
    refuses `userVerification: required` before key access. UP stays 1. Client extensions are
    `credProps` only, the counter stays 0, and attestation stays `none` (packed self-attestation
    for `direct`, `indirect` and `enterprise`).
  - Device unlock uses ordinary Keychain items plus LocalAuthentication and biometric-domain
    invalidation; a `SecAccessControl(biometryCurrentSet)` upgrade remains deferred.
  - **Residual risks (owner-accepted).**
    3. The pending table fails closed: an evicted or expired item answers `NotAllowedError`. Two copies of the same
       vault share a root UUID, so `vault_matches` cannot tell them apart; the lock observer clears pending items on a
       switch, which leaves only a narrow window.
    4. Any get with no matching passkey answers `NotAllowedError` immediately, with or without `allowCredentials`,
       while a get with a match waits for the user in the popup. The website itself sees that difference (an
       immediate rejection against a promise that stays pending), without a user gesture, so a relying party can
       silently probe whether this browser's MyPass holds a passkey for it and, with `allowCredentials`, test a
       given credential id. Candidate rows reuse the stage 3 summaries (title, user name, non-protected fields); credential ids
       and user handles never leave the entry.
    5. While the proxy is attached, hardware keys and other providers are unavailable to Chrome, also while MyPass
       is locked (the proxy stays attached and every request fails with "MyPass is locked"; only the toggle
       detaches it), and a conflicting proxy-owning extension surfaces as `attachment-error`. Chromium's
       request proxy supports explicit ceremonies and disables conditional mediation.
    6. The page owns the DOM and can hide or remove the sheet or otherwise deny service.
       Occlusion depends on the browser's visibility heuristics. With the IntersectionObserver v2
       delay of 100 ms, a click within about 100 ms plus one frame after the page covers the
       sheet can still pass before the browser reports occlusion.
       Movement between sampled frames can escape geometry sampling. Browser pinch zoom
       scales the visual viewport without changing the layout rectangles from `getBoundingClientRect()`.
       The macOS device presence prompt names only the validated rpId.
       The sheet renders candidate titles and user names as CSS generated content in the closed
       shadow root, so `window.find()` cannot match them. A compromised renderer can read them.
       The page can also infer the number of candidates from the size of the sheet host.
- **Signing.** Stage 5 uses the stable team `W645B93PPQ` with an Apple Development certificate,
  explicit app/host identifier-plus-team designated requirements and hardened runtime. The release
  workflow signs but does not notarize (owner policy Q1); INSTALL.txt documents quarantine removal.
  Developer ID signing and notarization remain deferred. Never sign ad-hoc: it breaks the
  Keychain access that guards the unlock key.
- **Manual checks and the old app.** The manual checks of every stage live in `RUN.md` (Ukrainian). Never run the old
  Swift MyPass side by side with this app, and open only a copy of a real vault.

---

# 2. Agent workflow conventions

This repository carries no harness-specific agent configuration. Everything an agent needs is in this
file, plus whatever skills and delegation mechanism the running harness provides.

## The orchestrator delegates execution

The main session runs on a deep-reasoning model because architectural reasoning, plan synthesis,
review judgement and multi-source integration benefit from depth. Direct writes and edits by that
model cost several times what a mid-tier model costs for the same mechanical output, so the contract is:

> **The orchestrator THINKS, DECIDES, DELEGATES, and VERIFIES.**
> **The orchestrator does NOT write code, run long shell pipelines, or read large file sets directly
> past the thresholds below.**

The thresholds are HARD numerical triggers, not preferences. When one fires, stop the in-progress
call and dispatch a subagent through the harness's delegation mechanism. No exceptions for "I already
have the context" or "it is just one file".

## Two tiers only

| Tier | Who | Model | May dispatch subagents? |
|---|---|---|---|
| Orchestrator | Main session only | Deep-reasoning model | Yes |
| Executor, volume | Writes and edits; read-only search | Mid-tier model (a small model for trivial mechanical work) | No: execute directly |
| Executor, judgement | Design work; verification and review | Mid-tier model | No: execute directly |

**Critical rule:** the thresholds apply only to the orchestrator. A dispatched subagent is an
executor: it reads, writes, edits and runs shell commands directly within its prompt scope and never
re-delegates the work it was sent to do.

## HARD RULES: check before every tool call

**Rule 1, writing files**

| File size | Action |
|---|---|
| Over 30 lines | STOP. Dispatch an executor. |
| 10 to 30 lines, mechanical | Prefer a dispatch. Write directly only when the user is reviewing inline. |
| Under 10 lines, hand-written | Direct write is fine. |

Two or more small files in a row batch into ONE dispatch.

**Rule 2, editing files**

| Edit volume | Action |
|---|---|
| One edit, under 10 lines of diff | Direct edit is fine. |
| Two or more edits, one file or several | STOP. Dispatch an executor with the full list. |

**Rule 3, reading files**

| Read volume | Action |
|---|---|
| One or two files | Direct read is fine. |
| Three or more files for analysis | STOP. Dispatch a read-only search executor with the question. |

Exception: the file the user is editing, or the literal subject of the question, is read directly.

**Rule 4, shell context-gathering**

| Command volume | Action |
|---|---|
| One or two quick commands | Direct shell is fine (`git status`, `ls`, a short `head`). |
| Three or more commands for context | STOP. Dispatch an executor with the batch. |

**Rule 5, self-audit at the start of every response.** Count what the plan implies before issuing any
tool call. Writes plus edits at 2 or more, reads at 3 or more, context commands at 3 or more, or any
single file over 30 lines: any one of those means the FIRST tool call in the response is the
dispatch. No "I will start and switch later".

## Dispatch template

Every dispatch carries: the model tier (mid-tier for execution, deep-reasoning only when the task
needs design judgement), a 3 to 5 word title, and a prompt with the exact paths, the content or specs
verbatim, and the acceptance criteria. Independent dispatches go out together so they run
concurrently. Pass context in the prompt: the subagent has none of yours.

## What the orchestrator does directly

Reads one or two files for high-level reasoning. Runs one or two orientation commands. Makes a single
edit of at most ten lines. Writes plan documents, holds design conversations and gives review
verdicts in chat. Synthesises subagent results. Talks to the user.

## What the orchestrator never does directly

Writes a file over 30 lines. Applies two or more edits in one response. Reads three or more files for
analysis. Runs three or more context-gathering commands. Does multi-file refactors. Runs a test
suite that takes over ten seconds: `scripts/test.sh` always goes to a subagent.

## Not valid reasons to skip a dispatch

| Tempting thought | Reality |
|---|---|
| "It is faster if I do it directly" | A subagent returns in 10 to 30 seconds. Count the actual seconds. |
| "I already have the context" | Pass it in the prompt. That is what prompts are for. |
| "Just this one file" | Measure it. Over 30 lines? Dispatch. |
| "Simple mechanical edit" | Simple means a cheaper model handles it trivially. Dispatch. |
| "The user is waiting" | The user waits longer when the budget burns on mechanical work. |
| "The subagent might miss context" | Pass exact paths and snippets in the prompt. |
| "I will start and dispatch the rest later" | No. The first tool call is the dispatch. |
| "A hook will catch me if I am wrong" | A hook is a safety net, not a steering wheel. |

## Process skills

If the harness provides skills, process skills come first and set the approach; implementation
skills carry it out. In this order:

1. Brainstorming before any creative or feature work.
2. Systematic debugging before proposing a fix for any bug or test failure.
3. Writing plans and executing plans for multi-step work. Plans and specs live under
   `docs/superpowers/`, which is local-only and gitignored.
4. Verification before completion: before claiming anything is done, fixed or passing, run the
   checks and read the output.
5. Code review (and a security review) on a finished branch.

The orchestrator invokes the skill at the right moment. Executors inherit skill instructions through
the dispatch prompt and execute directly instead of re-dispatching.

## Cost heuristic

A healthy week shows executor tokens well above orchestrator tokens: executors over 70% of the total,
the orchestrator under 30%. If the orchestrator share trends above 30%, these rules are being
skipped. Pause, re-read this file, dispatch the next chunk.

## Anti-patterns

- Sequential dispatches that could have been parallel. Batch them.
- Re-running tools already answered earlier in the session.
- Skipping a review pass. A mid-tier review costs cents; a bug caught late costs far more.
- An executor re-dispatching work it was sent to do. Executors do not delegate.
- Claiming work is done without running `bash scripts/test.sh` yourself. CI runs after the fact and
  is not a substitute.

---

# 3. Conventions

## Language

English for code, comments, commit messages, docs, plans and specs. Cyrillic appears only inside tests
as `\u{..}` escapes, in `*.xcstrings` and in the root `RUN.md` (the Ukrainian manual checklist,
never translated). Literal Cyrillic is also allowed in the extension files `extension/shared/{card-form,form-detection,page-identifier,social-sign-in}.js` and `extension/tests/{cardForm,formDetection,inlineIcon,pageIdentifier,socialSignIn}.test.js` (localized keyword lists and their tests; the extension is vendored as copied), and in the translation files
`src/lib/i18n/locales/{uk,ru}.json` and `src-tauri/resources/macos/{uk,ru}.lproj/InfoPlist.strings`
(exactly these four of the translation files; the English and German files stay Cyrillic-free, and the Node tests read their expectations
from the catalogs), in the extension's `chrome.i18n` catalogs `extension/_locales/{uk,ru}/messages.json` (the `en` and `de`
catalogs stay Cyrillic-free), in `crates/mypass-kdbx/tests/unicode.rs`,
vendored upstream data under `crates/mypass-core/resources/`, and opaque binary fixtures
`crates/mypass-kdbx/tests/fixtures/*.kdbx` (fixture README and generator files follow the text rules).
Pinned by `cyrillic_only_in_allowed_files`.

## Commits and pull requests

Conventional Commits with a lowercase imperative subject and no trailing period, for example
`feat(kdbx): read the outer header`. Scopes: `core`, `kdbx`, `ci`, `docs`, `repo`, `ui`, `i18n` (later stages add
`bridge`, `platform`, `host`, `app`, `extension`). No AI-attribution footers and no co-author
trailers on commits or pull request text. A dependency version bump is its own `chore(deps)` commit. Dependabot covers cargo, npm and GitHub
Actions: npm minor and patch bumps arrive as one grouped pull request and each major as its own, but the `@tauri-apps/*`
packages are ignored there and bumped by hand together with the Rust `tauri` family (the CLI rejects mismatched minors).

## Rust rules

- No `unsafe` in our crates (`unsafe_code = "forbid"` through `[workspace.lints]`), with one
  exception: `mypass-platform` carries its own `[lints]` tables, an exact copy of the workspace
  tables except `unsafe_code = "deny"`, and only the allow-listed native glue files of that crate
  lift it with a module-level `#![allow(unsafe_code)]` for the Objective-C, Carbon and Security
  calls: `src/macos.rs`, `src/macos_login_item.rs`, `src/macos_device_unlock.rs`,
  `src/macos_icloud.rs`, `src/macos_keychain_acl.rs`, `src/macos_peer_process.rs` and
  `src/windows.rs` (all Win32 unsafe operations). Every `unsafe` block there is minimal, wrapped in a small safe
  function and carries a `// SAFETY:` comment stating the invariant. Pinned by
  `workspace_lints_forbid_unsafe` and `unsafe_only_in_allow_listed_modules`.
- No `unwrap`, `expect` or indexing in non-test code (`clippy::unwrap_used`, `expect_used` and
  `indexing_slicing` are `warn`, CI runs `-D warnings`). Parsers return `Err` and never panic.
  Test-only support code (guard helpers, integration-test helpers) carries a file-level `allow`
  with a "test-only support code" comment; library code never does.
- Errors are `thiserror` types. Library code never calls `process::exit` and never prints.
- Secrets: the master password is a `secrecy::SecretString`, derived keys are `Zeroizing`, and no
  secret is ever logged or `Debug`-printed (manual `Debug` impls redact).
- Every third-party crate is declared once in `[workspace.dependencies]` with an exact version;
  members write `dep.workspace = true`. Commit `Cargo.lock` with any dependency change. The tauri
  family, `specta` and `tauri-specta` are `=`-pinned.
- Tests are deterministic (seeded RNG, injected clock), use `tempfile` and never touch the network or
  a hard-coded `/tmp`. Text resources are LF-pinned by `.gitattributes`; parsers tolerate CRLF anyway.
- Long comments that record why a constraint exists are a feature; keep the rationale when porting
  code.

## Documentation habit

`docs/superpowers/` holds the spec and plan of each stage and is local-only (gitignored): never
commit it, never link to it from a tracked file. `docs/` tracks only
`docs/implementation/ROADMAP.md`, which lists open boxes only: delete an item once it is implemented
and verified.

## Licensing

MyPass is Apache-2.0. Whenever a dependency or a vendored file is added, removed or bumped, update
`THIRD_PARTY_NOTICES.md` in the same change.

## Never commit

Everything in `.gitignore` (`/docs/superpowers/`, `.superpowers/`, `/target/`, `node_modules/`,
`/dist/`, `/src-tauri/binaries/`, `/src-tauri/gen/`, `.DS_Store`, `.worktrees/`, `*.profraw`), vault files with real data, and secrets.

## Real data

Never test against the owner's real vault. Manual checks use a copy.

## Manual checks

Manual-only checks (signed-build, Windows, real-vault) are walked by the owner in daily use and never block a merge or a release; a task whose only open work is a manual check is complete once its automated part is green.
