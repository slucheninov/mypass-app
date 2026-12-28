//! Payment card summaries, explicit checkout fills, and saving a card typed at a checkout.

use mypass_core::card::{
    card_brand, card_digits, card_last4, is_plausible_card_number, parse_card_expiry,
};
use mypass_core::entry_ext::{EntryExt, EntryType, ENTRY_TYPE_FIELD};
use mypass_core::psl::registrable_domain;
use mypass_kdbx::{Database, Entry};
use mypass_session::fields::{
    is_valid_user_target, CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER,
};
use mypass_session::session::{CredentialUse, SessionError, VaultSession};
use mypass_session::settings::SettingsStore;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::protocol::{ExtensionCard, ExtensionCardSummary, Response, WireCardNumber};
use crate::service::Ctx;
use crate::views::{error, parse_wire_id, session_error_response, wire_id};

use super::browse;
use super::fill::{is_https_website_url, take};
use super::text::{is_clean_line, MAX_CARDHOLDER_CHARS, MAX_EXPIRY_CHARS};

const CARD_ID_PREFIX: &str = "card-v1:";
const HTTPS_REQUIRED: &str = "card autofill requires an HTTPS URL";
const NOT_FOUND: &str = "card not found";

fn live_cards(db: &Database) -> impl Iterator<Item = &Entry> {
    browse::live_entries(db)
        .into_iter()
        .map(|(entry, _)| entry)
        .filter(|entry| entry.entry_type() == EntryType::Card)
        .filter(|entry| entry.field(CARD_NUMBER).and_then(card_digits).is_some())
}

pub(crate) fn list_cards(ctx: &Ctx<'_>, url: &str) -> Response {
    if !is_https_website_url(url) {
        return error(HTTPS_REQUIRED);
    }
    let result = ctx.deps.session.with_db_and_incarnation(|db, incarnation| {
        let binding = ctx.vault_binding(incarnation);
        live_cards(db)
            .filter_map(|entry| {
                let digits = card_digits(entry.field(CARD_NUMBER)?)?;
                Some(ExtensionCardSummary {
                    id: format!("{CARD_ID_PREFIX}{binding}:{}", wire_id(entry.uuid)),
                    brand: card_brand(&digits).map(|brand| brand.name().to_owned()),
                    last4: card_last4(&digits).to_owned(),
                    holder: entry.field(CARD_HOLDER).unwrap_or("").trim().to_owned(),
                })
            })
            .collect()
    });
    match result {
        Ok(cards) => Response::CardList { cards },
        Err(e) => session_error_response(&e),
    }
}

fn parse_card_reference(ctx: &Ctx<'_>, id: &str) -> Option<(u64, Uuid)> {
    let (binding, uuid) = id.strip_prefix(CARD_ID_PREFIX)?.rsplit_once(':')?;
    Some((ctx.bound_incarnation(binding)?, parse_wire_id(uuid)?))
}

pub(crate) fn fill_card(ctx: &Ctx<'_>, id: &str, url: &str) -> Response {
    if !is_https_website_url(url) {
        return error(HTTPS_REQUIRED);
    }
    let Some((wanted_incarnation, uuid)) = parse_card_reference(ctx, id) else {
        return error(NOT_FOUND);
    };
    fill_card_for_incarnation(
        &ctx.deps.session,
        &ctx.deps.settings,
        id,
        wanted_incarnation,
        uuid,
    )
}

fn fill_card_for_incarnation(
    session: &VaultSession,
    settings: &SettingsStore,
    id: &str,
    wanted_incarnation: u64,
    uuid: Uuid,
) -> Response {
    let found = session.use_credential_if_incarnation(wanted_incarnation, settings, |db| {
        let entry = live_cards(db).find(|entry| entry.uuid == uuid).ok_or(())?;
        let number = entry.field(CARD_NUMBER).and_then(card_digits).ok_or(())?;
        let holder = Zeroizing::new(entry.field(CARD_HOLDER).unwrap_or("").trim().to_owned());
        let expiry = Zeroizing::new(entry.field(CARD_EXPIRY).unwrap_or("").to_owned());
        let cvv = Zeroizing::new(entry.field(CARD_CVV).unwrap_or("").to_owned());
        let parsed = parse_card_expiry(&expiry);
        let card = Box::new(ExtensionCard {
            id: id.to_owned(),
            number: take(number),
            holder: take(holder),
            expiry: take(expiry),
            expiry_month: parsed.map(|value| value.month),
            expiry_year: parsed.map(|value| value.year),
            cvv: take(cvv),
        });
        Ok(CredentialUse {
            result: card,
            entry_id: uuid,
            sign_in: None,
        })
    });
    match found {
        Ok(Ok(card)) => Response::Card { card },
        Ok(Err(())) | Err(SessionError::NotFound) => error(NOT_FOUND),
        Err(e) => session_error_response(&e),
    }
}

/// The fields of a `saveCard` request.
pub(crate) struct SaveCardArgs<'a> {
    pub number: &'a WireCardNumber,
    pub holder: &'a str,
    pub expiry: &'a str,
    pub url: &'a str,
    pub vault_binding: &'a str,
}

/// The site a page belongs to: its registrable domain, or the lowercase host when the Public
/// Suffix List has none (an IP literal, a bare suffix). `None` unless the URL is an https page.
pub(super) fn https_site(url: &str) -> Option<String> {
    if !is_https_website_url(url) {
        return None;
    }
    let host = url::Url::parse(url.trim())
        .ok()?
        .host_str()?
        .to_ascii_lowercase();
    Some(registrable_domain(&host).unwrap_or(host))
}

/// The normalized digits of a plausible card number, or `None`.
fn plausible_digits(number: &WireCardNumber) -> Option<Zeroizing<String>> {
    card_digits(number.as_str()).filter(|digits| is_plausible_card_number(digits))
}

fn is_saved(db: &Database, digits: &str) -> bool {
    live_cards(db).any(|entry| {
        entry
            .field(CARD_NUMBER)
            .and_then(card_digits)
            .is_some_and(|saved| saved.as_str() == digits)
    })
}

/// Whether the card typed on `checkout_url` is already in the vault, asked from the landing page
/// `url`. Pages on different sites get an answer without the vault being read.
pub(crate) fn card_exists(
    ctx: &Ctx<'_>,
    number: &WireCardNumber,
    checkout_url: &str,
    url: &str,
) -> Response {
    let (Some(checkout_site), Some(site)) = (https_site(checkout_url), https_site(url)) else {
        return error("card lookup needs https pages");
    };
    let Some(digits) = plausible_digits(number) else {
        return error("invalid card number");
    };
    if checkout_site != site {
        return Response::CardStatus {
            same_site: false,
            exists: false,
            site: None,
            brand: None,
            vault_binding: None,
        };
    }
    let brand = card_brand(&digits).map(|brand| brand.name().to_owned());
    let result = ctx.deps.session.with_db_and_incarnation(|db, incarnation| {
        let exists = is_saved(db, &digits);
        Response::CardStatus {
            same_site: true,
            exists,
            site: Some(site),
            brand,
            vault_binding: (!exists).then(|| ctx.vault_binding(incarnation)),
        }
    });
    result.unwrap_or_else(|e| session_error_response(&e))
}

/// Saves a captured card into the root group of the unlocked vault that issued `vault_binding`.
/// A live card with the same number answers `CardAlreadySaved` and writes nothing.
pub(crate) fn save_card(ctx: &Ctx<'_>, args: &SaveCardArgs<'_>) -> Response {
    let Some(incarnation) = ctx.bound_incarnation(args.vault_binding) else {
        return Response::CardSaveStale;
    };
    let fields_valid = is_https_website_url(args.url)
        && is_clean_line(args.holder, MAX_CARDHOLDER_CHARS)
        && is_clean_line(args.expiry, MAX_EXPIRY_CHARS);
    let Some(digits) = plausible_digits(args.number).filter(|_| fields_valid) else {
        return error("invalid request");
    };
    let holder = args.holder.trim();
    let expiry = args.expiry.trim();
    let title = format!(
        "{} \u{2022}\u{2022}\u{2022}\u{2022} {}",
        card_brand(&digits).map_or("Card", |brand| brand.name()),
        card_last4(&digits)
    );
    let result = ctx
        .deps
        .session
        .mutate_if_incarnation(incarnation, |db, now| {
            if is_saved(db, &digits) {
                return Ok((Response::CardAlreadySaved, false));
            }
            let root = db.root_id();
            // The root is never the bin or a history group; the check keeps that true.
            is_valid_user_target(db, root)?;
            let mut entry = Entry::new(now);
            entry.set_field("Title", &title, false);
            entry.set_field(ENTRY_TYPE_FIELD, "Card", false);
            entry.set_field(CARD_NUMBER, &digits, true);
            if !holder.is_empty() {
                entry.set_field(CARD_HOLDER, holder, false);
                entry.set_field("UserName", holder, false);
            }
            if !expiry.is_empty() {
                entry.set_field(CARD_EXPIRY, expiry, false);
            }
            db.add_entry(root, entry, now)?;
            Ok((Response::CardSaved, true))
        });
    match result {
        Ok(Some(response)) => response,
        Ok(None) => Response::CardSaveStale,
        Err(e) => session_error_response(&e),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use std::collections::BTreeSet;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, SystemTime};

    use mypass_core::entry_ext::GENERATOR_HISTORY_GROUP_UUID;
    use mypass_kdbx::{Entry, PlainFileIo, Timestamp};
    use mypass_session::fields::{CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER};
    use mypass_session::scheduler::{Job, ManualScheduler, Scheduler, TaskHandle};
    use mypass_session::session::{LockReason, SessionDeps, VaultSession};
    use mypass_session::settings::SettingsStore;
    use secrecy::SecretString;
    use uuid::Uuid;

    use mypass_session::session::SaveState;
    use mypass_session::testing::fast_database;

    use crate::protocol::{ExtensionCard, ExtensionCardSummary, Request, Response, WireCardNumber};
    use crate::testing::{
        error_message, fx, fx_with_db, resets_timer, sample_database, sample_fx, send, Fx,
        RecordingPasskeys,
    };
    use crate::views::{error, wire_id};

    use super::fill_card_for_incarnation;

    const CHECKOUT: &str = "https://shop.example/checkout";
    const THANKS: &str = "https://shop.example/thanks";

    struct SwitchOnWallClock {
        clock: Arc<ManualScheduler>,
        switch: Mutex<Option<Job>>,
    }

    impl Scheduler for SwitchOnWallClock {
        fn schedule(&self, after: Duration, job: Job) -> TaskHandle {
            self.clock.schedule(after, job)
        }

        fn wall_now(&self) -> SystemTime {
            let switch = self.switch.lock().unwrap().take();
            if let Some(switch) = switch {
                switch();
            }
            self.clock.wall_now()
        }

        fn monotonic_now(&self) -> Duration {
            self.clock.monotonic_now()
        }
    }

    fn card_entry(number: &str, expiry: &str) -> Entry {
        let mut entry = Entry::new(Timestamp::now());
        entry.set_field("Title", "Example Card", false);
        entry.set_field("MyPass.EntryType", "Card", false);
        entry.set_field(CARD_NUMBER, number, true);
        entry.set_field(CARD_HOLDER, " Alice Example ", false);
        entry.set_field(CARD_EXPIRY, expiry, false);
        entry.set_field(CARD_CVV, "123", true);
        entry
    }

    fn with_card(expiry: &str) -> (Fx, Uuid, Uuid) {
        let (mut db, ids) = sample_database();
        let card = card_entry("4242 4242 4242 4242", expiry);
        let id = card.uuid;
        db.add_entry(db.root_id(), card, Timestamp::now()).unwrap();
        (
            fx_with_db(Arc::new(RecordingPasskeys::default()), db),
            id,
            ids.d,
        )
    }

    fn list(f: &Fx, url: &str) -> Response {
        send(f, |token, pairing| Request::ListCards {
            token,
            url: url.to_owned(),
            pairing,
        })
    }

    fn fill(f: &Fx, id: &str, url: &str) -> Response {
        send(f, |token, pairing| Request::FillCard {
            token,
            id: id.to_owned(),
            url: url.to_owned(),
            pairing,
        })
    }

    fn rows(response: &Response) -> &[ExtensionCardSummary] {
        let Response::CardList { cards } = response else {
            panic!("expected CardList, got {response:?}");
        };
        cards
    }

    fn listed_id(f: &Fx, id: Uuid) -> String {
        rows(&list(f, CHECKOUT))
            .iter()
            .find(|row| row.id.ends_with(&format!(":{}", wire_id(id))))
            .unwrap()
            .id
            .clone()
    }

    fn filled(response: &Response) -> &ExtensionCard {
        let Response::Card { card } = response else {
            panic!("expected Card, got {response:?}");
        };
        card
    }

    #[test]
    fn list_cards_returns_brand_last4_and_holder_only() {
        let (f, id, d) = with_card("08/29");
        let response = list(&f, CHECKOUT);
        let wire = serde_json::to_value(&response).unwrap();
        assert_eq!(wire["type"], "cardList");
        let cards = wire["cards"].as_array().unwrap();
        assert_eq!(cards.len(), 2);
        assert!(cards[0]["id"].as_str().unwrap().ends_with(&wire_id(d)));
        assert_eq!(cards[0]["holder"], "");
        let row = &cards[1];
        assert_eq!(row["id"], listed_id(&f, id));
        assert!(row["id"].as_str().unwrap().starts_with("card-v1:"));
        assert_eq!(
            row.as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect::<BTreeSet<_>>(),
            BTreeSet::from(["id", "brand", "last4", "holder"])
        );
        assert_eq!(row["brand"], "Visa");
        assert_eq!(row["last4"], "4242");
        assert_eq!(row["holder"], "Alice Example");
        let json = wire.to_string();
        for secret in ["4242424242424242", "4111111111111111", r#""123""#] {
            assert!(!json.contains(secret));
        }
    }

    #[test]
    fn list_cards_skips_bin_history_and_cards_without_a_number() {
        let (mut db, ids) = sample_database();
        let now = Timestamp::now();
        let binned = card_entry("4242 4242 4242 4242", "08/29");
        let binned_id = binned.uuid;
        db.add_entry(db.root_id(), binned, now).unwrap();
        db.delete_entry(binned_id, now).unwrap();
        db.add_entry(
            GENERATOR_HISTORY_GROUP_UUID,
            card_entry("4242 4242 4242 4242", "08/29"),
            now,
        )
        .unwrap();
        db.add_entry(db.root_id(), card_entry("n/a", "08/29"), now)
            .unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);
        let response = list(&f, CHECKOUT);
        let cards = rows(&response);
        assert_eq!(cards.len(), 1);
        assert!(cards[0].id.ends_with(&wire_id(ids.d)));
    }

    #[test]
    fn list_cards_and_fill_card_need_an_https_url() {
        let (f, ids) = sample_fx();
        let id = listed_id(&f, ids.d);
        let http = "http://shop.example/";
        for response in [list(&f, http), fill(&f, &id, http)] {
            assert_eq!(
                error_message(&response),
                "card autofill requires an HTTPS URL"
            );
        }
    }

    #[test]
    fn fill_card_returns_number_holder_expiry_parts_and_cvv_only_when_present() {
        let (f, id, d) = with_card("08/29");
        let id = listed_id(&f, id);
        let response = fill(&f, &id, CHECKOUT);
        let card = filled(&response);
        assert_eq!(card.id, id);
        assert_eq!(card.number, "4242424242424242");
        assert_eq!(card.holder, "Alice Example");
        assert_eq!(card.expiry, "08/29");
        assert_eq!(card.expiry_month, Some(8));
        assert_eq!(card.expiry_year, Some(2029));
        assert_eq!(card.cvv, "123");

        let response = fill(&f, &listed_id(&f, d), CHECKOUT);
        assert_eq!(filled(&response).cvv, "");
        let wire = serde_json::to_value(response).unwrap();
        for key in ["cvv", "expiryMonth", "expiryYear"] {
            assert!(wire["card"].get(key).is_none());
        }
    }

    #[test]
    fn fill_card_omits_expiry_parts_for_free_text() {
        let (f, id, _) = with_card("Aug 2029");
        let response = fill(&f, &listed_id(&f, id), CHECKOUT);
        let card = filled(&response);
        assert_eq!(card.expiry, "Aug 2029");
        assert_eq!(card.expiry_month, None);
        assert_eq!(card.expiry_year, None);
    }

    #[test]
    fn fill_card_rejects_ids_from_another_bridge_or_vault() {
        let (db, ids) = sample_database();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db.clone());
        let id = listed_id(&f, ids.d);
        let other_bridge = fx_with_db(Arc::new(RecordingPasskeys::default()), db.clone());
        assert_ne!(listed_id(&other_bridge, ids.d), id);
        assert_eq!(
            error_message(&fill(&other_bridge, &id, CHECKOUT)),
            "card not found"
        );

        let (binding, _) = id.rsplit_once(':').unwrap();
        for invalid in [wire_id(ids.d), format!("{binding}:{}", wire_id(ids.a))] {
            assert_eq!(
                error_message(&fill(&f, &invalid, CHECKOUT)),
                "card not found"
            );
        }

        // A copy of the old vault carries the same entry UUIDs, but has a new incarnation.
        f.session
            .create_vault_with(
                &f._dir.path().join("replacement.kdbx"),
                secrecy::SecretString::from("pw".to_owned()),
                db,
            )
            .unwrap();
        assert_eq!(error_message(&fill(&f, &id, CHECKOUT)), "card not found");
    }

    #[test]
    fn fill_card_records_access_but_no_sign_in() {
        let (f, ids) = sample_fx();
        let before = f
            .session
            .with_db(|db| db.find_entry(ids.d).unwrap().usage_count)
            .unwrap();
        let response = fill(&f, &listed_id(&f, ids.d), CHECKOUT);
        assert!(matches!(response, Response::Card { .. }));
        f.session
            .with_db(|db| {
                let entry = db.find_entry(ids.d).unwrap();
                assert_eq!(entry.usage_count, before + 1);
                assert!(!entry
                    .fields
                    .iter()
                    .any(|field| field.key.starts_with("MyPass.SignIn.")));
            })
            .unwrap();
    }

    #[test]
    fn fill_card_records_access_only_in_the_vault_it_read() {
        let (db, ids) = sample_database();
        let dir = tempfile::tempdir().unwrap();
        let scheduler = Arc::new(SwitchOnWallClock {
            clock: ManualScheduler::new(SystemTime::UNIX_EPOCH),
            switch: Mutex::new(None),
        });
        let settings = SettingsStore::in_memory();
        let session = VaultSession::new(SessionDeps {
            settings: settings.clone(),
            scheduler: scheduler.clone(),
            backups_root: dir.path().join("backups"),
            file_io: Arc::new(PlainFileIo),
        });
        let password = SecretString::from("pw".to_owned());
        session
            .create_vault_with(&dir.path().join("first.kdbx"), password.clone(), db.clone())
            .unwrap();
        let incarnation = session.unlocked_incarnation().unwrap();
        let before = db.find_entry(ids.d).unwrap().usage_count;
        let replacement_path = dir.path().join("replacement.kdbx");
        let switching_session = session.clone();
        // The old two-step fill first asked for wall time when touching the already-read card.
        *scheduler.switch.lock().unwrap() = Some(Box::new(move || {
            switching_session
                .create_vault_with(&replacement_path, password, db)
                .unwrap();
        }));

        let response =
            fill_card_for_incarnation(&session, &settings, "card-id", incarnation, ids.d);

        assert_ne!(session.unlocked_incarnation().unwrap(), incarnation);
        let after = session
            .with_db(|db| db.find_entry(ids.d).unwrap().usage_count)
            .unwrap();
        assert_eq!((after, response), (before, error("card not found")));
    }

    #[test]
    fn card_requests_answer_locked_when_locked() {
        let (f, ids) = sample_fx();
        let id = listed_id(&f, ids.d);
        f.session.lock(LockReason::Manual);
        assert_eq!(list(&f, CHECKOUT), Response::Locked);
        assert_eq!(fill(&f, &id, CHECKOUT), Response::Locked);
    }

    #[test]
    fn extension_card_debug_hides_every_value() {
        let (f, id, _) = with_card("08/29");
        let id = listed_id(&f, id);
        let response = fill(&f, &id, CHECKOUT);
        let card = filled(&response);
        let debug = format!("{card:?}");
        assert!(!debug.bytes().any(|byte| byte.is_ascii_digit()));
        assert!(!debug.contains("Alice"));
        for summary in rows(&list(&f, CHECKOUT)) {
            assert!(!format!("{summary:?}").contains("Alice"));
        }
    }
    fn exists(f: &Fx, number: &str, checkout_url: &str, url: &str) -> Response {
        send(f, |token, pairing| Request::CardExists {
            token,
            number: WireCardNumber::new(number.to_owned()),
            checkout_url: checkout_url.to_owned(),
            url: url.to_owned(),
            pairing,
        })
    }

    fn save_with(
        f: &Fx,
        number: &str,
        holder: &str,
        expiry: &str,
        url: &str,
        binding: &str,
    ) -> Response {
        send(f, |token, pairing| Request::SaveCard {
            token,
            number: WireCardNumber::new(number.to_owned()),
            holder: holder.to_owned(),
            expiry: expiry.to_owned(),
            url: url.to_owned(),
            vault_binding: binding.to_owned(),
            pairing,
        })
    }

    fn save(f: &Fx, number: &str, binding: &str) -> Response {
        save_with(f, number, "Alice Example", "08/29", THANKS, binding)
    }

    fn binding(f: &Fx, number: &str) -> String {
        match exists(f, number, CHECKOUT, THANKS) {
            Response::CardStatus {
                vault_binding: Some(binding),
                ..
            } => binding,
            other => panic!("expected a binding, got {other:?}"),
        }
    }

    fn status(
        same_site: bool,
        exists: bool,
        site: Option<&str>,
        brand: Option<&str>,
        vault_binding: Option<String>,
    ) -> Response {
        Response::CardStatus {
            same_site,
            exists,
            site: site.map(str::to_owned),
            brand: brand.map(str::to_owned),
            vault_binding,
        }
    }

    fn entry_count(f: &Fx) -> usize {
        f.session
            .with_db(|db| db.entries_excluding(&[]).len())
            .unwrap()
    }

    fn root_entry(f: &Fx, title: &str) -> Entry {
        f.session
            .with_db(|db| {
                db.find_group(db.root_id())
                    .unwrap()
                    .entries
                    .iter()
                    .find(|entry| entry.field("Title") == Some(title))
                    .cloned()
            })
            .unwrap()
            .unwrap_or_else(|| panic!("no root entry titled {title}"))
    }

    #[test]
    fn card_exists_compares_normalized_digits_against_live_cards() {
        let mut db = fast_database("Cards");
        let now = Timestamp::now();
        let root = db.root_id();
        db.add_entry(root, card_entry("4111 1111-1111 1111", "08/29"), now)
            .unwrap();
        let binned = card_entry("5555 5555 5555 4444", "08/29");
        let binned_id = binned.uuid;
        db.add_entry(root, binned, now).unwrap();
        db.delete_entry(binned_id, now).unwrap();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db);

        assert_eq!(
            exists(&f, "4111111111111111", CHECKOUT, THANKS),
            status(true, true, Some("shop.example"), Some("Visa"), None)
        );

        let Response::CardStatus {
            same_site,
            exists: found,
            site,
            brand,
            vault_binding: Some(binding),
        } = exists(&f, "4242424242424242", CHECKOUT, THANKS)
        else {
            panic!("expected a binding for an unsaved card");
        };
        assert_eq!(
            (same_site, found, site.as_deref(), brand.as_deref()),
            (true, false, Some("shop.example"), Some("Visa"))
        );
        assert!(f.svc.ctx_for_test().bound_incarnation(&binding).is_some());

        let Response::CardStatus { exists: found, .. } =
            exists(&f, "5555555555554444", CHECKOUT, THANKS)
        else {
            panic!("expected CardStatus");
        };
        assert!(!found, "a card only in the recycle bin is not saved");
    }

    #[test]
    fn card_exists_decides_the_site_with_the_public_suffix_list() {
        let f = fx();
        let number = "4242424242424242";
        let Response::CardStatus {
            same_site, site, ..
        } = exists(&f, number, "https://pay.shop.example/c", THANKS)
        else {
            panic!("expected CardStatus");
        };
        assert!(same_site);
        assert_eq!(site.as_deref(), Some("shop.example"));

        let different = status(false, false, None, None, None);
        for (checkout, landing) in [
            ("https://bank.example/3ds", THANKS),
            ("https://a.github.io/", "https://b.github.io/"),
            ("https://shop.co.uk/", "https://other.co.uk/"),
        ] {
            assert_eq!(
                exists(&f, number, checkout, landing),
                different,
                "{checkout} -> {landing}"
            );
        }
    }

    #[test]
    fn card_exists_refuses_implausible_numbers_and_http_pages() {
        let f = fx();
        assert_eq!(
            error_message(&exists(&f, "4242424242424241", CHECKOUT, THANKS)),
            "invalid card number"
        );
        for (checkout, landing) in [
            ("http://shop.example/", THANKS),
            (CHECKOUT, "http://shop.example/"),
        ] {
            assert_eq!(
                error_message(&exists(&f, "4242424242424242", checkout, landing)),
                "card lookup needs https pages"
            );
        }
    }

    #[test]
    fn card_exists_does_not_reset_the_idle_timer_and_save_does() {
        let f = fx();
        assert!(!resets_timer(&f, || {
            exists(&f, "4242424242424242", CHECKOUT, THANKS);
        }));
        let f = fx();
        let b = binding(&f, "4242424242424242");
        assert!(resets_timer(&f, || {
            assert_eq!(save(&f, "4242424242424242", &b), Response::CardSaved);
        }));
    }

    #[test]
    fn save_card_creates_a_root_card_without_cvv() {
        let f = fx();
        let b = binding(&f, "4242424242424242");
        assert_eq!(f.session.status().save.state, SaveState::Idle);
        assert_eq!(save(&f, "4242424242424242", &b), Response::CardSaved);
        let entry = root_entry(&f, "Visa \u{2022}\u{2022}\u{2022}\u{2022} 4242");
        assert_eq!(entry.field("MyPass.EntryType"), Some("Card"));
        assert_eq!(entry.field(CARD_NUMBER), Some("4242424242424242"));
        assert!(
            entry
                .fields
                .iter()
                .find(|field| field.key == CARD_NUMBER)
                .unwrap()
                .protected
        );
        assert_eq!(entry.field(CARD_HOLDER), Some("Alice Example"));
        assert_eq!(entry.field("UserName"), Some("Alice Example"));
        assert_eq!(entry.field(CARD_EXPIRY), Some("08/29"));
        assert!(entry.field(CARD_CVV).is_none());
        assert!(entry.field("URL").is_none());
        assert_eq!(f.session.status().save.state, SaveState::Pending);
    }

    #[test]
    fn save_card_title_falls_back_to_card_for_unknown_brands() {
        let f = fx();
        let b = binding(&f, "000000000000");
        assert_eq!(
            save_with(&f, "000000000000", "", "", THANKS, &b),
            Response::CardSaved
        );
        let entry = root_entry(&f, "Card \u{2022}\u{2022}\u{2022}\u{2022} 0000");
        assert!(entry.field(CARD_HOLDER).is_none());
        assert!(entry.field("UserName").is_none());
        assert!(entry.field(CARD_EXPIRY).is_none());
    }

    #[test]
    fn save_card_answers_already_saved_without_writing() {
        let f = fx();
        let b = binding(&f, "4242424242424242");
        assert_eq!(save(&f, "4242424242424242", &b), Response::CardSaved);
        assert_eq!(save(&f, "000000000000", &b), Response::CardSaved);
        let count = entry_count(&f);
        f.session.flush().unwrap();
        assert_eq!(f.session.status().save.state, SaveState::Idle);
        assert_eq!(save(&f, "4242424242424242", &b), Response::CardAlreadySaved);
        assert_eq!(save(&f, "0000 0000 0000", &b), Response::CardAlreadySaved);
        assert_eq!(entry_count(&f), count);
        assert_eq!(f.session.status().save.state, SaveState::Idle);
    }

    #[test]
    fn save_card_refuses_a_binding_from_another_bridge_or_vault() {
        let (db, _) = sample_database();
        let f = fx_with_db(Arc::new(RecordingPasskeys::default()), db.clone());
        let other = fx();
        let foreign = binding(&other, "4242424242424242");
        let before = binding(&f, "4242424242424242");
        let count = entry_count(&f);
        for stale in [foreign.as_str(), "invalid", ""] {
            assert_eq!(save(&f, "4242424242424242", stale), Response::CardSaveStale);
        }
        assert_eq!(entry_count(&f), count);
        assert_eq!(f.session.status().save.state, SaveState::Idle);

        f.session
            .create_vault_with(
                &f._dir.path().join("replacement.kdbx"),
                SecretString::from("pw".to_owned()),
                db,
            )
            .unwrap();
        let count = entry_count(&f);
        let state = f.session.status().save.state;
        assert_eq!(
            save(&f, "4242424242424242", &before),
            Response::CardSaveStale
        );
        assert_eq!(entry_count(&f), count);
        assert_eq!(f.session.status().save.state, state);
    }

    #[test]
    fn save_card_answers_locked_while_locked() {
        let f = fx();
        let b = binding(&f, "4242424242424242");
        f.session.lock(LockReason::Manual);
        assert_eq!(save(&f, "4242424242424242", &b), Response::Locked);
        assert_eq!(
            exists(&f, "4242424242424242", CHECKOUT, THANKS),
            Response::Locked
        );
    }

    #[test]
    fn save_card_rejects_overlong_or_multiline_fields() {
        let f = fx();
        let number = "4242424242424242";
        let b = binding(&f, number);
        let count = entry_count(&f);
        let long_holder = "a".repeat(257);
        let long_expiry = "1".repeat(33);
        for response in [
            save_with(&f, number, &long_holder, "08/29", THANKS, &b),
            save_with(&f, number, "Alice", &long_expiry, THANKS, &b),
            save_with(&f, number, "Alice\nExample", "08/29", THANKS, &b),
            save_with(&f, number, "Alice", "08/29", "http://shop.example/", &b),
            save_with(&f, "4242424242424241", "Alice", "08/29", THANKS, &b),
        ] {
            assert_eq!(error_message(&response), "invalid request");
        }
        assert_eq!(entry_count(&f), count);
        // The caps themselves are accepted.
        assert_eq!(
            save_with(&f, number, &"a".repeat(256), &"1".repeat(32), THANKS, &b),
            Response::CardSaved
        );
    }

    #[test]
    fn card_number_requests_debug_only_their_tag() {
        let request = Request::CardExists {
            token: "tok".into(),
            number: WireCardNumber::new("4242424242424242".into()),
            checkout_url: CHECKOUT.into(),
            url: THANKS.into(),
            pairing: None,
        };
        assert_eq!(format!("{request:?}"), "Request::CardExists { .. }");
        let request = Request::SaveCard {
            token: "tok".into(),
            number: WireCardNumber::new("4242424242424242".into()),
            holder: "Alice".into(),
            expiry: "08/29".into(),
            url: THANKS.into(),
            vault_binding: "b".into(),
            pairing: None,
        };
        assert_eq!(format!("{request:?}"), "Request::SaveCard { .. }");
        assert_eq!(
            format!("{:?}", WireCardNumber::new("4242".into())),
            "WireCardNumber(<redacted>)"
        );
    }
}
