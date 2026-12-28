//! Gating rules: which requests are answered while the vault is locked, which need a paired
//! browser, which count as user activity for the idle auto-lock, and which responses count as
//! "served".
//!
//! Every `match` below is exhaustive with no catch-all arm (clippy enforces it through
//! `wildcard_enum_match_arm`, and a test scans the source): a new message must make an explicit
//! decision here rather than silently inheriting one.

#![deny(clippy::wildcard_enum_match_arm)]

use crate::protocol::{Request, Response};

impl Request {
    /// The endpoint token every request carries.
    pub fn token(&self) -> &str {
        match self {
            Self::GetCredentials { token, .. }
            | Self::GetAutofillOffer { token, .. }
            | Self::GetFavorites { token, .. }
            | Self::ListEntries { token, .. }
            | Self::SearchEntries { token, .. }
            | Self::CreateEntry { token, .. }
            | Self::FillAddress { token, .. }
            | Self::FillPerson { token, .. }
            | Self::FillCredential { token, .. }
            | Self::GetTotp { token, .. }
            | Self::GetAutomaticTotp { token, .. }
            | Self::ProposeSaveLogin { token, .. }
            | Self::CheckSubmittedLogin { token, .. }
            | Self::AddEntryIdentifier { token, .. }
            | Self::ProposeSaveTotp { token, .. }
            | Self::StartPairing { token, .. }
            | Self::CompletePairing { token, .. }
            | Self::RequestUnlock { token, .. }
            | Self::LockVault { token, .. }
            | Self::OpenApp { token, .. }
            | Self::OpenBrowserSettings { token, .. }
            | Self::ReportBrowserDiagnostics { token, .. }
            | Self::GetPasskeyProxyStatus { token, .. }
            | Self::SetPasskeyProxyEnabled { token, .. }
            | Self::PasskeyCreate { token, .. }
            | Self::PasskeyCreateConfirm { token, .. }
            | Self::PasskeyGet { token, .. }
            | Self::PasskeyGetApprove { token, .. }
            | Self::PasskeyCancel { token, .. }
            | Self::GeneratePassword { token, .. }
            | Self::RecordGeneratedPassword { token, .. }
            | Self::GetGeneratedPasswordHistory { token, .. }
            | Self::DeleteGeneratedPassword { token, .. }
            | Self::UnlockWithPassword { token, .. }
            | Self::UnlockWithDevice { token, .. }
            | Self::GetUnlockOptions { token, .. }
            | Self::RecordSocialSignIn { token, .. }
            | Self::GetSocialSignIn { token, .. }
            | Self::ListCards { token, .. }
            | Self::FillCard { token, .. }
            | Self::CardExists { token, .. }
            | Self::SaveCard { token, .. } => token,
        }
    }

    /// The pairing secret, when the request carries one. The two handshake requests have none.
    pub fn pairing(&self) -> Option<&str> {
        match self {
            Self::StartPairing { .. } | Self::CompletePairing { .. } => None,
            Self::GetCredentials { pairing, .. }
            | Self::GetAutofillOffer { pairing, .. }
            | Self::GetFavorites { pairing, .. }
            | Self::ListEntries { pairing, .. }
            | Self::SearchEntries { pairing, .. }
            | Self::CreateEntry { pairing, .. }
            | Self::FillAddress { pairing, .. }
            | Self::FillPerson { pairing, .. }
            | Self::FillCredential { pairing, .. }
            | Self::GetTotp { pairing, .. }
            | Self::GetAutomaticTotp { pairing, .. }
            | Self::ProposeSaveLogin { pairing, .. }
            | Self::CheckSubmittedLogin { pairing, .. }
            | Self::AddEntryIdentifier { pairing, .. }
            | Self::ProposeSaveTotp { pairing, .. }
            | Self::RequestUnlock { pairing, .. }
            | Self::LockVault { pairing, .. }
            | Self::OpenApp { pairing, .. }
            | Self::OpenBrowserSettings { pairing, .. }
            | Self::ReportBrowserDiagnostics { pairing, .. }
            | Self::GetPasskeyProxyStatus { pairing, .. }
            | Self::SetPasskeyProxyEnabled { pairing, .. }
            | Self::PasskeyCreate { pairing, .. }
            | Self::PasskeyCreateConfirm { pairing, .. }
            | Self::PasskeyGet { pairing, .. }
            | Self::PasskeyGetApprove { pairing, .. }
            | Self::PasskeyCancel { pairing, .. }
            | Self::GeneratePassword { pairing, .. }
            | Self::RecordGeneratedPassword { pairing, .. }
            | Self::GetGeneratedPasswordHistory { pairing, .. }
            | Self::DeleteGeneratedPassword { pairing, .. }
            | Self::UnlockWithPassword { pairing, .. }
            | Self::UnlockWithDevice { pairing, .. }
            | Self::GetUnlockOptions { pairing, .. }
            | Self::RecordSocialSignIn { pairing, .. }
            | Self::GetSocialSignIn { pairing, .. }
            | Self::ListCards { pairing, .. }
            | Self::FillCard { pairing, .. }
            | Self::CardExists { pairing, .. }
            | Self::SaveCard { pairing, .. } => pairing.as_deref(),
        }
    }

    /// The wire `type` string of this request.
    pub fn name(&self) -> &'static str {
        match self {
            Self::GetCredentials { .. } => "getCredentials",
            Self::GetAutofillOffer { .. } => "getAutofillOffer",
            Self::GetFavorites { .. } => "getFavorites",
            Self::ListEntries { .. } => "listEntries",
            Self::SearchEntries { .. } => "searchEntries",
            Self::CreateEntry { .. } => "createEntry",
            Self::FillAddress { .. } => "fillAddress",
            Self::FillPerson { .. } => "fillPerson",
            Self::FillCredential { .. } => "fillCredential",
            Self::GetTotp { .. } => "getTotp",
            Self::GetAutomaticTotp { .. } => "getAutomaticTotp",
            Self::ProposeSaveLogin { .. } => "proposeSaveLogin",
            Self::CheckSubmittedLogin { .. } => "checkSubmittedLogin",
            Self::AddEntryIdentifier { .. } => "addEntryIdentifier",
            Self::ProposeSaveTotp { .. } => "proposeSaveTotp",
            Self::StartPairing { .. } => "startPairing",
            Self::CompletePairing { .. } => "completePairing",
            Self::RequestUnlock { .. } => "requestUnlock",
            Self::LockVault { .. } => "lockVault",
            Self::OpenApp { .. } => "openApp",
            Self::OpenBrowserSettings { .. } => "openBrowserSettings",
            Self::ReportBrowserDiagnostics { .. } => "reportBrowserDiagnostics",
            Self::GetPasskeyProxyStatus { .. } => "getPasskeyProxyStatus",
            Self::SetPasskeyProxyEnabled { .. } => "setPasskeyProxyEnabled",
            Self::PasskeyCreate { .. } => "passkeyCreate",
            Self::PasskeyCreateConfirm { .. } => "passkeyCreateConfirm",
            Self::PasskeyGet { .. } => "passkeyGet",
            Self::PasskeyGetApprove { .. } => "passkeyGetApprove",
            Self::PasskeyCancel { .. } => "passkeyCancel",
            Self::GeneratePassword { .. } => "generatePassword",
            Self::RecordGeneratedPassword { .. } => "recordGeneratedPassword",
            Self::GetGeneratedPasswordHistory { .. } => "getGeneratedPasswordHistory",
            Self::DeleteGeneratedPassword { .. } => "deleteGeneratedPassword",
            Self::UnlockWithPassword { .. } => "unlockWithPassword",
            Self::UnlockWithDevice { .. } => "unlockWithDevice",
            Self::GetUnlockOptions { .. } => "getUnlockOptions",
            Self::RecordSocialSignIn { .. } => "recordSocialSignIn",
            Self::GetSocialSignIn { .. } => "getSocialSignIn",
            Self::ListCards { .. } => "listCards",
            Self::FillCard { .. } => "fillCard",
            Self::CardExists { .. } => "cardExists",
            Self::SaveCard { .. } => "saveCard",
        }
    }

    /// Allows pairing, unlock, proxy status and app-level actions while the vault is locked.
    pub fn is_answerable_while_locked(&self) -> bool {
        match self {
            Self::RequestUnlock { .. }
            | Self::GetPasskeyProxyStatus { .. }
            | Self::OpenBrowserSettings { .. }
            | Self::ReportBrowserDiagnostics { .. }
            | Self::StartPairing { .. }
            | Self::CompletePairing { .. }
            | Self::UnlockWithPassword { .. }
            | Self::UnlockWithDevice { .. }
            | Self::GetUnlockOptions { .. }
            // A paired lock also revokes pending device authorization in an already locked vault.
            | Self::LockVault { .. }
            | Self::OpenApp { .. } => true,
            Self::GetCredentials { .. }
            | Self::GetAutofillOffer { .. }
            | Self::GetFavorites { .. }
            | Self::ListEntries { .. }
            | Self::SearchEntries { .. }
            | Self::CreateEntry { .. }
            | Self::FillAddress { .. }
            | Self::FillPerson { .. }
            | Self::FillCredential { .. }
            | Self::GetTotp { .. }
            | Self::CheckSubmittedLogin { .. }
            | Self::GetAutomaticTotp { .. }
            | Self::ProposeSaveLogin { .. }
            | Self::AddEntryIdentifier { .. }
            | Self::ProposeSaveTotp { .. }
            | Self::SetPasskeyProxyEnabled { .. }
            | Self::PasskeyCreate { .. }
            | Self::PasskeyCreateConfirm { .. }
            | Self::PasskeyGet { .. }
            | Self::PasskeyGetApprove { .. }
            | Self::PasskeyCancel { .. }
            | Self::GeneratePassword { .. }
            | Self::RecordGeneratedPassword { .. }
            | Self::GetGeneratedPasswordHistory { .. }
            | Self::DeleteGeneratedPassword { .. }
            | Self::RecordSocialSignIn { .. }
            | Self::GetSocialSignIn { .. }
            | Self::ListCards { .. }
            | Self::FillCard { .. }
            | Self::CardExists { .. }
            | Self::SaveCard { .. } => false,
        }
    }

    /// Whether handling this request should reset the app's idle auto-lock timer.
    ///
    /// A user working entirely in the browser extension never touches the MyPass window, so the
    /// idle timer's only other reset source (window key and mouse events) never fires for them and
    /// the vault would silently re-lock under an active user. The fix is to reset on extension
    /// traffic too, but ONLY on requests that cannot be produced without a deliberate user
    /// gesture. Background polling and anything a page can trigger on its own must NOT reset the
    /// timer: the content script fires `getCredentials` automatically whenever a login form is
    /// found (all frames, all URLs), and the background script forwards every
    /// `webAuthenticationProxy` create/get event, which page script triggers on its own timing
    /// through `navigator.credentials.create/get()` (including conditional mediation at page
    /// load, with no user gesture at all). Resetting on those would let a hostile or merely noisy
    /// background tab defeat idle auto-lock entirely.
    ///
    /// Classification rule: resets only if the request cannot be produced without a deliberate
    /// user gesture (a trusted click in the content script, or a popup button).
    pub fn resets_auto_lock_timer(&self) -> bool {
        match self {
            Self::CheckSubmittedLogin {
                update_binding,
                context,
                ..
            } => {
                update_binding.is_some()
                    || context.as_ref().is_some_and(|c| c.save_binding.is_some())
            }
            // Gesture-gated: a popup button click (`fillCredential`, `getTotp`,
            // `proposeSaveLogin`, `proposeSaveTotp`, `passkeyCreateConfirm`,
            // `passkeyGetApprove`, `requestUnlock`, the list and search screens and the
            // generator): none of these can fire on a page's own timing.
            Self::FillAddress { .. }
            | Self::FillPerson { .. }
            | Self::FillCredential { .. }
            | Self::GetTotp { .. }
            | Self::ProposeSaveLogin { .. }
            | Self::ProposeSaveTotp { .. }
            | Self::PasskeyCreateConfirm { .. }
            | Self::PasskeyGetApprove { .. }
            | Self::RequestUnlock { .. }
            | Self::UnlockWithPassword { .. }
            | Self::UnlockWithDevice { .. }
            | Self::GeneratePassword { .. }
            | Self::GetFavorites { .. }
            | Self::ListEntries { .. }
            | Self::SearchEntries { .. }
            | Self::CreateEntry { .. }
            | Self::AddEntryIdentifier { .. }
            | Self::RecordGeneratedPassword { .. }
            | Self::GetGeneratedPasswordHistory { .. }
            | Self::DeleteGeneratedPassword { .. } => true,
            // A trusted click on a social sign-in button (`isTrusted` in the content script), or
            // that click replayed right after the user unlocked: a gesture either way.
            Self::RecordSocialSignIn { .. } => true,
            // The checkout menu and its selection each follow a user gesture.
            // The save card's Save button is a trusted click after stable visibility.
            Self::ListCards { .. } | Self::FillCard { .. } | Self::SaveCard { .. } => true,
            // Page-triggerable, no user gesture required: the automatic credential lookup on any
            // detected login form, the social sign-in lookup at page load, and the passkey
            // create/get events forwarded for page-initiated `navigator.credentials` calls, and
            // the card lookup that a page navigation after a checkout triggers, and the code of the
            // step after a login fill, which a code field on that step asks for.
            Self::GetCredentials { .. }
            | Self::GetAutomaticTotp { .. }
            | Self::CardExists { .. }
            | Self::GetAutofillOffer { .. }
            | Self::GetSocialSignIn { .. }
            | Self::PasskeyCreate { .. }
            | Self::PasskeyGet { .. } => false,
            // Can all fire without the user acting: status polling, the app-side toggle mirrored
            // from Settings, the pairing handshake driven by the browser side and the
            // diagnostics report. `lockVault` is a popup gesture, but its job is to lock, so it
            // must not record activity and keep the idle timer alive.
            Self::GetPasskeyProxyStatus { .. }
            | Self::SetPasskeyProxyEnabled { .. }
            | Self::StartPairing { .. }
            | Self::CompletePairing { .. }
            | Self::PasskeyCancel { .. }
            | Self::OpenBrowserSettings { .. }
            | Self::ReportBrowserDiagnostics { .. }
            | Self::LockVault { .. }
            | Self::OpenApp { .. }
            | Self::GetUnlockOptions { .. } => false,
        }
    }

    /// Whether the request needs a paired browser: everything except the two handshake requests.
    pub fn requires_pairing(&self) -> bool {
        match self {
            Self::StartPairing { .. } | Self::CompletePairing { .. } => false,
            Self::GetCredentials { .. }
            | Self::GetAutofillOffer { .. }
            | Self::GetFavorites { .. }
            | Self::ListEntries { .. }
            | Self::SearchEntries { .. }
            | Self::CreateEntry { .. }
            | Self::FillAddress { .. }
            | Self::FillPerson { .. }
            | Self::FillCredential { .. }
            | Self::GetTotp { .. }
            | Self::CheckSubmittedLogin { .. }
            | Self::GetAutomaticTotp { .. }
            | Self::ProposeSaveLogin { .. }
            | Self::AddEntryIdentifier { .. }
            | Self::ProposeSaveTotp { .. }
            | Self::RequestUnlock { .. }
            | Self::LockVault { .. }
            | Self::OpenApp { .. }
            | Self::OpenBrowserSettings { .. }
            | Self::ReportBrowserDiagnostics { .. }
            | Self::GetPasskeyProxyStatus { .. }
            | Self::SetPasskeyProxyEnabled { .. }
            | Self::PasskeyCreate { .. }
            | Self::PasskeyCreateConfirm { .. }
            | Self::PasskeyGet { .. }
            | Self::PasskeyGetApprove { .. }
            | Self::PasskeyCancel { .. }
            | Self::GeneratePassword { .. }
            | Self::RecordGeneratedPassword { .. }
            | Self::GetGeneratedPasswordHistory { .. }
            | Self::UnlockWithPassword { .. }
            | Self::UnlockWithDevice { .. }
            | Self::GetUnlockOptions { .. }
            | Self::DeleteGeneratedPassword { .. }
            | Self::RecordSocialSignIn { .. }
            | Self::GetSocialSignIn { .. }
            | Self::ListCards { .. }
            | Self::FillCard { .. }
            | Self::CardExists { .. }
            | Self::SaveCard { .. } => true,
        }
    }

    /// The seven passkey cases (the proxy status and toggle included).
    pub fn is_passkey(&self) -> bool {
        match self {
            Self::PasskeyCreate { .. }
            | Self::PasskeyCreateConfirm { .. }
            | Self::PasskeyGet { .. }
            | Self::PasskeyGetApprove { .. }
            | Self::PasskeyCancel { .. }
            | Self::GetPasskeyProxyStatus { .. }
            | Self::SetPasskeyProxyEnabled { .. } => true,
            Self::GetCredentials { .. }
            | Self::GetAutofillOffer { .. }
            | Self::GetFavorites { .. }
            | Self::ListEntries { .. }
            | Self::SearchEntries { .. }
            | Self::CreateEntry { .. }
            | Self::FillAddress { .. }
            | Self::FillPerson { .. }
            | Self::FillCredential { .. }
            | Self::GetTotp { .. }
            | Self::CheckSubmittedLogin { .. }
            | Self::GetAutomaticTotp { .. }
            | Self::ProposeSaveLogin { .. }
            | Self::AddEntryIdentifier { .. }
            | Self::ProposeSaveTotp { .. }
            | Self::StartPairing { .. }
            | Self::CompletePairing { .. }
            | Self::RequestUnlock { .. }
            | Self::LockVault { .. }
            | Self::OpenApp { .. }
            | Self::OpenBrowserSettings { .. }
            | Self::ReportBrowserDiagnostics { .. }
            | Self::GeneratePassword { .. }
            | Self::RecordGeneratedPassword { .. }
            | Self::GetGeneratedPasswordHistory { .. }
            | Self::UnlockWithPassword { .. }
            | Self::UnlockWithDevice { .. }
            | Self::GetUnlockOptions { .. }
            | Self::DeleteGeneratedPassword { .. }
            | Self::RecordSocialSignIn { .. }
            | Self::GetSocialSignIn { .. }
            | Self::ListCards { .. }
            | Self::FillCard { .. }
            | Self::CardExists { .. }
            | Self::SaveCard { .. } => false,
        }
    }
}

impl Response {
    /// Whether the app actually served the request: false for the refusals (`Locked`,
    /// `PairingRequired`, `Error`) and for a passkey completion that carries an error.
    pub fn was_served(&self) -> bool {
        match self {
            Self::Locked
            | Self::PairingRequired
            | Self::WrongPassword
            | Self::UnlockThrottled { .. }
            | Self::DeviceUnlockUnavailable
            | Self::DeviceNotRecognized { .. }
            | Self::UnlockCancelled
            | Self::UnlockInApp
            | Self::SocialSignInStale
            | Self::CardSaveStale
            | Self::Error { .. } => false,
            Self::PasskeyCreateComplete { error, .. } | Self::PasskeyGetComplete { error, .. } => {
                error.is_none()
            }
            Self::PairingStarted
            | Self::Paired { .. }
            | Self::CredentialList { .. }
            | Self::AutofillOffer { .. }
            | Self::Address { .. }
            | Self::Person { .. }
            | Self::Credential { .. }
            | Self::Totp { .. }
            | Self::SaveProposalAccepted
            | Self::LoginSaveNeeded { .. }
            | Self::UnlockPresented
            | Self::Unlocked
            | Self::UnlockOptions { .. }
            | Self::UnlockNotNeeded
            | Self::PasskeyProxyStatus { .. }
            | Self::PasskeyProxyEnabled { .. }
            | Self::PasskeyCreatePending { .. }
            | Self::PasskeyGetPending { .. }
            | Self::PasskeyCancelled { .. }
            | Self::GeneratedPassword { .. }
            | Self::EntryCreated
            | Self::Acknowledged
            | Self::PasswordHistory { .. }
            | Self::SocialSignIn { .. }
            | Self::CardList { .. }
            | Self::Card { .. }
            | Self::CardStatus { .. }
            | Self::CardSaved
            | Self::CardAlreadySaved => true,
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)] // test-only
mod tests {
    use super::*;
    use crate::protocol::{PasskeyErrorDetails, REQUEST_TYPES};
    use serde_json::{json, Value};

    fn request_json(name: &str, pairing: Option<&str>) -> Value {
        // One superset of every field a variant may require; serde ignores the extras.
        let mut v = json!({
            "type": name,
            "token": "tok-1",
            "url": "https://example.com/",
            "category": "logins",
            "query": "q",
            "entryType": "login",
            "id": "id-1",
            "value": "v",
            "fieldKey": "k",
            "otpauthOrSecret": "JBSWY3DPEHPK3PXP",
            "browser": "chrome",
            "code": "123456",
            "enabled": true,
            "requestId": 7,
            "requestDetailsJson": "{}",
            "originUrl": "https://example.com",
            "entryId": "e-1",
            "pageUrl": "https://example.com/login",
            "provider": "google",
            "domain": "example.com",
            "number": "4242424242424242",
            "checkoutUrl": "https://example.com/checkout",
            "vaultBinding": "b",
            "username": "u",
            "password": "p",
            "report": {
                "proxyState": "active",
                "permissionState": "granted",
                "extensionScanState": "complete",
                "enabledManagers": []
            },
        });
        if let (Some(p), Some(o)) = (pairing, v.as_object_mut()) {
            o.insert("pairing".into(), json!(p));
        }
        v
    }

    fn all_requests(pairing: Option<&str>) -> Vec<Request> {
        REQUEST_TYPES
            .iter()
            .map(|n| {
                serde_json::from_value(request_json(n, pairing))
                    .unwrap_or_else(|e| panic!("{n}: {e}"))
            })
            .collect()
    }

    fn names_where(f: impl Fn(&Request) -> bool) -> Vec<&'static str> {
        let mut v: Vec<&'static str> = all_requests(None)
            .iter()
            .filter(|r| f(r))
            .map(Request::name)
            .collect();
        v.sort_unstable();
        v
    }

    fn sorted(list: &[&'static str]) -> Vec<&'static str> {
        let mut v = list.to_vec();
        v.sort_unstable();
        v
    }

    #[test]
    fn answerable_while_locked_is_exactly_eleven() {
        let expected = sorted(&[
            "requestUnlock",
            "getPasskeyProxyStatus",
            "openBrowserSettings",
            "reportBrowserDiagnostics",
            "openApp",
            "startPairing",
            "completePairing",
            "unlockWithPassword",
            "unlockWithDevice",
            "getUnlockOptions",
            "lockVault",
        ]);
        assert_eq!(names_where(Request::is_answerable_while_locked), expected);
        assert_eq!(expected.len(), 11);
    }

    #[test]
    fn resets_timer_set_is_exactly_the_spec_list() {
        let yes = [
            "fillAddress",
            "fillPerson",
            "fillCredential",
            "getTotp",
            "proposeSaveLogin",
            "proposeSaveTotp",
            "passkeyCreateConfirm",
            "passkeyGetApprove",
            "requestUnlock",
            "unlockWithPassword",
            "unlockWithDevice",
            "generatePassword",
            "getFavorites",
            "listEntries",
            "searchEntries",
            "createEntry",
            "addEntryIdentifier",
            "recordGeneratedPassword",
            "getGeneratedPasswordHistory",
            "deleteGeneratedPassword",
            "recordSocialSignIn",
            "listCards",
            "fillCard",
            "saveCard",
        ];
        let no = [
            "checkSubmittedLogin",
            "getCredentials",
            "getAutomaticTotp",
            "cardExists",
            "getAutofillOffer",
            "getSocialSignIn",
            "passkeyCreate",
            "passkeyGet",
            "getPasskeyProxyStatus",
            "setPasskeyProxyEnabled",
            "startPairing",
            "completePairing",
            "passkeyCancel",
            "openBrowserSettings",
            "reportBrowserDiagnostics",
            "lockVault",
            "openApp",
            "getUnlockOptions",
        ];
        assert_eq!(yes.len() + no.len(), 42);
        assert_eq!(names_where(Request::resets_auto_lock_timer), sorted(&yes));
        let others = names_where(|r| !r.resets_auto_lock_timer());
        assert_eq!(others, sorted(&no));
    }

    #[test]
    fn pairing_required_for_all_but_the_two_handshake_requests() {
        let no = names_where(|r| !r.requires_pairing());
        assert_eq!(no, vec!["completePairing", "startPairing"]);
        assert_eq!(
            names_where(Request::requires_pairing).len(),
            REQUEST_TYPES.len() - no.len()
        );
    }

    #[test]
    fn passkey_set_has_seven_members() {
        let expected = sorted(&[
            "passkeyCreate",
            "passkeyCreateConfirm",
            "passkeyGet",
            "passkeyGetApprove",
            "passkeyCancel",
            "getPasskeyProxyStatus",
            "setPasskeyProxyEnabled",
        ]);
        assert_eq!(names_where(Request::is_passkey), expected);
        assert_eq!(expected.len(), 7);
    }

    #[test]
    fn token_and_pairing_accessors_cover_every_variant() {
        for r in all_requests(Some("secret-1")) {
            assert_eq!(r.token(), "tok-1", "{}", r.name());
            let handshake = !r.requires_pairing();
            let expected = if handshake { None } else { Some("secret-1") };
            assert_eq!(r.pairing(), expected, "{}", r.name());
        }
        for r in all_requests(None) {
            assert_eq!(r.pairing(), None, "{}", r.name());
        }
    }

    #[test]
    fn name_matches_serde_tag_for_all_requests() {
        let all = all_requests(None);
        assert_eq!(all.len(), 42);
        for (r, expected) in all.iter().zip(REQUEST_TYPES) {
            assert_eq!(r.name(), expected);
            let v = serde_json::to_value(r).unwrap();
            assert_eq!(v.get("type").and_then(Value::as_str), Some(expected));
        }
    }

    fn err() -> PasskeyErrorDetails {
        PasskeyErrorDetails {
            name: "NotAllowedError".into(),
            message: "no".into(),
        }
    }

    #[test]
    fn card_requests_are_paired_locked_gated_and_classified_for_activity() {
        for name in ["listCards", "fillCard", "cardExists", "saveCard"] {
            let request: Request =
                serde_json::from_value(request_json(name, Some("paired"))).unwrap();
            assert!(request.requires_pairing());
            assert!(!request.is_answerable_while_locked());
            assert_eq!(request.resets_auto_lock_timer(), name != "cardExists");
            assert!(!request.is_passkey());
        }
    }

    #[test]
    fn was_served_table() {
        assert!(!Response::Locked.was_served());
        assert!(!Response::SocialSignInStale.was_served());
        assert!(!Response::CardSaveStale.was_served());
        assert!(!Response::PairingRequired.was_served());
        assert!(!Response::Error {
            message: "x".into()
        }
        .was_served());
        let create = |error| Response::PasskeyCreateComplete {
            request_id: 1,
            response_json: None,
            error,
        };
        let get = |error| Response::PasskeyGetComplete {
            request_id: 1,
            response_json: None,
            error,
        };
        assert!(!create(Some(err())).was_served());
        assert!(create(None).was_served());
        assert!(!get(Some(err())).was_served());
        assert!(get(None).was_served());
        for r in [
            Response::PairingStarted,
            Response::Paired { secret: "s".into() },
            Response::CredentialList {
                credentials: vec![],
            },
            Response::AutofillOffer {
                enabled: false,
                logins: vec![],
            },
            Response::Credential {
                username: "u".into(),
                password: "p".into(),
                totp: None,
                urls: vec![],
                totp_handle: None,
            },
            Response::Totp { code: "1".into() },
            Response::SaveProposalAccepted,
            Response::LoginSaveNeeded {
                vault_binding: None,
                update_binding: None,
            },
            Response::UnlockPresented,
            Response::UnlockNotNeeded,
            Response::PasskeyProxyStatus {
                unlocked: true,
                paired: true,
                attach_allowed: true,
                enabled: true,
                remember_social_sign_in: Some(true),
                offer_autofill_sign_in: Some(true),
            },
            Response::PasskeyProxyEnabled { enabled: true },
            Response::PasskeyCreatePending {
                request_id: 1,
                rp_id: "r".into(),
                rp_name: "n".into(),
                matches: vec![],
                preferred_entry_id: None,
            },
            Response::PasskeyGetPending {
                request_id: 1,
                rp_id: "r".into(),
                matches: vec![],
            },
            Response::PasskeyCancelled { request_id: 1 },
            Response::GeneratedPassword {
                password: "p".into(),
            },
            Response::EntryCreated,
            Response::Acknowledged,
            Response::PasswordHistory { entries: vec![] },
            Response::CardList { cards: vec![] },
            Response::CardStatus {
                same_site: false,
                exists: false,
                site: None,
                brand: None,
                vault_binding: None,
            },
            Response::CardSaved,
            Response::CardAlreadySaved,
            Response::Card {
                card: Box::new(crate::protocol::ExtensionCard {
                    id: "card-v1:x".into(),
                    number: "4242424242424242".into(),
                    holder: String::new(),
                    expiry: String::new(),
                    expiry_month: None,
                    expiry_year: None,
                    cvv: String::new(),
                }),
            },
            Response::SocialSignIn {
                enabled: true,
                provider: None,
                last_used: None,
                host: None,
                has_matching_login: Some(false),
                vault_binding: None,
            },
        ] {
            assert!(r.was_served(), "{r:?}");
        }
    }

    #[test]
    fn no_wildcard_arm_in_gating_matches() {
        let src = include_str!("gating.rs");
        let production = src.split("#[cfg(test)]").next().unwrap_or(src);
        for (i, line) in production.lines().enumerate() {
            let t = line.trim_start();
            assert!(!t.starts_with("_ =>"), "catch-all arm at line {}", i + 1);
            assert!(
                !t.starts_with("| _ =>") && !t.starts_with("_ |"),
                "catch-all arm at line {}",
                i + 1
            );
        }
    }
}
