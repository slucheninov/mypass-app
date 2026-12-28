//! `fillCredential`, `fillAddress`, `fillPerson`, `getTotp`, `getAutomaticTotp`.
//!
//! The TOTP code is computed from the entry's own `otp` parameters (digits, period, algorithm), so
//! an `otpauth://` entry with 8 digits or SHA-256 fills the right code. The earlier app hard-coded
//! 6 digits, 30 seconds and SHA-1.
//!
//! Secrets leave the session only inside the response: they are copied once, into `Zeroizing`
//! buffers, under the session lock, and moved into the response without further copies here. The
//! response holds plain `String`s and the server serialises it into a buffer that is not wiped, so
//! this limits the copies; it does not promise erasure. Nothing here is logged.

use std::time::UNIX_EPOCH;

use mypass_core::entry_ext::{EntryExt, EntryType};
use mypass_core::matcher::credential_candidates;
use mypass_kdbx::{Database, Entry};
use mypass_session::fields::EntryFields;
use mypass_session::queries::linked_addresses;
use mypass_session::session::CredentialUse;
use mypass_session::sign_in::SignInProvider;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::protocol::Response;
use crate::service::Ctx;
use crate::views::{address, error, parse_wire_id, person, session_error_response};

use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use super::browse::{https_page, OFFER_ID_PREFIX};

/// Prefix of the reference a login fill hands out for the code of the next step.
const TOTP_HANDLE_PREFIX: &str = "totp-v1:";

const NOT_FOUND: &str = "entry not found or domain mismatch";

fn unix_secs(ctx: &Ctx<'_>) -> u64 {
    ctx.now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The live code of `entry` at `now`, or `None` without a usable secret.
fn live_totp(entry: &Entry, now: u64) -> Option<Zeroizing<String>> {
    entry
        .totp()
        .and_then(|t| t.code_at(now).ok())
        .map(Zeroizing::new)
}

/// Moves a secret out of its zeroizing wrapper without copying it: the wrapper keeps an empty
/// string, the caller owns the buffer.
pub(super) fn take(mut s: Zeroizing<String>) -> String {
    std::mem::take(&mut *s)
}

/// Records the use of an entry: access time and count, never marks the vault dirty.
fn touch(ctx: &Ctx<'_>, id: Uuid) -> Result<(), Response> {
    ctx.deps
        .session
        .touch(|db, now| db.mark_accessed(id, now))
        .map(|_| ())
        .map_err(|e| session_error_response(&e))
}

struct Filled {
    id: Uuid,
    login: bool,
    username: Zeroizing<String>,
    password: Zeroizing<String>,
    totp: Option<Zeroizing<String>>,
    urls: Vec<String>,
}

/// A qualified reference fences the bridge lifetime and the unlocked vault incarnation.
fn parse_offer_reference(ctx: &Ctx<'_>, reference: &str) -> Option<(u64, Uuid)> {
    let (binding, id) = reference.rsplit_once(':')?;
    Some((ctx.bound_incarnation(binding)?, Uuid::parse_str(id).ok()?))
}

const AUTOMATIC_TOTP_TTL: Duration = Duration::from_secs(120);
const MAX_AUTOMATIC_TOTP: usize = 128;

#[derive(Default)]
pub(crate) struct AutomaticTotpGrants(Mutex<VecDeque<AutomaticTotpGrant>>);

struct AutomaticTotpGrant {
    id: Uuid,
    entry: Uuid,
    browser: Uuid,
    incarnation: u64,
    site: String,
    expires_at: Duration,
    wall_expires_at: std::time::SystemTime,
}

impl AutomaticTotpGrants {
    fn issue(&self, mut grant: AutomaticTotpGrant) -> String {
        grant.id = Uuid::new_v4();
        let handle = format!("{TOTP_HANDLE_PREFIX}{}", grant.id);
        let mut grants = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if grants.len() >= MAX_AUTOMATIC_TOTP {
            grants.pop_front();
        }
        grants.push_back(grant);
        handle
    }

    fn claim(&self, handle: &str, browser: Uuid) -> Option<AutomaticTotpGrant> {
        let wire_id = handle.strip_prefix(TOTP_HANDLE_PREFIX)?;
        let id = Uuid::parse_str(wire_id).ok()?;
        let mut grants = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let index = grants
            .iter()
            .position(|grant| grant.id == id && grant.browser == browser)?;
        grants.remove(index)
    }
}

fn automatic_totp_site(page: &url::Url) -> Option<String> {
    let host = page.host_str()?;
    Some(mypass_core::psl::registrable_domain(host).unwrap_or_else(|| host.to_owned()))
}

pub(crate) fn fill_credential(
    ctx: &Ctx<'_>,
    id: &str,
    url: &str,
    pairing: Option<&str>,
) -> Response {
    let now = unix_secs(ctx);
    let url = url.trim();
    let page = https_page(url);
    let (wanted, incarnation) = if let Some(reference) = id.strip_prefix(OFFER_ID_PREFIX) {
        let Some((incarnation, wanted)) = parse_offer_reference(ctx, reference) else {
            return error(NOT_FOUND);
        };
        if page.is_none() {
            return error(NOT_FOUND);
        }
        (Some(wanted), Some(incarnation))
    } else {
        (parse_wire_id(id), None)
    };
    let settings = &ctx.deps.settings;
    let qualified = incarnation.is_some();
    let resolve = |db: &Database| {
        if qualified && !settings.get().offer_autofill_sign_in {
            return Err(NOT_FOUND);
        }
        let entry = credential_candidates(db, url)
            .into_iter()
            .find(|e| Some(e.uuid) == wanted && (!qualified || e.entry_type() == EntryType::Login))
            .ok_or(NOT_FOUND)?;
        let password = entry.field("Password").unwrap_or("");
        if qualified && password.is_empty() {
            return Err(NOT_FOUND);
        }
        let sign_in = page
            .as_ref()
            .and_then(url::Url::host_str)
            .filter(|_| entry.entry_type() == EntryType::Login && !password.is_empty())
            .map(|host| (SignInProvider::Password, host));
        Ok(CredentialUse {
            result: Filled {
                id: entry.uuid,
                login: entry.entry_type() == EntryType::Login,
                username: Zeroizing::new(entry.field("UserName").unwrap_or("").to_owned()),
                password: Zeroizing::new(password.to_owned()),
                totp: live_totp(entry, now),
                urls: entry.urls(),
            },
            entry_id: entry.uuid,
            sign_in,
        })
    };
    let session = &ctx.deps.session;
    // The handle is issued only when the vault the login came from is still the unlocked one: the
    // incarnation only grows, so the same number before and after the fill means one vault.
    let current = || session.with_db_and_incarnation(|_, number| number).ok();
    let before = current();
    let found = match incarnation {
        Some(incarnation) => session.use_credential_if_incarnation(incarnation, settings, resolve),
        None => session.use_credential(settings, resolve),
    };
    let filled = match found {
        Ok(Ok(filled)) => filled,
        Ok(Err(message)) => return error(message),
        Err(e) => return session_error_response(&e),
    };
    ctx.deps.ui.credential_filled(filled.id);
    let totp_handle = (|| {
        let incarnation = before.filter(|number| current() == Some(*number))?;
        let site = automatic_totp_site(page.as_ref()?)?;
        let browser = ctx.deps.pairing.authorized_browser(pairing)?.id;
        if !filled.login || filled.password.is_empty() || filled.totp.is_none() {
            return None;
        }
        Some(ctx.automatic_totp.issue(AutomaticTotpGrant {
            id: Uuid::nil(),
            entry: filled.id,
            browser,
            incarnation,
            site,
            expires_at: ctx.deps.scheduler.monotonic_now() + AUTOMATIC_TOTP_TTL,
            wall_expires_at: ctx.now + AUTOMATIC_TOTP_TTL,
        }))
    })();
    Response::Credential {
        username: take(filled.username),
        password: take(filled.password),
        totp: filled.totp.map(take),
        urls: filled.urls,
        totp_handle,
    }
}

/// `true` for an HTTPS URL with a host and no userinfo.
pub(super) fn is_https_website_url(url: &str) -> bool {
    url::Url::parse(url.trim()).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str().is_some_and(|h| !h.is_empty())
            && u.username().is_empty()
            && u.password().is_none()
    })
}

pub(crate) fn fill_address(ctx: &Ctx<'_>, id: &str, url: &str) -> Response {
    if !is_https_website_url(url) {
        return error("Address autofill requires an HTTPS URL");
    }
    let wanted = parse_wire_id(id);
    let found = ctx.deps.session.with_db(|db| {
        wanted
            .and_then(|id| db.find_entry(id))
            .filter(|e| e.entry_type() == EntryType::Address && !db.is_in_recycle_bin(e.uuid))
            .map(|e| (e.uuid, address(e)))
    });
    let (uuid, address) = match found {
        Ok(Some(f)) => f,
        Ok(None) => return error("Address not found"),
        Err(_) => return Response::Locked,
    };
    // Addresses are reusable across websites; the extension pins the selection to one form.
    if let Err(r) = touch(ctx, uuid) {
        return r;
    }
    Response::Address {
        address: Box::new(address),
    }
}

/// A live Address entry (outside the recycle bin) with id `id`.
fn live_address(db: &Database, id: Uuid) -> Option<&Entry> {
    db.find_entry(id)
        .filter(|e| e.entry_type() == EntryType::Address && !db.is_in_recycle_bin(e.uuid))
}

/// The person `id` and the address to fill with it: `address_id` when given (any live Address
/// entry the user picked; a gone one is an error), else the person's first live linked address.
/// HTTPS only and gated like `fillAddress`; a person, like an address, is reusable across sites.
pub(crate) fn fill_person(
    ctx: &Ctx<'_>,
    id: &str,
    url: &str,
    address_id: Option<&str>,
) -> Response {
    if !is_https_website_url(url) {
        return error("Person autofill requires an HTTPS URL");
    }
    let wanted = parse_wire_id(id);
    let picked = match address_id {
        None => None,
        Some(raw) => match parse_wire_id(raw) {
            Some(uuid) => Some(uuid),
            None => return error("Address not found"),
        },
    };
    let found = ctx.deps.session.with_db(|db| {
        let entry = wanted
            .and_then(|id| db.find_entry(id))
            .filter(|e| e.entry_type() == EntryType::Person && !db.is_in_recycle_bin(e.uuid))?;
        let chosen = match picked {
            Some(uuid) => Some(live_address(db, uuid).ok_or(())),
            None => linked_addresses(db, entry).into_iter().next().map(Ok),
        };
        Some(match chosen {
            Some(Err(())) => Err(()),
            Some(Ok(a)) => Ok((entry.uuid, person(entry), Some((a.uuid, address(a))))),
            None => Ok((entry.uuid, person(entry), None)),
        })
    });
    let (uuid, person, address) = match found {
        Ok(Some(Ok(f))) => f,
        Ok(Some(Err(()))) => return error("Address not found"),
        Ok(None) => return error("Person not found"),
        Err(_) => return Response::Locked,
    };
    if let Err(r) = touch(ctx, uuid) {
        return r;
    }
    if let Some((address_uuid, _)) = &address {
        if let Err(r) = touch(ctx, *address_uuid) {
            return r;
        }
    }
    Response::Person {
        person: Box::new(person),
        address: address.map(|(_, a)| Box::new(a)),
    }
}

pub(crate) fn get_totp(ctx: &Ctx<'_>, id: &str, url: &str) -> Response {
    let wanted = parse_wire_id(id);
    let now = unix_secs(ctx);
    let found = ctx.deps.session.with_db(|db| {
        credential_candidates(db, url)
            .into_iter()
            .find(|e| Some(e.uuid) == wanted)
            .map(|e| live_totp(e, now))
    });
    match found {
        Ok(Some(Some(code))) => Response::Totp { code: take(code) },
        Ok(Some(None)) => error("entry has no TOTP secret"),
        Ok(None) => error(NOT_FOUND),
        Err(_) => Response::Locked,
    }
}

/// The code of the step after a login fill. No click stands behind this request, so it takes only a
/// handle that fill issued, for a Login of the same unlocked vault that matches the https page
/// `url`. It records no use: the fill already did.
pub(crate) fn get_automatic_totp(
    ctx: &Ctx<'_>,
    handle: &str,
    url: &str,
    pairing: Option<&str>,
) -> Response {
    let Some(browser) = ctx.deps.pairing.authorized_browser(pairing) else {
        return Response::PairingRequired;
    };
    let Some(grant) = ctx.automatic_totp.claim(handle, browser.id) else {
        return error(NOT_FOUND);
    };
    let url = url.trim();
    let site = https_page(url).as_ref().and_then(automatic_totp_site);
    if site.as_deref() != Some(grant.site.as_str())
        || ctx.deps.scheduler.monotonic_now() >= grant.expires_at
        || ctx.now >= grant.wall_expires_at
    {
        return error(NOT_FOUND);
    }
    let now = unix_secs(ctx);
    let found = ctx.deps.session.with_db_and_incarnation(|db, current| {
        if current != grant.incarnation {
            return None;
        }
        credential_candidates(db, url)
            .into_iter()
            .find(|e| e.uuid == grant.entry && e.entry_type() == EntryType::Login)
            .and_then(|e| live_totp(e, now))
    });
    match found {
        Ok(Some(code)) => Response::Totp { code: take(code) },
        Ok(None) => error(NOT_FOUND),
        Err(_) => Response::Locked,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::protocol::Request;
    use crate::testing::{
        autofill_offer_id, fx_with_db, resets_timer, sample_database, sample_fx, send, Fx, Ids,
        RecordingPasskeys, A_PASSWORD,
    };
    use crate::views::wire_id;
    use mypass_core::TotpConfig;
    use mypass_session::session::SaveState;
    use std::sync::Arc;
    use std::time::{Duration, UNIX_EPOCH};

    const GITHUB: &str = "https://github.com/login";
    const OTPAUTH: &str = "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=60&algorithm=SHA256";
    const PLAIN: &str = "JBSWY3DPEHPK3PXP";

    fn fill(id: Uuid, url: &'static str) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::FillCredential {
            token,
            id: wire_id(id),
            url: url.into(),
            pairing,
        }
    }

    fn fill_id<'a>(
        id: &'a str,
        url: &'static str,
    ) -> impl FnOnce(String, Option<String>) -> Request + 'a {
        move |token, pairing| Request::FillCredential {
            token,
            id: id.into(),
            url: url.into(),
            pairing,
        }
    }

    fn totp(id: Uuid, url: &'static str) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::GetTotp {
            token,
            id: wire_id(id),
            url: url.into(),
            pairing,
        }
    }

    fn address_req(id: Uuid, url: &'static str) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::FillAddress {
            token,
            id: wire_id(id),
            url: url.into(),
            pairing,
        }
    }

    /// The sample vault with entry A's `otp` replaced and the wall clock at `t` seconds.
    fn fx_otp(otp: &str, t: u64) -> (Fx, Ids) {
        let (mut db, ids) = sample_database();
        db.find_entry_mut(ids.a)
            .unwrap()
            .set_field("otp", otp, true);
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        f.sched.set_wall_clock(UNIX_EPOCH + Duration::from_secs(t));
        (f, ids)
    }

    fn expected(otp: &str, t: u64) -> String {
        TotpConfig::parse(otp).unwrap().code_at(t).unwrap()
    }

    fn old_hardcoded(otp: &str, t: u64) -> String {
        let secret = TotpConfig::parse(otp).unwrap().secret;
        let c = TotpConfig {
            secret,
            digits: 6,
            period: 30,
            algorithm: mypass_core::totp::TotpAlgorithm::Sha1,
        };
        c.code_at(t).unwrap()
    }

    fn credential(r: &Response) -> (&str, &str, Option<&str>, &[String]) {
        let Response::Credential {
            username,
            password,
            totp,
            urls,
            ..
        } = r
        else {
            panic!("expected Credential, got {r:?}");
        };
        (username, password, totp.as_deref(), urls)
    }

    fn msg(r: &Response) -> &str {
        let Response::Error { message } = r else {
            panic!("expected Error, got {r:?}");
        };
        message
    }

    #[test]
    fn qualified_fill_uses_the_login_and_records_activity() {
        use mypass_session::sign_in::SIGN_IN_PROVIDER;

        let (f, ids) = sample_fx();
        let id = autofill_offer_id(&f, GITHUB);
        let count = f
            .session
            .with_db(|db| db.find_entry(ids.a).unwrap().usage_count)
            .unwrap();
        assert!(resets_timer(&f, || {
            let reply = send(&f, fill_id(&id, GITHUB));
            let (username, password, code, _) = credential(&reply);
            assert_eq!(username, "alice");
            assert_eq!(password, A_PASSWORD);
            assert!(code.is_some());
            assert!(!format!("{reply:?}").contains(A_PASSWORD));
        }));
        f.session
            .with_db(|db| {
                let entry = db.find_entry(ids.a).unwrap();
                assert_eq!(entry.usage_count, count + 1);
                assert_eq!(entry.field(SIGN_IN_PROVIDER), Some("password"));
            })
            .unwrap();
        assert_eq!(f.ui.calls(), ["credential_filled"]);
    }

    fn assert_refused_without_credential_use(f: &Fx, entry_id: Uuid, id: &str, url: &'static str) {
        let entry = || {
            f.session
                .with_db(|db| db.find_entry(entry_id).unwrap().clone())
                .unwrap()
        };
        let before = entry();
        let refusal = send(f, fill_id(id, url));
        assert!(matches!(refusal, Response::Error { .. }));
        let json = serde_json::to_value(refusal).unwrap();
        for key in ["username", "password", "totp"] {
            assert!(json.get(key).is_none());
        }
        assert!(entry() == before);
        assert!(f.ui.calls().is_empty());
    }

    #[test]
    fn qualified_fill_refuses_disabled_setting_but_ordinary_fill_still_works() {
        let (f, ids) = sample_fx();
        let id = autofill_offer_id(&f, GITHUB);
        f.settings
            .update(mypass_session::settings::SettingsPatch {
                offer_autofill_sign_in: Some(false),
                ..Default::default()
            })
            .unwrap();
        assert_refused_without_credential_use(&f, ids.a, &id, GITHUB);
        assert_eq!(credential(&send(&f, fill(ids.a, GITHUB))).1, A_PASSWORD);
    }

    #[test]
    fn qualified_fill_refuses_old_session_after_reunlock_or_switch_to_a_copy() {
        use mypass_session::session::LockReason;
        use secrecy::SecretString;

        let (f, ids) = sample_fx();
        let id = autofill_offer_id(&f, GITHUB);
        f.session.lock(LockReason::Manual);
        assert_eq!(send(&f, fill_id(&id, GITHUB)), Response::Locked);
        f.session.unlock(SecretString::from("pw")).unwrap();
        assert_refused_without_credential_use(&f, ids.a, &id, GITHUB);

        let id = autofill_offer_id(&f, GITHUB);
        let dir = f._dir.path();
        let copy = dir.join("copy.kdbx");
        std::fs::copy(dir.join("v.kdbx"), &copy).unwrap();
        f.session
            .open_vault(&copy, SecretString::from("pw"))
            .unwrap();
        assert_refused_without_credential_use(&f, ids.a, &id, GITHUB);
        assert_ne!(autofill_offer_id(&f, GITHUB), id);
    }

    #[test]
    fn qualified_fill_rechecks_current_entry_and_https_url() {
        use mypass_core::entry_ext::ENTRY_TYPE_FIELD;

        let (f, ids) = sample_fx();
        let id = autofill_offer_id(&f, GITHUB);
        assert_refused_without_credential_use(&f, ids.a, &format!("{id}:extra"), GITHUB);
        assert_refused_without_credential_use(&f, ids.a, &id, "github.com/login");
        assert_refused_without_credential_use(&f, ids.a, &id, "http://github.com/login");

        type ChangeEntry = fn(&mut Entry);
        let edits: [ChangeEntry; 3] = [
            |entry| entry.set_field("Password", "", true),
            |entry| {
                entry.set_field("URL", "https://example.org", false);
                entry.string_arrays.clear();
            },
            |entry| entry.set_field(ENTRY_TYPE_FIELD, "Notes", false),
        ];
        for edit in edits {
            let (f, ids) = sample_fx();
            let id = autofill_offer_id(&f, GITHUB);
            f.session
                .mutate(|db, _| {
                    edit(db.find_entry_mut(ids.a).unwrap());
                    Ok(())
                })
                .unwrap();
            assert_refused_without_credential_use(&f, ids.a, &id, GITHUB);
        }
        f.session
            .mutate(|db, now| {
                db.delete_entry(ids.a, now)?;
                Ok(())
            })
            .unwrap();
        assert_refused_without_credential_use(&f, ids.a, &id, GITHUB);
    }

    #[test]
    fn fill_credential_returns_live_totp_with_otpauth_digits() {
        let (f, ids) = fx_otp(OTPAUTH, 59);
        let r = send(&f, fill(ids.a, GITHUB));
        let (user, pass, code, _) = credential(&r);
        assert_eq!((user, pass), ("alice", crate::testing::A_PASSWORD));
        let code = code.unwrap();
        assert_eq!(code.len(), 8);
        assert_eq!(code, expected(OTPAUTH, 59));

        let (f, ids) = fx_otp(PLAIN, 59);
        let r = send(&f, fill(ids.a, GITHUB));
        let code = credential(&r).2.unwrap();
        assert_eq!(code.len(), 6);
        assert_eq!(code, expected(PLAIN, 59));
        assert_eq!(code, old_hardcoded(PLAIN, 59));
    }

    #[test]
    fn get_totp_honours_digits_period_algorithm() {
        for (otp, t) in [(OTPAUTH, 59), (OTPAUTH, 61), (PLAIN, 59)] {
            let (f, ids) = fx_otp(otp, t);
            let r = send(&f, totp(ids.a, GITHUB));
            let Response::Totp { code } = r else {
                panic!("expected Totp");
            };
            assert_eq!(code, expected(otp, t));
        }
        // The old 6 digit, 30 s, SHA-1 answer is not the answer for an otpauth entry.
        let (f, ids) = fx_otp(OTPAUTH, 59);
        let Response::Totp { code } = send(&f, totp(ids.a, GITHUB)) else {
            panic!("expected Totp");
        };
        assert_ne!(code, old_hardcoded(OTPAUTH, 59));
        assert_eq!(code.len(), 8);
    }

    #[test]
    fn fill_credential_domain_mismatch_error() {
        let (f, ids) = sample_fx();
        let r = send(&f, fill(ids.a, "https://evil.example"));
        assert_eq!(msg(&r), "entry not found or domain mismatch");
        assert_eq!(
            msg(&send(&f, totp(ids.a, "https://evil.example"))),
            "entry not found or domain mismatch"
        );
    }

    #[test]
    fn fill_credential_wrong_id_error() {
        let (f, _) = sample_fx();
        for id in ["", "not-an-id", "00000000-0000-0000-0000-000000000000"] {
            let r = send(&f, fill_id(id, GITHUB));
            assert_eq!(msg(&r), "entry not found or domain mismatch");
        }
    }

    #[test]
    fn fill_credential_urls_include_additional_urls_and_omit_when_empty() {
        let (f, ids) = sample_fx();
        let r = send(&f, fill(ids.a, GITHUB));
        assert_eq!(
            credential(&r).3,
            ["https://github.com", "https://gist.github.com"]
        );
        let json = serde_json::to_value(&Response::Credential {
            username: "u".into(),
            password: "p".into(),
            totp: None,
            urls: vec![],
            totp_handle: None,
        })
        .unwrap();
        assert!(json.get("urls").is_none());
        assert!(json.get("totp").is_none());
        assert!(json.get("totpHandle").is_none());
    }

    fn handle(r: &Response) -> Option<String> {
        let Response::Credential { totp_handle, .. } = r else {
            panic!("expected Credential, got {r:?}");
        };
        totp_handle.clone()
    }

    fn automatic<'a>(
        id: &'a str,
        url: &'static str,
    ) -> impl FnOnce(String, Option<String>) -> Request + 'a {
        move |token, pairing| Request::GetAutomaticTotp {
            token,
            id: id.into(),
            url: url.into(),
            pairing,
        }
    }

    #[test]
    fn a_login_fill_hands_out_a_handle_for_the_next_code() {
        let (f, ids) = fx_otp(OTPAUTH, 59);
        let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
        let count = || {
            f.session
                .with_db(|db| db.find_entry(ids.a).unwrap().usage_count)
                .unwrap()
        };
        let before = count();
        // Another host of the entry's site, through the Public Suffix List.
        let next = "https://two-factor.github.com/code";
        let code = expected(OTPAUTH, 109);
        assert!(!resets_timer(&f, || {
            let reply = send(&f, automatic(&id, next));
            assert_eq!(reply, Response::Totp { code });
            assert_eq!(msg(&send(&f, automatic(&id, next))), NOT_FOUND);
        }));
        f.session.unlock(secrecy::SecretString::from("pw")).unwrap();
        assert_eq!(count(), before);
        assert_eq!(f.ui.calls(), ["credential_filled"]);
    }

    #[test]
    fn an_unclaimed_grant_expires_even_if_the_vault_stays_unlocked() {
        let (f, ids) = fx_otp(PLAIN, 59);
        let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
        f.sched.jump_wall_clock(Duration::from_secs(120));
        assert_eq!(msg(&send(&f, automatic(&id, GITHUB))), NOT_FOUND);
    }

    #[test]
    fn a_handle_needs_an_https_fill_and_a_one_time_code() {
        let (f, ids) = fx_otp(PLAIN, 59);
        assert!(handle(&send(&f, fill(ids.a, GITHUB))).is_some());
        assert_eq!(
            handle(&send(&f, fill(ids.a, "github.com/login"))),
            None,
            "a target without a scheme is no https page"
        );
        let (f, ids) = fx_otp("", 59);
        assert_eq!(handle(&send(&f, fill(ids.a, GITHUB))), None);
    }

    #[test]
    fn the_automatic_code_is_refused_off_site_without_https_and_for_other_ids() {
        let (f, ids) = fx_otp(PLAIN, 59);
        for url in [
            "https://evil.example/code",
            "https://github.com.evil.example/code",
            "http://github.com/code",
            "github.com/code",
            "",
        ] {
            let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
            assert_eq!(msg(&send(&f, automatic(&id, url))), NOT_FOUND, "{url}");
        }
        let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
        let offer = autofill_offer_id(&f, GITHUB);
        let foreign = format!(
            "{TOTP_HANDLE_PREFIX}{}:1:{}",
            Uuid::new_v4(),
            wire_id(ids.a)
        );
        for id in [
            wire_id(ids.a),
            offer,
            foreign,
            format!("{id}:x"),
            String::new(),
        ] {
            assert_eq!(msg(&send(&f, automatic(&id, GITHUB))), NOT_FOUND);
        }
    }

    #[test]
    fn the_automatic_code_ends_with_the_unlocked_vault_and_the_entry() {
        use mypass_session::session::LockReason;
        use secrecy::SecretString;

        let (f, ids) = fx_otp(PLAIN, 59);
        let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
        f.session.lock(LockReason::Manual);
        assert_eq!(send(&f, automatic(&id, GITHUB)), Response::Locked);
        f.session.unlock(SecretString::from("pw")).unwrap();
        assert_eq!(msg(&send(&f, automatic(&id, GITHUB))), NOT_FOUND);

        let id = handle(&send(&f, fill(ids.a, GITHUB))).unwrap();
        f.session
            .mutate(|db, now| {
                db.delete_entry(ids.a, now)?;
                Ok(())
            })
            .unwrap();
        assert_eq!(msg(&send(&f, automatic(&id, GITHUB))), NOT_FOUND);
    }

    #[test]
    fn credential_response_records_password_only_when_enabled_and_present() {
        use mypass_session::settings::SettingsPatch;
        use mypass_session::sign_in::{
            record_sign_in, SignInProvider, SIGN_IN_HOST, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER,
        };

        const URL: &str = "https://gist.github.com/login";
        for (remember, has_password, page_url, expected) in [
            (true, true, URL, "password"),
            (false, true, URL, "google"),
            (true, false, URL, "google"),
            (true, true, "gist.github.com/login", "google"),
        ] {
            let (mut db, ids) = sample_database();
            let entry = db.find_entry_mut(ids.a).unwrap();
            record_sign_in(
                entry,
                SignInProvider::Google,
                "github.com",
                mypass_kdbx::Timestamp(1_000),
            );
            if !has_password {
                entry.remove_field("Password");
            }
            let modified_before = entry.modified;
            let history_before = entry.history.clone();
            let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
            f.settings
                .update(SettingsPatch {
                    remember_social_sign_in: Some(remember),
                    ..SettingsPatch::default()
                })
                .unwrap();

            let code = send(&f, totp(ids.a, URL));
            assert!(matches!(code, Response::Totp { .. }));
            assert_eq!(f.session.status().save.state, SaveState::Idle);
            f.session
                .with_db(|db| {
                    assert_eq!(
                        db.find_entry(ids.a).unwrap().field(SIGN_IN_PROVIDER),
                        Some("google")
                    );
                })
                .unwrap();
            let reply = send(&f, fill(ids.a, page_url));
            assert_eq!(!credential(&reply).1.is_empty(), has_password);
            if expected == "password" {
                assert_eq!(f.session.status().save.state, SaveState::Pending);
                f.session.flush().unwrap();
            } else {
                assert_eq!(f.session.status().save.state, SaveState::Idle);
            }
            f.session
                .with_db(|db| {
                    let entry = db.find_entry(ids.a).unwrap();
                    assert_eq!(entry.field(SIGN_IN_PROVIDER), Some(expected));
                    assert_eq!(entry.modified, modified_before);
                    assert_eq!(entry.history, history_before);
                    if expected == "password" {
                        assert_eq!(entry.field(SIGN_IN_HOST), Some("gist.github.com"));
                        assert_eq!(entry.field(SIGN_IN_LAST_USED), Some("2023-11-14T22:13:20Z"));
                    }
                })
                .unwrap();
        }
    }

    #[test]
    fn repeated_password_fills_report_fresh_use_without_editing_history() {
        use mypass_kdbx::Timestamp;
        use mypass_session::sign_in::{record_sign_in, SignInProvider, SIGN_IN_LAST_USED};

        let (mut db, ids) = sample_database();
        db.update_entry(ids.a, Timestamp(1_000), |entry| {
            entry.set_field("Notes", "An edit with history", false);
            record_sign_in(
                entry,
                SignInProvider::Password,
                "github.com",
                Timestamp(1_700_000_000),
            );
        })
        .unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let entry = || {
            f.session
                .with_db(|db| db.find_entry(ids.a).unwrap().clone())
                .unwrap()
        };
        let before = entry();
        assert!(!before.history.is_empty());
        let path = f._dir.path().join("v.kdbx");
        for millis in [100, 500] {
            f.sched.set_wall_clock(
                UNIX_EPOCH + Duration::from_secs(1_700_000_000) + Duration::from_millis(millis),
            );
            credential(&send(&f, fill(ids.a, GITHUB)));
        }
        let after = entry();
        assert_eq!(after.history, before.history);
        assert_eq!(after.modified, before.modified);
        assert_eq!(
            after.field(SIGN_IN_LAST_USED),
            Some("2023-11-14T22:13:20.500Z")
        );
        assert_eq!(after.usage_count, before.usage_count + 2);
        assert_eq!(after.accessed, Timestamp(1_700_000_000));
        assert_eq!(f.session.status().save.state, SaveState::Pending);
        f.session.flush().unwrap();
        let persisted = mypass_kdbx::Database::open(
            &std::fs::read(path).unwrap(),
            &secrecy::SecretString::from("pw".to_owned()),
        )
        .unwrap();
        assert_eq!(
            persisted
                .find_entry(ids.a)
                .unwrap()
                .field(SIGN_IN_LAST_USED),
            after.field(SIGN_IN_LAST_USED)
        );
    }

    #[test]
    fn password_fill_persists_last_used_without_history() {
        use mypass_kdbx::Timestamp;
        use mypass_session::sign_in::{record_sign_in, SignInProvider, SIGN_IN_LAST_USED};

        let (mut db, ids) = sample_database();
        db.update_entry(ids.a, Timestamp(1_000), |entry| {
            record_sign_in(
                entry,
                SignInProvider::Password,
                "github.com",
                Timestamp(1_699_913_600),
            );
        })
        .unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let history_before = f
            .session
            .with_db(|db| db.find_entry(ids.a).unwrap().history.clone())
            .unwrap();

        credential(&send(&f, fill(ids.a, GITHUB)));
        assert_eq!(f.session.status().save.state, SaveState::Pending);
        f.session.flush().unwrap();

        let bytes = std::fs::read(f._dir.path().join("v.kdbx")).unwrap();
        let persisted =
            mypass_kdbx::Database::open(&bytes, &secrecy::SecretString::from("pw".to_owned()))
                .unwrap();
        let entry = persisted.find_entry(ids.a).unwrap();
        assert_eq!(entry.field(SIGN_IN_LAST_USED), Some("2023-11-14T22:13:20Z"));
        assert_eq!(entry.modified, Timestamp(1_000));
        assert_eq!(entry.history, history_before);
    }

    #[test]
    fn stale_password_fill_preserves_the_external_password_edit_on_save() {
        use mypass_kdbx::{Timestamp, VaultFile};
        use mypass_session::sign_in::{SIGN_IN_HOST, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER};
        use secrecy::SecretString;

        let (mut db, ids) = sample_database();
        db.find_entry_mut(ids.a).unwrap().modified = Timestamp(1_699_999_998);
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let path = f._dir.path().join("v.kdbx");
        let key = SecretString::from("pw".to_owned());
        let (mut external, mut db) = VaultFile::open(&path, &key).unwrap();
        let changed_at = Timestamp(1_699_999_999);
        db.update_entry(ids.a, changed_at, |entry| {
            entry.set_field("Password", "external password", true);
        })
        .unwrap();
        let external_history = db.find_entry(ids.a).unwrap().history.clone();
        assert_eq!(external_history.len(), 1);
        external.save(&db, &key).unwrap();

        let reply = send(&f, fill(ids.a, GITHUB));
        assert_eq!(credential(&reply).1, crate::testing::A_PASSWORD);
        assert_eq!(f.session.status().save.state, SaveState::Pending);
        f.session.flush().unwrap();

        let (_, persisted) = VaultFile::open(&path, &key).unwrap();
        let entry = persisted.find_entry(ids.a).unwrap();
        assert_eq!(entry.field("Password"), Some("external password"));
        assert_eq!(entry.modified, changed_at);
        assert_eq!(entry.field(SIGN_IN_PROVIDER), Some("password"));
        assert_eq!(entry.field(SIGN_IN_HOST), Some("github.com"));
        assert_eq!(entry.field(SIGN_IN_LAST_USED), Some("2023-11-14T22:13:20Z"));
        assert_eq!(entry.history, external_history);
    }

    #[test]
    fn fill_credential_touches_access_time_without_marking_dirty() {
        let (f, ids) = sample_fx();
        f.settings
            .update(mypass_session::settings::SettingsPatch {
                remember_social_sign_in: Some(false),
                ..Default::default()
            })
            .unwrap();
        let usage = |f: &Fx| {
            f.session
                .with_db(|db| {
                    let e = db.find_entry(ids.a).unwrap();
                    (e.usage_count, e.accessed)
                })
                .unwrap()
        };
        let (before_count, before_time) = usage(&f);
        send(&f, fill(ids.a, GITHUB));
        let (count, time) = usage(&f);
        assert_eq!(count, before_count + 1);
        // The session clock is the injected one, so the stamp is exactly its wall time.
        assert_ne!(time, before_time);
        assert_eq!(time, mypass_kdbx::Timestamp(1_700_000_000));
        assert_eq!(f.session.status().save.state, SaveState::Idle);
    }

    #[test]
    fn fill_credential_calls_ui_credential_filled_once() {
        let (f, ids) = sample_fx();
        send(&f, fill(ids.a, GITHUB));
        assert_eq!(f.ui.calls(), ["credential_filled"]);
    }

    #[test]
    fn get_totp_does_not_touch_or_notify() {
        let (f, ids) = sample_fx();
        let before = f
            .session
            .with_db(|db| db.find_entry(ids.a).unwrap().usage_count)
            .unwrap();
        let r = send(&f, totp(ids.a, GITHUB));
        assert!(matches!(r, Response::Totp { .. }));
        let after = f
            .session
            .with_db(|db| db.find_entry(ids.a).unwrap().usage_count)
            .unwrap();
        assert_eq!(before, after);
        assert!(f.ui.calls().is_empty());
    }

    #[test]
    fn get_totp_without_secret_error() {
        let (mut db, ids) = sample_database();
        db.find_entry_mut(ids.a).unwrap().remove_field("otp");
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(&f, totp(ids.a, GITHUB));
        assert_eq!(msg(&r), "entry has no TOTP secret");
        // An unparseable secret is the same answer, and fill serves no code.
        let (f, ids) = fx_otp("not base32 !!", 59);
        assert_eq!(
            msg(&send(&f, totp(ids.a, GITHUB))),
            "entry has no TOTP secret"
        );
        let r = send(&f, fill(ids.a, GITHUB));
        assert_eq!(credential(&r).2, None);
    }

    #[test]
    fn fill_credential_never_serves_files_or_bin_entries() {
        let (f, ids) = sample_fx();
        for hidden in [ids.f, ids.g, ids.h, ids.c, ids.never] {
            let r = send(&f, fill(hidden, GITHUB));
            assert_eq!(msg(&r), "entry not found or domain mismatch");
            let r = send(&f, totp(hidden, GITHUB));
            assert_eq!(msg(&r), "entry not found or domain mismatch");
        }
        assert!(f.ui.calls().is_empty());
    }

    #[test]
    fn fill_address_requires_https_url_without_userinfo() {
        let (f, ids) = sample_fx();
        assert!(matches!(
            send(&f, address_req(ids.c, "http://x.com/form")),
            Response::Error { .. }
        ));
        for bad in [
            "ftp://x",
            "https://u:p@x.com",
            "https:///",
            "",
            "x.com",
            "https://:p@x.com",
        ] {
            let r = send(&f, address_req(ids.c, bad));
            assert_eq!(msg(&r), "Address autofill requires an HTTPS URL", "{bad}");
        }
        assert!(matches!(
            send(&f, address_req(ids.c, "https://x.com")),
            Response::Address { .. }
        ));
    }

    #[test]
    fn fill_address_checks_session_and_pairing_before_the_url() {
        let (f, ids) = sample_fx();
        let url = "http://x.com";
        let unpaired = || address_req(ids.c, url)("tok".into(), None);
        assert_eq!(f.svc.handle(unpaired()), Response::PairingRequired);
        f.session.lock(mypass_session::session::LockReason::Manual);
        assert_eq!(send(&f, address_req(ids.c, url)), Response::Locked);
        f.session.begin_quit();
        assert_eq!(msg(&f.svc.handle(unpaired())), "MyPass is quitting");
    }

    #[test]
    fn fill_address_wrong_type_or_bin_is_address_not_found() {
        let (mut db, ids) = sample_database();
        let now = mypass_kdbx::Timestamp::now();
        let mut extra = Entry::new(now);
        extra.set_field("MyPass.EntryType", "Address", false);
        let binned = extra.uuid;
        let root = db.root_id();
        db.add_entry(root, extra, now).unwrap();
        db.delete_entry(binned, now).unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        for id in [ids.a, ids.d, ids.f, binned] {
            let r = send(&f, address_req(id, "https://x.com"));
            assert_eq!(msg(&r), "Address not found");
        }
        let r = send(&f, |token, pairing| Request::FillAddress {
            token,
            id: "garbage".into(),
            url: "https://x.com".into(),
            pairing,
        });
        assert_eq!(msg(&r), "Address not found");
    }

    #[test]
    fn fill_address_reusable_across_sites() {
        let (f, ids) = sample_fx();
        for url in ["https://one.example/a", "https://two.example/b"] {
            assert!(matches!(
                send(&f, address_req(ids.c, url)),
                Response::Address { .. }
            ));
        }
    }

    #[test]
    fn fill_address_maps_all_14_fields_plus_id() {
        let (mut db, ids) = sample_database();
        let keys = [
            ("label", "Work"),
            ("fullName", "Alice Example"),
            ("givenName", "Alice"),
            ("familyName", "Example"),
            ("organization", "Acme"),
            ("addressLine1", "1 Main St"),
            ("addressLine2", "Flat 2"),
            ("city", "Kyiv"),
            ("region", "Kyiv Oblast"),
            ("postalCode", "01001"),
            ("countryCode", "UA"),
            ("countryName", "Ukraine"),
            ("phone", "+380000000"),
            ("email", "a@example.org"),
        ];
        let entry = db.find_entry_mut(ids.c).unwrap();
        for (k, v) in keys {
            entry.set_field(&format!("MyPass.Address.{k}"), v, true);
        }
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(&f, address_req(ids.c, "https://x.com"));
        let json = serde_json::to_value(&r).unwrap();
        let a = &json["address"];
        assert_eq!(a["id"], wire_id(ids.c));
        for (k, v) in keys {
            assert_eq!(a[k], v, "{k}");
        }
        assert_eq!(a.as_object().unwrap().len(), 15);
        // Touched, not dirty.
        assert_eq!(f.session.status().save.state, SaveState::Idle);
    }

    #[test]
    fn served_fill_resets_the_timer_and_an_unknown_id_does_not() {
        let (f, ids) = sample_fx();
        assert!(resets_timer(&f, || {
            assert!(matches!(
                send(&f, fill(ids.a, GITHUB)),
                Response::Credential { .. }
            ));
        }));
        let (f, _) = sample_fx();
        assert!(!resets_timer(&f, || {
            assert!(matches!(
                send(&f, fill_id("00000000-0000-0000-0000-000000000000", GITHUB)),
                Response::Error { .. }
            ));
        }));
    }

    #[test]
    fn fill_handlers_answer_locked_when_locked() {
        let (f, ids) = sample_fx();
        f.session.lock(mypass_session::session::LockReason::Manual);
        for r in [
            send(&f, fill(ids.a, GITHUB)),
            send(&f, totp(ids.a, GITHUB)),
            send(&f, address_req(ids.c, "https://x.com")),
        ] {
            assert_eq!(r, Response::Locked);
        }
    }

    fn person_req(
        id: Uuid,
        url: &'static str,
        address_id: Option<String>,
    ) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::FillPerson {
            token,
            id: wire_id(id),
            url: url.into(),
            address_id,
            pairing,
        }
    }

    /// The sample vault plus a binned address, a person linked to [binned, gone, C] and a
    /// second binned person. Returns (db, ids, person, binned address, binned person).
    fn person_db() -> (mypass_kdbx::Database, Ids, Uuid, Uuid, Uuid) {
        let (mut db, ids) = sample_database();
        let now = mypass_kdbx::Timestamp::now();
        let root = db.root_id();
        let mut binned_address = Entry::new(now);
        binned_address.set_field("MyPass.EntryType", "Address", false);
        let binned = binned_address.uuid;
        db.add_entry(root, binned_address, now).unwrap();
        db.delete_entry(binned, now).unwrap();
        let gone = Uuid::from_u128(0x1234);
        let mut p = Entry::new(now);
        p.set_field("Title", "Me", false);
        p.set_field("MyPass.EntryType", "Person", false);
        for (k, v) in [
            ("label", "Me"),
            ("givenName", "Alice"),
            ("middleName", "Q"),
            ("familyName", "Example"),
            ("email", "alice@example.org"),
            ("birthDate", "1990-02-03"),
        ] {
            p.set_field(&format!("MyPass.Person.{k}"), v, true);
        }
        let links = format!(
            "{},{},{}",
            binned.hyphenated(),
            gone.hyphenated(),
            ids.c.hyphenated()
        );
        p.set_field("MyPass.Person.addressIds", &links, true);
        let person = p.uuid;
        db.add_entry(root, p, now).unwrap();
        let mut q = Entry::new(now);
        q.set_field("MyPass.EntryType", "Person", false);
        let binned_person = q.uuid;
        db.add_entry(root, q, now).unwrap();
        db.delete_entry(binned_person, now).unwrap();
        (db, ids, person, binned, binned_person)
    }

    #[test]
    fn fill_person_defaults_to_the_first_live_linked_address() {
        let (db, ids, person, _, _) = person_db();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(
            &f,
            person_req(person, "https://shop.example/register", None),
        );
        let json = serde_json::to_value(&r).unwrap();
        assert_eq!(json["type"], "person");
        let p = &json["person"];
        assert_eq!(p["id"], wire_id(person));
        assert_eq!(p["givenName"], "Alice");
        assert_eq!(p["middleName"], "Q");
        assert_eq!(p["familyName"], "Example");
        assert_eq!(p["fullName"], "Alice Example");
        assert_eq!(p["email"], "alice@example.org");
        assert_eq!(p["birthDate"], "1990-02-03");
        assert_eq!(p["label"], "Me");
        assert!(p.get("addressIds").is_none());
        // The binned and the missing link are skipped silently.
        assert_eq!(json["address"]["id"], wire_id(ids.c));
        assert_eq!(json["address"]["city"], "Kyiv");
    }

    #[test]
    fn fill_person_uses_the_picked_address_and_refuses_a_gone_one() {
        let (db, ids, person, binned, _) = person_db();
        let mut db = db;
        let now = mypass_kdbx::Timestamp::now();
        let mut other = Entry::new(now);
        other.set_field("MyPass.EntryType", "Address", false);
        other.set_field("MyPass.Address.city", "Lviv", true);
        let other_id = other.uuid;
        let root = db.root_id();
        db.add_entry(root, other, now).unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        // Any live address may be picked, linked or not.
        let r = send(
            &f,
            person_req(person, "https://x.com", Some(wire_id(other_id))),
        );
        let json = serde_json::to_value(&r).unwrap();
        assert_eq!(json["address"]["city"], "Lviv");
        for bad in [
            wire_id(binned),
            wire_id(ids.a),
            wire_id(Uuid::from_u128(0x1234)),
            "garbage".to_string(),
        ] {
            let r = send(&f, person_req(person, "https://x.com", Some(bad.clone())));
            assert_eq!(msg(&r), "Address not found", "{bad}");
        }
    }

    #[test]
    fn fill_person_without_a_live_link_fills_no_address() {
        let (mut db, ids, person, _, _) = person_db();
        let now = mypass_kdbx::Timestamp::now();
        db.delete_entry(ids.c, now).unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(&f, person_req(person, "https://x.com", None));
        let json = serde_json::to_value(&r).unwrap();
        assert_eq!(json["type"], "person");
        assert!(json.get("address").is_none(), "{json}");
    }

    #[test]
    fn fill_person_requires_https_and_a_live_person() {
        let (db, ids, person, _, binned_person) = person_db();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        for bad in [
            "http://x.com/form",
            "ftp://x",
            "https://u:p@x.com",
            "",
            "x.com",
        ] {
            let r = send(&f, person_req(person, bad, None));
            assert_eq!(msg(&r), "Person autofill requires an HTTPS URL", "{bad}");
        }
        for id in [binned_person, ids.a, ids.c, Uuid::from_u128(0x1234)] {
            let r = send(&f, person_req(id, "https://x.com", None));
            assert_eq!(msg(&r), "Person not found");
        }
    }

    #[test]
    fn fill_person_is_gated_like_fill_address_and_resets_the_timer() {
        let (db, _, person, _, _) = person_db();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        assert!(resets_timer(&f, || {
            assert!(matches!(
                send(&f, person_req(person, "https://x.com", None)),
                Response::Person { .. }
            ));
        }));
        let unpaired = || person_req(person, "http://x.com", None)("tok".into(), None);
        assert_eq!(f.svc.handle(unpaired()), Response::PairingRequired);
        f.session.lock(mypass_session::session::LockReason::Manual);
        assert_eq!(
            send(&f, person_req(person, "http://x.com", None)),
            Response::Locked
        );
        f.session.begin_quit();
        assert_eq!(msg(&f.svc.handle(unpaired())), "MyPass is quitting");
    }
}
