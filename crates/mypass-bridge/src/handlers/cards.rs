//! Payment card summaries and explicit checkout fills.

use mypass_core::card::{card_brand, card_digits, card_last4, parse_card_expiry};
use mypass_core::entry_ext::{EntryExt, EntryType};
use mypass_kdbx::{Database, Entry};
use mypass_session::fields::{CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER};
use mypass_session::session::{CredentialUse, SessionError, VaultSession};
use mypass_session::settings::SettingsStore;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::protocol::{ExtensionCard, ExtensionCardSummary, Response};
use crate::service::Ctx;
use crate::views::{error, parse_wire_id, session_error_response, wire_id};

use super::browse;
use super::fill::{is_https_website_url, take};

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

    use crate::protocol::{ExtensionCard, ExtensionCardSummary, Request, Response};
    use crate::testing::{
        error_message, fx_with_db, sample_database, sample_fx, send, Fx, RecordingPasskeys,
    };
    use crate::views::{error, wire_id};

    use super::fill_card_for_incarnation;

    const CHECKOUT: &str = "https://shop.example/checkout";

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
}
