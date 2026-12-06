//! `recordSocialSignIn` and `getSocialSignIn`: the "Sign in with ..." method remembered per site.
//!
//! Both answer `socialSignIn`. With the "Remember social sign-in" setting off they answer
//! `enabled: false` and neither read nor write the vault. The page URL must parse as `https` with
//! a host; anything else is refused before the vault is touched (the matcher would never match
//! it anyway, and a record must never create an entry for a plain-HTTP page).
//!
//! A record resolves its target within `session.mutate_tracked`. Confirmation can change the
//! method on a matching Login, preferring the exact recorded host unless the user picked an
//! entry. With no matching login, an untargeted confirmation creates one in the root group.
//! Click and frame signals only refresh the `lastUsed` value of the exact-host login with the
//! same provider, at most once a day.
//!
//! A lookup prefers the newest sign-in recorded on the exact page host. The extension
//! draws its ring only on that host. The popup can show a method for a sibling host or a method
//! without a recorded host.

use mypass_core::entry_ext::{sign_in_time, EntryExt, EntryType, SIGN_IN_LAST_USED};
use mypass_core::matcher::{credential_candidates, registrable_domain_of};
use mypass_kdbx::{Database, Entry, Timestamp};
use mypass_session::fields::is_valid_user_target;
use mypass_session::session::SessionError;
use mypass_session::sign_in::{
    last_used_rank, refresh_sign_in_last_used, remember_sign_in, sign_in_host,
    sign_in_last_used_iso, sign_in_of, SignInProvider,
};
use std::time::SystemTime;
use url::Url;

use super::text::{is_clean_line, MAX_URL_CHARS};
use crate::protocol::{Response, SocialSignInSource};
use crate::service::Ctx;
use crate::views::{error, parse_wire_id, session_error_response};

/// An https page: its origin (`https://host[:port]`) and its lowercase host.
struct HttpsPage {
    origin: String,
    host: String,
}

/// The origin and host of an https URL with a host, or `None`.
fn https_page(page_url: &str) -> Option<HttpsPage> {
    if !is_clean_line(page_url, MAX_URL_CHARS) {
        return None;
    }
    let url = Url::parse(page_url.trim()).ok()?;
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())?
        .to_ascii_lowercase();
    if url.scheme() != "https" {
        return None;
    }
    Some(HttpsPage {
        origin: url.origin().ascii_serialization(),
        host,
    })
}

/// The matching logins in document order.
fn matching_logins<'a>(db: &'a Database, page_url: &str) -> Vec<&'a Entry> {
    credential_candidates(db, page_url)
        .into_iter()
        .filter(|e| e.entry_type() == EntryType::Login)
        .collect()
}

/// The most recently used entry; on a tie the first in document order.
fn most_recent<'a>(entries: impl DoubleEndedIterator<Item = &'a Entry>) -> Option<&'a Entry> {
    // `max_by_key` keeps the last maximum, so walk backwards to keep the first.
    entries.rev().max_by_key(|e| last_used_rank(e).0)
}

fn exact_host_login<'a>(candidates: &[&'a Entry], host: &str) -> Option<&'a Entry> {
    candidates
        .iter()
        .rev()
        .copied()
        .filter(|e| sign_in_host(e) == Some(host))
        .max_by_key(|e| sign_in_time(e, SIGN_IN_LAST_USED))
}

fn lookup_target<'a>(candidates: &[&'a Entry], host: &str) -> Option<&'a Entry> {
    exact_host_login(candidates, host).or_else(|| {
        most_recent(
            candidates
                .iter()
                .copied()
                .filter(|e| sign_in_of(e).is_some()),
        )
    })
}

fn answer(
    entry: Option<&Entry>,
    has_matching_login: Option<bool>,
    vault_binding: Option<String>,
) -> Response {
    let sign_in = entry.and_then(sign_in_of);
    Response::SocialSignIn {
        enabled: true,
        provider: sign_in.map(|s| s.provider.as_str().to_owned()),
        last_used: entry
            .filter(|_| sign_in.is_some())
            .and_then(sign_in_last_used_iso),
        host: entry.and_then(sign_in_host).map(str::to_owned),
        has_matching_login,
        vault_binding,
    }
}

fn disabled() -> Response {
    Response::SocialSignIn {
        enabled: false,
        provider: None,
        last_used: None,
        host: None,
        has_matching_login: None,
        vault_binding: None,
    }
}

fn confirm_sign_in(
    db: &mut Database,
    page_url: &str,
    page: &HttpsPage,
    provider: SignInProvider,
    entry_id: Option<&str>,
    now: Timestamp,
    wall_now: SystemTime,
) -> Result<(Response, bool), SessionError> {
    let candidates = matching_logins(db, page_url);
    let exact = exact_host_login(&candidates, &page.host);
    let latest_for_host = exact.and_then(|entry| sign_in_time(entry, SIGN_IN_LAST_USED));
    let target = match entry_id {
        Some(raw) => {
            let id = parse_wire_id(raw).ok_or(SessionError::NotFound)?;
            Some(
                candidates
                    .into_iter()
                    .find(|entry| entry.uuid == id)
                    .ok_or(SessionError::NotFound)?,
            )
        }
        None => exact.or_else(|| most_recent(candidates.into_iter())),
    };
    if let Some(id) = target.map(|entry| entry.uuid) {
        let entry = db.find_entry_mut(id).ok_or(SessionError::NotFound)?;
        let changed = remember_sign_in(entry, provider, &page.host, wall_now, latest_for_host);
        return Ok((answer(Some(entry), None, None), changed));
    }

    let root = db.root_id();
    // The root is never the bin or a history group; the check keeps that true by construction.
    is_valid_user_target(db, root)?;
    let mut entry = Entry::new(now);
    let title = registrable_domain_of(&page.origin).unwrap_or_else(|| page.origin.clone());
    entry.set_field("Title", &title, false);
    entry.set_field("URL", &page.origin, false);
    remember_sign_in(&mut entry, provider, &page.host, wall_now, None);
    let reply = answer(Some(&entry), None, None);
    db.add_entry(root, entry, now)?;
    Ok((reply, true))
}

fn refresh_sign_in(
    db: &mut Database,
    page_url: &str,
    host: &str,
    provider: SignInProvider,
    now: SystemTime,
) -> Result<(Response, bool), SessionError> {
    let candidates = matching_logins(db, page_url);
    // The write targets an exact-host login that already uses the observed provider, even when
    // the lookup would display another login's method; without one the request stays read-only.
    let target = most_recent(candidates.iter().copied().filter(|e| {
        sign_in_host(e) == Some(host) && sign_in_of(e).is_some_and(|m| m.provider == provider)
    }));
    let unchanged = answer(lookup_target(&candidates, host), None, None);
    let Some(id) = target.map(|entry| entry.uuid) else {
        return Ok((unchanged, false));
    };
    let entry = db.find_entry_mut(id).ok_or(SessionError::NotFound)?;
    if !refresh_sign_in_last_used(entry, now) {
        return Ok((unchanged, false));
    }
    let reply = answer(
        lookup_target(&matching_logins(db, page_url), host),
        None,
        None,
    );
    Ok((reply, true))
}

pub(crate) fn record_social_sign_in(
    ctx: &Ctx<'_>,
    page_url: &str,
    provider: &str,
    source: SocialSignInSource,
    entry_id: Option<&str>,
    vault_binding: Option<&str>,
) -> Response {
    if !ctx.deps.settings.get().remember_social_sign_in {
        return disabled();
    }
    let Some(page) = https_page(page_url) else {
        return error("social sign-in needs an https page");
    };
    let Some(provider) = SignInProvider::parse(provider).filter(|p| p.is_social()) else {
        return error("unknown sign-in provider");
    };
    let page_url = page_url.trim();
    let confirm = |db: &mut Database, now| {
        let wall_now = ctx.deps.scheduler.wall_now();
        confirm_sign_in(db, page_url, &page, provider, entry_id, now, wall_now)
    };
    let session = &ctx.deps.session;
    let result = match source {
        SocialSignInSource::CardConfirm => {
            let Some(incarnation) =
                vault_binding.and_then(|binding| ctx.bound_incarnation(binding))
            else {
                return Response::SocialSignInStale;
            };
            if entry_id.is_some() {
                return error("card confirmation selects the login at save time");
            }
            session
                .mutate_if_incarnation(incarnation, confirm)
                .map(|reply| reply.unwrap_or(Response::SocialSignInStale))
        }
        SocialSignInSource::Confirm => session.mutate_tracked(confirm),
        SocialSignInSource::Click | SocialSignInSource::Frame => session.mutate_tracked(|db, _| {
            if entry_id.is_some() {
                return Err(SessionError::InvalidInput(
                    "entryId requires confirmation".into(),
                ));
            }
            refresh_sign_in(
                db,
                page_url,
                &page.host,
                provider,
                ctx.deps.scheduler.wall_now(),
            )
        }),
    };
    result.unwrap_or_else(|e| session_error_response(&e))
}

pub(crate) fn get_social_sign_in(ctx: &Ctx<'_>, url: &str, for_save_card: bool) -> Response {
    if !ctx.deps.settings.get().remember_social_sign_in {
        return disabled();
    }
    let Some(page) = https_page(url) else {
        return error("social sign-in needs an https page");
    };
    ctx.deps
        .session
        .with_db_and_incarnation(|db, incarnation| {
            let candidates = matching_logins(db, url.trim());
            let has_matching_login = !candidates.is_empty();
            answer(
                lookup_target(&candidates, &page.host),
                Some(has_matching_login),
                (for_save_card && !has_matching_login).then(|| ctx.vault_binding(incarnation)),
            )
        })
        .unwrap_or(Response::Locked)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::protocol::Request;
    use crate::testing::{error_message, fx, resets_timer, sample_fx, send, Fx};
    use crate::views::wire_id;
    use mypass_core::entry_ext::{UriMatchMode, ENTRY_TYPE_FIELD};
    use mypass_session::dto::SignInEdit;
    use mypass_session::editing::{edit_model, save_entry};
    use mypass_session::session::{LockReason, SaveState};
    use mypass_session::settings::SettingsPatch;
    use mypass_session::sign_in::{
        record_sign_in, SIGN_IN_HOST, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER,
    };
    use std::time::Duration;
    use uuid::Uuid;

    fn confirm(f: &Fx, url: &str, provider: &str) -> Response {
        record_from(f, url, provider, SocialSignInSource::Confirm)
    }

    fn record_from(f: &Fx, url: &str, provider: &str, source: SocialSignInSource) -> Response {
        send(f, |token, pairing| {
            record_request(token, pairing, url, provider, source, None)
        })
    }

    fn record_request(
        token: String,
        pairing: Option<String>,
        url: &str,
        provider: &str,
        source: SocialSignInSource,
        entry_id: Option<&str>,
    ) -> Request {
        Request::RecordSocialSignIn {
            token,
            page_url: url.to_owned(),
            provider: provider.to_owned(),
            source,
            entry_id: entry_id.map(str::to_owned),
            vault_binding: None,
            pairing,
        }
    }

    fn get(f: &Fx, url: &str) -> Response {
        lookup(f, url, false)
    }

    fn lookup(f: &Fx, url: &str, for_save_card: bool) -> Response {
        send(f, |token, pairing| Request::GetSocialSignIn {
            token,
            url: url.to_owned(),
            for_save_card,
            pairing,
        })
    }

    fn card_binding(f: &Fx, url: &str) -> String {
        let Response::SocialSignIn {
            has_matching_login: Some(false),
            vault_binding: Some(binding),
            ..
        } = lookup(f, url, true)
        else {
            panic!("expected a qualified lookup without a matching login");
        };
        binding
    }

    fn card_confirm(f: &Fx, url: &str, provider: &str, binding: Option<&str>) -> Response {
        send(f, |token, pairing| Request::RecordSocialSignIn {
            token,
            page_url: url.to_owned(),
            provider: provider.to_owned(),
            source: SocialSignInSource::CardConfirm,
            entry_id: None,
            vault_binding: binding.map(str::to_owned),
            pairing,
        })
    }

    #[test]
    fn card_confirmation_cannot_write_into_a_replacement_unlocked_vault() {
        let f = fx();
        let url = "https://example.com/login";
        let binding = card_binding(&f, url);
        f.session
            .create_vault_with(
                &f._dir.path().join("replacement.kdbx"),
                secrecy::SecretString::from("pw".to_owned()),
                mypass_session::testing::fast_database("Replacement"),
            )
            .unwrap();
        let reply = card_confirm(&f, url, "google", Some(&binding));
        assert_eq!(
            entry_count(&f),
            0,
            "Save must leave the replacement vault untouched"
        );
        assert!(!dirty(&f));
        assert_eq!(reply, Response::SocialSignInStale);
    }

    #[test]
    fn card_confirmation_requires_the_issuing_bridge_even_at_the_same_incarnation() {
        let issuer = fx();
        let other = fx();
        let url = "https://example.com/login";
        assert_eq!(
            issuer.session.unlocked_incarnation().unwrap(),
            other.session.unlocked_incarnation().unwrap()
        );
        let binding = card_binding(&issuer, url);
        let before = entry_count(&other);
        for binding in [Some(binding.as_str()), Some("invalid"), None] {
            assert_eq!(
                card_confirm(&other, url, "google", binding),
                Response::SocialSignInStale
            );
        }
        assert_eq!(entry_count(&other), before);
        assert!(!dirty(&other));
    }

    fn provider_of(r: &Response) -> Option<String> {
        let Response::SocialSignIn {
            enabled: true,
            provider,
            ..
        } = r
        else {
            panic!("expected an enabled SocialSignIn, got {r:?}");
        };
        provider.clone()
    }

    fn expected_record_reply(mut lookup: Response) -> Response {
        let Response::SocialSignIn {
            enabled: true,
            has_matching_login,
            ..
        } = &mut lookup
        else {
            panic!("expected an enabled SocialSignIn, got {lookup:?}");
        };
        assert_eq!(has_matching_login.take(), Some(true));
        lookup
    }

    fn entry_count(f: &Fx) -> usize {
        f.session
            .with_db(|db| db.entries_excluding(&[]).len())
            .unwrap()
    }

    fn field(f: &Fx, id: Uuid, key: &str) -> Option<String> {
        f.session
            .with_db(|db| db.find_entry(id).unwrap().field(key).map(str::to_owned))
            .unwrap()
    }

    fn dirty(f: &Fx) -> bool {
        f.session.status().save.state != SaveState::Idle
    }

    fn history_len(f: &Fx, id: Uuid) -> usize {
        f.session
            .with_db(|db| db.find_entry(id).unwrap().history.len())
            .unwrap()
    }

    #[test]
    fn social_lookup_reports_matching_logins_without_a_remembered_method() {
        let (f, ids) = sample_fx();
        f.session
            .mutate_tracked(|db, now| {
                let changed =
                    db.update_entry(ids.a, now, |entry| entry.set_field("Password", "", true))?;
                Ok(((), changed))
            })
            .unwrap();
        f.session.flush().unwrap();
        let before = entry_count(&f);

        let matched = serde_json::to_value(get(&f, "https://docs.github.com/en/login")).unwrap();
        assert_eq!(
            matched,
            serde_json::json!({"type": "socialSignIn", "enabled": true, "hasMatchingLogin": true})
        );
        let absent = serde_json::to_value(get(&f, "https://github.com.evil.example/")).unwrap();
        assert_eq!(
            absent,
            serde_json::json!({"type": "socialSignIn", "enabled": true, "hasMatchingLogin": false})
        );
        assert_eq!(entry_count(&f), before);
        assert!(!dirty(&f));
    }

    #[test]
    fn social_lookup_excludes_addresses_and_ineligible_logins() {
        let (f, ids) = sample_fx();
        f.session
            .mutate_tracked(|db, now| {
                let changed = db.update_entry(ids.a, now, |entry| {
                    entry.set_uri_match_mode(UriMatchMode::Never);
                })?;
                Ok(((), changed))
            })
            .unwrap();
        f.session.flush().unwrap();

        assert_eq!(
            serde_json::to_value(get(&f, "https://github.com/")).unwrap(),
            serde_json::json!({"type": "socialSignIn", "enabled": true, "hasMatchingLogin": false})
        );
        assert!(!dirty(&f));
    }

    #[test]
    fn plain_http_and_malformed_pages_are_refused_without_a_write() {
        let (f, _) = sample_fx();
        let before = entry_count(&f);
        for url in [
            "http://github.com/login",
            "github.com/login",
            "javascript:alert(1)",
            "https://",
            "https://github.com/\u{202e}x",
            "",
        ] {
            let r = confirm(&f, url, "github");
            assert_eq!(
                error_message(&r),
                "social sign-in needs an https page",
                "{url}"
            );
            let r = get(&f, url);
            assert_eq!(
                error_message(&r),
                "social sign-in needs an https page",
                "{url}"
            );
        }
        assert_eq!(entry_count(&f), before);
        assert!(!dirty(&f));
    }

    #[test]
    fn unknown_providers_are_refused() {
        let (f, _) = sample_fx();
        for p in ["mastodon", "Google", ""] {
            let r = confirm(&f, "https://github.com/login", p);
            assert_eq!(error_message(&r), "unknown sign-in provider", "{p}");
        }
        assert!(!dirty(&f));
    }

    #[test]
    fn credential_methods_are_rejected_by_every_social_record_source() {
        let (f, _) = sample_fx();
        for provider in ["passkey", "password"] {
            for source in [
                SocialSignInSource::Click,
                SocialSignInSource::Frame,
                SocialSignInSource::Confirm,
            ] {
                let r = record_from(&f, "https://github.com/login", provider, source);
                assert_eq!(error_message(&r), "unknown sign-in provider");
            }
        }
        assert!(!dirty(&f));
    }

    #[test]
    fn exact_host_lookup_ranks_sign_in_time_above_access_and_modification() {
        let (f, ids) = sample_fx();
        f.session
            .mutate(|db, now| {
                let older = db.find_entry_mut(ids.b).unwrap();
                record_sign_in(
                    older,
                    SignInProvider::Google,
                    "www.example.org",
                    Timestamp(now.0 - 7200),
                );
                older.accessed = Timestamp(now.0 - 60);
                older.modified = Timestamp(now.0 - 3600);
                let mut newer = Entry::new(Timestamp(now.0 - 3600));
                newer.set_field("URL", "https://www.example.org", false);
                record_sign_in(
                    &mut newer,
                    SignInProvider::Github,
                    "www.example.org",
                    Timestamp(now.0 - 3600),
                );
                db.add_entry(db.root_id(), newer, now)?;
                Ok(())
            })
            .unwrap();
        assert_eq!(
            provider_of(&get(&f, "https://www.example.org/signin")).as_deref(),
            Some("github")
        );
        assert_eq!(
            provider_of(&confirm(&f, "https://www.example.org/signin", "google")).as_deref(),
            Some("google")
        );
        assert_eq!(
            provider_of(&get(&f, "https://www.example.org/signin")).as_deref(),
            Some("google")
        );
        assert_eq!(
            field(&f, ids.b, SIGN_IN_LAST_USED).as_deref(),
            Timestamp(1_700_000_000 - 7200).to_iso8601().as_deref(),
            "confirmation should update the displayed entry, not the more recently accessed one"
        );
    }

    #[test]
    fn sign_in_confirmation_outranks_future_exact_host_records_after_clock_rollback() {
        let (f, ids) = sample_fx();
        let url = "https://www.example.org/signin";
        let newer = f
            .session
            .mutate(|db, now| {
                let first = db.find_entry_mut(ids.b).unwrap();
                record_sign_in(
                    first,
                    SignInProvider::Google,
                    "www.example.org",
                    Timestamp(now.0 + 1),
                );
                let mut newer = Entry::new(now);
                newer.set_field("URL", url, false);
                record_sign_in(
                    &mut newer,
                    SignInProvider::Github,
                    "www.example.org",
                    Timestamp(now.0 + 2),
                );
                let id = newer.uuid;
                db.add_entry(db.root_id(), newer, now)?;
                Ok(id)
            })
            .unwrap();
        assert_eq!(provider_of(&get(&f, url)).as_deref(), Some("github"));

        assert_eq!(
            provider_of(&confirm(&f, url, "apple")).as_deref(),
            Some("apple")
        );
        assert_eq!(provider_of(&get(&f, url)).as_deref(), Some("apple"));
        assert_eq!(field(&f, newer, SIGN_IN_PROVIDER).as_deref(), Some("apple"));

        let id = wire_id(ids.b);
        let reply = send(&f, |token, pairing| {
            record_request(
                token,
                pairing,
                url,
                "x",
                SocialSignInSource::Confirm,
                Some(&id),
            )
        });
        assert_eq!(provider_of(&reply).as_deref(), Some("x"));
        assert_eq!(provider_of(&get(&f, url)).as_deref(), Some("x"));
        assert_eq!(field(&f, ids.b, SIGN_IN_PROVIDER).as_deref(), Some("x"));
    }

    #[test]
    fn exact_host_lookup_orders_offset_and_fractional_use_after_merge() {
        let (f, ids) = sample_fx();
        let page = "https://www.example.org/signin";
        f.session
            .mutate(|db, now| {
                let current = db.find_entry_mut(ids.b).unwrap();
                record_sign_in(current, SignInProvider::Github, "www.example.org", now);
                let mut other = Entry::new(now);
                other.set_field("URL", page, false);
                record_sign_in(&mut other, SignInProvider::Google, "www.example.org", now);
                let id = other.uuid;
                db.add_entry(db.root_id(), other, now)?;
                let mut remote = db.clone();
                remote.find_entry_mut(id).unwrap().set_field(
                    SIGN_IN_LAST_USED,
                    "2023-11-14T20:13:20.501-02:00",
                    false,
                );
                *db = mypass_core::merge::merge(db, &remote);
                Ok(())
            })
            .unwrap();
        assert_eq!(
            get(&f, page),
            Response::SocialSignIn {
                enabled: true,
                provider: Some("google".into()),
                last_used: Some("2023-11-14T22:13:20.501Z".into()),
                host: Some("www.example.org".into()),
                has_matching_login: Some(true),
                vault_binding: None,
            }
        );
    }

    #[test]
    fn records_on_the_psl_matching_login_and_reads_it_back() {
        let (f, ids) = sample_fx();
        let before = entry_count(&f);
        f.sched.advance(Duration::from_millis(501));
        // A subdomain of the stored https://github.com matches through the registrable domain.
        let r = confirm(&f, "https://docs.github.com/en/login?next=/", "github");
        assert_eq!(provider_of(&r).as_deref(), Some("github"));
        assert!(serde_json::to_value(r)
            .unwrap()
            .get("hasMatchingLogin")
            .is_none());
        assert_eq!(entry_count(&f), before, "an existing login is updated");
        assert_eq!(
            field(&f, ids.a, SIGN_IN_PROVIDER).as_deref(),
            Some("github")
        );
        assert_eq!(
            field(&f, ids.a, SIGN_IN_LAST_USED).as_deref(),
            Some("2023-11-14T22:13:20.501Z")
        );
        assert!(dirty(&f));
        // The `never`-mode, binned and history copies are never touched.
        for id in [ids.g, ids.h, ids.never] {
            assert_eq!(field(&f, id, SIGN_IN_PROVIDER), None);
        }
        let r = get(&f, "https://github.com/");
        assert_eq!(provider_of(&r).as_deref(), Some("github"));
        let Response::SocialSignIn { last_used, .. } = r else {
            unreachable!()
        };
        assert_eq!(last_used.as_deref(), Some("2023-11-14T22:13:20.501Z"));
        let page = "https://github.com.evil.example/";
        assert_eq!(
            serde_json::to_value(get(&f, page)).unwrap(),
            serde_json::json!({"type": "socialSignIn", "enabled": true, "hasMatchingLogin": false})
        );
        let binding = card_binding(&f, page);
        let inserted = f
            .session
            .mutate_tracked(|db, now| {
                let mut entry = Entry::new(now);
                entry.set_field("URL", page, false);
                let id = entry.uuid;
                db.add_entry(db.root_id(), entry, now)?;
                Ok((id, true))
            })
            .unwrap();
        let r = card_confirm(&f, page, "apple", Some(&binding));
        assert_eq!(provider_of(&r).as_deref(), Some("apple"));
        assert_eq!(entry_count(&f), before + 1);
        assert_eq!(
            field(&f, inserted, SIGN_IN_PROVIDER).as_deref(),
            Some("apple")
        );
    }

    fn host_of(r: &Response) -> Option<String> {
        let Response::SocialSignIn { host, .. } = r else {
            panic!("expected SocialSignIn, got {r:?}");
        };
        host.clone()
    }

    #[test]
    fn a_record_stores_the_page_host_and_a_lookup_answers_it() {
        let (f, ids) = sample_fx();
        let r = confirm(&f, "https://Docs.GitHub.com/en/login", "github");
        assert_eq!(host_of(&r).as_deref(), Some("docs.github.com"));
        assert_eq!(
            field(&f, ids.a, SIGN_IN_HOST).as_deref(),
            Some("docs.github.com")
        );
        // The same host reads the host back, so the extension may ring the button there.
        let r = get(&f, "https://docs.github.com/en/login");
        assert_eq!(provider_of(&r).as_deref(), Some("github"));
        assert_eq!(host_of(&r).as_deref(), Some("docs.github.com"));
        // A sibling host still learns the method for the popup, with the host it was recorded
        // on, which is not its own: the extension never rings anything there.
        let r = get(&f, "https://github.com/");
        assert_eq!(provider_of(&r).as_deref(), Some("github"));
        assert_eq!(host_of(&r).as_deref(), Some("docs.github.com"));
    }

    #[test]
    fn a_method_picked_in_the_app_has_no_host() {
        let (f, ids) = sample_fx();
        f.session
            .mutate(|db, now| {
                db.update_entry(ids.a, now, |e| {
                    mypass_session::sign_in::set_sign_in_provider(
                        e,
                        Some(SignInProvider::Apple),
                        std::time::UNIX_EPOCH,
                    );
                })?;
                Ok(())
            })
            .unwrap();
        let r = get(&f, "https://github.com/");
        assert_eq!(provider_of(&r).as_deref(), Some("apple"));
        assert_eq!(host_of(&r), None);
    }

    #[test]
    fn the_method_recorded_on_the_page_host_wins_over_a_newer_sibling() {
        let (f, ids) = sample_fx();
        f.session
            .mutate(|db, now| {
                let mut e = Entry::new(now);
                e.set_field("Title", "second", false);
                e.set_field("URL", "https://www.example.org", false);
                record_sign_in(&mut e, SignInProvider::Github, "login.example.org", now);
                e.accessed = Timestamp(2_000_000_000);
                let id = e.uuid;
                db.add_entry(db.root_id(), e, now)?;
                db.update_entry(ids.b, now, |e| {
                    record_sign_in(
                        e,
                        SignInProvider::Google,
                        "www.example.org",
                        Timestamp(1_000),
                    );
                })?;
                Ok(id)
            })
            .unwrap();
        let r = get(&f, "https://www.example.org/signin");
        assert_eq!(provider_of(&r).as_deref(), Some("google"));
        assert_eq!(host_of(&r).as_deref(), Some("www.example.org"));
        let r = get(&f, "https://login.example.org/");
        assert_eq!(provider_of(&r).as_deref(), Some("github"));
        assert_eq!(host_of(&r).as_deref(), Some("login.example.org"));
    }

    #[test]
    fn with_no_matching_login_a_new_login_is_created_in_the_root() {
        let (f, _) = sample_fx();
        let before = entry_count(&f);
        f.sched.advance(Duration::from_millis(501));
        let r = confirm(&f, "https://login.shop.example.co.uk:8443/start", "apple");
        assert_eq!(provider_of(&r).as_deref(), Some("apple"));
        assert_eq!(entry_count(&f), before + 1);
        let (title, url, user, pass, last_used, parent_is_root) = f
            .session
            .with_db(|db| {
                let e = db
                    .entries_excluding(&[])
                    .into_iter()
                    .find(|e| e.field(SIGN_IN_PROVIDER) == Some("apple"))
                    .unwrap();
                (
                    e.field("Title").map(str::to_owned),
                    e.field("URL").map(str::to_owned),
                    e.field("UserName").map(str::to_owned),
                    e.field("Password").map(str::to_owned),
                    e.field(SIGN_IN_LAST_USED).map(str::to_owned),
                    db.parent_of_entry(e.uuid) == Some(db.root_id()),
                )
            })
            .unwrap();
        assert_eq!(title.as_deref(), Some("example.co.uk"));
        assert_eq!(
            url.as_deref(),
            Some("https://login.shop.example.co.uk:8443")
        );
        assert_eq!(user.filter(|u| !u.is_empty()), None);
        assert_eq!(pass.filter(|p| !p.is_empty()), None);
        assert_eq!(last_used.as_deref(), Some("2023-11-14T22:13:20.501Z"));
        assert!(parent_is_root);
        // The page reads it back.
        let r = get(&f, "https://login.shop.example.co.uk:8443/start");
        assert_eq!(provider_of(&r).as_deref(), Some("apple"));
    }

    #[test]
    fn the_most_recently_used_of_several_matching_logins_is_updated() {
        let (f, ids) = sample_fx();
        // A second example.org login, used after `b`.
        let newer = f
            .session
            .mutate(|db, now| {
                let mut e = Entry::new(now);
                e.set_field("Title", "second", false);
                e.set_field("URL", "https://www.example.org", false);
                let id = e.uuid;
                db.add_entry(db.root_id(), e, now)?;
                Ok(id)
            })
            .unwrap();
        f.session
            .mutate(|db, _| {
                db.find_entry_mut(ids.b).unwrap().accessed = Timestamp(1_000);
                db.find_entry_mut(ids.b).unwrap().modified = Timestamp(1_000);
                let e = db.find_entry_mut(newer).unwrap();
                e.accessed = Timestamp(2_000_000_000);
                Ok(())
            })
            .unwrap();
        confirm(&f, "https://example.org/signin", "facebook");
        assert_eq!(
            field(&f, newer, SIGN_IN_PROVIDER).as_deref(),
            Some("facebook")
        );
        assert_eq!(field(&f, ids.b, SIGN_IN_PROVIDER), None);
    }

    const REFRESH_SOURCES: [SocialSignInSource; 2] =
        [SocialSignInSource::Click, SocialSignInSource::Frame];

    #[test]
    fn social_provider_changes_only_via_confirm_or_editor() {
        let (f, ids) = sample_fx();
        let url = "https://github.com/login";
        let sibling = "https://gist.github.com/";
        let count_before = entry_count(&f);
        for source in REFRESH_SOURCES {
            assert_eq!(
                provider_of(&record_from(
                    &f,
                    "https://new.example/login",
                    "google",
                    source
                )),
                None
            );
            assert_eq!(provider_of(&record_from(&f, url, "google", source)), None);
        }
        let count_after_click_and_frame_on_empty_site = entry_count(&f);
        assert_eq!(count_after_click_and_frame_on_empty_site, count_before);
        assert!(!dirty(&f));
        assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER), None);

        assert_eq!(
            provider_of(&confirm(&f, url, "google")).as_deref(),
            Some("google")
        );
        f.session.flush().unwrap();
        let host_before = field(&f, ids.a, SIGN_IN_HOST);
        let history_before = history_len(&f, ids.a);
        let timestamp_before = field(&f, ids.a, SIGN_IN_LAST_USED);
        f.sched.advance(Duration::from_secs(30));
        let exact_reply = expected_record_reply(get(&f, url));
        let sibling_reply = expected_record_reply(get(&f, sibling));
        for source in REFRESH_SOURCES {
            assert_eq!(record_from(&f, url, "x", source), exact_reply);
            assert_eq!(record_from(&f, sibling, "google", source), sibling_reply);
        }
        let provider_after_conflicting_click_and_frame = field(&f, ids.a, SIGN_IN_PROVIDER);
        let timestamp_after_conflicting_click_and_frame = field(&f, ids.a, SIGN_IN_LAST_USED);
        let host_after_sibling_click_and_frame = field(&f, ids.a, SIGN_IN_HOST);
        let history_after_refused_write = history_len(&f, ids.a);
        let dirty_after_refused_write = dirty(&f);
        assert_eq!(
            provider_after_conflicting_click_and_frame.as_deref(),
            Some("google")
        );
        assert_eq!(
            timestamp_after_conflicting_click_and_frame,
            timestamp_before
        );
        assert_eq!(host_after_sibling_click_and_frame, host_before);
        assert_eq!(history_after_refused_write, history_before);
        assert!(!dirty_after_refused_write);

        assert_eq!(provider_of(&confirm(&f, url, "x")).as_deref(), Some("x"));
        let provider_after_same_day_confirm = field(&f, ids.a, SIGN_IN_PROVIDER);
        assert_eq!(provider_after_same_day_confirm.as_deref(), Some("x"));
        assert_eq!(history_len(&f, ids.a), history_before);
        assert_eq!(
            field(&f, ids.a, SIGN_IN_LAST_USED).as_deref(),
            Some("2023-11-14T22:13:50Z")
        );

        let mut model = f
            .session
            .with_db(|db| edit_model(db, ids.a))
            .unwrap()
            .unwrap();
        model.sign_in_edit = SignInEdit::Set {
            provider: SignInProvider::Apple,
        };
        save_entry(&f.session, model).unwrap();
        let provider_after_editor_set = field(&f, ids.a, SIGN_IN_PROVIDER);
        assert_eq!(provider_after_editor_set.as_deref(), Some("apple"));
    }

    #[test]
    fn social_confirm_targets_only_matching_logins() {
        let (f, ids) = sample_fx();
        let url = "https://www.example.org/signin";
        let (sibling, tied, deleted, notes) = f
            .session
            .mutate(|db, now| {
                let mut add = |url, host, kind: Option<&str>, time| {
                    let mut entry = Entry::new(time);
                    entry.set_field("URL", url, false);
                    if let Some(kind) = kind {
                        entry.set_field(ENTRY_TYPE_FIELD, kind, false);
                    }
                    record_sign_in(&mut entry, SignInProvider::Github, host, time);
                    let id = entry.uuid;
                    db.add_entry(db.root_id(), entry, now)?;
                    Ok::<_, mypass_kdbx::KdbxError>(id)
                };
                let sibling = add(
                    "https://login.example.org",
                    "login.example.org",
                    None,
                    Timestamp(2_000),
                )?;
                let tied = add(
                    "https://www.example.org",
                    "www.example.org",
                    None,
                    Timestamp(1_000),
                )?;
                let deleted = add(
                    "https://www.example.org",
                    "www.example.org",
                    None,
                    Timestamp(3_000),
                )?;
                let notes = add(
                    "https://www.example.org",
                    "www.example.org",
                    Some("Notes"),
                    Timestamp(4_000),
                )?;
                db.delete_entry(deleted, now)?;
                let exact = db.find_entry_mut(ids.b).unwrap();
                exact.accessed = Timestamp(1_000);
                exact.modified = Timestamp(1_000);
                record_sign_in(
                    exact,
                    SignInProvider::Google,
                    "www.example.org",
                    Timestamp(1_000),
                );
                Ok((sibling, tied, deleted, notes))
            })
            .unwrap();
        f.session.flush().unwrap();
        let count_before = entry_count(&f);

        // Lookup selects the first exact-host method in document order on a tie; a refresh for a
        // provider no exact-host login uses writes nothing.
        let before = expected_record_reply(get(&f, url));
        assert_eq!(provider_of(&before).as_deref(), Some("google"));
        let timestamp_before = field(&f, ids.b, SIGN_IN_LAST_USED);
        for source in REFRESH_SOURCES {
            assert_eq!(record_from(&f, url, "apple", source), before);
            assert_eq!(field(&f, ids.b, SIGN_IN_LAST_USED), timestamp_before);
            assert!(!dirty(&f));
        }

        assert_eq!(provider_of(&confirm(&f, url, "x")).as_deref(), Some("x"));
        assert_eq!(field(&f, ids.b, SIGN_IN_PROVIDER).as_deref(), Some("x"));
        assert_eq!(
            field(&f, sibling, SIGN_IN_PROVIDER).as_deref(),
            Some("github")
        );
        assert_eq!(field(&f, tied, SIGN_IN_PROVIDER).as_deref(), Some("github"));
        assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER), None);
        f.session.flush().unwrap();

        let send_record = |url: &str, provider: &str, source, entry_id: &str| {
            send(&f, |token, pairing| {
                record_request(token, pairing, url, provider, source, Some(entry_id))
            })
        };
        let sibling_id = wire_id(sibling);
        let reply = send_record(url, "apple", SocialSignInSource::Confirm, &sibling_id);
        assert_eq!(provider_of(&reply).as_deref(), Some("apple"));
        assert_eq!(host_of(&reply).as_deref(), Some("www.example.org"));
        assert_eq!(
            field(&f, sibling, SIGN_IN_PROVIDER).as_deref(),
            Some("apple")
        );
        assert_eq!(
            field(&f, sibling, SIGN_IN_HOST).as_deref(),
            Some("www.example.org")
        );
        assert_eq!(field(&f, ids.b, SIGN_IN_PROVIDER).as_deref(), Some("x"));
        f.session.flush().unwrap();

        let history_before = history_len(&f, ids.b);
        let before = get(&f, url);
        for bad_id in [
            wire_id(ids.a),
            "malformed".to_owned(),
            wire_id(deleted),
            wire_id(notes),
        ] {
            assert!(matches!(
                send_record(url, "facebook", SocialSignInSource::Confirm, &bad_id),
                Response::Error { .. }
            ));
        }
        assert!(matches!(
            send_record(
                "https://new.example/login",
                "facebook",
                SocialSignInSource::Confirm,
                &sibling_id
            ),
            Response::Error { .. }
        ));
        for source in REFRESH_SOURCES {
            assert!(matches!(
                send_record(url, "apple", source, &sibling_id),
                Response::Error { .. }
            ));
        }
        assert_eq!(entry_count(&f), count_before);
        assert_eq!(get(&f, url), before);
        assert_eq!(history_len(&f, ids.b), history_before);
        assert!(!dirty(&f));
    }

    #[test]
    fn social_click_and_frame_refresh_only_at_the_daily_boundary_and_preserve_the_alias() {
        let url = "https://github.com/login";
        for source in REFRESH_SOURCES {
            let (f, ids) = sample_fx();
            let newer = f
                .session
                .mutate(|db, now| {
                    db.update_entry(ids.a, now, |entry| {
                        record_sign_in(entry, SignInProvider::X, "github.com", now);
                        entry.set_field(SIGN_IN_PROVIDER, "twitter", false);
                        entry.accessed = now;
                    })?;
                    let mut sibling = Entry::new(now);
                    sibling.set_field("URL", "https://login.github.com", false);
                    record_sign_in(&mut sibling, SignInProvider::X, "login.github.com", now);
                    sibling.accessed = Timestamp(now.0 + 1);
                    let id = sibling.uuid;
                    db.add_entry(db.root_id(), sibling, now)?;
                    Ok(id)
                })
                .unwrap();
            f.session.flush().unwrap();
            let history_before = history_len(&f, ids.a);
            let newer_timestamp = field(&f, newer, SIGN_IN_LAST_USED);

            f.sched.advance(Duration::from_millis(86_399_501));
            f.session
                .unlock(secrecy::SecretString::from("pw".to_owned()))
                .unwrap();
            let before = expected_record_reply(get(&f, url));
            assert_eq!(record_from(&f, url, "x", source), before);
            assert_eq!(history_len(&f, ids.a), history_before);
            assert!(!dirty(&f));

            f.sched.advance(Duration::from_secs(1));
            let sibling = "https://gist.github.com/";
            let sibling_reply = expected_record_reply(get(&f, sibling));
            assert_eq!(host_of(&sibling_reply).as_deref(), Some("login.github.com"));
            assert_eq!(record_from(&f, sibling, "x", source), sibling_reply);
            assert_eq!(record_from(&f, url, "google", source), before);
            assert!(!dirty(&f));
            let refreshed = record_from(&f, url, "x", source);
            assert_eq!(refreshed, expected_record_reply(get(&f, url)));
            assert_ne!(refreshed, before);
            assert_eq!(
                field(&f, ids.a, SIGN_IN_LAST_USED).as_deref(),
                Some("2023-11-15T22:13:20.501Z")
            );
            assert_eq!(
                field(&f, ids.a, SIGN_IN_HOST).as_deref(),
                Some("github.com")
            );
            assert_eq!(
                field(&f, ids.a, SIGN_IN_PROVIDER).as_deref(),
                Some("twitter")
            );
            assert_eq!(history_len(&f, ids.a), history_before);
            assert_eq!(field(&f, newer, SIGN_IN_LAST_USED), newer_timestamp);
            assert!(dirty(&f));
        }
    }

    #[test]
    fn social_refresh_targets_the_exact_host_login_with_the_observed_provider() {
        let url = "https://www.example.org/signin";
        for source in REFRESH_SOURCES {
            let (f, ids) = sample_fx();
            let (github, plain) = f
                .session
                .mutate(|db, now| {
                    let mut add = |provider: Option<SignInProvider>, time: i64| {
                        let mut entry = Entry::new(now);
                        entry.set_field("URL", "https://www.example.org", false);
                        if let Some(provider) = provider {
                            record_sign_in(
                                &mut entry,
                                provider,
                                "www.example.org",
                                Timestamp(time),
                            );
                        }
                        entry.accessed = Timestamp(time);
                        entry.modified = Timestamp(time);
                        let id = entry.uuid;
                        db.add_entry(db.root_id(), entry, now)?;
                        Ok::<_, mypass_kdbx::KdbxError>(id)
                    };
                    let github = add(Some(SignInProvider::Github), 1_000)?;
                    let plain = add(None, 1_000)?;
                    // The newer Google login on the same host is what a lookup displays.
                    let google = db.find_entry_mut(ids.b).unwrap();
                    record_sign_in(
                        google,
                        SignInProvider::Google,
                        "www.example.org",
                        Timestamp(2_000_000_000),
                    );
                    google.accessed = Timestamp(2_000_000_000);
                    Ok((github, plain))
                })
                .unwrap();
            f.session.flush().unwrap();
            let before = get(&f, url);
            assert_eq!(provider_of(&before).as_deref(), Some("google"));
            let google_before = field(&f, ids.b, SIGN_IN_LAST_USED);
            let github_before = field(&f, github, SIGN_IN_LAST_USED);
            let google_history = history_len(&f, ids.b);
            let plain_history = history_len(&f, plain);

            let reply = record_from(&f, url, "github", source);
            assert_eq!(reply, expected_record_reply(get(&f, url)));
            assert_ne!(field(&f, github, SIGN_IN_LAST_USED), github_before);
            assert_eq!(
                field(&f, github, SIGN_IN_PROVIDER).as_deref(),
                Some("github")
            );
            assert_eq!(field(&f, ids.b, SIGN_IN_LAST_USED), google_before);
            assert_eq!(
                field(&f, ids.b, SIGN_IN_PROVIDER).as_deref(),
                Some("google")
            );
            assert_eq!(history_len(&f, ids.b), google_history);
            assert_eq!(field(&f, plain, SIGN_IN_PROVIDER), None);
            assert_eq!(history_len(&f, plain), plain_history);
            assert!(dirty(&f));

            // No exact-host login uses Apple: the request stays read-only.
            f.session.flush().unwrap();
            let before = expected_record_reply(get(&f, url));
            assert_eq!(record_from(&f, url, "apple", source), before);
            assert!(!dirty(&f));
        }
    }

    #[test]
    fn social_confirm_accepts_x_and_twitter_and_stores_canonical_x() {
        for provider in ["x", "twitter"] {
            let (f, ids) = sample_fx();
            let reply = confirm(&f, "https://github.com/login", provider);
            assert_eq!(provider_of(&reply).as_deref(), Some("x"));
            assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER).as_deref(), Some("x"));
        }
    }

    #[test]
    fn social_confirm_requires_pairing() {
        let (f, ids) = sample_fx();
        let request = record_request(
            "tok".to_owned(),
            None,
            "https://github.com/login",
            "google",
            SocialSignInSource::Confirm,
            Some(&wire_id(ids.a)),
        );
        assert_eq!(f.svc.handle(request), Response::PairingRequired);
        assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER), None);
        assert!(!dirty(&f));
    }

    #[test]
    fn social_lookup_requires_pairing() {
        let (f, _) = sample_fx();
        let reply = f.svc.handle(Request::GetSocialSignIn {
            token: "tok".to_owned(),
            url: "https://github.com/login".to_owned(),
            for_save_card: false,
            pairing: None,
        });
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({"type": "pairingRequired"})
        );
    }

    #[test]
    fn the_setting_off_answers_disabled_and_touches_nothing() {
        let (f, ids) = sample_fx();
        f.settings
            .update(SettingsPatch {
                remember_social_sign_in: Some(false),
                ..SettingsPatch::default()
            })
            .unwrap();
        assert_eq!(
            confirm(&f, "https://github.com/login", "github"),
            disabled()
        );
        assert_eq!(
            serde_json::to_value(get(&f, "https://github.com/login")).unwrap(),
            serde_json::json!({"type": "socialSignIn", "enabled": false})
        );
        // Off wins even over a malformed request: nothing is looked at.
        assert_eq!(confirm(&f, "http://x", "nope"), disabled());
        assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER), None);
        assert!(!dirty(&f));
    }

    #[test]
    fn both_requests_answer_locked_while_the_vault_is_locked() {
        let (f, ids) = sample_fx();
        f.session.lock(LockReason::Manual);
        assert_eq!(
            confirm(&f, "https://github.com/login", "github"),
            Response::Locked
        );
        assert_eq!(
            serde_json::to_value(get(&f, "https://github.com/login")).unwrap(),
            serde_json::json!({"type": "locked"})
        );
        f.session
            .unlock(secrecy::SecretString::from("pw".to_owned()))
            .unwrap();
        assert_eq!(field(&f, ids.a, SIGN_IN_PROVIDER), None);
    }

    #[test]
    fn only_the_record_resets_the_idle_timer() {
        let f = fx();
        assert!(resets_timer(&f, || {
            confirm(&f, "https://a.example/login", "google");
        }));
        let f = fx();
        assert!(!resets_timer(&f, || {
            get(&f, "https://a.example/login");
        }));
    }
}
