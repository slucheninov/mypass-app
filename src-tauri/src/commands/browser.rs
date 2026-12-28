//! `browser_*`: the Browser pane's backend (paired browsers, pairing, host registration, save
//! proposals).
//!
//! `browser_status` never returns a secret or a hash. `browser_proposal_take` is the one place a
//! proposal's password crosses to the webview, after the user opened the proposal. A pairing store
//! failure is never described to the webview: [`pairing_api_error`] maps every `PairingError` to
//! the same `Internal` error.

use crate::bridge::{BridgeHandle, BridgeState, StartFailure};
use crate::state::AppState;
use mypass_bridge::pairing::{PairingChallenge, PairingError};
use mypass_bridge::protocol::{BrowserDiagnosticsReport, ExtraFieldKind};
use mypass_bridge::ui::{Proposal, ProposalExtra};
use mypass_platform::{BrowserRegistration, NativeHostRegistrar};
use mypass_session::dto::{AddressDto, EntryEditModel, EntryTypeDto};
use mypass_session::session::SessionError;
use mypass_session::{ApiError, AppCore, ErrorCode};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};

/// Unix seconds as the `f64` Unix milliseconds every DTO timestamp uses (specta rejects 64-bit
/// integers).
#[allow(clippy::cast_precision_loss)] // a Unix time in milliseconds is far below 2^53
pub fn unix_ms(seconds: i64) -> f64 {
    seconds as f64 * 1000.0
}

/// A pairing code waiting for the browser. `expires_at` (Unix milliseconds) lets the UI count down and
/// then re-query `browser_pairing_status`.
#[derive(Serialize, Deserialize, specta::Type, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PairingChallengeDto {
    pub code: String,
    pub browser: String,
    pub expires_at: f64,
}

impl From<&PairingChallenge> for PairingChallengeDto {
    fn from(c: &PairingChallenge) -> Self {
        Self {
            code: c.code.clone(),
            browser: c.browser.clone(),
            expires_at: unix_ms(c.expires_at),
        }
    }
}

/// The latest report a paired browser sent (the enums as their wire strings).
#[derive(Serialize, specta::Type, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserDiagnosticsDto {
    pub proxy_state: String,
    pub permission_state: String,
    pub password_saving_enabled: Option<bool>,
    pub extension_scan_state: String,
    pub enabled_managers: Vec<String>,
    pub received_at: f64,
}

/// A paired browser. No secret, no hash.
#[derive(Serialize, specta::Type, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PairedBrowserDto {
    pub id: String,
    pub label: String,
    pub created_at: f64,
    pub diagnostics: Option<BrowserDiagnosticsDto>,
}

/// One browser's native messaging registration (`state`: `ok`, `missing`, `stale` or `error`).
#[derive(Serialize, specta::Type, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRegistrationDto {
    pub id: String,
    pub display: String,
    pub state: String,
    pub manifest_path: Option<String>,
    pub detail: Option<String>,
}

/// Why the bridge is not running when the pairing list is not the cause. A fixed reason only: no
/// path, no store error text.
#[derive(Serialize, specta::Type, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum BrowserStartFailure {
    /// The endpoint record cannot be stored (for example a `secrets/shared` folder with group or
    /// other permission bits).
    EndpointStoreUnusable,
    /// The loopback listener could not be created.
    ListenerUnavailable,
    /// A worker thread could not be started.
    WorkerUnavailable,
}

impl BrowserStartFailure {
    fn of(failure: StartFailure) -> Option<Self> {
        match failure {
            StartFailure::PairingStore => None,
            StartFailure::EndpointStore => Some(Self::EndpointStoreUnusable),
            StartFailure::Listener => Some(Self::ListenerUnavailable),
            StartFailure::Worker => Some(Self::WorkerUnavailable),
        }
    }
}

/// Everything the Browser pane shows.
#[derive(Serialize, specta::Type, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    /// The loopback server is running.
    pub listening: bool,
    /// The stored list of paired browsers could not be read, so the bridge did not start; the pane
    /// offers `browser_reset_pairings`.
    pub pairing_store_failed: bool,
    /// The machine-readable reason the bridge is not running, other than the pairing list.
    pub start_failure: Option<BrowserStartFailure>,
    pub paired: Vec<PairedBrowserDto>,
    pub pairing: Option<PairingChallengeDto>,
    pub registrations: Vec<BrowserRegistrationDto>,
    /// The host binary shipped with the app, when there is one.
    pub host_path: Option<String>,
    pub endpoint_store: String,
    pub can_reinstall_host: bool,
}

/// Every `PairingError` is the same fixed `Internal` error: no store detail reaches the webview.
pub fn pairing_api_error(_: &PairingError) -> ApiError {
    super::internal("internal error")
}

fn wire<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(s)) => s,
        _ => String::new(),
    }
}

fn registration_dto(r: &BrowserRegistration) -> BrowserRegistrationDto {
    BrowserRegistrationDto {
        id: r.id.clone(),
        display: r.display.clone(),
        state: match r.state {
            mypass_platform::RegistrationState::Ok => "ok",
            mypass_platform::RegistrationState::Missing => "missing",
            mypass_platform::RegistrationState::Stale => "stale",
            mypass_platform::RegistrationState::Error => "error",
        }
        .to_owned(),
        manifest_path: r.manifest_path.as_ref().map(|p| p.display().to_string()),
        detail: r.detail.clone(),
    }
}

fn diagnostics_dto(report: &BrowserDiagnosticsReport, received_at: i64) -> BrowserDiagnosticsDto {
    BrowserDiagnosticsDto {
        proxy_state: wire(&report.proxy_state),
        permission_state: wire(&report.permission_state),
        password_saving_enabled: report.password_saving_enabled,
        extension_scan_state: wire(&report.extension_scan_state),
        enabled_managers: report.enabled_managers.clone(),
        received_at: unix_ms(received_at),
    }
}

/// The pane's state. Reads the registration rows from disk, so callers run it on the blocking pool.
pub fn status(
    handle: Option<&BridgeHandle>,
    failure: Option<StartFailure>,
    registrar: &dyn NativeHostRegistrar,
    host_path: Option<&Path>,
) -> BrowserStatus {
    let (paired, pairing) = handle.map_or((Vec::new(), None), |h| {
        let paired = h
            .pairing
            .list()
            .iter()
            .map(|b| PairedBrowserDto {
                id: mypass_bridge::views::wire_id(b.id),
                label: b.label.clone(),
                created_at: unix_ms(b.created_at),
                diagnostics: h
                    .diagnostics
                    .get(b.id)
                    .map(|s| diagnostics_dto(&s.report, s.received_at)),
            })
            .collect();
        (paired, h.pairing.active().as_ref().map(Into::into))
    });
    BrowserStatus {
        listening: handle.is_some(),
        pairing_store_failed: failure == Some(StartFailure::PairingStore),
        start_failure: failure.and_then(BrowserStartFailure::of),
        paired,
        pairing,
        registrations: {
            let mut rows = registrar.status();
            if let Some(handle) = handle {
                let report = handle
                    .registration
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(report) = report.as_ref() {
                    for failed in report
                        .registrations
                        .iter()
                        .filter(|r| r.state == mypass_platform::RegistrationState::Error)
                    {
                        if let Some(row) = rows.iter_mut().find(|r| r.id == failed.id) {
                            *row = failed.clone();
                        }
                    }
                }
            }
            rows.iter().map(registration_dto).collect()
        },
        endpoint_store: "developmentFile".into(),
        can_reinstall_host: true,
        host_path: host_path.map(|p| p.display().to_string()),
    }
}

fn running(state: &BridgeState) -> Result<Arc<BridgeHandle>, ApiError> {
    state
        .handle()
        .ok_or_else(|| super::internal("the browser bridge is not running"))
}

/// Forgets one paired browser and its diagnostics; `BridgeChangedEvent` follows from the pairing
/// manager's change hook.
pub fn revoke(state: &BridgeState, id: &str) -> Result<(), ApiError> {
    let id = mypass_bridge::views::parse_wire_id(id).ok_or_else(|| ApiError {
        code: ErrorCode::InvalidInput,
        message: String::new(),
    })?;
    let handle = running(state)?;
    handle
        .pairing
        .revoke(id)
        .map_err(|e| pairing_api_error(&e))?;
    handle.diagnostics.remove(id);
    Ok(())
}

/// Drops the visible pairing code (the change hook lowers the window and tells the webview).
pub fn pairing_cancel(state: &BridgeState) -> Result<(), ApiError> {
    state.handle().inspect(|h| h.pairing.cancel());
    Ok(())
}

/// Registers the host with every installed browser again.
pub fn reinstall_host(
    state: &BridgeState,
    registrar: &dyn NativeHostRegistrar,
    bundled_host: Option<&Path>,
) -> Result<Vec<BrowserRegistrationDto>, ApiError> {
    if state.store_kind() == mypass_platform::endpoint_store::SharedStoreKind::Keychain {
        return Ok(registrar.status().iter().map(registration_dto).collect());
    }
    let Some(bundled) = bundled_host else {
        return Err(ApiError {
            code: ErrorCode::NotFound,
            message: "the host binary is not bundled with this build".to_owned(),
        });
    };
    let mut suppressed = state.registration_gate();
    let report = registrar.register(bundled).map_err(|e| {
        state.record_registration(crate::bridge::registration_failure(
            registrar,
            e.to_string(),
        ));
        super::internal("host registration failed")
    })?;
    let rows = report.registrations.iter().map(registration_dto).collect();
    *suppressed = false;
    state.record_registration(report);
    Ok(rows)
}

/// Removes only this installation's integration. Platform is injected for portable tests.
pub fn unregister_host(
    state: &BridgeState,
    registrar: &dyn NativeHostRegistrar,
    windows: bool,
) -> Result<Vec<BrowserRegistrationDto>, ApiError> {
    if !windows {
        return Err(ApiError {
            code: ErrorCode::InvalidInput,
            message: "browser integration removal is Windows-only".into(),
        });
    }
    let mut suppressed = state.registration_gate();
    // Even partial removal must not race a queued startup registration.
    *suppressed = true;
    let report = registrar
        .unregister()
        .map_err(|_| super::internal("host removal failed"))?;
    let rows = report.registrations.iter().map(registration_dto).collect();
    state.record_registration(report);
    Ok(rows)
}

#[tauri::command]
#[specta::specta]
pub async fn browser_unregister_host(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
) -> Result<Vec<BrowserRegistrationDto>, ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    let registrar = app_state.0.platform().host_registrar.clone();
    let bridge = state.inner().clone();
    super::blocking(move || {
        unregister_host(&bridge, registrar.as_ref(), cfg!(target_os = "windows"))
    })
    .await
}

fn host_of(url: &str) -> String {
    mypass_core::matcher::host_of(url).unwrap_or_else(|| url.to_owned())
}

/// What a value captured from a registration form is; the review names it in the UI language
/// (only `Other` keeps the page's label). Mirrors `mypass_bridge::protocol::ExtraFieldKind`.
#[derive(Serialize, Deserialize, specta::Type, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum ProposalFieldKind {
    Name,
    GivenName,
    FamilyName,
    Email,
    Phone,
    Birthday,
    Username,
    Organization,
    AddressLine1,
    AddressLine2,
    City,
    Region,
    PostalCode,
    Country,
    Other,
}

impl From<ExtraFieldKind> for ProposalFieldKind {
    fn from(kind: ExtraFieldKind) -> Self {
        match kind {
            ExtraFieldKind::Name => Self::Name,
            ExtraFieldKind::GivenName => Self::GivenName,
            ExtraFieldKind::FamilyName => Self::FamilyName,
            ExtraFieldKind::Email => Self::Email,
            ExtraFieldKind::Phone => Self::Phone,
            ExtraFieldKind::Birthday => Self::Birthday,
            ExtraFieldKind::Username => Self::Username,
            ExtraFieldKind::Organization => Self::Organization,
            ExtraFieldKind::AddressLine1 => Self::AddressLine1,
            ExtraFieldKind::AddressLine2 => Self::AddressLine2,
            ExtraFieldKind::City => Self::City,
            ExtraFieldKind::Region => Self::Region,
            ExtraFieldKind::PostalCode => Self::PostalCode,
            ExtraFieldKind::Country => Self::Country,
            ExtraFieldKind::Other => Self::Other,
        }
    }
}

/// One extra value of a registration form, offered as a custom field of the new login. The value
/// is wiped on drop; `Debug` hides it.
#[derive(Serialize, Deserialize, specta::Type, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProposalField {
    pub kind: ProposalFieldKind,
    pub label: String,
    pub value: String,
}

impl Drop for ProposalField {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.value);
    }
}

impl std::fmt::Debug for ProposalField {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProposalField")
            .field("kind", &self.kind)
            .finish_non_exhaustive()
    }
}

/// A taken save proposal: the editor model, the extra values of a registration form the user may
/// keep or drop (each becomes a custom field of the model), and a prefilled Address entry when the
/// form had an address no Address entry of the vault holds yet (created only when the user ticks
/// it). Empty extras and no address for a plain login or a one-time-password proposal.
#[derive(Serialize, Deserialize, specta::Type, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProposal {
    pub model: EntryEditModel,
    pub extra_fields: Vec<ProposalField>,
    pub address: Option<EntryEditModel>,
}

/// A country value of two letters is a country code, anything else its name.
fn is_country_code(value: &str) -> bool {
    value.len() == 2 && value.chars().all(|c| c.is_ascii_alphabetic())
}

/// The Address entry a registration form's values make, titled after the person (or the site).
/// `login_email` is the username when it was typed into the form's email field: the form then has
/// no separate email value, and the address gets it unless an email extra came too.
fn address_model(
    core: &AppCore,
    url: &str,
    extras: &[ProposalExtra],
    login_email: Option<&str>,
) -> Result<EntryEditModel, ApiError> {
    let mut model = core.entry_new_model(EntryTypeDto::Address, None)?;
    let mut address = model
        .address
        .take()
        .unwrap_or_else(|| AddressDto::with_label("Home"));
    for extra in extras {
        let value = extra.value.as_str();
        let slot = match extra.kind {
            ExtraFieldKind::Name => &mut address.full_name,
            ExtraFieldKind::GivenName => &mut address.given_name,
            ExtraFieldKind::FamilyName => &mut address.family_name,
            ExtraFieldKind::Organization => &mut address.organization,
            ExtraFieldKind::AddressLine1 => &mut address.address_line1,
            ExtraFieldKind::AddressLine2 => &mut address.address_line2,
            ExtraFieldKind::City => &mut address.city,
            ExtraFieldKind::Region => &mut address.region,
            ExtraFieldKind::PostalCode => &mut address.postal_code,
            ExtraFieldKind::Country if is_country_code(value) => &mut address.country_code,
            ExtraFieldKind::Country => &mut address.country_name,
            ExtraFieldKind::Phone => &mut address.phone,
            ExtraFieldKind::Email => &mut address.email,
            ExtraFieldKind::Birthday | ExtraFieldKind::Username | ExtraFieldKind::Other => continue,
        };
        // The first value of a kind wins, like the first matching field of a form.
        if slot.is_empty() {
            *slot = if extra.kind == ExtraFieldKind::Country && is_country_code(value) {
                value.to_ascii_uppercase()
            } else {
                value.to_owned()
            };
        }
    }
    if let Some(email) = login_email {
        if address.email.is_empty() {
            email.clone_into(&mut address.email);
        }
    }
    if address.full_name.is_empty() {
        address.full_name = [address.given_name.as_str(), address.family_name.as_str()]
            .iter()
            .filter(|part| !part.is_empty())
            .copied()
            .collect::<Vec<_>>()
            .join(" ");
    }
    model.title = if address.full_name.is_empty() {
        host_of(url)
    } else {
        address.full_name.clone()
    };
    model.address = Some(address);
    Ok(model)
}

/// A new login for `url`, titled after its host.
fn new_login(core: &AppCore, url: &str) -> Result<EntryEditModel, ApiError> {
    let mut model = core.entry_new_model(EntryTypeDto::Login, None)?;
    model.title = host_of(url);
    model.urls = vec![url.to_owned()];
    Ok(model)
}

fn login_proposal(
    core: &AppCore,
    url: &str,
    username: &str,
    password: &str,
    extras: &[ProposalExtra],
    offer_address: bool,
    username_is_email: bool,
) -> Result<BrowserProposal, ApiError> {
    let mut model = new_login(core, url)?;
    model.username = username.to_owned();
    model.password = password.to_owned();
    let address = if offer_address {
        let login_email = (username_is_email && !username.is_empty()).then_some(username);
        Some(address_model(core, url, extras, login_email)?)
    } else {
        None
    };
    let extra_fields = extras
        .iter()
        .map(|x| ProposalField {
            kind: x.kind.into(),
            label: x.label.clone(),
            value: String::clone(&x.value),
        })
        .collect();
    Ok(BrowserProposal {
        model,
        extra_fields,
        address,
    })
}

fn totp_proposal(
    core: &AppCore,
    url: &str,
    otp: &str,
    entry_id: Option<uuid::Uuid>,
) -> Result<BrowserProposal, ApiError> {
    let existing = match entry_id {
        Some(entry) => match core.entry_edit_model(&entry.simple().to_string()) {
            Ok(model) => Some(model),
            // The entry was deleted meanwhile: the secret still gets a new login.
            Err(e) if e.code == ErrorCode::NotFound => None,
            Err(e) => return Err(e),
        },
        None => None,
    };
    let mut model = match existing {
        Some(model) => model,
        None => new_login(core, url)?,
    };
    model.totp = otp.to_owned();
    Ok(BrowserProposal {
        model,
        extra_fields: Vec::new(),
        address: None,
    })
}

/// The editor model of a proposal, with its extra values. The proposal is spent by this call.
pub fn proposal_take(
    core: &AppCore,
    state: &BridgeState,
    id: &str,
) -> Result<BrowserProposal, ApiError> {
    // Not taken while locked: a lock clears the proposals anyway, and a failed read must not eat it.
    super::ensure_unlocked(core)?;
    let handle = running(state)?;
    let proposal = handle.proposals.take(id).ok_or(ApiError {
        code: ErrorCode::NotFound,
        message: String::new(),
    })?;
    let built = match &proposal {
        Proposal::Login {
            url,
            username,
            password,
            extras,
            offer_address,
            username_is_email,
        } => login_proposal(
            core,
            url,
            username,
            password,
            extras,
            *offer_address,
            *username_is_email,
        ),
        Proposal::UpdateLogin {
            entry_id,
            incarnation,
            password,
        } => {
            let model = core.session.with_db_and_incarnation(|db, live| {
                if live != *incarnation || db.is_in_recycle_bin(*entry_id) {
                    return Err(SessionError::NotFound);
                }
                let mut model = mypass_session::editing::edit_model(db, *entry_id)?;
                if model.entry_type != EntryTypeDto::Login {
                    return Err(SessionError::NotFound);
                }
                model.password = password.to_string();
                model.browser_update_session = Some(incarnation.to_string());
                Ok(model)
            })??;
            Ok(BrowserProposal {
                model,
                extra_fields: Vec::new(),
                address: None,
            })
        }
        Proposal::Totp { url, otp, entry_id } => totp_proposal(core, url, otp, *entry_id),
    };
    if built.is_err() && !matches!(proposal, Proposal::UpdateLogin { .. }) {
        // A failed read must not eat the proposal (it gets a new id; the webview shows the error).
        handle.proposals.put(proposal);
    }
    built
}

/// Forgets every paired browser, including when the stored list is unreadable (the bridge then
/// did not start; it starts afterwards).
pub fn reset_pairings(state: &BridgeState) -> Result<(), ApiError> {
    state.reset_pairings().map_err(|e| pairing_api_error(&e))
}

/// The folder with the unpacked extension, from the places a build can hold it.
pub fn extension_folder_of(app: &AppHandle) -> Option<PathBuf> {
    let resources = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    // The source checkout is a dev-build location only; a release never looks next to its build tree.
    let dev_root = if cfg!(debug_assertions) {
        Path::new(env!("CARGO_MANIFEST_DIR")).parent()
    } else {
        None
    };
    crate::bridge::extension_folder(resources.as_deref(), exe_dir.as_deref(), dev_root)
}

#[tauri::command]
#[specta::specta]
pub async fn browser_status(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
) -> Result<BrowserStatus, ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    let registrar = app_state.0.platform().host_registrar.clone();
    let store_kind = state.store_kind();
    let (handle, failure, host) = (state.handle(), state.start_failure(), state.bundled_host());
    super::blocking(move || {
        let mut report = status(
            handle.as_deref(),
            failure,
            registrar.as_ref(),
            host.as_deref(),
        );
        report.endpoint_store = store_kind.diagnostic_name().into();
        report.can_reinstall_host = store_kind.can_reinstall_host();
        Ok(report)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn browser_revoke(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
    id: String,
) -> Result<(), ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    // Async: the revoke touches the Keychain, which must not run on the main thread.
    let state = state.inner().clone();
    super::blocking(move || revoke(&state, &id)).await
}

/// The pairing code the main window shows, if one is active. Served in every session state:
/// pairing while locked is a feature (the code is shown by the app), so this is the one browser
/// read that is not gated, and it carries nothing else.
pub fn pairing_status(state: &BridgeState) -> Option<PairingChallengeDto> {
    state
        .handle()
        .and_then(|h| h.pairing.active().as_ref().map(Into::into))
}

#[tauri::command]
#[specta::specta]
pub fn browser_pairing_status(
    state: State<'_, BridgeState>,
) -> Result<Option<PairingChallengeDto>, ApiError> {
    Ok(pairing_status(&state))
}

#[tauri::command]
#[specta::specta]
pub fn browser_pairing_cancel(state: State<'_, BridgeState>) -> Result<(), ApiError> {
    pairing_cancel(&state)
}

#[tauri::command]
#[specta::specta]
pub async fn browser_reset_pairings(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
) -> Result<(), ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    let state = state.inner().clone();
    super::blocking(move || reset_pairings(&state)).await
}

#[tauri::command]
#[specta::specta]
pub async fn browser_reinstall_host(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
) -> Result<Vec<BrowserRegistrationDto>, ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    let registrar = app_state.0.platform().host_registrar.clone();
    let bridge = state.inner().clone();
    super::blocking(move || {
        let host = bridge.bundled_host();
        reinstall_host(&bridge, registrar.as_ref(), host.as_deref())
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub fn browser_proposal_take(
    app_state: State<'_, AppState>,
    state: State<'_, BridgeState>,
    id: String,
) -> Result<BrowserProposal, ApiError> {
    proposal_take(&app_state.0, &state, &id)
}

/// Reveals the extension folder with the same helper as `app_reveal_backups`.
#[tauri::command]
#[specta::specta]
pub async fn browser_show_extension_folder(
    app: AppHandle,
    app_state: State<'_, AppState>,
) -> Result<(), ApiError> {
    super::ensure_unlocked(&app_state.0)?;
    let folder = extension_folder_of(&app).ok_or(ApiError {
        code: ErrorCode::NotFound,
        message: String::new(),
    })?;
    let data = app
        .path()
        .app_data_dir()
        .map_err(|e| super::internal(e.to_string()))?;
    super::blocking(move || {
        let copy =
            crate::extension_copy::writable_extension(&folder, &data, env!("CARGO_PKG_VERSION"))
                .map_err(|e| super::internal(e.to_string()))?;
        tauri_plugin_opener::reveal_item_in_dir(copy).map_err(|e| super::internal(e.to_string()))
    })
    .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::bridge::test_support::{fixture, pair, unstarted};
    use mypass_bridge::protocol::{ExtensionScanState, PermissionState, ProxyState};
    use mypass_platform::testing::FakeHostRegistrar;
    use zeroize::Zeroizing;

    fn report() -> BrowserDiagnosticsReport {
        BrowserDiagnosticsReport {
            proxy_state: ProxyState::Active,
            permission_state: PermissionState::Granted,
            password_saving_enabled: Some(false),
            extension_scan_state: ExtensionScanState::Complete,
            enabled_managers: vec!["Other manager".into()],
        }
    }

    fn status_of(f: &crate::bridge::test_support::Fixture) -> BrowserStatus {
        status(
            f.state.handle().as_deref(),
            f.state.start_failure(),
            f.w.core.platform().host_registrar.as_ref(),
            None,
        )
    }

    #[test]
    fn browser_status_contains_no_secret_or_hash() {
        let f = fixture(true);
        let secret = pair(&f);
        let hash = mypass_bridge::pairing::sha256_hex(&secret);
        let id = f.handle().pairing.list()[0].id;
        f.handle().diagnostics.record(report(), id, 1_700_000_000);
        let status = status_of(&f);
        assert!(status.listening);
        assert_eq!(status.paired.len(), 1);
        assert_eq!(status.paired[0].label, "Chrome");
        assert_eq!(
            status.paired[0].diagnostics.as_ref().unwrap().proxy_state,
            "active"
        );
        let json = serde_json::to_string(&status).unwrap();
        for forbidden in [secret.as_str(), hash.as_str(), "secretHash", "secret_hash"] {
            assert!(!json.contains(forbidden), "status leaks {forbidden}");
        }
    }

    #[test]
    fn browser_status_shows_the_pairing_code_with_its_expiry() {
        let f = fixture(true);
        f.handle().pairing.start(Some("Chrome"));
        let pairing = status_of(&f).pairing.unwrap();
        assert_eq!(pairing.code.len(), 6);
        assert!((pairing.expires_at - 1_700_000_120_000.0).abs() < 0.5);
    }

    #[test]
    fn browser_status_of_a_bridge_that_did_not_start_says_so() {
        let f = unstarted(true, None);
        let status = status_of(&f);
        assert!(!status.listening);
        assert!(status.paired.is_empty());
    }

    #[test]
    fn browser_revoke_removes_pairing_and_diagnostics() {
        let f = fixture(true);
        let secret = pair(&f);
        let other = pair(&f);
        let id = f.handle().pairing.list()[0].id;
        let other_id = f.handle().pairing.list()[1].id;
        f.handle().diagnostics.record(report(), id, 1);
        f.handle().diagnostics.record(report(), other_id, 1);
        let changed = f.events.count("bridge_changed");
        revoke(&f.state, &mypass_bridge::views::wire_id(id)).unwrap();
        assert!(!f.handle().pairing.is_authorized(Some(&secret)));
        assert!(f.handle().pairing.is_authorized(Some(&other)));
        assert!(f.handle().diagnostics.get(id).is_none());
        assert!(
            f.handle().diagnostics.get(other_id).is_some(),
            "only that browser's"
        );
        assert!(
            f.events.count("bridge_changed") > changed,
            "BridgeChangedEvent went out"
        );
    }

    #[test]
    fn browser_revoke_rejects_a_malformed_id() {
        let f = fixture(true);
        assert_eq!(
            revoke(&f.state, "nope").unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    /// Pairing while locked is a feature: the main window reads the code through
    /// `browser_pairing_status`, which carries the code alone and is served while locked.
    #[test]
    fn the_pairing_status_serves_the_code_while_locked() {
        let f = fixture(true);
        f.w.core.vault_lock().unwrap();
        assert_eq!(
            f.w.core.vault_status().unwrap().state,
            mypass_session::SessionState::Locked
        );
        let app = tauri::test::mock_builder()
            .manage(f.state.clone())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let status = || browser_pairing_status(app.state());
        assert_eq!(status().unwrap(), None);
        f.handle()
            .service
            .handle(mypass_bridge::protocol::Request::StartPairing {
                token: "t".into(),
                browser: None,
            });
        let code = f.handle().pairing.active().unwrap().code;
        assert_eq!(status().unwrap().map(|p| p.code), Some(code));
        pairing_cancel(&f.state).unwrap();
        assert_eq!(status().unwrap(), None);
    }

    #[test]
    fn browser_pairing_cancel_drops_the_code_and_lowers_the_window() {
        let f = fixture(true);
        f.handle()
            .service
            .handle(mypass_bridge::protocol::Request::StartPairing {
                token: "t".into(),
                browser: None,
            });
        pairing_cancel(&f.state).unwrap();
        assert!(f.handle().pairing.active().is_none());
        assert_eq!(f.on_top(), [true, false]);
    }

    #[test]
    fn every_pairing_error_maps_to_the_same_fixed_internal_error() {
        for e in [
            PairingError::Store("keychain says secret-detail".into()),
            PairingError::Corrupt,
            PairingError::TooMany,
        ] {
            let mapped = pairing_api_error(&e);
            assert_eq!(mapped.code, ErrorCode::Internal);
            assert_eq!(mapped.message, "internal error");
        }
    }

    #[test]
    fn reset_pairings_forgets_every_browser_and_their_diagnostics() {
        let f = fixture(true);
        let secret = pair(&f);
        let id = f.handle().pairing.list()[0].id;
        f.handle().diagnostics.record(report(), id, 1);
        reset_pairings(&f.state).unwrap();
        assert!(f.handle().pairing.list().is_empty());
        assert!(!f.handle().pairing.is_authorized(Some(&secret)));
        assert!(f.handle().diagnostics.get(id).is_none());
    }

    fn failing_state(
        f: &crate::bridge::test_support::Fixture,
        error: fn() -> crate::bridge::BridgeStartError,
    ) -> BridgeState {
        BridgeState::new(
            Box::new(move |_| Err(error())),
            Arc::clone(&f.w.core.platform().secrets),
            None,
            f.events.clone(),
        )
    }

    #[test]
    fn an_unusable_endpoint_store_is_reported_as_a_fixed_reason() {
        use crate::bridge::BridgeStartError;
        use mypass_bridge::server::ServerError;
        let f = unstarted(false, None);
        let state = failing_state(&f, || {
            BridgeStartError::Server(ServerError::Endpoint(
                "/Users/me/secrets/shared is group readable".into(),
            ))
        });
        assert!(state.start().is_err());
        let report = status(
            None,
            state.start_failure(),
            f.w.core.platform().host_registrar.as_ref(),
            None,
        );
        assert!(!report.listening);
        assert!(!report.pairing_store_failed);
        assert_eq!(
            report.start_failure,
            Some(BrowserStartFailure::EndpointStoreUnusable)
        );
        let json = serde_json::to_string(&report).unwrap();
        assert!(json.contains("\"startFailure\":\"endpointStoreUnusable\""));
        assert!(
            !json.contains("/Users/me"),
            "no store detail reaches the webview"
        );
    }

    #[test]
    fn a_start_worker_that_cannot_be_spawned_is_recorded_published_and_reported() {
        let f = unstarted(false, None);
        let before = f.events.count("bridge_changed");
        // The production entry point with a spawner that refuses, like a failed thread spawn.
        f.state
            .start_in_background(|_job| Err(std::io::Error::other("no threads")));
        assert_eq!(
            f.state.start_failure(),
            Some(crate::bridge::StartFailure::Worker)
        );
        assert_eq!(f.events.count("bridge_changed"), before + 1, "published");
        let report = status(
            None,
            f.state.start_failure(),
            f.w.core.platform().host_registrar.as_ref(),
            None,
        );
        assert_eq!(
            report.start_failure,
            Some(BrowserStartFailure::WorkerUnavailable)
        );
        assert!(!report.listening);
    }

    #[test]
    fn a_start_worker_that_runs_starts_the_bridge_and_publishes_once() {
        let f = unstarted(false, None);
        let before = f.events.count("bridge_changed");
        f.state.start_in_background(|job| {
            job();
            Ok(())
        });
        assert!(f.state.start_failure().is_none());
        assert!(f.state.handle().is_some());
        assert!(f.events.count("bridge_changed") > before);
    }

    #[test]
    fn the_other_start_failures_have_their_own_reasons() {
        use crate::bridge::BridgeStartError;
        use mypass_bridge::server::ServerError;
        let f = unstarted(false, None);
        type Case = (fn() -> BridgeStartError, Option<BrowserStartFailure>, bool);
        let cases: [Case; 5] = [
            (
                || BridgeStartError::Server(ServerError::Bind("in use".into())),
                Some(BrowserStartFailure::ListenerUnavailable),
                false,
            ),
            (
                || BridgeStartError::Thread("no threads".into()),
                Some(BrowserStartFailure::WorkerUnavailable),
                false,
            ),
            (
                // The accept thread of the server could not be spawned: not a listener failure.
                || BridgeStartError::Server(ServerError::Worker("no threads".into())),
                Some(BrowserStartFailure::WorkerUnavailable),
                false,
            ),
            (
                || BridgeStartError::LegacyEndpoint,
                Some(BrowserStartFailure::EndpointStoreUnusable),
                false,
            ),
            (
                || BridgeStartError::PairingStore(PairingError::Corrupt),
                None,
                true,
            ),
        ];
        for (error, reason, pairing) in cases {
            let state = failing_state(&f, error);
            assert!(state.start().is_err());
            let report = status(
                None,
                state.start_failure(),
                f.w.core.platform().host_registrar.as_ref(),
                None,
            );
            assert_eq!(report.start_failure, reason);
            assert_eq!(report.pairing_store_failed, pairing);
        }
        // A bridge that runs reports no failure.
        let running = fixture(true);
        assert_eq!(running.state.start_failure(), None);
        assert_eq!(status_of(&running).start_failure, None);
    }

    #[test]
    fn browser_unregister_is_windows_only_and_requires_no_vault() {
        let f = unstarted(false, Some(PathBuf::from("/h/mypass-host")));
        let registrar = f.w.fake.host_registrar.as_ref();
        assert_eq!(
            unregister_host(&f.state, registrar, false)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(registrar.unregister_calls(), 0);
        let rows = unregister_host(&f.state, registrar, true).unwrap();
        assert!(rows.iter().all(|r| r.state == "missing"));
        f.state.start().unwrap();
        f.handle().join_registration();
        assert_eq!(
            registrar.register_calls(),
            0,
            "removal suppresses a queued startup"
        );
        reinstall_host(&f.state, registrar, Some(Path::new("/h/mypass-host"))).unwrap();
        assert_eq!(
            registrar.register_calls(),
            1,
            "explicit repair restores immediately"
        );
    }

    #[test]
    fn browser_remove_after_startup_cannot_be_undone_by_worker() {
        let f = unstarted(false, Some(PathBuf::from("/h/mypass-host")));
        f.state.start().unwrap();
        let registrar = f.w.fake.host_registrar.as_ref();
        unregister_host(&f.state, registrar, true).unwrap();
        f.handle().join_registration();
        assert!(registrar
            .status()
            .iter()
            .all(|r| r.state == mypass_platform::RegistrationState::Missing));
        assert_eq!(registrar.unregister_calls(), 1);
    }

    #[test]
    fn browser_status_retains_startup_failure_and_repair_returns_fresh_rows() {
        let f = unstarted(false, Some(PathBuf::from("/h/mypass-host")));
        let registrar = f.w.fake.host_registrar.as_ref();
        registrar.fail_next(mypass_platform::PlatformError::Failed(
            "registry unavailable".into(),
        ));
        f.state.start().unwrap();
        f.handle().join_registration();
        assert!(status_of(&f)
            .registrations
            .iter()
            .all(|r| r.state == "error"
                && r.detail
                    .as_deref()
                    .is_some_and(|s| s.contains("registry unavailable"))));
        let fresh = reinstall_host(&f.state, registrar, Some(Path::new("/h/mypass-host"))).unwrap();
        assert!(fresh.iter().any(|r| r.state == "ok"));
        assert_eq!(registrar.register_calls(), 2);
        assert!(status_of(&f)
            .registrations
            .iter()
            .all(|r| r.state != "error"));
    }

    fn put_login(f: &crate::bridge::test_support::Fixture) -> String {
        f.handle().proposals.put(Proposal::Login {
            url: "https://www.example.com/login".into(),
            username: "me".into(),
            password: Zeroizing::new("hunter2".into()),
            extras: Vec::new(),
            offer_address: false,
            username_is_email: false,
        })
    }

    #[test]
    fn proposal_take_returns_edit_model_once_and_then_not_found() {
        let f = fixture(true);
        let id = put_login(&f);
        let model = proposal_take(&f.w.core, &f.state, &id).unwrap().model;
        assert_eq!(model.password, "hunter2");
        let err = proposal_take(&f.w.core, &f.state, &id).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
    }

    #[test]
    fn proposal_take_login_prefills_title_username_url() {
        let f = fixture(true);
        let id = put_login(&f);
        let taken = proposal_take(&f.w.core, &f.state, &id).unwrap();
        assert!(taken.extra_fields.is_empty());
        assert!(taken.address.is_none());
        let model = taken.model;
        assert_eq!(model.id, None);
        assert_eq!(model.entry_type, EntryTypeDto::Login);
        assert_eq!(model.title, "www.example.com");
        assert_eq!(model.username, "me");
        assert_eq!(model.urls, ["https://www.example.com/login"]);
        let root = f.w.core.sidebar_get().unwrap().root_group_id;
        assert_eq!(model.group_id, root);
    }

    #[test]
    fn password_update_proposal_opens_the_existing_login_editor_and_keeps_history_on_save() {
        let f = fixture(true);
        let core = &f.w.core;
        let mut model = core.entry_new_model(EntryTypeDto::Login, None).unwrap();
        model.title = "Existing account".into();
        model.password = "old-password".into();
        model.username = "alice".into();
        let entry = core.entry_save(model).unwrap();
        let incarnation = core.session.unlocked_incarnation().unwrap();
        let proposal = f.handle().proposals.put(Proposal::UpdateLogin {
            entry_id: uuid::Uuid::parse_str(&entry).unwrap(),
            incarnation,
            password: Zeroizing::new("new-password".into()),
        });
        let taken = proposal_take(core, &f.state, &proposal).unwrap();
        assert_eq!(taken.model.id.as_deref(), Some(entry.as_str()));
        assert_eq!(taken.model.username, "alice");
        assert_eq!(taken.model.password, "new-password");
        assert_eq!(
            core.entry_edit_model(&entry).unwrap().password,
            "old-password"
        );
        assert_eq!(core.entry_save(taken.model).unwrap(), entry);
        assert_eq!(
            core.entry_edit_model(&entry).unwrap().password,
            "new-password"
        );
        assert_eq!(core.entry_history(&entry).unwrap().len(), 1);
    }

    #[test]
    fn proposal_take_totp_with_entry_sets_otp_on_that_entry_model() {
        let f = fixture(true);
        let mut model = f.w.core.entry_new_model(EntryTypeDto::Login, None).unwrap();
        model.title = "Mail".into();
        model.password = "pw".into();
        let entry = f.w.core.entry_save(model).unwrap();
        let entry_uuid = uuid::Uuid::parse_str(&entry).unwrap();
        let id = f.handle().proposals.put(Proposal::Totp {
            url: "https://mail.example".into(),
            otp: Zeroizing::new("JBSWY3DPEHPK3PXP".into()),
            entry_id: Some(entry_uuid),
        });
        let taken = proposal_take(&f.w.core, &f.state, &id).unwrap().model;
        assert_eq!(taken.id.as_deref(), Some(entry.as_str()));
        assert_eq!(taken.title, "Mail");
        assert_eq!(taken.totp, "JBSWY3DPEHPK3PXP");
    }

    #[test]
    fn proposal_take_totp_without_entry_is_a_new_login_with_the_otp() {
        let f = fixture(true);
        let id = f.handle().proposals.put(Proposal::Totp {
            url: "https://mail.example/x".into(),
            otp: Zeroizing::new("JBSWY3DPEHPK3PXP".into()),
            entry_id: None,
        });
        let taken = proposal_take(&f.w.core, &f.state, &id).unwrap().model;
        assert_eq!(taken.id, None);
        assert_eq!(taken.title, "mail.example");
        assert_eq!(taken.totp, "JBSWY3DPEHPK3PXP");
    }

    fn extra(kind: ExtraFieldKind, label: &str, value: &str) -> ProposalExtra {
        ProposalExtra {
            kind,
            label: label.into(),
            value: Zeroizing::new(value.into()),
        }
    }

    fn put_registration(f: &crate::bridge::test_support::Fixture, offer_address: bool) -> String {
        put_registration_with(f, offer_address, false)
    }

    fn put_registration_with(
        f: &crate::bridge::test_support::Fixture,
        offer_address: bool,
        username_is_email: bool,
    ) -> String {
        f.handle().proposals.put(Proposal::Login {
            url: "https://shop.example/register".into(),
            username: "ann@example.com".into(),
            password: Zeroizing::new("N3w-Passw0rd".into()),
            extras: vec![
                extra(ExtraFieldKind::GivenName, "First name", "Ann"),
                extra(ExtraFieldKind::FamilyName, "Last name", "Lee"),
                extra(ExtraFieldKind::Phone, "Phone", "+380501234567"),
                extra(ExtraFieldKind::AddressLine1, "Street", "1 Main St"),
                extra(ExtraFieldKind::City, "City", "Lviv"),
                extra(ExtraFieldKind::Country, "Country", "ua"),
                extra(ExtraFieldKind::Other, "Nickname", "annie"),
            ],
            offer_address,
            username_is_email,
        })
    }

    #[test]
    fn proposal_take_hands_out_the_extra_fields_beside_the_login() {
        let f = fixture(true);
        let id = put_registration(&f, false);
        let taken = proposal_take(&f.w.core, &f.state, &id).unwrap();
        assert_eq!(taken.model.username, "ann@example.com");
        assert_eq!(taken.model.password, "N3w-Passw0rd");
        // The extras are not custom fields yet: the review decides which ones become fields.
        assert!(taken.model.custom_fields.is_empty());
        let rows: Vec<_> = taken
            .extra_fields
            .iter()
            .map(|x| (x.kind, x.label.as_str(), x.value.as_str()))
            .collect();
        assert_eq!(rows.len(), 7);
        assert_eq!(rows[0], (ProposalFieldKind::GivenName, "First name", "Ann"));
        assert_eq!(rows[6], (ProposalFieldKind::Other, "Nickname", "annie"));
        assert!(
            taken.address.is_none(),
            "no Address entry when none is offered"
        );
        assert!(!format!("{:?}", taken.extra_fields).contains("annie"));
    }

    #[test]
    fn proposal_take_prefills_an_address_entry_when_one_is_offered() {
        let f = fixture(true);
        let id = put_registration(&f, true);
        let address = proposal_take(&f.w.core, &f.state, &id)
            .unwrap()
            .address
            .expect("an address model");
        assert_eq!(address.id, None);
        assert_eq!(address.entry_type, EntryTypeDto::Address);
        assert_eq!(address.title, "Ann Lee");
        let dto = address.address.as_ref().unwrap();
        assert_eq!(
            (
                dto.full_name.as_str(),
                dto.given_name.as_str(),
                dto.family_name.as_str(),
                dto.address_line1.as_str(),
                dto.city.as_str(),
                dto.country_code.as_str(),
                dto.country_name.as_str(),
                dto.phone.as_str(),
            ),
            (
                "Ann Lee",
                "Ann",
                "Lee",
                "1 Main St",
                "Lviv",
                "UA",
                "",
                "+380501234567"
            )
        );
        // The model saves as it is: the user only ticks the box.
        let saved = f.w.core.entry_save(address).unwrap();
        assert!(!saved.is_empty());
    }

    #[test]
    fn an_address_entry_gets_the_email_that_was_typed_as_the_username() {
        let f = fixture(true);
        let id = put_registration_with(&f, true, true);
        let taken = proposal_take(&f.w.core, &f.state, &id).unwrap();
        assert_eq!(taken.model.username, "ann@example.com");
        let address = taken.address.expect("an address model");
        assert_eq!(address.address.as_ref().unwrap().email, "ann@example.com");
        // Without the flag the username is not taken for an email.
        let id = put_registration_with(&f, true, false);
        let address = proposal_take(&f.w.core, &f.state, &id)
            .unwrap()
            .address
            .expect("an address model");
        assert_eq!(address.address.as_ref().unwrap().email, "");
    }

    #[test]
    fn proposal_take_while_locked_is_locked_and_keeps_nothing_alive() {
        let f = fixture(true);
        let id = put_login(&f);
        f.w.core.vault_lock().unwrap();
        assert_eq!(
            proposal_take(&f.w.core, &f.state, &id).unwrap_err().code,
            ErrorCode::Locked
        );
    }

    #[test]
    fn reinstall_host_reports_every_row_and_needs_a_bundled_host() {
        let f = fixture(true);
        let registrar: &FakeHostRegistrar = &f.w.fake.host_registrar;
        let rows = reinstall_host(&f.state, registrar, Some(Path::new("/h/mypass-host"))).unwrap();
        assert!(rows.iter().any(|r| r.state == "ok"));
        assert_eq!(registrar.register_calls(), 1);
        assert_eq!(
            reinstall_host(&f.state, registrar, None).unwrap_err().code,
            ErrorCode::NotFound
        );
        assert_eq!(registrar.register_calls(), 1);
    }

    #[test]
    fn reinstall_host_failure_is_a_fixed_internal_error() {
        let f = fixture(true);
        f.w.fake
            .host_registrar
            .fail_next(mypass_platform::PlatformError::Failed(
                "/secret/path".into(),
            ));
        let err = reinstall_host(
            &f.state,
            f.w.fake.host_registrar.as_ref(),
            Some(Path::new("/h/mypass-host")),
        )
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Internal);
        assert!(!err.message.contains("/secret"));
    }
}
