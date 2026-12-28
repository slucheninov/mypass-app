//! The browser bridge inside the app shell: starting it, what it asks of the windows and the
//! webview, the pairing window rules, and the quit rule.
//!
//! Decisions are plain functions ([`unlock_focus_due`], [`pairing_changed`], [`extension_folder`],
//! [`on_quit_outcome`]); the only Tauri type is [`TauriBridgeEvents`], the thin production
//! implementation of the [`BridgeEvents`] seam, so every rule runs in tests with recording fakes.

use crate::commands::browser::PairingChallengeDto;
use crate::events::{
    BridgeChangedEvent, NewEntryEvent, PairingChallengeEvent, ProposalEvent, ProposalKind,
    SettingsChanged, UnlockRequestedEvent,
};
use crate::lifecycle::ExitOutcome;
use crate::shell::WindowOps;
use mypass_bridge::diagnostics::DiagnosticsStore;
use mypass_bridge::endpoint::EndpointStore;
use mypass_bridge::pairing::{
    PairedBrowserStore, PairingChallenge, PairingError, PairingManager, PAIRING_CODE_TTL,
};
use mypass_bridge::passkeys::PasskeyService;
use mypass_bridge::protocol::NewEntryKind;
use mypass_bridge::server::{LoopbackServer, ServerConfig, ServerError};
use mypass_bridge::service::{BridgeDeps, BridgeService};
use mypass_bridge::ui::{BridgeUi, ProposalStore};
use mypass_platform::{HostRegistrationReport, NativeHostRegistrar, SecretStore};
use mypass_session::session::SessionEvent;
use mypass_session::{AppCore, EntryTypeDto, SessionState, Settings};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;
use tauri::AppHandle;
use tauri_specta::Event;
use uuid::Uuid;

/// The main window's label.
const MAIN: &str = crate::commands::app::MAIN_WINDOW;

/// A browser that keeps asking to be unlocked (the extension polls every 2 s) raises the window
/// at most this often; the request is still noted and announced every time.
pub const UNLOCK_FOCUS_COOLDOWN: Duration = Duration::from_secs(30);

/// Whether an unlock request may show and focus the main window now: the first one, and then one
/// per [`UNLOCK_FOCUS_COOLDOWN`] (monotonic times).
pub fn unlock_focus_due(last: Option<Duration>, now: Duration) -> bool {
    last.is_none_or(|t| now.saturating_sub(t) >= UNLOCK_FOCUS_COOLDOWN)
}

/// Remembers when the window was last raised for an unlock request.
#[derive(Debug, Default)]
pub struct FocusThrottle(Mutex<Option<Duration>>);

impl FocusThrottle {
    /// True (and remembered) when [`unlock_focus_due`].
    pub fn take(&self, now: Duration) -> bool {
        let mut last = lock(&self.0);
        let due = unlock_focus_due(*last, now);
        if due {
            *last = Some(now);
        }
        due
    }

    /// An unlock happened: the next request is a new one.
    pub fn reset(&self) {
        *lock(&self.0) = None;
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the bridge tells the webview, and the one window it can open. A seam so tests record it.
pub trait BridgeEvents: Send + Sync {
    /// The pairing challenge changed (`None`: gone). The app only nudges the main window, which
    /// re-reads the code itself.
    fn pairing_challenge(&self, challenge: Option<PairingChallengeDto>);
    /// Paired browsers, diagnostics or registration changed. May broadcast.
    fn bridge_changed(&self);
    /// A save proposal arrived (no secret in it). Main window only.
    fn proposal(&self, event: ProposalEvent);
    /// A browser asked for an unlock.
    fn unlock_requested(&self);
    /// A new-entry request is waiting in `AppCore::new_entry_requests`: the payload-free nudge
    /// for the main window, which takes the request itself. Main window only.
    fn new_entry(&self);
    /// Opens the settings window, at `pane` when given.
    fn open_settings(&self, pane: Option<&str>);
    /// The settings changed outside the settings commands (the extension's passkey toggle).
    /// Broadcast to every window, as the `settings_update` command does.
    fn settings_changed(&self, settings: Settings);
}

/// [`BridgeEvents`] over the real app.
pub struct TauriBridgeEvents(pub AppHandle);

impl BridgeEvents for TauriBridgeEvents {
    fn pairing_challenge(&self, _challenge: Option<PairingChallengeDto>) {
        // Only a nudge: the code never travels in an event (other webviews' `Any` listeners
        // receive targeted events too); the main window reads it with `browser_pairing_status`.
        // A window that is gone is not an error of the bridge.
        let _ = PairingChallengeEvent.emit_to(&self.0, MAIN);
    }
    fn bridge_changed(&self) {
        let _ = BridgeChangedEvent.emit(&self.0);
    }
    fn proposal(&self, event: ProposalEvent) {
        let _ = event.emit_to(&self.0, MAIN);
    }
    fn unlock_requested(&self) {
        let _ = UnlockRequestedEvent.emit(&self.0);
    }
    fn new_entry(&self) {
        let _ = NewEntryEvent.emit_to(&self.0, MAIN);
    }
    fn open_settings(&self, pane: Option<&str>) {
        let _ = crate::commands::app::open_settings(&self.0, pane);
    }
    fn settings_changed(&self, settings: Settings) {
        let _ = SettingsChanged::of(&settings).emit(&self.0);
    }
}

/// The main window while a pairing code is shown: raised and always on top, and lowered again
/// through the ONE [`PairingWindow::lower`] on every exit (finished, cancelled, locked, expired),
/// so no window stays stuck on top. Lowering is a no-op unless it was raised.
pub struct PairingWindow {
    windows: Arc<dyn WindowOps>,
    raised: AtomicBool,
}

impl PairingWindow {
    pub fn new(windows: Arc<dyn WindowOps>) -> Self {
        Self {
            windows,
            raised: AtomicBool::new(false),
        }
    }

    pub fn raise(&self) {
        let _ = self.windows.show(MAIN);
        let _ = self.windows.focus(MAIN);
        let _ = self.windows.set_always_on_top(MAIN, true);
        self.raised.store(true, Ordering::SeqCst);
    }

    pub fn lower(&self) {
        if self.raised.swap(false, Ordering::SeqCst) {
            let _ = self.windows.set_always_on_top(MAIN, false);
        }
    }
}

/// The pairing manager's change hook: tells the webview the current challenge, lowers the window
/// once there is none, and announces the change.
pub fn pairing_changed(
    pairing: &PairingManager,
    events: &dyn BridgeEvents,
    window: &PairingWindow,
) {
    let active = pairing.active();
    events.pairing_challenge(active.as_ref().map(Into::into));
    if active.is_none() {
        window.lower();
    }
    events.bridge_changed();
}

/// The editor type the main window starts for an extension `newEntry` request.
fn new_entry_type(kind: NewEntryKind) -> EntryTypeDto {
    match kind {
        NewEntryKind::Address => EntryTypeDto::Address,
        NewEntryKind::Files => EntryTypeDto::Files,
    }
}

/// What the bridge asks of the app's UI.
pub struct TauriBridgeUi {
    core: Arc<AppCore>,
    events: Arc<dyn BridgeEvents>,
    /// The settings gate of `settings_update` (`ShellState::settings_gate`).
    settings_gate: Arc<Mutex<()>>,
    windows: Arc<dyn WindowOps>,
    pairing: Arc<PairingManager>,
    pairing_window: Arc<PairingWindow>,
    focus: Arc<FocusThrottle>,
}

impl TauriBridgeUi {
    fn show_main(&self) {
        let _ = crate::shell::show_main(self.windows.as_ref());
    }
}

impl BridgeUi for TauriBridgeUi {
    fn pairing_code(&self, _c: &PairingChallenge) {
        // The challenge itself reached the webview through the change hook.
        self.pairing_window.raise();
        // A cancellation between challenge creation and this raise may already have lowered
        // the window. Check the challenge itself, which can be active over the unlock screen.
        if self.pairing.active().is_none() {
            self.pairing_window.lower();
        }
        // Nothing notifies when a code simply runs out, so look again right after its deadline.
        let pairing = Arc::downgrade(&self.pairing);
        let events = Arc::clone(&self.events);
        let window = Arc::clone(&self.pairing_window);
        self.core.scheduler().schedule(
            PAIRING_CODE_TTL.saturating_add(Duration::from_secs(1)),
            Box::new(move || {
                if let Some(pairing) = pairing.upgrade() {
                    pairing_changed(&pairing, events.as_ref(), &window);
                }
            }),
        );
    }

    fn pairing_finished(&self) {
        self.pairing_window.lower();
    }

    fn save_login_proposal(&self, id: &str, url: &str, username: &str) {
        self.events.proposal(ProposalEvent {
            id: id.to_owned(),
            kind: ProposalKind::Login,
            url: url.to_owned(),
            username: Some(username.to_owned()),
            entry_id: None,
        });
    }

    fn save_totp_proposal(&self, id: &str, url: &str, entry_id: Option<Uuid>) {
        self.events.proposal(ProposalEvent {
            id: id.to_owned(),
            kind: ProposalKind::Totp,
            url: url.to_owned(),
            username: None,
            entry_id: entry_id.map(mypass_bridge::views::wire_id),
        });
    }

    fn unlock_requested(&self) {
        self.core.unlock_requests.note();
        self.events.unlock_requested();
        if self.focus.take(self.core.scheduler().monotonic_now()) {
            self.show_main();
        }
    }

    fn open_app_requested(&self) {
        self.show_main();
    }

    fn new_entry_requested(&self, kind: NewEntryKind) {
        // The request waits in the backend (newest wins, `NewEntryRequestState::TTL`) and the
        // main window takes it with `app_take_new_entry`: right away on the nudge when unlocked,
        // after the unlock when locked, or once its listener is registered when the webview was
        // not listening yet (startup, reload). The nudge carries nothing a forger could use.
        self.core.new_entry_requests.request(new_entry_type(kind));
        self.show_main();
        self.events.new_entry();
    }

    fn open_browser_settings_requested(&self) {
        self.events.open_settings(Some("browser"));
    }

    fn credential_filled(&self, _id: Uuid) {
        // The fill handler already marked the entry accessed (recents, usage count); touching it
        // here too counted every fill twice. The hook stays for a future UI refresh.
    }

    fn passkey_proxy_changed(&self, _enabled: bool) {
        // The whole stored snapshot, not just the flag: the settings store of every window
        // re-reads the settings after `SettingsChanged` (one source of truth, no event
        // of its own for this one field). Read and emitted under the gate `settings_update`
        // holds for its read, write and emit, so the two emitters cannot interleave and leave a
        // window with an older snapshot than the store (each one reads what is stored when it
        // emits, in gate order). This runs on a bridge connection thread, never the main thread.
        let _serial = self
            .settings_gate
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.events.settings_changed(self.core.settings.get());
    }
}

/// Why the bridge did not start. The messages are for the developer; the webview only learns
/// `listening: false`, `pairingStoreFailed` and the coarse `startFailure` reason.
#[derive(Debug, thiserror::Error)]
pub enum BridgeStartError {
    #[error("the paired browser list is unreadable: {0}")]
    PairingStore(PairingError),
    #[error("the loopback server did not start: {0}")]
    Server(ServerError),
    #[error("a worker thread could not be started: {0}")]
    Thread(String),
    #[error("the legacy endpoint record could not be removed")]
    LegacyEndpoint,
}

/// Why the bridge is not running, as far as the Browser pane distinguishes it. Carries no detail:
/// the underlying error text can name paths, so it never leaves the process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartFailure {
    /// The stored list of paired browsers could not be read.
    PairingStore,
    /// The endpoint record could not be published or the old one not removed (for example a
    /// `secrets/shared` folder with group or other permission bits).
    EndpointStore,
    /// The loopback listener could not be created.
    Listener,
    /// A worker thread could not be started.
    Worker,
}

impl BridgeStartError {
    pub fn failure(&self) -> StartFailure {
        match self {
            Self::PairingStore(_) => StartFailure::PairingStore,
            Self::Server(ServerError::Endpoint(_)) | Self::LegacyEndpoint => {
                StartFailure::EndpointStore
            }
            Self::Server(ServerError::Bind(_)) => StartFailure::Listener,
            Self::Server(ServerError::Worker(_)) | Self::Thread(_) => StartFailure::Worker,
        }
    }
}

/// A running bridge.
pub struct BridgeHandle {
    pub server: LoopbackServer,
    pub service: Arc<BridgeService>,
    pub pairing: Arc<PairingManager>,
    pub diagnostics: Arc<DiagnosticsStore>,
    pub proposals: Arc<ProposalStore>,
    /// The last host registration report (`None` until the startup registration ran).
    pub registration: Arc<Mutex<Option<HostRegistrationReport>>>,
    registration_thread: Mutex<Option<JoinHandle<()>>>,
}

impl BridgeHandle {
    /// Joins the startup worker during teardown, and at explicit test barriers.
    pub fn join_registration(&self) {
        let thread = lock(&self.registration_thread).take();
        if let Some(thread) = thread {
            let _ = thread.join();
        }
    }
}

pub(crate) fn registration_failure(
    registrar: &dyn NativeHostRegistrar,
    detail: String,
) -> HostRegistrationReport {
    HostRegistrationReport {
        registrations: registrar
            .status()
            .into_iter()
            .map(|mut row| {
                row.state = mypass_platform::RegistrationState::Error;
                row.detail = Some(detail.clone());
                row
            })
            .collect(),
        ..HostRegistrationReport::default()
    }
}

/// Registers the host with the browsers. Failures stay in per-browser reports, never fatal.
pub fn register_hosts(
    registrar: &dyn NativeHostRegistrar,
    bundled_host: Option<&Path>,
) -> Option<HostRegistrationReport> {
    let result = bundled_host.map_or_else(
        || {
            Err(mypass_platform::PlatformError::Failed(
                "the host binary is not bundled with this build".into(),
            ))
        },
        |host| registrar.register(host),
    );
    Some(result.unwrap_or_else(|e| registration_failure(registrar, e.to_string())))
}

/// Starts the bridge: pairing over the app-only secrets, the endpoint over the host-shared ones,
/// the loopback server, and the host registration on a worker thread. A locked vault is fine: the
/// service answers `locked`.
#[allow(clippy::too_many_arguments)]
fn start_bridge_with_kind(
    core: &Arc<AppCore>,
    windows: Arc<dyn WindowOps>,
    events: Arc<dyn BridgeEvents>,
    settings_gate: Arc<Mutex<()>>,
    bundled_host: Option<PathBuf>,
    store_kind: mypass_platform::endpoint_store::SharedStoreKind,
    registration_gate: Arc<Mutex<bool>>,
) -> Result<BridgeHandle, BridgeStartError> {
    let platform = core.platform();
    let scheduler = core.scheduler();
    let pairing = Arc::new(
        PairingManager::new(
            PairedBrowserStore::new(Arc::clone(&platform.secrets)),
            Arc::clone(&scheduler),
        )
        .map_err(BridgeStartError::PairingStore)?,
    );
    let diagnostics = Arc::new(DiagnosticsStore::new());
    let proposals = Arc::new(ProposalStore::new(Arc::clone(&scheduler)));
    let pairing_window = Arc::new(PairingWindow::new(Arc::clone(&windows)));
    let focus = Arc::new(FocusThrottle::default());

    {
        let weak = Arc::downgrade(&pairing);
        let events = Arc::clone(&events);
        let window = Arc::clone(&pairing_window);
        pairing.set_on_change(Arc::new(move || {
            if let Some(pairing) = weak.upgrade() {
                pairing_changed(&pairing, events.as_ref(), &window);
            }
        }));
    }
    let observer_window = Arc::clone(&pairing_window);
    let observer_focus = Arc::clone(&focus);
    let ui: Arc<dyn BridgeUi> = Arc::new(TauriBridgeUi {
        core: Arc::clone(core),
        events: Arc::clone(&events),
        settings_gate,
        windows,
        pairing: Arc::clone(&pairing),
        pairing_window,
        focus,
    });
    let service = BridgeService::new_unobserved(BridgeDeps {
        session: core.session.clone(),
        autolock: core.autolock.clone(),
        settings: core.settings.clone(),
        scheduler: Arc::clone(&scheduler),
        pairing: Arc::clone(&pairing),
        diagnostics: Arc::clone(&diagnostics),
        proposals: Arc::clone(&proposals),
        ui: Arc::clone(&ui),
        unlocker: Arc::new(crate::bridge_unlock::AppUnlocker::new(Arc::clone(core))),
        // The pending table is dropped on lock and on a vault switch by the observer that
        // `register_observer` adds below, once the server is up.
        passkeys: PasskeyService::with_presence(Arc::clone(&scheduler), ui, {
            let device = platform.device_unlock.clone();
            let settings = core.settings.clone();
            Arc::new(move |create, rp_id| {
                let key = if create {
                    "Create a passkey for {0}"
                } else {
                    "Sign in to {0} with a passkey"
                };
                let reason = crate::i18n::t(settings.get().language, key, &[rp_id]);
                match device.verify_presence(&reason) {
                    Ok(()) => Ok(true),
                    #[cfg(not(target_os = "macos"))]
                    Err(mypass_platform::PlatformError::DeviceUnlockUnavailable) => Ok(false),
                    Err(_) => Err(mypass_bridge::passkeys::PresenceError::Cancelled),
                }
            })
        }),
    });
    let handler_service = Arc::clone(&service);
    let server = LoopbackServer::start(
        ServerConfig::default(),
        Arc::new(EndpointStore::new(Arc::clone(&platform.shared_secrets))),
        Arc::new(move |request| handler_service.handle(request)),
    )
    .map_err(BridgeStartError::Server)?;

    // DPAPI uses the identical hashed filename: encrypted atomic publication itself retires
    // the old plaintext record. Never delete it through FileSecretStore after publication.
    // R4/R38: delete ONLY the obsolete endpoint file, after the first successful Keychain
    // publication. This uses the hardened store's exact service/account deletion path.
    if store_kind == mypass_platform::endpoint_store::SharedStoreKind::Keychain
        && EndpointStore::new(Arc::new(mypass_platform::shared_store(core.paths())))
            .clear()
            .is_err()
    {
        server.shutdown();
        return Err(BridgeStartError::LegacyEndpoint);
    }

    let registration = Arc::new(Mutex::new(None));
    let thread = {
        let registrar = Arc::clone(&platform.host_registrar);
        let paths = core.paths().clone();
        let slot = Arc::clone(&registration);
        std::thread::Builder::new()
            .name("mypass-host-register".into())
            .spawn(move || {
                let suppressed = lock(&registration_gate);
                if !*suppressed {
                    *lock(&slot) = register_hosts(registrar.as_ref(), bundled_host.as_deref());
                    if let Some(target) = mypass_platform::app_launch::current_app_target() {
                        let _ = mypass_platform::app_launch::write_app_location(&paths, &target);
                    }
                }
                drop(suppressed);
                events.bridge_changed();
            })
            .map_err(|e| {
                server.shutdown();
                BridgeStartError::Thread(e.to_string())
            })?
    };
    service.register_observer();
    // Registered only now that the server is up: a failed start leaves no observer behind (a
    // retry after `browser_reset_pairings` builds a fresh one, and the old one would leak).
    {
        let weak = Arc::downgrade(&pairing);
        let window = observer_window;
        let focus = observer_focus;
        core.session
            .add_observer(Arc::new(move |event: &SessionEvent| {
                let SessionEvent::StateChanged(status) = event else {
                    return;
                };
                if status.state == SessionState::Unlocked {
                    focus.reset();
                    return;
                }
                // A lock transition dismisses an active challenge.
                if let Some(pairing) = weak.upgrade() {
                    pairing.cancel();
                }
                window.lower();
            }));
    }
    Ok(BridgeHandle {
        server,
        service,
        pairing,
        diagnostics,
        proposals,
        registration,
        registration_thread: Mutex::new(Some(thread)),
    })
}

type Starter = dyn Fn(Arc<Mutex<bool>>) -> Result<BridgeHandle, BridgeStartError> + Send + Sync;

struct StateInner {
    slot: Mutex<Option<Arc<BridgeHandle>>>,
    /// Why the last start failed; `None` while running or before the first start.
    failure: Mutex<Option<StartFailure>>,
    store_kind: mypass_platform::endpoint_store::SharedStoreKind,
    /// Set by the final quit: nothing starts after it, so a start that was still queued cannot
    /// publish an endpoint record the exiting process never clears.
    quit: AtomicBool,
    starter: Box<Starter>,
    registration_gate: Arc<Mutex<bool>>,
    secrets: Arc<dyn SecretStore>,
    bundled_host: Option<PathBuf>,
    events: Arc<dyn BridgeEvents>,
}

/// The managed state of the bridge: the running handle (when it started) and how to start it
/// again after the pairing list was reset.
#[derive(Clone)]
pub struct BridgeState(Arc<StateInner>);

impl BridgeState {
    pub fn new(
        starter: Box<Starter>,
        secrets: Arc<dyn SecretStore>,
        bundled_host: Option<PathBuf>,
        events: Arc<dyn BridgeEvents>,
    ) -> Self {
        Self::with_store_kind(
            starter,
            secrets,
            bundled_host,
            events,
            mypass_platform::endpoint_store::SharedStoreKind::File,
        )
    }
    pub fn store_kind(&self) -> mypass_platform::endpoint_store::SharedStoreKind {
        self.0.store_kind
    }

    fn with_store_kind(
        starter: Box<Starter>,
        secrets: Arc<dyn SecretStore>,
        bundled_host: Option<PathBuf>,
        events: Arc<dyn BridgeEvents>,
        store_kind: mypass_platform::endpoint_store::SharedStoreKind,
    ) -> Self {
        Self(Arc::new(StateInner {
            slot: Mutex::new(None),
            failure: Mutex::new(None),
            store_kind,
            quit: AtomicBool::new(false),
            starter,
            registration_gate: Arc::new(Mutex::new(false)),
            secrets,
            bundled_host,
            events,
        }))
    }

    /// Starts the bridge unless it runs already.
    pub fn start(&self) -> Result<(), BridgeStartError> {
        let mut slot = lock(&self.0.slot);
        self.start_locked(&mut slot)
    }

    fn start_locked(&self, slot: &mut Option<Arc<BridgeHandle>>) -> Result<(), BridgeStartError> {
        if slot.is_some() || self.0.quit.load(Ordering::SeqCst) {
            return Ok(());
        }
        match (self.0.starter)(Arc::clone(&self.0.registration_gate)) {
            Ok(handle) => {
                *lock(&self.0.failure) = None;
                *slot = Some(Arc::new(handle));
                Ok(())
            }
            Err(e) => {
                *lock(&self.0.failure) = Some(e.failure());
                Err(e)
            }
        }
    }

    /// Starts the bridge on a worker made by `spawn` (which runs the given job on a new thread)
    /// and tells the webview when it is done. When no worker can be started, the failure is
    /// recorded as a worker failure and published, so the Browser pane says why the bridge is down.
    pub fn start_in_background(
        &self,
        spawn: impl FnOnce(Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
    ) {
        let state = self.clone();
        let job: Box<dyn FnOnce() + Send> = Box::new(move || {
            let _ = state.start();
            state.0.events.bridge_changed();
        });
        if spawn(job).is_err() {
            if lock(&self.0.slot).is_none() {
                *lock(&self.0.failure) = Some(StartFailure::Worker);
            }
            self.0.events.bridge_changed();
        }
    }

    pub fn handle(&self) -> Option<Arc<BridgeHandle>> {
        lock(&self.0.slot).clone()
    }

    pub fn pairing_store_failed(&self) -> bool {
        self.start_failure() == Some(StartFailure::PairingStore)
    }

    /// Why the last start failed, `None` while the bridge runs.
    pub fn start_failure(&self) -> Option<StartFailure> {
        *lock(&self.0.failure)
    }

    pub fn bundled_host(&self) -> Option<PathBuf> {
        self.0.bundled_host.clone()
    }

    /// Orders startup, repair and removal, including removal before the bridge can start.
    /// The flag suppresses automatic registration for this run; explicit repair clears it.
    pub(crate) fn registration_gate(&self) -> MutexGuard<'_, bool> {
        lock(&self.0.registration_gate)
    }

    /// Keeps the report of a registration the user asked for and tells the webview.
    pub fn record_registration(&self, report: HostRegistrationReport) {
        if let Some(handle) = self.handle() {
            *lock(&handle.registration) = Some(report);
        }
        self.0.events.bridge_changed();
    }

    /// Forgets every paired browser. Works on an unreadable list too (the F5 case): the empty
    /// list is written over it and the bridge starts. A start failure after the reset is not a
    /// failure of the reset.
    pub fn reset_pairings(&self) -> Result<(), PairingError> {
        let mut slot = lock(&self.0.slot);
        if let Some(handle) = slot.as_ref() {
            // One atomic store deletion: an error never leaves a partial reset (an unreadable
            // store after it revokes every browser in memory, see `clear_all`).
            for browser in handle.pairing.clear_all()? {
                handle.diagnostics.remove(browser.id);
            }
            return Ok(());
        }
        PairedBrowserStore::new(Arc::clone(&self.0.secrets)).clear()?;
        let _ = self.start_locked(&mut slot);
        drop(slot);
        self.0.events.bridge_changed();
        Ok(())
    }

    /// Stops the server (idempotent) and refuses every later start. Taking the slot lock first
    /// waits for a start that is in flight, so its endpoint record is cleared too.
    pub fn shutdown(&self) {
        let handle = {
            let slot = lock(&self.0.slot);
            self.0.quit.store(true, Ordering::SeqCst);
            slot.clone()
        };
        if let Some(handle) = handle {
            handle.join_registration();
            handle.server.shutdown();
        }
    }
}

/// The quit rule: the server stops only once the quit decision is final. A cancelled quit
/// (`Stay`) leaves it running and serving.
pub fn on_quit_outcome(state: &BridgeState, outcome: ExitOutcome) {
    if outcome == ExitOutcome::Exit {
        state.shutdown();
    }
}

/// The folder with the unpacked extension: the first that exists of `<resource_dir>/extension`
/// (macOS bundle Resources), `<exe_dir>/extension` (Windows zip, beside `MyPass.exe`) and
/// `<dev_repo_root>/extension` (dev builds).
pub fn extension_folder(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    dev_repo_root: Option<&Path>,
) -> Option<PathBuf> {
    [resource_dir, exe_dir, dev_repo_root]
        .into_iter()
        .flatten()
        .map(|dir| dir.join("extension"))
        .find(|candidate| candidate.is_dir())
}

pub fn endpoint_store_kind() -> mypass_platform::endpoint_store::SharedStoreKind {
    mypass_platform::endpoint_store::running_store_kind(
        mypass_platform::endpoint_store::StoreSide::App,
    )
}

/// The production [`BridgeState`]: starts over `core` with the real windows and events, and the
/// settings gate shared with `settings_update`.
pub fn build_state(
    core: &Arc<AppCore>,
    windows: Arc<dyn WindowOps>,
    events: Arc<dyn BridgeEvents>,
    settings_gate: Arc<Mutex<()>>,
) -> BridgeState {
    let store_kind = endpoint_store_kind();
    let bundled_host = std::env::current_exe().ok().and_then(|exe| {
        if store_kind == mypass_platform::endpoint_store::SharedStoreKind::Keychain {
            mypass_platform::endpoint_store::signed_bundle_host(&exe)
        } else {
            mypass_platform::locate_bundled_host(&exe)
        }
    });
    let starter = {
        let core = Arc::clone(core);
        let events = Arc::clone(&events);
        let host = bundled_host.clone();
        Box::new(move |registration_gate| {
            start_bridge_with_kind(
                &core,
                Arc::clone(&windows),
                Arc::clone(&events),
                Arc::clone(&settings_gate),
                host.clone(),
                store_kind,
                registration_gate,
            )
        })
    };
    BridgeState::with_store_kind(
        starter,
        Arc::clone(&core.platform().secrets),
        bundled_host,
        events,
        store_kind,
    )
}

#[cfg(test)]
pub(crate) mod test_support {
    //! Test-only support code: a bridge over the fake platform with recording events and windows.
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::*;
    use crate::shell::FakeWindowOps;
    use crate::testing::{shared_world, SharedWorld};

    #[derive(Default)]
    pub struct RecordingEvents {
        pub log: Mutex<Vec<String>>,
        pub challenges: Mutex<Vec<Option<PairingChallengeDto>>>,
        pub proposals: Mutex<Vec<ProposalEvent>>,
        pub panes: Mutex<Vec<Option<String>>>,
        pub settings: Mutex<Vec<Settings>>,
        /// How many new-entry nudges were sent.
        pub new_entries: Mutex<usize>,
    }

    impl RecordingEvents {
        pub fn count(&self, name: &str) -> usize {
            lock(&self.log).iter().filter(|l| *l == name).count()
        }
    }

    impl BridgeEvents for RecordingEvents {
        fn pairing_challenge(&self, challenge: Option<PairingChallengeDto>) {
            lock(&self.log).push("pairing_challenge".into());
            lock(&self.challenges).push(challenge);
        }
        fn bridge_changed(&self) {
            lock(&self.log).push("bridge_changed".into());
        }
        fn proposal(&self, event: ProposalEvent) {
            lock(&self.log).push("proposal".into());
            lock(&self.proposals).push(event);
        }
        fn unlock_requested(&self) {
            lock(&self.log).push("unlock_requested".into());
        }
        fn new_entry(&self) {
            lock(&self.log).push("new_entry".into());
            *lock(&self.new_entries) += 1;
        }
        fn open_settings(&self, pane: Option<&str>) {
            lock(&self.log).push("open_settings".into());
            lock(&self.panes).push(pane.map(str::to_owned));
        }
        fn settings_changed(&self, settings: Settings) {
            lock(&self.log).push("settings_changed".into());
            lock(&self.settings).push(settings);
        }
    }

    pub struct Fixture {
        pub w: SharedWorld,
        pub events: Arc<RecordingEvents>,
        pub windows: Arc<FakeWindowOps>,
        pub state: BridgeState,
        /// The settings gate the bridge shares with `settings_update`.
        pub settings_gate: Arc<Mutex<()>>,
    }

    impl Fixture {
        /// The running bridge (the fixture starts it, so a failure to start panics the test).
        pub fn handle(&self) -> Arc<BridgeHandle> {
            self.state.handle().unwrap()
        }

        /// The `set_always_on_top` flags of the main window, in order.
        pub fn on_top(&self) -> Vec<bool> {
            self.windows
                .calls()
                .into_iter()
                .filter(|(op, label, _)| op == "set_always_on_top" && label == "main")
                .filter_map(|(_, _, flag)| flag)
                .collect()
        }
    }

    /// A fixture whose bridge is NOT started yet.
    pub fn unstarted(open: bool, bundled_host: Option<PathBuf>) -> Fixture {
        let w = shared_world(open);
        let events = Arc::new(RecordingEvents::default());
        let windows = Arc::new(FakeWindowOps::default());
        let settings_gate = Arc::new(Mutex::new(()));
        let starter = {
            let core = Arc::clone(&w.core);
            let windows: Arc<dyn WindowOps> = windows.clone();
            let events: Arc<dyn BridgeEvents> = events.clone();
            let host = bundled_host.clone();
            let gate = Arc::clone(&settings_gate);
            Box::new(move |registration_gate| {
                start_bridge_with_kind(
                    &core,
                    Arc::clone(&windows),
                    Arc::clone(&events),
                    Arc::clone(&gate),
                    host.clone(),
                    mypass_platform::endpoint_store::SharedStoreKind::File,
                    registration_gate,
                )
            })
        };
        let state = BridgeState::new(
            starter,
            Arc::clone(&w.core.platform().secrets),
            bundled_host,
            events.clone(),
        );
        Fixture {
            w,
            events,
            windows,
            state,
            settings_gate,
        }
    }

    pub fn fixture(open: bool) -> Fixture {
        let f = unstarted(open, None);
        f.state.start().unwrap();
        f
    }

    /// Pairs a browser directly through the manager and returns its secret.
    pub fn pair(f: &Fixture) -> String {
        let handle = f.handle();
        // Past the throttle between two starts.
        f.w.clock
            .advance(mypass_bridge::pairing::START_MIN_INTERVAL);
        handle.pairing.start(Some("Chrome"));
        let code = handle.pairing.active().unwrap().code;
        handle.pairing.complete(&code).unwrap().unwrap()
    }

    /// One framed request over a real loopback connection, after the hello exchange.
    pub fn ask(handle: &BridgeHandle, request: &serde_json::Value) -> serde_json::Value {
        use mypass_bridge::codec::{encode_frame, read_frame};
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(handle.server.local_addr()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let hello = serde_json::json!({"type": "hello", "nonce": "AAAAAAAAAAAAAAAAAAAAAA=="});
        stream
            .write_all(&encode_frame(hello.to_string().as_bytes()).unwrap())
            .unwrap();
        let ack = read_frame(&mut stream, 1 << 20).unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ack).unwrap()["type"],
            "helloAck"
        );
        let mut request = request.clone();
        request["token"] = handle.server.endpoint().token.clone().into();
        stream
            .write_all(&encode_frame(request.to_string().as_bytes()).unwrap())
            .unwrap();
        let reply = read_frame(&mut stream, 1 << 20).unwrap().unwrap();
        serde_json::from_slice(&reply).unwrap()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::test_support::{ask, fixture, pair, unstarted};
    use super::*;
    use mypass_bridge::endpoint::{ENDPOINT_ACCOUNT, ENDPOINT_SERVICE};
    use mypass_bridge::pairing::{PAIRING_ACCOUNT, PAIRING_SERVICE};
    use mypass_bridge::protocol::Request;
    use mypass_platform::PlatformError;

    fn start_pairing(f: &super::test_support::Fixture) {
        let r = f.handle().service.handle(Request::StartPairing {
            token: "t".into(),
            browser: Some("Chrome".into()),
        });
        assert_eq!(r, mypass_bridge::protocol::Response::PairingStarted);
    }

    #[test]
    fn bridge_wiring_gives_pairing_store_the_app_only_secrets() {
        let f = fixture(true);
        let handle = f.handle();
        handle.pairing.start(Some("Chrome"));
        let code = handle.pairing.active().unwrap().code;
        assert!(handle.pairing.complete(&code).unwrap().is_some());
        let app_only = &f.w.fake.secrets;
        let shared = &f.w.fake.shared_secrets;
        assert!(app_only
            .get(PAIRING_SERVICE, PAIRING_ACCOUNT)
            .unwrap()
            .is_some());
        assert!(shared
            .get(PAIRING_SERVICE, PAIRING_ACCOUNT)
            .unwrap()
            .is_none());
        assert!(shared
            .get(ENDPOINT_SERVICE, ENDPOINT_ACCOUNT)
            .unwrap()
            .is_some());
        assert!(app_only
            .get(ENDPOINT_SERVICE, ENDPOINT_ACCOUNT)
            .unwrap()
            .is_none());
    }

    #[test]
    fn bridge_starts_while_locked_and_requires_pairing_before_locked_reply() {
        let f = unstarted(true, None);
        f.w.core.vault_lock().unwrap();
        f.state.start().unwrap();
        let reply = ask(
            &f.handle(),
            &serde_json::json!({"type": "getCredentials", "url": "https://a.example"}),
        );
        assert_eq!(reply["type"], "pairingRequired");
        let secret = pair(&f);
        let reply = ask(
            &f.handle(),
            &serde_json::json!({"type": "getCredentials", "url": "https://a.example", "pairing": secret}),
        );
        assert_eq!(reply["type"], "locked");
    }

    #[test]
    fn popup_password_cancelled_by_screen_lock_keeps_the_backoff_count() {
        use mypass_platform::SystemEvent;
        use mypass_session::testing::VaultReadHook;

        let f = fixture(true);
        let handle = f.handle();
        let secret = pair(&f);
        let core = &f.w.core;
        core.vault_lock().unwrap();
        let submit = |password| {
            ask(
                &handle,
                &serde_json::json!({
                    "type": "unlockWithPassword", "password": password, "pairing": secret
                }),
            )
        };
        for _ in 0..4 {
            assert_eq!(submit("wrong")["type"], "wrongPassword");
        }
        for (before_kdf, password) in [(false, "pw"), (true, "wrong")] {
            let sink = core.autolock.event_sink();
            core.session
                .set_file_io(Arc::new(VaultReadHook::new(before_kdf, move || {
                    sink(SystemEvent::ScreenLocked);
                })));
            assert_eq!(submit(password)["type"], "unlockCancelled");
            assert!(!core.session.is_unlocked());
            assert_eq!(core.session.device_unlock_attempts().failures, 0);
            f.w.clock.advance(Duration::ZERO);
        }
        let fifth = submit("wrong");
        assert_eq!(fifth["type"], "unlockThrottled");
        assert_eq!(fifth["retryAfterSecs"], 30);
    }

    #[test]
    fn paired_browser_lock_revokes_pending_touch_id() {
        use mypass_bridge::protocol::Response;

        let f = fixture(true);
        let handle = f.handle();
        let secret = pair(&f);
        let core = &f.w.core;
        core.device_unlock
            .configure(Some(crate::testing::pw("pw")), true, false)
            .unwrap();
        core.vault_lock().unwrap();
        let lock_handle = handle.clone();
        let lock_secret = secret.clone();
        let (send, receive) = std::sync::mpsc::channel();
        f.w.fake.device_unlock.before_unlock_returns(move || {
            let lock = |pairing| {
                lock_handle.service.handle(Request::LockVault {
                    token: "t".into(),
                    pairing,
                })
            };
            assert_eq!(lock(None), Response::PairingRequired);
            send.send(lock(Some(lock_secret))).unwrap();
        });
        let unlock = handle.service.handle(Request::UnlockWithDevice {
            token: "t".into(),
            pairing: Some(secret),
            automatic: true,
        });
        assert!(
            !core.session.is_unlocked(),
            "the old prompt must not unlock"
        );
        assert_eq!(unlock, Response::UnlockCancelled);
        assert_eq!(receive.try_recv().unwrap(), Response::Acknowledged);
    }

    #[test]
    fn desktop_and_browser_share_one_failure_count() {
        for surfaces in [["Main", "Main", "Tray"], ["Browser", "Browser", "Main"]] {
            let f = fixture(true);
            let handle = f.handle();
            let secret = pair(&f);
            let request = |kind| {
                ask(
                    &handle,
                    &serde_json::json!({"type": kind, "pairing": secret}),
                )
            };
            let core = &f.w.core;
            let device = &core.device_unlock;
            let platform = &f.w.fake.device_unlock;
            device
                .configure(Some(secrecy::SecretString::from("pw")), true, false)
                .unwrap();
            core.vault_lock().unwrap();
            for (n, surface) in surfaces.into_iter().enumerate() {
                platform.fail_next_unlock(PlatformError::AuthenticationFailed);
                if surface == "Browser" {
                    let result = request("unlockWithDevice");
                    assert_eq!(result["type"], "deviceNotRecognized");
                    assert_eq!(result["deviceFailures"], n + 1);
                } else {
                    let error = device.unlock_with_device(surface).unwrap_err();
                    assert_eq!(
                        error.code,
                        mypass_session::app_core::ErrorCode::AuthenticationFailed
                    );
                }
                assert_eq!(device.status().device_failures as usize, n + 1);
                let options = request("getUnlockOptions");
                assert_eq!(options["deviceFailures"], n + 1);
                assert_eq!(options["retryAfterSecs"], serde_json::Value::Null);
                f.w.clock.advance(Duration::from_secs(2));
            }
            let result = ask(
                &handle,
                &serde_json::json!({
                    "type": "unlockWithDevice", "automatic": true, "pairing": secret
                }),
            );
            assert_eq!(result["type"], "unlockCancelled");
            assert!(device.unlock_with_device_automatically("Tray").is_err());
            assert_eq!(platform.evaluation_count(), 3);
            core.vault_unlock(secrecy::SecretString::from("pw"))
                .unwrap();
            core.vault_lock().unwrap();
            assert_eq!(request("getUnlockOptions")["deviceFailures"], 0);
        }
    }

    #[test]
    fn browser_options_follow_a_desktop_lockout_until_the_next_lock_spell() {
        let f = fixture(true);
        let handle = f.handle();
        let secret = pair(&f);
        let options = || {
            ask(
                &handle,
                &serde_json::json!({"type": "getUnlockOptions", "pairing": secret}),
            )
        };
        let core = &f.w.core;
        core.device_unlock
            .configure(Some(secrecy::SecretString::from("pw")), true, true)
            .unwrap();
        core.vault_lock().unwrap();
        assert_eq!(options()["deviceUnlock"], true);
        f.w.fake
            .device_unlock
            .fail_next_unlock(PlatformError::Lockout);
        let error = core.device_unlock.unlock_with_device("Main").unwrap_err();
        assert_eq!(error.code, mypass_session::app_core::ErrorCode::Lockout);
        let blocked = options();
        assert_eq!(blocked["deviceBlocked"], true);
        assert_eq!(blocked["deviceUnlock"], false);
        assert!(core.device_unlock.status().device_blocked);
        assert!(core.device_unlock.unlock_with_device("Tray").is_err());
        assert_eq!(f.w.fake.device_unlock.evaluation_count(), 1);
        core.vault_unlock(secrecy::SecretString::from("pw"))
            .unwrap();
        core.vault_lock().unwrap();
        assert_eq!(options()["deviceBlocked"], false);
        assert_eq!(options()["deviceUnlock"], true);
    }

    #[test]
    fn host_registration_failure_does_not_stop_the_server() {
        let f = unstarted(true, Some(PathBuf::from("/nonexistent/mypass-host")));
        f.w.fake
            .host_registrar
            .fail_next(PlatformError::Failed("boom".into()));
        f.state.start().unwrap();
        let handle = f.handle();
        handle.join_registration();
        assert_eq!(f.w.fake.host_registrar.register_calls(), 1);
        assert!(lock(&handle.registration)
            .as_ref()
            .unwrap()
            .registrations
            .iter()
            .all(|r| r.state == mypass_platform::RegistrationState::Error));
        f.w.core.vault_lock().unwrap();
        let reply = ask(&handle, &serde_json::json!({"type": "getFavorites"}));
        assert_eq!(reply["type"], "pairingRequired");
    }

    #[test]
    fn shutdown_joins_the_registration_worker_and_startup_is_unconditional() {
        let f = unstarted(false, Some(PathBuf::from("/h/mypass-host")));
        for browser in mypass_platform::Browser::ALL {
            f.w.fake
                .host_registrar
                .set_state(browser, mypass_platform::RegistrationState::Ok);
        }
        f.state.start().unwrap();
        let handle = f.handle();
        f.state.shutdown();
        assert!(lock(&handle.registration_thread).is_none());
        assert_eq!(f.w.fake.host_registrar.register_calls(), 1);
    }

    #[test]
    fn host_registration_success_keeps_the_report() {
        let f = unstarted(true, Some(PathBuf::from("/h/mypass-host")));
        f.state.start().unwrap();
        let handle = f.handle();
        handle.join_registration();
        assert!(lock(&handle.registration).is_some());
        assert_eq!(f.events.count("bridge_changed"), 1);
    }

    #[test]
    fn legacy_endpoint_is_deleted_only_after_successful_keychain_publication() {
        use mypass_bridge::endpoint::{generate_token, Endpoint};
        use mypass_platform::endpoint_store::SharedStoreKind;
        for (kind, fail) in [
            (SharedStoreKind::Keychain, false),
            (SharedStoreKind::File, false),
            (SharedStoreKind::Dpapi, false),
            (SharedStoreKind::Keychain, true),
        ] {
            let f = unstarted(false, None);
            let legacy =
                EndpointStore::new(Arc::new(mypass_platform::shared_store(f.w.core.paths())));
            legacy
                .save(&Endpoint {
                    port: 12345,
                    token: generate_token(),
                    pid: 1,
                    started_at: 1,
                })
                .unwrap();
            if fail {
                use mypass_bridge::pairing::{PAIRING_ACCOUNT, PAIRING_SERVICE};
                f.w.fake
                    .secrets
                    .set(PAIRING_SERVICE, PAIRING_ACCOUNT, b"bad json")
                    .unwrap();
            }
            let result = start_bridge_with_kind(
                &f.w.core,
                f.windows.clone(),
                f.events.clone(),
                f.settings_gate.clone(),
                None,
                kind,
                Arc::new(Mutex::new(false)),
            );
            if fail {
                assert!(result.is_err());
            } else {
                let handle = result.unwrap();
                handle.join_registration();
                handle.server.shutdown();
            }
            assert_eq!(
                legacy.load().unwrap().is_some(),
                fail || kind != SharedStoreKind::Keychain
            );
        }
    }

    #[test]
    fn extension_unlock_request_twice_within_two_seconds_prompts_once_end_to_end() {
        let f = fixture(true);
        let secret = pair(&f);
        f.w.core
            .device_unlock
            .configure(Some(crate::testing::pw("pw")), true, false)
            .unwrap();
        f.w.core.vault_lock().unwrap();
        for _ in 0..2 {
            f.handle().service.handle(Request::RequestUnlock {
                token: "t".into(),
                pairing: Some(secret.clone()),
            });
        }
        assert_eq!(f.events.count("unlock_requested"), 1);
        assert!(f.w.core.device_unlock.consume_extension_request());
        assert!(!f.w.core.device_unlock.consume_extension_request());
        f.w.core
            .device_unlock
            .unlock_with_device_automatically("Unlock MyPass")
            .unwrap();
        assert_eq!(f.w.fake.device_unlock.evaluation_count(), 1);
        f.handle().service.handle(Request::RequestUnlock {
            token: "t".into(),
            pairing: Some(secret),
        });
        assert!(!f.w.core.device_unlock.consume_extension_request());
        assert_eq!(f.events.count("unlock_requested"), 1);
    }

    #[test]
    fn unlock_requested_notes_state_emits_event_and_shows_window() {
        let f = fixture(true);
        let secret = pair(&f);
        f.w.core.vault_lock().unwrap();
        f.handle().service.handle(Request::RequestUnlock {
            token: "t".into(),
            pairing: Some(secret.clone()),
        });
        assert_eq!(f.events.count("unlock_requested"), 1);
        let ops: Vec<_> = f.windows.calls().into_iter().map(|(op, _, _)| op).collect();
        assert_eq!(ops, ["show", "focus"]);
        assert!(f.w.core.unlock_requests.consume(), "a note is pending");
    }

    #[test]
    fn unlock_focus_is_due_first_then_once_per_cooldown() {
        let s = Duration::from_secs;
        assert!(unlock_focus_due(None, s(5)));
        assert!(!unlock_focus_due(Some(s(5)), s(7)));
        assert!(!unlock_focus_due(Some(s(5)), s(34)));
        assert!(unlock_focus_due(Some(s(5)), s(35)));
        // A monotonic clock never goes back, but a saturating difference must not panic.
        assert!(!unlock_focus_due(Some(s(50)), s(10)));
    }

    #[test]
    fn a_two_second_unlock_poll_raises_the_window_once() {
        let f = fixture(true);
        let secret = pair(&f);
        f.w.core.vault_lock().unwrap();
        let handle = f.handle();
        for _ in 0..8 {
            handle.service.handle(Request::RequestUnlock {
                token: "t".into(),
                pairing: Some(secret.clone()),
            });
            f.w.clock.advance(Duration::from_secs(2));
        }
        let shows = |f: &super::test_support::Fixture| {
            f.windows
                .calls()
                .iter()
                .filter(|(op, _, _)| op == "show")
                .count()
        };
        assert_eq!(shows(&f), 1, "16 s of polling raises the window once");
        assert_eq!(
            f.events.count("unlock_requested"),
            8,
            "every request is announced"
        );
        f.w.clock.advance(UNLOCK_FOCUS_COOLDOWN);
        handle.service.handle(Request::RequestUnlock {
            token: "t".into(),
            pairing: Some(secret.clone()),
        });
        assert_eq!(shows(&f), 2);
    }

    #[test]
    fn an_unlock_resets_the_focus_throttle() {
        let f = fixture(true);
        let secret = pair(&f);
        f.w.core.vault_lock().unwrap();
        let handle = f.handle();
        let ask_unlock = || {
            handle.service.handle(Request::RequestUnlock {
                token: "t".into(),
                pairing: Some(secret.clone()),
            })
        };
        ask_unlock();
        f.w.core.vault_unlock(crate::testing::pw("pw")).unwrap();
        f.w.core.vault_lock().unwrap();
        f.w.clock.advance(Duration::from_secs(3));
        ask_unlock();
        let shows = f
            .windows
            .calls()
            .iter()
            .filter(|(op, _, _)| op == "show")
            .count();
        assert_eq!(shows, 2);
    }

    #[test]
    fn pairing_code_while_locked_keeps_the_challenge_and_raises_the_window() {
        let f = fixture(true);
        f.w.core.vault_lock().unwrap();
        start_pairing(&f);
        assert!(f.handle().pairing.active().is_some());
        assert_eq!(f.on_top(), [true]);
        assert!(lock(&f.events.challenges).last().unwrap().is_some());
    }

    #[test]
    fn pairing_code_raises_and_pairing_finished_lowers_window() {
        let f = fixture(true);
        start_pairing(&f);
        let ops: Vec<_> = f
            .windows
            .calls()
            .into_iter()
            .map(|(op, _, flag)| (op, flag))
            .collect();
        assert_eq!(
            ops,
            [
                ("show".to_owned(), None),
                ("focus".to_owned(), None),
                ("set_always_on_top".to_owned(), Some(true)),
            ]
        );
        let code = f.handle().pairing.active().unwrap().code;
        f.handle().service.handle(Request::CompletePairing {
            token: "t".into(),
            code,
        });
        assert_eq!(f.on_top(), [true, false]);
        let challenges = lock(&f.events.challenges);
        assert!(
            challenges.first().unwrap().is_some(),
            "the code reached the webview"
        );
        assert_eq!(challenges.last().unwrap(), &None, "and its end did too");
    }

    #[test]
    fn pairing_window_lowers_on_cancel_lock_and_timeout() {
        // Cancel.
        let f = fixture(true);
        start_pairing(&f);
        f.handle().pairing.cancel();
        assert_eq!(f.on_top(), [true, false]);
        // Lock.
        let f = fixture(true);
        start_pairing(&f);
        f.w.core.vault_lock().unwrap();
        assert_eq!(f.on_top(), [true, false]);
        assert!(f.handle().pairing.active().is_none());
        // Timeout: nothing notifies, the scheduled look right after the deadline does.
        let f = fixture(true);
        start_pairing(&f);
        f.w.clock.advance(PAIRING_CODE_TTL);
        assert_eq!(
            f.on_top(),
            [true],
            "not yet: the code is valid until its deadline"
        );
        f.w.clock.advance(Duration::from_secs(2));
        assert_eq!(f.on_top(), [true, false]);
        assert_eq!(lock(&f.events.challenges).last().unwrap(), &None);
    }

    #[test]
    fn open_app_shows_main_window_without_always_on_top() {
        let f = fixture(true);
        let secret = pair(&f);
        let before = f.windows.calls().len();
        let r = f.handle().service.handle(Request::OpenApp {
            token: "t".into(),
            new_entry: None,
            pairing: Some(secret),
        });
        assert_eq!(r, mypass_bridge::protocol::Response::Acknowledged);
        let calls: Vec<_> = f.windows.calls().into_iter().skip(before).collect();
        let ops: Vec<_> = calls.iter().map(|(op, _, _)| op.as_str()).collect();
        assert_eq!(ops, ["show", "focus"]);
    }

    #[test]
    fn open_app_with_new_entry_records_the_request_shows_main_window_and_nudges() {
        for locked in [false, true] {
            let f = fixture(true);
            let secret = pair(&f);
            if locked {
                f.w.core.vault_lock().unwrap();
            }
            let before = f.windows.calls().len();
            for kind in [NewEntryKind::Address, NewEntryKind::Files] {
                let r = f.handle().service.handle(Request::OpenApp {
                    token: "t".into(),
                    new_entry: Some(kind),
                    pairing: Some(secret.clone()),
                });
                assert_eq!(r, mypass_bridge::protocol::Response::Acknowledged);
            }
            let calls: Vec<_> = f.windows.calls().into_iter().skip(before).collect();
            let ops: Vec<_> = calls.iter().map(|(op, _, _)| op.as_str()).collect();
            assert_eq!(ops, ["show", "focus", "show", "focus"], "locked: {locked}");
            assert_eq!(*lock(&f.events.new_entries), 2, "locked: {locked}");
            // The newest request waits in the backend, taken once.
            assert_eq!(
                f.w.core.new_entry_requests.take(),
                Some(EntryTypeDto::Files),
                "locked: {locked}"
            );
            assert_eq!(f.w.core.new_entry_requests.take(), None);
        }
        // A plain open shows the window and starts nothing.
        let f = fixture(true);
        let secret = pair(&f);
        f.handle().service.handle(Request::OpenApp {
            token: "t".into(),
            new_entry: None,
            pairing: Some(secret),
        });
        assert_eq!(*lock(&f.events.new_entries), 0);
        assert!(!f.w.core.new_entry_requests.is_pending());
    }

    #[test]
    fn extension_folder_prefers_resources_then_exe_dir_then_dev_repo_then_none() {
        let dir = tempfile::tempdir().unwrap();
        let make = |name: &str| {
            let root = dir.path().join(name);
            std::fs::create_dir_all(root.join("extension")).unwrap();
            root
        };
        let (res, exe, dev) = (make("res"), make("exe"), make("dev"));
        assert_eq!(
            extension_folder(Some(&res), Some(&exe), Some(&dev)),
            Some(res.join("extension"))
        );
        assert_eq!(
            extension_folder(Some(&dir.path().join("none")), Some(&exe), Some(&dev)),
            Some(exe.join("extension"))
        );
        assert_eq!(
            extension_folder(None, Some(&dir.path().join("none")), Some(&dev)),
            Some(dev.join("extension"))
        );
        assert_eq!(extension_folder(None, None, None), None);
        assert_eq!(
            extension_folder(Some(&dir.path().join("none")), None, None),
            None
        );
    }

    #[test]
    fn extension_folder_beside_the_exe_when_there_is_no_resources_dir() {
        let dir = tempfile::tempdir().unwrap();
        let ext = dir.path().join("extension");
        std::fs::create_dir_all(&ext).unwrap();
        std::fs::write(ext.join("manifest.json"), b"{}").unwrap();
        assert_eq!(extension_folder(None, Some(dir.path()), None), Some(ext));
    }

    #[test]
    fn no_bridge_start_after_the_final_quit() {
        let f = unstarted(false, None);
        on_quit_outcome(&f.state, ExitOutcome::Exit);
        f.state.start().unwrap();
        assert!(
            f.state.handle().is_none(),
            "a start after the quit is a no-op"
        );
        assert!(f
            .w
            .fake
            .shared_secrets
            .get(ENDPOINT_SERVICE, ENDPOINT_ACCOUNT)
            .unwrap()
            .is_none());
    }

    #[test]
    fn bridge_keeps_serving_after_cancel_quit_and_stops_after_final_quit() {
        let f = fixture(true);
        f.w.core.vault_lock().unwrap();
        let secret = pair(&f);
        let handle = f.handle();
        let locked = || {
            ask(
                &handle,
                &serde_json::json!({"type": "getFavorites", "pairing": secret}),
            )
        };
        // A quit that is cancelled: the bridge answers again once the session re-opens.
        f.w.core.begin_quit();
        on_quit_outcome(&f.state, ExitOutcome::Stay);
        f.w.core.cancel_quit();
        assert_eq!(locked()["type"], "locked");
        // The final decision stops the server.
        f.w.core.begin_quit();
        on_quit_outcome(&f.state, ExitOutcome::Exit);
        assert!(
            std::net::TcpStream::connect_timeout(
                &handle.server.local_addr(),
                Duration::from_secs(1)
            )
            .is_err(),
            "the listener is gone"
        );
        assert!(f
            .w
            .fake
            .shared_secrets
            .get(ENDPOINT_SERVICE, ENDPOINT_ACCOUNT)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_corrupt_pairing_list_does_not_start_the_bridge_and_a_reset_repairs_it() {
        let f = unstarted(true, None);
        f.w.fake
            .secrets
            .set(PAIRING_SERVICE, PAIRING_ACCOUNT, b"not json")
            .unwrap();
        assert!(matches!(
            f.state.start(),
            Err(BridgeStartError::PairingStore(PairingError::Corrupt))
        ));
        assert!(f.state.handle().is_none());
        assert!(f.state.pairing_store_failed());
        f.state.reset_pairings().unwrap();
        assert!(
            f.state.handle().is_some(),
            "the bridge started after the reset"
        );
        assert!(!f.state.pairing_store_failed());
        assert!(f.handle().pairing.list().is_empty());
    }

    #[test]
    fn reset_on_a_running_bridge_forgets_every_browser_in_one_step() {
        let f = fixture(true);
        let first = pair(&f);
        let second = pair(&f);
        assert_eq!(f.handle().pairing.list().len(), 2);
        f.state.reset_pairings().unwrap();
        let pairing = &f.handle().pairing;
        assert!(pairing.list().is_empty());
        assert!(!pairing.is_authorized(Some(&first)));
        assert!(!pairing.is_authorized(Some(&second)));
    }

    #[test]
    fn proposal_events_carry_no_secret_and_name_their_kind() {
        let f = fixture(true);
        let secret = pair(&f);
        let reply = f.handle().service.handle(Request::ProposeSaveLogin {
            token: "t".into(),
            url: "https://a.example/login".into(),
            username: "me".into(),
            password: "hunter2-secret".into(),
            extra_fields: Vec::new(),
            username_is_email: false,
            pairing: Some(secret),
        });
        assert_eq!(
            reply,
            mypass_bridge::protocol::Response::SaveProposalAccepted
        );
        let events = lock(&f.events.proposals);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, ProposalKind::Login);
        assert_eq!(events[0].username.as_deref(), Some("me"));
        assert!(!format!("{events:?}").contains("hunter2-secret"));
    }

    #[test]
    fn open_browser_settings_goes_to_the_browser_pane() {
        let f = fixture(true);
        let secret = pair(&f);
        f.handle().service.handle(Request::OpenBrowserSettings {
            token: "t".into(),
            pairing: Some(secret),
        });
        assert_eq!(*lock(&f.events.panes), [Some("browser".to_owned())]);
    }

    #[test]
    fn bridge_deps_use_passkey_service() {
        let f = fixture(true);
        let secret = pair(&f);
        let reply = ask(
            &f.handle(),
            &serde_json::json!({"type": "getPasskeyProxyStatus", "pairing": secret}),
        );
        assert_eq!(
            reply,
            serde_json::json!({
                "type": "passkeyProxyStatus", "unlocked": true, "paired": true,
                "attachAllowed": true, "enabled": true, "rememberSocialSignIn": true, "offerAutofillSignIn": true
            })
        );
    }

    #[test]
    fn passkey_proxy_changed_event_emitted_once_when_extension_toggles() {
        let f = fixture(true);
        let secret = pair(&f);
        let toggle = |enabled: bool| {
            ask(
                &f.handle(),
                &serde_json::json!({
                    "type": "setPasskeyProxyEnabled", "enabled": enabled, "pairing": secret
                }),
            )
        };
        // Already on: no change, no event.
        assert_eq!(toggle(true)["enabled"], true);
        assert_eq!(f.events.count("settings_changed"), 0);
        assert_eq!(toggle(false)["enabled"], false);
        assert_eq!(toggle(false)["enabled"], false);
        assert_eq!(f.events.count("settings_changed"), 1);
        {
            // The full stored snapshot, the same one the settings commands emit.
            let sent = lock(&f.events.settings);
            assert!(!sent[0].passkey_proxy_enabled);
            assert_eq!(sent[0], f.w.core.settings.get());
        }
        assert_eq!(toggle(true)["enabled"], true);
        assert_eq!(f.events.count("settings_changed"), 2);
        assert!(lock(&f.events.settings)[1].passkey_proxy_enabled);
    }

    #[test]
    fn passkey_proxy_snapshot_is_emitted_under_the_settings_gate() {
        let f = fixture(true);
        let secret = pair(&f);
        let handle = f.handle();
        // A `settings_update` in progress holds the gate.
        let held = f.settings_gate.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let r = ask(
                &handle,
                &serde_json::json!({
                    "type": "setPasskeyProxyEnabled", "enabled": false, "pairing": secret
                }),
            );
            tx.send(r).unwrap();
        });
        // The toggle is stored but its snapshot waits for the gate. (A wrong implementation can
        // only make this pass late, never fail spuriously.)
        assert!(rx.recv_timeout(Duration::from_millis(200)).is_err());
        assert_eq!(f.events.count("settings_changed"), 0);
        drop(held);
        assert_eq!(rx.recv().unwrap()["enabled"], false);
        worker.join().unwrap();
        assert_eq!(f.events.count("settings_changed"), 1);
        assert!(!lock(&f.events.settings)[0].passkey_proxy_enabled);
    }

    /// A create request as Chrome hands it over (origin in the proxy override, ES256 offered).
    fn passkey_create(secret: &str, request_id: i64) -> Request {
        let details = serde_json::json!({
            "challenge": "MDEyMzQ1Njc4OWFiY2RlZi1jaGFsbGVuZ2U",
            "rp": {"id": "example.com", "name": "Example"},
            "user": {"id": "dXNlci0x", "name": "alice", "displayName": "Alice"},
            "pubKeyCredParams": [{"type": "public-key", "alg": -7}],
            "extensions": {"remoteDesktopClientOverride":
                {"origin": "https://example.com", "sameOriginWithAncestors": true}},
        });
        Request::PasskeyCreate {
            token: "t".into(),
            request_id,
            request_details_json: details.to_string(),
            origin_url: "https://example.com".into(),
            pairing: Some(secret.to_owned()),
        }
    }

    fn passkey_confirm(secret: &str, request_id: i64) -> Request {
        Request::PasskeyCreateConfirm {
            token: "t".into(),
            request_id,
            entry_id: None,
            replace: false,
            pairing: Some(secret.to_owned()),
        }
    }

    #[test]
    fn passkey_pending_ceremony_is_dropped_by_a_lock_of_the_started_bridge() {
        use mypass_bridge::protocol::Response;
        let f = fixture(true);
        let secret = pair(&f);
        let service = f.handle().service.clone();
        assert!(matches!(
            service.handle(passkey_create(&secret, 1)),
            Response::PasskeyCreatePending { .. }
        ));
        f.w.core.vault_lock().unwrap();
        f.w.core.vault_unlock(crate::testing::pw("pw")).unwrap();
        let Response::PasskeyCreateComplete {
            response_json: None,
            error: Some(e),
            ..
        } = service.handle(passkey_confirm(&secret, 1))
        else {
            panic!("the ceremony survived the lock");
        };
        assert_eq!(
            (e.name.as_str(), e.message.as_str()),
            ("NotAllowedError", "No pending request")
        );
        // Sanity: without a lock in between the same steps succeed.
        assert!(matches!(
            service.handle(passkey_create(&secret, 2)),
            Response::PasskeyCreatePending { .. }
        ));
        assert!(matches!(
            service.handle(passkey_confirm(&secret, 2)),
            Response::PasskeyCreateComplete {
                response_json: Some(_),
                error: None,
                ..
            }
        ));
    }
}
