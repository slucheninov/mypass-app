# MyPass browser lab

Run from the repository root with Docker running.

```sh
bash e2e/run.sh
bash e2e/run.sh otp-
```

The optional arguments select scenario ID prefixes. Run `passkey-` to include the creation
prerequisite for get, multiple credentials and conditional UI. The default runs the entire suite.
A cold build downloads both pinned container images and the locked build dependencies. The
warm run prints its runtime in `results.json`.

Each invocation writes to a new `e2e/output/run.*` directory. The JSON file records the browser,
host probe, case status, evidence, timings and screenshot basenames. Additional screenshots
capture significant interaction states such as the toolbar popup and passkey approval sheet.
The command exits nonzero for setup failures, unexpected failures or unexpected passes.
An expected failure must match that scenario's specific observed symptom. A fixed scenario
surfaces as an unexpected pass until its expected failure marker is removed.

## Test boundaries

- The container uses `--network none`. TLS and HTTP fixture servers and the bridge listen on
  loopback. Chromium maps `*.test` to loopback and accepts the lab's ephemeral certificate.
  `shop.example.test` and `auth.example.test` share a registrable domain under the Public
  Suffix List. `unrelated.test` and `shop.example.test.lookalike.test` do not.
- The runtime uses a read-only root filesystem. It puts the Chrome for Testing profile,
  native messaging manifest, generated certificates, endpoint, vault and temporary files
  in container-only tmpfs. The only writable host bind mount is the new artifact directory.
  The image builds over a Docker context allowlist. It loads the repository's unpacked extension.
- The lab builds and probes the shipping `mypass-host` against the live bridge. On Linux
  `AppPaths::resolve()` returns Unsupported, so the shipping host reports `app_not_running`.
  The lab then registers its explicit-path adapter. It calls the production native host
  framing, file-based endpoint store, peer policy, authenticated handshake and relay.
  Launching the desktop app is unavailable in the adapter.
- The bridge server, `BridgeService`, `AppCore` and encrypted KDBX session are production
  implementations. The platform is fake and the test clock fixes the TOTP interval. The
  pair code comes from the actual bridge challenge and is entered in the real Chromium
  popup. A pipe replaces the Tauri window for pairing display and observes proposal and focus
  requests. Password unlock calls `AppCore::vault_unlock`. Passkey consent uses the actual
  extension sheet with fake device presence.
- The Docker build refreshes workspace source timestamps before Cargo's cached build.
  After pairing, the lab checks that the running bridge recognizes both integrated requests
  before starting any scenario.
- Playwright drives Chromium in Xvfb. X11 sends the actual toolbar accelerator. DevTools
  reads the geometry of the extension's closed shadow DOM and sends pointer events.
  The save-login case can open the real fallback prompt window for a pending record on Xvfb.
  Ordinary login saves and updates signal the toolbar badge. The lab checks that the worker
  has created prompt metadata and opens the extension's real prompt UI. Independent submissions
  wait for the worker's per-tab throttle to clear. A toolbar fill uses one credential selection,
  and passkey sheet clicks wait for stable visibility in the renderer.
- The expired-window case moves `Date.now` of the extension's service worker forward by two
  minutes. Every other automatic-code case runs in real time. The absence of a fill is checked
  after 1.3 s, longer than the longest wait of the page script.
- The controlled-input fixture models framework value tracking and a re-render explicitly.
  Fixture WebAuthn assertions are checked with the registered public key and RP ID hash.
  Platform-native unlock, real biometrics, and the final Tauri save-proposal review are
  outside the Linux lab. The login update case verifies that Chromium confirmation reaches the
  bridge's desktop review request. The Rust session test separately verifies password history and
  rejection of a stale editor save after re-unlock.

The [audit](AUDIT.md) links the observed gaps to the application source. Competitor references
are vendor documentation and were reviewed separately from the isolated browser run.
