//! `getCredentials`, `getAutofillOffer`, `getFavorites`, `listEntries`, `searchEntries`.
//!
//! Every handler reads through ONE `session.with_db` call, which takes the session's own lock: a
//! lock that races the request makes `with_db` fail and the answer is `Locked` with no data. The
//! gate's `is_unlocked` snapshot is never relied on for this.

use mypass_core::entry_ext::{EntryExt, EntryType, UriMatchMode};
use mypass_core::matcher::{credential_candidates, registrable_domain_of, MAX_MATCH_URL_BYTES};
use mypass_kdbx::{Database, Entry};
use mypass_session::fields::{bin_id, is_history_group, EntryFields};
use mypass_session::queries::{entry_matches, SearchScope};
use url::Url;

use crate::protocol::{
    AutofillOfferLogin, ExtensionCredentialSummary, InlineLoginPreference, Response,
};
use crate::service::Ctx;
use crate::views::{browse_summary, credential_summary, error, session_error_response, wire_id};

pub(super) const OFFER_ID_PREFIX: &str = "offer-v1:";

/// The answer for a failed `with_db`: the vault is not unlocked any more.
fn rows(
    r: Result<Vec<ExtensionCredentialSummary>, mypass_session::session::SessionError>,
) -> Response {
    match r {
        Ok(credentials) => Response::CredentialList { credentials },
        Err(_) => Response::Locked,
    }
}

/// Every entry outside the recycle bin and the generator history group, with its group name, in
/// document order. Files entries are left out: the browser never lists, searches or fills them.
pub(crate) fn live_entries(db: &Database) -> Vec<(&Entry, &str)> {
    let bin = bin_id(db);
    let mut out = Vec::new();
    let mut stack = vec![&db.root];
    while let Some(g) = stack.pop() {
        if Some(g.uuid) == bin || is_history_group(g) {
            continue;
        }
        out.extend(
            g.entries
                .iter()
                .filter(|e| e.entry_type() != EntryType::Files)
                .map(|e| (e, g.name.as_str())),
        );
        stack.extend(g.groups.iter().rev());
    }
    out
}

fn sort_by_title(entries: &mut [&Entry]) {
    entries.sort_by_cached_key(|e| e.title().to_lowercase());
}

fn favorites(db: &Database) -> Vec<&Entry> {
    let mut v: Vec<&Entry> = live_entries(db)
        .into_iter()
        .map(|(e, _)| e)
        .filter(|e| e.is_favorite() && e.uri_match_mode() != UriMatchMode::Never)
        .collect();
    sort_by_title(&mut v);
    v
}

/// `None` for a category the popup does not offer.
fn category<'a>(db: &'a Database, name: &str) -> Option<Vec<&'a Entry>> {
    if name == "favorites" {
        return Some(favorites(db));
    }
    let keep: fn(&Entry) -> bool = match name {
        "all" => |_| true,
        "logins" => |e| e.entry_type() == EntryType::Login,
        "codes" => |e| e.otp_source().is_some(),
        "passkeys" => |e| e.has_passkey(),
        "addresses" => |e| e.entry_type() == EntryType::Address,
        "people" => |e| e.entry_type() == EntryType::Person,
        "cards" => |e| e.entry_type() == EntryType::Card,
        "notes" => |e| e.entry_type() == EntryType::Notes,
        _ => return None,
    };
    let mut v: Vec<&Entry> = live_entries(db)
        .into_iter()
        .map(|(e, _)| e)
        .filter(|e| keep(e))
        .collect();
    sort_by_title(&mut v);
    Some(v)
}

pub(crate) fn get_credentials(
    ctx: &Ctx<'_>,
    url: &str,
    for_popup: bool,
    preference: Option<&InlineLoginPreference>,
) -> Response {
    let url = url.trim();
    // Matching also accepts scheme-less input. A hint requires an actual HTTPS page host.
    let page = https_page(url);
    let page_host = page.as_ref().and_then(Url::host_str);
    let preferred_id = preference
        .filter(|choice| {
            if for_popup || https_page(&choice.url).is_none() || page.is_none() {
                return false;
            }
            let site = registrable_domain_of(url);
            site.is_some() && site == registrable_domain_of(&choice.url)
        })
        .and_then(|choice| crate::views::parse_wire_id(&choice.id));
    rows(ctx.deps.session.with_db(|db| {
        let mut candidates = credential_candidates(db, url);
        if let Some(position) = candidates.iter().position(|entry| {
            Some(entry.uuid) == preferred_id
                && entry.entry_type() == EntryType::Login
                && entry
                    .field("Password")
                    .is_some_and(|password| !password.is_empty())
        }) {
            // Moving this one candidate keeps the match order of every other login.
            if let Some(prefix) = candidates.get_mut(..=position) {
                prefix.rotate_right(1);
            }
        }
        candidates
            .into_iter()
            .map(|entry| credential_summary(entry, page_host, for_popup))
            .collect()
    }))
}

pub(crate) fn get_autofill_offer(ctx: &Ctx<'_>, url: &str) -> Response {
    let url = url.trim();
    match ctx.deps.session.with_db_and_incarnation(|db, incarnation| {
        let enabled = ctx.deps.settings.get().offer_autofill_sign_in;
        let mut logins = Vec::new();
        if enabled && https_page(url).is_some() {
            let binding = ctx.vault_binding(incarnation);
            logins = credential_candidates(db, url)
                .into_iter()
                .filter(|entry| {
                    entry.entry_type() == EntryType::Login
                        && entry
                            .field("Password")
                            .is_some_and(|value| !value.is_empty())
                })
                .map(|entry| AutofillOfferLogin {
                    id: format!("{OFFER_ID_PREFIX}{binding}:{}", wire_id(entry.uuid)),
                    title: entry.title().to_owned(),
                    username: entry.field("UserName").unwrap_or("").to_owned(),
                })
                .collect();
        }
        Response::AutofillOffer { enabled, logins }
    }) {
        Ok(response) => response,
        Err(e) => session_error_response(&e),
    }
}

/// Parse an actual HTTPS page URL. The matcher also accepts scheme-less targets for legacy callers.
pub(super) fn https_page(url: &str) -> Option<Url> {
    (url.len() <= MAX_MATCH_URL_BYTES)
        .then(|| Url::parse(url).ok())
        .flatten()
        .filter(|url| url.scheme() == "https")
}

pub(crate) fn get_favorites(ctx: &Ctx<'_>, for_popup: bool) -> Response {
    rows(ctx.deps.session.with_db(|db| {
        favorites(db)
            .into_iter()
            .map(|entry| browse_summary(entry, for_popup))
            .collect()
    }))
}

pub(crate) fn list_entries(ctx: &Ctx<'_>, name: &str, for_popup: bool) -> Response {
    match ctx.deps.session.with_db(|db| {
        category(db, name).map(|entries| {
            entries
                .into_iter()
                .map(|entry| browse_summary(entry, for_popup))
                .collect()
        })
    }) {
        Ok(Some(credentials)) => Response::CredentialList { credentials },
        Ok(None) => error("unknown category"),
        Err(_) => Response::Locked,
    }
}

pub(crate) fn search_entries(ctx: &Ctx<'_>, query: &str, for_popup: bool) -> Response {
    let q = query.trim();
    rows(ctx.deps.session.with_db(|db| {
        if q.is_empty() {
            return Vec::new();
        }
        let mut hits: Vec<&Entry> = live_entries(db)
            .into_iter()
            .filter(|(e, group)| entry_matches(e, group, q, SearchScope::Autofill))
            .map(|(e, _)| e)
            .collect();
        sort_by_title(&mut hits);
        hits.into_iter()
            .map(|entry| browse_summary(entry, for_popup))
            .collect()
    }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::protocol::Request;
    use crate::testing::{credential_rows, fx, fx_with_db, sample_fx, send, RecordingPasskeys};
    use crate::views::wire_id;
    use mypass_session::session::LockReason;
    use std::sync::Arc;

    fn creds(url: &str) -> impl FnOnce(String, Option<String>) -> Request + '_ {
        move |token, pairing| Request::GetCredentials {
            token,
            url: url.into(),
            for_popup: false,
            inline_preference: None,
            pairing,
        }
    }

    fn list(category: &'static str) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::ListEntries {
            token,
            category: category.into(),
            for_popup: false,
            pairing,
        }
    }

    fn search(query: &'static str) -> impl FnOnce(String, Option<String>) -> Request {
        move |token, pairing| Request::SearchEntries {
            token,
            query: query.into(),
            for_popup: false,
            pairing,
        }
    }

    fn favorites() -> impl FnOnce(String, Option<String>) -> Request {
        |token, pairing| Request::GetFavorites {
            token,
            for_popup: false,
            pairing,
        }
    }

    fn titles(r: &Response) -> Vec<String> {
        credential_rows(r).iter().map(|c| c.title.clone()).collect()
    }

    #[test]
    fn inline_preference_reorders_only_a_same_site_non_popup_listing() {
        let now = mypass_kdbx::Timestamp(1);
        let mut db = mypass_session::testing::fast_database("Test");
        let root = db.root_id();
        for name in ["Alice", "Bob"] {
            let mut entry = Entry::new(now);
            entry.set_field("Title", name, false);
            entry.set_field("UserName", name, false);
            entry.set_field("Password", "fixture-password", true);
            entry.set_field("URL", "https://example.test/", false);
            db.add_entry(root, entry, now).unwrap();
        }
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let url = "https://app.example.test/password";
        let normal = send(&f, creds(url));
        let baseline = credential_rows(&normal);
        assert_eq!(baseline.len(), 2);

        let query = |source: &str, for_popup| {
            send(&f, |token, pairing| Request::GetCredentials {
                token,
                pairing,
                for_popup,
                url: url.into(),
                inline_preference: Some(InlineLoginPreference {
                    id: baseline[1].id.clone(),
                    url: source.into(),
                }),
            })
        };
        let preferred = query("https://login.example.test/username", false);
        assert_eq!(credential_rows(&preferred)[0].id, baseline[1].id);
        let cross_site = query("https://other.test/", false);
        assert_eq!(credential_rows(&cross_site)[0].id, baseline[0].id);
        let popup = query("https://login.example.test/username", true);
        assert_eq!(credential_rows(&popup)[0].id, baseline[0].id);
    }

    #[test]
    fn passkeys_category_count_matches_list_and_bridge_summary() {
        use mypass_session::dto::{Category, EntryQuery, Scope, SortKey};
        use mypass_session::queries::{self, SearchScope};
        let (db, expected) = mypass_session::testing::passkey_category_database();
        let sorted_ids = |wire: bool| {
            let mut v: Vec<String> = expected
                .iter()
                .map(|id| {
                    if wire {
                        wire_id(*id)
                    } else {
                        id.simple().to_string()
                    }
                })
                .collect();
            v.sort();
            v
        };
        let (want_app, want) = (sorted_ids(false), sorted_ids(true));
        // The app: the Passkeys category, its sidebar count and the list badge.
        let (app_list, app_count, app_badged) = {
            let query = EntryQuery {
                scope: Scope::Category {
                    category: Category::Passkeys,
                },
                search: String::new(),
                sort: SortKey::Title,
                order: mypass_session::dto::SortOrder::Ascending,
            };
            let mut listed: Vec<String> = queries::list_entries(&db, &query, SearchScope::App)
                .into_iter()
                .map(|s| s.id)
                .collect();
            listed.sort();
            let count = queries::sidebar(&db)
                .categories
                .into_iter()
                .find(|c| c.category == Category::Passkeys)
                .map(|c| c.count);
            let all = EntryQuery {
                scope: Scope::Category {
                    category: Category::All,
                },
                ..query
            };
            let mut badged: Vec<String> = queries::list_entries(&db, &all, SearchScope::App)
                .into_iter()
                .filter(|s| s.has_passkey)
                .map(|s| s.id)
                .collect();
            badged.sort();
            (listed, count, badged)
        };
        // Session ids are simple UUIDs, wire ids hyphenated upper case: the same entries.
        assert_eq!(app_list, want_app);
        assert_eq!(app_badged, want_app);
        assert_eq!(app_count, Some(2));
        // The bridge: the popup's Passkeys category and the `hasPasskey` flag of every row.
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(&f, list("passkeys"));
        let mut bridge: Vec<String> = credential_rows(&r).iter().map(|c| c.id.clone()).collect();
        bridge.sort();
        assert_eq!(bridge, want);
        assert!(credential_rows(&r).iter().all(|c| c.has_passkey));
        let all = send(&f, list("all"));
        let mut flagged: Vec<String> = credential_rows(&all)
            .iter()
            .filter(|c| c.has_passkey)
            .map(|c| c.id.clone())
            .collect();
        flagged.sort();
        assert_eq!(flagged, want);
    }

    #[test]
    fn autofill_offer_is_the_ordered_login_subset_with_only_summary_fields() {
        use crate::testing::{autofill_offer_request, sample_database, A_OTP_SECRET, A_PASSWORD};
        use crate::views::parse_wire_id;
        use serde_json::{json, Value};

        let (mut db, ids) = sample_database();
        let exact_url = "https://gist.github.com/login";
        let other_path = "https://gist.github.com/other";
        let broad = db.find_entry_mut(ids.a).unwrap();
        // On this path the primary URL misses and the secondary URL matches.
        broad.set_field("URL", "https://example.org", false);
        let exact = db.find_entry_mut(ids.b).unwrap();
        exact.set_field("URL", exact_url, false);
        exact.set_uri_match_mode(UriMatchMode::Exact);
        for id in [ids.d, ids.e, ids.g, ids.h, ids.never] {
            db.find_entry_mut(id)
                .unwrap()
                .set_field("URL", exact_url, false);
        }

        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let offer = |url| f.svc.handle(autofill_offer_request(url, Some(&f.secret)));
        for (url, want) in [(exact_url, vec![ids.a, ids.b]), (other_path, vec![ids.a])] {
            let legacy = send(&f, creds(url));
            let (eligible, rejected_types): (Vec<_>, Vec<_>) = credential_rows(&legacy)
                .iter()
                .map(|row| parse_wire_id(&row.id).unwrap())
                .partition(|&id| id == ids.a || id == ids.b);
            assert_eq!(eligible, want);
            assert_eq!(rejected_types.len(), 2);
            assert!(rejected_types.contains(&ids.d));
            assert!(rejected_types.contains(&ids.e));

            let response = offer(url);
            let debug = format!("{response:?}");
            let json = serde_json::to_value(response).unwrap();
            let logins = json["logins"].as_array().unwrap();
            assert_eq!(json["type"], "autofillOffer");
            assert_eq!(json["enabled"], true);
            assert_eq!(logins.len(), eligible.len());
            for (row, id) in logins.iter().zip(eligible) {
                let wire_id = row["id"].as_str().unwrap();
                assert!(wire_id.starts_with("offer-v1:"));
                assert_eq!(parse_wire_id(wire_id.rsplit_once(':').unwrap().1), Some(id));
                let (title, username) = if id == ids.a {
                    ("GitHub", "alice")
                } else {
                    ("alpha", "bob")
                };
                assert_eq!(
                    *row,
                    json!({"id": wire_id, "title": title, "username": username})
                );
                assert!(!debug.contains(wire_id));
                assert!(!debug.contains(username));
            }
            for sentinel in [A_PASSWORD, A_OTP_SECRET, "recovery-code-xyz"] {
                assert!(!json.to_string().contains(sentinel));
                assert!(!debug.contains(sentinel));
            }
        }
        for url in [
            "http://gist.github.com/login",
            "gist.github.com/login",
            "invalid",
        ] {
            let json = serde_json::to_value(offer(url)).unwrap();
            assert_eq!(json["type"], "autofillOffer");
            assert_eq!(json["logins"], Value::Array(vec![]));
        }
    }

    #[test]
    fn autofill_offer_excludes_logins_without_a_password() {
        use crate::testing::{autofill_offer_request, sample_database};

        for missing in [false, true] {
            let (mut db, ids) = sample_database();
            let empty = db.find_entry_mut(ids.b).unwrap();
            empty.set_field("URL", "https://github.com", false);
            if missing {
                empty.remove_field("Password");
            } else {
                empty.set_field("Password", "", true);
            }
            let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
            let url = "https://github.com";
            assert_eq!(credential_rows(&send(&f, creds(url))).len(), 2);
            let Response::AutofillOffer { enabled, logins } =
                f.svc.handle(autofill_offer_request(url, Some(&f.secret)))
            else {
                panic!("expected an autofill offer response");
            };
            assert!(enabled);
            assert_eq!(logins.len(), 1);
            assert_eq!(logins[0].username, "alice");
        }
    }

    #[test]
    fn autofill_offer_reads_without_recording_access_or_sign_in_even_when_enabled() {
        use crate::testing::{autofill_offer_request, sample_fx};
        use mypass_session::settings::SettingsPatch;
        use serde_json::json;

        let (f, ids) = sample_fx();
        let entry = || {
            f.session
                .with_db(|db| db.find_entry(ids.a).unwrap().clone())
                .unwrap()
        };
        let before = entry();
        for enabled in [true, false] {
            f.settings
                .update(SettingsPatch {
                    offer_autofill_sign_in: Some(enabled),
                    ..Default::default()
                })
                .unwrap();
            let response = f.svc.handle(autofill_offer_request(
                "https://github.com/login",
                Some(&f.secret),
            ));
            let json = serde_json::to_value(response).unwrap();
            assert_eq!(json["enabled"], enabled);
            if enabled {
                assert_eq!(json["logins"].as_array().unwrap().len(), 1);
            } else {
                assert_eq!(json["logins"], json!([]));
            }
            assert!(entry() == before);
            assert!(f.ui.calls().is_empty());
        }
    }

    #[test]
    fn get_credentials_excludes_bin_address_files_history_and_never() {
        let (f, ids) = sample_fx();
        let r = send(&f, creds("https://github.com/login"));
        let rows = credential_rows(&r);
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0].id, wire_id(ids.a));
    }

    #[test]
    fn get_credentials_summary_has_totp_passkey_and_identifiers() {
        let (f, _) = sample_fx();
        let r = send(&f, creds("https://github.com/login"));
        let a = &credential_rows(&r)[0];
        assert!(a.has_totp);
        assert!(a.has_passkey);
        assert_eq!(a.identifiers, vec!["555-0100".to_owned()]);
        assert_eq!(a.username, "alice");
        assert_eq!(a.url, None);
        assert_eq!(a.entry_type, None);
    }

    #[test]
    fn get_credentials_never_contains_password_key() {
        let (f, _) = sample_fx();
        let r = send(&f, creds("https://github.com/login"));
        let text = serde_json::to_string(&r).unwrap();
        assert!(!text.to_lowercase().contains("password"));
        assert!(!text.contains(crate::testing::A_PASSWORD));
        assert!(!text.contains(crate::testing::A_OTP_SECRET));
        assert!(!text.contains("recovery-code-xyz"));
    }

    #[test]
    fn get_credentials_needs_an_https_page() {
        let (f, _) = sample_fx();
        let r = send(&f, creds("http://github.com/login"));
        assert!(credential_rows(&r).is_empty());
    }

    #[test]
    fn social_provider_summary_follows_credential_audience() {
        use mypass_core::entry_ext::ENTRY_TYPE_FIELD;
        use mypass_core::passkey::record::{PASSKEY_CREDENTIAL_ID, PASSKEY_PRIVATE_KEY_PEM};
        use mypass_kdbx::Timestamp;
        use mypass_session::sign_in::{SIGN_IN_HOST, SIGN_IN_PROVIDER};
        use mypass_session::testing::fast_database;
        use serde_json::{json, Value};

        let mut db = fast_database("Social sign-in");
        let root = db.root_id();
        let now = Timestamp(1_700_000_000);
        let mut add = |name, host, provider, recorded_host, kind| {
            let mut entry = Entry::new(now);
            entry.set_field("Title", &format!("Account {name}"), false);
            entry.set_field("URL", &format!("https://{host}/"), false);
            entry.set_field("Favorite", "1", false);
            entry.set_field(SIGN_IN_PROVIDER, provider, false);
            if let Some(recorded_host) = recorded_host {
                entry.set_field(SIGN_IN_HOST, recorded_host, false);
            }
            if let Some(kind) = kind {
                entry.set_field(ENTRY_TYPE_FIELD, kind, false);
            }
            let id = wire_id(entry.uuid);
            db.add_entry(root, entry, now).unwrap();
            id
        };
        let shop = "shop.example.com";
        let accounts = "accounts.example.com";
        let exact = add("exact", shop, "twitter", Some(shop), None);
        let sibling = add("sibling", accounts, "google", Some(accounts), None);
        let editor = add("editor", shop, "apple", None, None);
        let card = add("card", shop, "apple", Some(shop), Some("Card"));
        let unknown = add("unknown", shop, "unknown", Some(shop), None);

        let passkey_entry = db
            .find_entry_mut(crate::views::parse_wire_id(&exact).unwrap())
            .unwrap();
        passkey_entry.set_field(PASSKEY_CREDENTIAL_ID, "cred", true);
        passkey_entry.set_field(PASSKEY_PRIVATE_KEY_PEM, "fixture-pem", true);
        let value = serde_json::to_value(crate::views::summary(passkey_entry)).unwrap();
        assert_eq!(value["hasPasskey"], true);
        assert!(value.get("signInProvider").is_none());

        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let wire_rows = |mut request: Value| {
            let response = send(&f, |token, pairing| {
                request["token"] = json!(token);
                request["pairing"] = json!(pairing);
                serde_json::from_value(request).unwrap()
            });
            assert!(matches!(response, Response::CredentialList { .. }));
            serde_json::to_value(response).unwrap()["credentials"].clone()
        };
        fn row<'a>(rows: &'a Value, id: &str) -> &'a Value {
            rows.as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == id)
                .unwrap()
        }

        let page =
            wire_rows(json!({"type":"getCredentials","url":"https://shop.example.com/login"}));
        let page_exact = row(&page, &exact);
        let page_sibling = row(&page, &sibling);
        let page_editor = row(&page, &editor);
        assert_eq!(page_exact["signInProvider"], "x");
        assert!(page_sibling.get("signInProvider").is_none());
        assert!(page_editor.get("signInProvider").is_none());
        for id in [&exact, &sibling, &editor, &card, &unknown] {
            assert!(row(&page, id).get("entryType").is_none());
            assert!(row(&page, id).get("identifiers").is_none());
        }
        for id in [&card, &unknown] {
            assert!(row(&page, id).get("signInProvider").is_none());
        }
        let sibling_page =
            wire_rows(json!({"type":"getCredentials","url":"https://accounts.example.com/login"}));
        assert_eq!(row(&sibling_page, &sibling)["signInProvider"], "google");
        assert!(row(&sibling_page, &exact).get("signInProvider").is_none());

        let popup = wire_rows(json!({
            "type":"getCredentials","url":"https://shop.example.com/login","forPopup":true
        }));
        let popup_exact = row(&popup, &exact);
        let popup_sibling = row(&popup, &sibling);
        let popup_editor = row(&popup, &editor);
        assert_eq!(popup_sibling["signInProvider"], "google");
        assert_eq!(popup_editor["signInProvider"], "apple");
        assert_eq!(popup_exact["signInProvider"], "x");
        assert_eq!(popup_exact["entryType"], "Login");
        assert_eq!(row(&popup, &card)["entryType"], "Card");
        for id in [&card, &unknown] {
            assert!(row(&popup, id).get("signInProvider").is_none());
        }

        for request in [
            json!({"type":"getFavorites"}),
            json!({"type":"listEntries","category":"all"}),
            json!({"type":"searchEntries","query":"Account"}),
        ] {
            let unscoped = wire_rows(request.clone());
            for id in [&exact, &sibling, &editor, &card, &unknown] {
                assert!(row(&unscoped, id).get("signInProvider").is_none());
            }
            let mut request = request;
            request["forPopup"] = json!(true);
            let popup_browse = wire_rows(request);
            for (id, provider) in [(&exact, "x"), (&sibling, "google"), (&editor, "apple")] {
                assert_eq!(row(&popup_browse, id)["signInProvider"], provider);
            }
            for id in [&card, &unknown] {
                assert!(row(&popup_browse, id).get("signInProvider").is_none());
            }
        }
        for for_popup in [false, true] {
            let http = wire_rows(json!({
                "type":"getCredentials","url":"http://shop.example.com/login","forPopup":for_popup
            }));
            assert_eq!(http, json!([]));
        }
        let inferred_https = wire_rows(json!({"type":"getCredentials","url":"shop.example.com"}));
        assert!(row(&inferred_https, &exact).get("signInProvider").is_none());
    }

    #[test]
    fn favorites_sorted_exclude_never_files_and_bin() {
        let (f, ids) = sample_fx();
        let r = send(&f, favorites());
        // `alpha` sorts before `GitHub` only with a case-insensitive sort.
        assert_eq!(titles(&r), ["alpha", "GitHub"]);
        let text = serde_json::to_string(&r).unwrap();
        for hidden in [ids.never, ids.f, ids.g, ids.h] {
            assert!(!text.contains(&wire_id(hidden)));
        }
    }

    #[test]
    fn favorites_row_carries_url_and_entry_type_and_omits_empty_url() {
        let (f, _) = sample_fx();
        let r = send(&f, favorites());
        let rows = credential_rows(&r);
        let github = rows.iter().find(|c| c.title == "GitHub").unwrap();
        assert_eq!(github.url.as_deref(), Some("https://github.com"));
        assert_eq!(github.entry_type.as_deref(), Some("Login"));
        // A browse row with an empty URL leaves the key out of the JSON.
        let r = send(&f, list("cards"));
        let json = serde_json::to_value(&r).unwrap();
        let card = &json["credentials"][0];
        assert!(card.get("url").is_none());
        assert_eq!(card["entryType"], "Card");
    }

    #[test]
    fn list_entries_all_categories_and_unknown_category_error() {
        let (f, _) = sample_fx();
        let count = |c: &'static str| credential_rows(&send(&f, list(c))).len();
        // Live entries: A, alpha, C, D, E and the never-mode login; no Files, bin or history.
        assert_eq!(count("all"), 6);
        assert_eq!(count("logins"), 3);
        assert_eq!(count("codes"), 1);
        assert_eq!(count("passkeys"), 1);
        assert_eq!(count("addresses"), 1);
        assert_eq!(count("cards"), 1);
        assert_eq!(count("notes"), 1);
        assert_eq!(count("favorites"), 2);
        // `all` keeps the never-mode login the favorites list hides.
        let r = send(&f, list("all"));
        assert!(titles(&r).contains(&"GitHub Never".to_owned()));
        assert_eq!(
            send(&f, list("bogus")),
            Response::Error {
                message: "unknown category".into()
            }
        );
    }

    #[test]
    fn list_entries_addresses_username_is_full_name() {
        let (f, ids) = sample_fx();
        let r = send(&f, list("addresses"));
        let rows = credential_rows(&r);
        assert_eq!(rows[0].id, wire_id(ids.c));
        assert_eq!(rows[0].username, "Alice Example");
        assert_eq!(rows[0].entry_type.as_deref(), Some("Address"));
    }

    #[test]
    fn list_entries_people_rows_carry_title_and_links_but_no_person_values() {
        let (mut db, ids) = crate::testing::sample_database();
        let now = mypass_kdbx::Timestamp::now();
        let root = db.root_id();
        let mut p = mypass_kdbx::Entry::new(now);
        p.set_field("Title", "Me", false);
        p.set_field("MyPass.EntryType", "Person", false);
        p.set_field("MyPass.Person.givenName", "Zoe", true);
        p.set_field("MyPass.Person.familyName", "Quill", true);
        p.set_field("MyPass.Person.email", "zq@person.test", true);
        p.set_field("MyPass.Person.birthDate", "1990-02-03", true);
        let links = format!("{},not-a-uuid", ids.c.hyphenated());
        p.set_field("MyPass.Person.addressIds", &links, true);
        let person = p.uuid;
        db.add_entry(root, p, now).unwrap();
        let mut q = mypass_kdbx::Entry::new(now);
        q.set_field("Title", "Bob", false);
        q.set_field("MyPass.EntryType", "Person", false);
        q.set_field("MyPass.Person.givenName", "Bob", true);
        q.set_field("MyPass.Person.familyName", "Smith", true);
        db.add_entry(root, q, now).unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let r = send(&f, list("people"));
        let rows = credential_rows(&r);
        assert_eq!(rows.len(), 2);
        let me = rows.iter().find(|c| c.id == wire_id(person)).unwrap();
        // Every person field is protected: a row carries the title only, never the email.
        assert_eq!(me.title, "Me");
        assert_eq!(me.username, "");
        assert_eq!(me.entry_type.as_deref(), Some("Person"));
        assert_eq!(me.address_ids, [wire_id(ids.c)]);
        let bob = rows.iter().find(|c| c.title == "Bob").unwrap();
        assert_eq!(bob.username, "");
        assert!(bob.address_ids.is_empty());
        // No serialized row, listed or searched, carries the email, a name or the birth date,
        // and `Debug` hides the rest.
        let searched = send(&f, search("Me"));
        assert!(credential_rows(&searched)
            .iter()
            .any(|c| c.id == wire_id(person)));
        for response in [&r, &searched] {
            let text = serde_json::to_string(response).unwrap();
            for secret in ["Zoe", "Quill", "zq@person.test", "Smith", "1990"] {
                assert!(!text.contains(secret), "{secret} in {text}");
            }
        }
        let debug = format!("{me:?}");
        assert!(!debug.contains("Me\""), "{debug}");
        assert!(debug.contains("<redacted>"));
        assert!(
            credential_rows(&send(&f, creds("https://github.com/login")))
                .iter()
                .all(|c| c.entry_type.as_deref() != Some("Person"))
        );
    }

    #[test]
    fn list_entries_codes_uses_otp_field() {
        let (f, ids) = sample_fx();
        let r = send(&f, list("codes"));
        assert_eq!(credential_rows(&r)[0].id, wire_id(ids.a));
    }

    #[test]
    fn search_blank_empty_and_excludes_files_and_bin() {
        let (f, ids) = sample_fx();
        assert!(credential_rows(&send(&f, search("   "))).is_empty());
        let r = send(&f, search("github"));
        let text = serde_json::to_string(&r).unwrap();
        // `Documents` (Files) and the binned and history entries match by URL but never appear.
        assert!(text.contains(&wire_id(ids.a)));
        for hidden in [ids.f, ids.g, ids.h] {
            assert!(!text.contains(&wire_id(hidden)));
        }
    }

    #[test]
    fn search_is_case_insensitive_and_sorted() {
        let (f, _) = sample_fx();
        let r = send(&f, search("  GITHUB "));
        assert_eq!(titles(&r), ["GitHub", "GitHub Never", "Home Address"]);
    }

    #[test]
    fn search_matches_title_username_urls_never_notes() {
        let (f, ids) = sample_fx();
        let ids_of = |q: &'static str| -> Vec<String> {
            credential_rows(&send(&f, search(q)))
                .iter()
                .map(|c| c.id.clone())
                .collect()
        };
        assert_eq!(ids_of("alpha"), [wire_id(ids.b)]);
        assert_eq!(ids_of("bob"), [wire_id(ids.b)]);
        assert_eq!(ids_of("example.org"), [wire_id(ids.b)]);
        assert_eq!(ids_of("gist.github"), [wire_id(ids.a)]);
        // The note, the address city and the card number are never searched.
        assert!(ids_of("zebra-in-notes").is_empty());
        assert!(ids_of("Kyiv").is_empty());
        assert!(ids_of("4111").is_empty());
    }

    #[test]
    fn all_browse_requests_locked_when_locked() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        for r in [
            send(&f, creds("https://github.com")),
            send(&f, favorites()),
            send(&f, list("all")),
            send(&f, list("bogus")),
            send(&f, search("x")),
            send(&f, search("")),
        ] {
            assert_eq!(r, Response::Locked);
        }
    }

    #[test]
    fn handlers_answer_locked_when_the_session_locks_under_them() {
        // Called directly (no gate): the handlers rely on `with_db`, not on a snapshot.
        let (f, _) = sample_fx();
        f.session.lock(LockReason::Manual);
        let ctx = f.svc.ctx_for_test();
        assert_eq!(
            get_credentials(&ctx, "https://github.com", false, None),
            Response::Locked
        );
        assert_eq!(get_favorites(&ctx, false), Response::Locked);
        assert_eq!(list_entries(&ctx, "all", false), Response::Locked);
        assert_eq!(search_entries(&ctx, "git", false), Response::Locked);
    }
}
