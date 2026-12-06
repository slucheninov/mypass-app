#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)] // test-only

use super::pending::tests::{pc, pc_for, pg, pg_for};
use super::pending::PENDING_TTL;
use super::*;
use crate::testing::*;
use mypass_session::session::{LockReason, SessionError};
use mypass_session::testing::fast_database;
use secrecy::SecretString;
use std::time::Duration;

fn ctx<'a>(f: &'a Fx, settings: &'a SettingsStore, unlocked: bool) -> PasskeyContext<'a> {
    PasskeyContext {
        session: &f.session,
        settings,
        unlocked_incarnation: unlocked.then(|| f.session.unlocked_incarnation().unwrap()),
    }
}

fn set_toggle(settings: &SettingsStore, on: bool) {
    settings
        .update(SettingsPatch {
            passkey_proxy_enabled: Some(on),
            ..SettingsPatch::default()
        })
        .unwrap();
}

fn set_enabled_request(f: &Fx, enabled: bool) -> Request {
    Request::SetPasskeyProxyEnabled {
        token: "tok".into(),
        enabled,
        pairing: Some(f.secret.clone()),
    }
}

/// Fills both tables through the service API.
fn fill(svc: &PasskeyService, ids: &[i64]) {
    for &id in ids {
        assert!(svc.put_create(svc.epoch(), id, pc()));
        assert!(svc.put_get(svc.epoch(), id, pg()));
    }
}

/// While locked the status carries only what the extension needs to keep the WebAuthn proxy as
/// it is (the opt-in flag); the social sign-in preference is withheld until unlocked, and the
/// JSON then has no `rememberSocialSignIn` key at all (the extension keeps its cached mirror).
#[test]
fn status_reports_the_social_sign_in_setting_only_while_unlocked() {
    let (f, svc) = passkey_fx();
    let status = named("getPasskeyProxyStatus", Some(&f.secret));
    for on in [false, true] {
        f.settings
            .update(SettingsPatch {
                remember_social_sign_in: Some(on),
                ..SettingsPatch::default()
            })
            .unwrap();
        for unlocked in [true, false] {
            let Response::PasskeyProxyStatus {
                remember_social_sign_in,
                ..
            } = svc.handle(&ctx(&f, &f.settings, unlocked), &status)
            else {
                panic!("expected a status");
            };
            let expected = unlocked.then_some(on);
            assert_eq!(remember_social_sign_in, expected, "unlocked {unlocked}");
        }
    }
    let locked = svc.handle(&ctx(&f, &f.settings, false), &status);
    let json = serde_json::to_value(&locked).unwrap();
    let mut keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["attachAllowed", "enabled", "paired", "type", "unlocked"]
    );
}

#[test]
fn status_mirrors_autofill_offer_only_to_paired_unlocked_clients() {
    let (f, _) = passkey_fx();
    let status = || {
        f.svc
            .handle(named("getPasskeyProxyStatus", Some(&f.secret)))
    };
    for enabled in [true, false] {
        let patch = serde_json::from_value(serde_json::json!({
            "offerAutofillSignIn": enabled
        }))
        .unwrap();
        f.settings.update(patch).unwrap();
        let json = serde_json::to_value(status()).unwrap();
        assert_eq!(json["offerAutofillSignIn"], enabled);
    }
    f.session.lock(LockReason::Manual);
    let json = serde_json::to_value(status()).unwrap();
    assert_eq!(json["type"], "passkeyProxyStatus");
    assert_eq!(json["unlocked"], false);
    assert!(json.get("offerAutofillSignIn").is_none());
    assert_eq!(
        f.svc.handle(named("getPasskeyProxyStatus", None)),
        Response::PairingRequired
    );
}

#[test]
fn status_omits_autofill_offer_without_a_vault() {
    let f = passkey_fx_without_vault();
    let status = f
        .svc
        .handle(named("getPasskeyProxyStatus", Some(&f.secret)));
    let json = serde_json::to_value(status).unwrap();
    assert_eq!(json["type"], "passkeyProxyStatus");
    assert_eq!(json["unlocked"], false);
    assert!(json.get("offerAutofillSignIn").is_none());
}

#[test]
fn status_reports_enabled_and_attach_allowed_from_lock_state_and_toggle() {
    let (f, svc) = passkey_fx();
    let status = named("getPasskeyProxyStatus", Some(&f.secret));
    for (unlocked, on, attach) in [
        (true, true, true),
        (true, false, false),
        (false, true, false),
        (false, false, false),
    ] {
        set_toggle(&f.settings, on);
        assert_eq!(
            svc.handle(&ctx(&f, &f.settings, unlocked), &status),
            Response::PasskeyProxyStatus {
                unlocked,
                paired: true,
                attach_allowed: attach,
                enabled: on,
                remember_social_sign_in: unlocked.then_some(true),
                offer_autofill_sign_in: unlocked.then_some(true),
            },
            "unlocked {unlocked}, enabled {on}"
        );
    }
    // The same through the gates: locked and enabled reports `enabled` so the extension resyncs.
    set_toggle(&f.settings, true);
    f.session.lock(LockReason::Manual);
    assert_eq!(
        f.svc
            .handle(named("getPasskeyProxyStatus", Some(&f.secret))),
        Response::PasskeyProxyStatus {
            unlocked: false,
            paired: true,
            attach_allowed: false,
            enabled: true,
            remember_social_sign_in: None,
            offer_autofill_sign_in: None,
        }
    );
}

#[test]
fn status_is_enabled_when_toggle_never_touched() {
    let (f, _svc) = passkey_fx();
    assert_eq!(
        f.svc
            .handle(named("getPasskeyProxyStatus", Some(&f.secret))),
        Response::PasskeyProxyStatus {
            unlocked: true,
            paired: true,
            attach_allowed: true,
            enabled: true,
            remember_social_sign_in: Some(true),
            offer_autofill_sign_in: Some(true),
        }
    );
}

#[test]
fn paired_toggle_is_rejected_after_lock_and_reunlock() {
    struct RelockBeforeToggle(Arc<PasskeyService>);

    impl PasskeyHandler for RelockBeforeToggle {
        fn handle(&self, ctx: &PasskeyContext<'_>, request: &Request) -> Response {
            ctx.session.lock(LockReason::Manual);
            ctx.session.unlock(SecretString::from("pw")).unwrap();
            self.0.handle(ctx, request)
        }
    }

    let f = fx_build(fast_database("Passkey Test"), |sched, ui| {
        Arc::new(RelockBeforeToggle(PasskeyService::new(sched, ui)))
    });
    let reply = f.svc.handle(set_enabled_request(&f, false));
    assert!(f.session.is_unlocked());
    assert!(f.settings.get().passkey_proxy_enabled);
    assert_eq!(reply, Response::Locked);
    assert!(f.ui.calls().is_empty());
}

#[test]
fn set_enabled_persists_and_returns_stored_value() {
    let (f, svc) = passkey_fx();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let store = SettingsStore::load(path.clone());
    assert_eq!(
        svc.handle(&ctx(&f, &store, true), &set_enabled_request(&f, false)),
        Response::PasskeyProxyEnabled { enabled: false }
    );
    assert!(
        !SettingsStore::load(path.clone())
            .get()
            .passkey_proxy_enabled
    );
    assert_eq!(
        svc.handle(&ctx(&f, &store, true), &set_enabled_request(&f, true)),
        Response::PasskeyProxyEnabled { enabled: true }
    );
    assert!(SettingsStore::load(path).get().passkey_proxy_enabled);
}

/// Unix only: on Windows a read under a regular file is `NotFound`, so the store does not degrade.
#[cfg(unix)]
#[test]
fn set_enabled_on_a_degraded_store_answers_the_in_memory_value() {
    let (f, svc) = passkey_fx();
    let dir = tempfile::tempdir().unwrap();

    // A store that cannot write (its file sits under a regular file, so the read at load fails
    // and the store runs degraded): the new value is still in force in memory for this run, and
    // the answer reports exactly that stored value.
    let blocker = dir.path().join("not-a-dir");
    std::fs::write(&blocker, b"x").unwrap();
    let broken = SettingsStore::load(blocker.join("settings.json"));
    assert!(broken.is_degraded());
    assert_eq!(
        svc.handle(&ctx(&f, &broken, true), &set_enabled_request(&f, false)),
        Response::PasskeyProxyEnabled { enabled: false }
    );
    assert!(!broken.get().passkey_proxy_enabled);
}

#[test]
fn set_enabled_notifies_ui_once_per_change() {
    let (f, _svc) = passkey_fx();
    for on in [true, false, false, true, true] {
        assert_eq!(
            f.svc.handle(set_enabled_request(&f, on)),
            Response::PasskeyProxyEnabled { enabled: on }
        );
    }
    let toggles: Vec<String> =
        f.ui.details()
            .into_iter()
            .filter(|d| d.starts_with("passkey_proxy_changed"))
            .collect();
    assert_eq!(
        toggles,
        ["passkey_proxy_changed false", "passkey_proxy_changed true"]
    );
    assert!(f.settings.get().passkey_proxy_enabled);
}

#[test]
fn turning_the_toggle_off_drops_pending_ceremonies() {
    let (f, svc) = passkey_fx();
    fill(&svc, &[1, 2]);
    f.svc.handle(set_enabled_request(&f, true));
    assert_eq!(svc.pending_len(), (2, 2));
    f.svc.handle(set_enabled_request(&f, false));
    assert_eq!(svc.pending_len(), (0, 0));
}

#[test]
fn cancel_clears_both_tables_and_is_idempotent() {
    let (f, svc) = passkey_fx();
    // `named("passkeyCancel")` carries the negative id -9: ids are the extension's, any i64.
    fill(&svc, &[-9, 4]);
    for _ in 0..2 {
        assert_eq!(
            f.svc.handle(named("passkeyCancel", Some(&f.secret))),
            Response::PasskeyCancelled { request_id: -9 }
        );
        assert_eq!(svc.pending_len(), (1, 1));
    }
    assert!(svc.take_create(-9).is_none());
    assert!(svc.take_get(-9).is_none());
    assert!(svc.take_create(4).is_some());
    assert!(svc.take_get(4).is_some());
    // Cancelling an id that was never pending still answers `PasskeyCancelled`.
    let r = f.svc.handle(Request::PasskeyCancel {
        token: "tok".into(),
        request_id: 12345,
        pairing: Some(f.secret.clone()),
    });
    assert_eq!(r, Response::PasskeyCancelled { request_id: 12345 });
}

#[test]
fn pending_ttl_expiry_and_cap_evict_oldest() {
    let (f, svc) = passkey_fx();
    // Keep the vault unlocked past the TTL: the fixture's one minute auto-lock would clear the
    // table on its own.
    f.settings
        .update(SettingsPatch {
            auto_lock_idle_timeout: Some(mypass_session::settings::IdleTimeout::Never),
            ..SettingsPatch::default()
        })
        .unwrap();
    fill(&svc, &[1]);
    f.sched.advance(PENDING_TTL - Duration::from_secs(1));
    assert!(f.session.is_unlocked());
    assert!(svc.take_create(1).is_some());
    f.sched.advance(Duration::from_secs(1));
    // The deadline is the injected monotonic clock, not the wall clock.
    assert!(svc.take_get(1).is_none());
    for id in 0..20 {
        assert!(svc.put_create(svc.epoch(), id, pc()));
    }
    assert_eq!(svc.pending_len(), (pending::MAX_PENDING_PER_KIND, 0));
    assert!(svc.take_create(3).is_none());
    assert!(svc.take_create(4).is_some());
}

#[test]
fn take_is_single_use() {
    let (_f, svc) = passkey_fx();
    fill(&svc, &[7]);
    assert_eq!(svc.take_create(7), Some(pc()));
    assert_eq!(svc.take_create(7), None);
    assert_eq!(svc.take_get(7), Some(pg()));
    assert_eq!(svc.take_get(7), None);
}

#[test]
fn lock_drops_pending_creates_and_gets() {
    let (f, svc) = passkey_fx();
    fill(&svc, &[1, 2, 3]);
    assert_eq!(svc.pending_len(), (3, 3));
    f.session.lock(LockReason::Manual);
    assert_eq!(svc.pending_len(), (0, 0));
}

#[test]
fn lock_between_vault_read_and_put_drops_the_put() {
    let (f, svc) = passkey_fx();
    let epoch = svc.epoch();
    // A phase-one handler read the vault here; the lock lands before its put.
    f.session.with_db(|_| ()).unwrap();
    f.session.lock(LockReason::Manual);
    assert!(!svc.put_create(epoch, 1, pc()));
    assert!(!svc.put_get(epoch, 1, pg()));
    assert_eq!(svc.pending_len(), (0, 0));
}

#[test]
fn vault_switch_drops_pending() {
    let (f, svc) = passkey_fx();
    fill(&svc, &[1]);
    let stale = svc.epoch();
    // A direct switch to another vault while unlocked: one `StateChanged(Unlocked)`, new path.
    let dir = tempfile::tempdir().unwrap();
    f.session
        .create_vault_with(
            &dir.path().join("other.kdbx"),
            SecretString::from("pw".to_owned()),
            fast_database("Other"),
        )
        .unwrap();
    assert!(f.session.is_unlocked());
    assert_eq!(svc.pending_len(), (0, 0));
    // A confirm after the switch finds nothing ("request expired"); a put started before is
    // refused.
    assert!(svc.take_create(1).is_none());
    assert!(svc.take_get(1).is_none());
    assert!(!svc.put_create(stale, 2, pc()));
}

#[test]
fn status_polling_never_resets_idle_timer_or_unlocks() {
    let (f, _svc) = passkey_fx();
    let poll = || {
        let r = f
            .svc
            .handle(named("getPasskeyProxyStatus", Some(&f.secret)));
        assert!(matches!(r, Response::PasskeyProxyStatus { .. }));
        assert!(r.was_served());
    };
    // Served polls while unlocked: the one minute idle timer still runs out.
    assert!(!resets_timer(&f, poll));
    assert!(!f.session.is_unlocked());
    // Polling a locked vault answers and leaves it locked.
    for _ in 0..3 {
        assert_eq!(
            f.svc
                .handle(named("getPasskeyProxyStatus", Some(&f.secret))),
            Response::PasskeyProxyStatus {
                unlocked: false,
                paired: true,
                attach_allowed: false,
                enabled: true,
                remember_social_sign_in: None,
                offer_autofill_sign_in: None,
            }
        );
        f.sched.advance(Duration::from_secs(30));
    }
    assert!(!f.session.is_unlocked());
}

#[test]
fn create_get_toggle_and_cancel_never_reset_idle_timer() {
    for name in [
        "passkeyCreate",
        "passkeyGet",
        "setPasskeyProxyEnabled",
        "passkeyCancel",
    ] {
        // Confirm and approve are gesture-gated: they reset the timer when served (Tasks 7 and 8
        // pin that), so they are not listed here.
        let (f, _svc) = passkey_fx();
        let request = named(name, Some(&f.secret));
        assert!(
            !resets_timer(&f, || {
                f.svc.handle(request);
            }),
            "{name}"
        );
    }
}

#[test]
fn status_answerable_while_locked_but_requires_pairing() {
    let (f, _svc) = passkey_fx();
    f.session.lock(LockReason::Manual);
    for wrong in [None, Some("not-a-secret")] {
        assert_eq!(
            f.svc.handle(named("getPasskeyProxyStatus", wrong)),
            Response::PairingRequired
        );
    }
    assert!(matches!(
        f.svc
            .handle(named("getPasskeyProxyStatus", Some(&f.secret))),
        Response::PasskeyProxyStatus {
            unlocked: false,
            ..
        }
    ));
    // Every other passkey request is refused while locked, paired or not.
    for name in [
        "setPasskeyProxyEnabled",
        "passkeyCreate",
        "passkeyCreateConfirm",
        "passkeyGet",
        "passkeyGetApprove",
        "passkeyCancel",
    ] {
        assert_eq!(
            f.svc.handle(named(name, Some(&f.secret))),
            Response::Locked,
            "{name}"
        );
    }
}

/// R4: inside the handler the toggle comes first, before any parsing and whatever the lock
/// state the gates saw. Called directly, past the gates.
#[test]
fn toggle_off_refuses_create_and_get_before_parsing() {
    let (f, svc) = passkey_fx();
    set_toggle(&f.settings, false);
    for unlocked in [true, false] {
        // `named` carries `{}` as the request details: parsing would fail differently.
        assert_eq!(
            svc.handle(
                &ctx(&f, &f.settings, unlocked),
                &named("passkeyCreate", Some(&f.secret))
            ),
            errors::create_error(7, "NotAllowedError", TURNED_OFF)
        );
        assert_eq!(
            svc.handle(
                &ctx(&f, &f.settings, unlocked),
                &named("passkeyGet", Some(&f.secret))
            ),
            errors::get_error(7, "NotAllowedError", TURNED_OFF)
        );
    }
}

/// R4: at the service level the lock gate still answers first.
#[test]
fn locked_app_answers_locked_to_passkey_create_even_when_toggle_off() {
    let (f, _svc) = passkey_fx();
    set_toggle(&f.settings, false);
    f.session.lock(LockReason::Manual);
    for name in ["passkeyCreate", "passkeyGet"] {
        assert_eq!(f.svc.handle(named(name, Some(&f.secret))), Response::Locked);
    }
}

#[test]
fn ceremony_arms_answer_a_not_allowed_error_for_bad_or_unknown_ceremonies() {
    let (f, _svc) = passkey_fx();
    // `named` carries `{}` as the request details and an id nothing is pending for.
    for (name, complete_kind) in [
        ("passkeyCreate", "create"),
        ("passkeyCreateConfirm", "create"),
        ("passkeyGet", "get"),
        ("passkeyGetApprove", "get"),
    ] {
        let r = f.svc.handle(named(name, Some(&f.secret)));
        assert!(!r.was_served(), "{name}");
        let ok = match (&r, complete_kind) {
            (Response::PasskeyCreateComplete { error, .. }, "create")
            | (Response::PasskeyGetComplete { error, .. }, "get") => {
                error.as_ref().unwrap().name == "NotAllowedError"
            }
            _ => false,
        };
        assert!(ok, "{name}: {r:?}");
    }
}

/// R7 / review I1: phase two is bound to the vault the ceremony was started on. After a direct
/// switch A -> B (never through Locked) and before the observer clears the table, a confirm can
/// still take A's ceremony; the check inside its `mutate` must refuse and leave B untouched.
#[test]
fn ceremony_taken_after_a_direct_vault_switch_cannot_mutate_the_new_vault() {
    let (f, _observed) = passkey_fx();
    // Not registered with the session: stands for the window before the observer's clear runs.
    let svc = PasskeyService::with_presence(
        f.sched.clone(),
        f.ui.clone(),
        std::sync::Arc::new(|_, _| Ok(true)),
    );
    let epoch = svc.epoch();
    let create = f.session.with_db(pc_for).unwrap();
    let get = f.session.with_db(pg_for).unwrap();
    assert!(svc.put_create(epoch, 1, create));
    assert!(svc.put_get(epoch, 1, get));

    let dir = tempfile::tempdir().unwrap();
    f.session
        .create_vault_with(
            &dir.path().join("b.kdbx"),
            SecretString::from("pw".to_owned()),
            fast_database("Vault B"),
        )
        .unwrap();
    assert!(f.session.is_unlocked());
    let b_before = f.session.with_db(Clone::clone).unwrap();

    let create = svc
        .take_create(1)
        .expect("the clear has not run for this table");
    let written = f.session.mutate(|db, now| {
        if !create.vault_matches(db) {
            return Err(SessionError::InvalidInput("request expired".into()));
        }
        let mut e = mypass_kdbx::Entry::new(now);
        e.set_field("Title", "Passkey from vault A", false);
        let root = db.root_id();
        db.add_entry(root, e, now)
            .map_err(|_| SessionError::InvalidInput("add".into()))?;
        Ok(())
    });
    assert_eq!(
        written,
        Err(SessionError::InvalidInput("request expired".into()))
    );
    let get = svc.take_get(1).unwrap();
    assert!(!f.session.with_db(|db| get.vault_matches(db)).unwrap());
    assert_eq!(f.session.with_db(Clone::clone).unwrap(), b_before);

    // Control: a ceremony started on B matches B.
    let on_b = f.session.with_db(pc_for).unwrap();
    assert!(f.session.with_db(|db| on_b.vault_matches(db)).unwrap());
}

/// Review M1: "off" set in the app (not through the extension) leaves the table alone, so
/// confirm and approve re-check the toggle and drop the ceremony.
#[test]
fn toggle_off_in_the_app_refuses_confirm_and_approve() {
    let (f, svc) = passkey_fx();
    // `named` uses request id 7 for both.
    fill(&svc, &[7]);
    set_toggle(&f.settings, false);
    assert_eq!(svc.pending_len(), (1, 1));
    assert_eq!(
        f.svc.handle(named("passkeyCreateConfirm", Some(&f.secret))),
        errors::create_error(7, "NotAllowedError", TURNED_OFF)
    );
    // Review M6: confirm consumes only the create; the get under the same id is approve's.
    assert_eq!(svc.pending_len(), (0, 1));
    assert_eq!(
        f.svc.handle(named("passkeyGetApprove", Some(&f.secret))),
        errors::get_error(7, "NotAllowedError", TURNED_OFF)
    );
    assert_eq!(svc.pending_len(), (0, 0));
}

#[test]
fn every_phase_two_checks_presence_before_the_session_and_cancel_consumes_consent() {
    use mypass_platform::testing::FakeDeviceUnlock;
    use mypass_platform::{DeviceUnlock, DeviceUnlockAvailability, PlatformError};
    let (f, _) = passkey_fx();
    let device = FakeDeviceUnlock::new(DeviceUnlockAvailability::Available { biometrics: true });
    let check = device.clone();
    let session = f.session.clone();
    let svc = PasskeyService::with_presence(
        f.sched.clone(),
        f.ui.clone(),
        Arc::new(move |_, rp| {
            assert_eq!(rp, "example.com");
            // This would deadlock if a phase-two session lock were held during authentication.
            assert!(session.is_unlocked());
            check
                .verify_presence(rp)
                .map(|()| true)
                .map_err(|_| PresenceError::Cancelled)
        }),
    );
    let before = f.session.with_db(Clone::clone).unwrap();
    svc.put_create(svc.epoch(), 55, f.session.with_db(pc_for).unwrap());
    device.fail_next_presence(PlatformError::Cancelled);
    let response = svc.handle(
        &ctx(&f, &f.settings, true),
        &Request::PasskeyCreateConfirm {
            token: "t".into(),
            request_id: 55,
            entry_id: None,
            replace: false,
            pairing: None,
        },
    );
    assert!(
        matches!(response, Response::PasskeyCreateComplete { error: Some(ref e), .. } if e.name == "NotAllowedError")
    );
    assert_eq!(f.session.with_db(Clone::clone).unwrap(), before);
    assert_eq!(device.presence_count(), 1);
    assert!(svc.take_create(55).is_none());
    svc.put_get(svc.epoch(), 56, f.session.with_db(pg_for).unwrap());
    device.fail_next_presence(PlatformError::Cancelled);
    let response = svc.handle(
        &ctx(&f, &f.settings, true),
        &Request::PasskeyGetApprove {
            token: "t".into(),
            request_id: 56,
            entry_id: "bad".into(),
            pairing: None,
        },
    );
    assert!(
        matches!(response, Response::PasskeyGetComplete { error: Some(ref e), .. } if e.name == "NotAllowedError")
    );
    assert_eq!(device.presence_count(), 2);
    assert!(svc.take_get(56).is_none());
}

#[test]
fn lock_during_presence_invalidates_a_taken_ceremony() {
    let (f, _) = passkey_fx();
    let session = f.session.clone();
    let svc = PasskeyService::with_presence(
        f.sched.clone(),
        f.ui.clone(),
        Arc::new(move |_, _| {
            session.lock(LockReason::Manual);
            Ok(true)
        }),
    );
    svc.put_create(svc.epoch(), 57, f.session.with_db(pc_for).unwrap());
    let response = svc.handle(
        &ctx(&f, &f.settings, true),
        &Request::PasskeyCreateConfirm {
            token: "t".into(),
            request_id: 57,
            entry_id: None,
            replace: false,
            pairing: None,
        },
    );
    assert!(!response.was_served());
    assert!(!f.session.is_unlocked());
}

#[test]
fn cancel_during_successful_presence_prevents_create() {
    let (f, _) = passkey_fx();
    let slot = Arc::new(Mutex::new(None::<std::sync::Weak<PasskeyService>>));
    let callback = slot.clone();
    let presence_session = f.session.clone();
    let presence_settings = f.settings.clone();
    let svc = PasskeyService::with_presence(
        f.sched.clone(),
        f.ui.clone(),
        Arc::new(move |_, _| {
            let service = callback
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .upgrade()
                .unwrap();
            let response = service.handle(
                &PasskeyContext {
                    session: &presence_session,
                    settings: &presence_settings,
                    unlocked_incarnation: Some(presence_session.unlocked_incarnation().unwrap()),
                },
                &Request::PasskeyCancel {
                    token: "t".into(),
                    request_id: 77,
                    pairing: None,
                },
            );
            assert!(matches!(
                response,
                Response::PasskeyCancelled { request_id: 77 }
            ));
            Ok(true)
        }),
    );
    *slot.lock().unwrap() = Some(Arc::downgrade(&svc));
    svc.put_create(svc.epoch(), 77, f.session.with_db(pc_for).unwrap());
    let before = f.session.with_db(Clone::clone).unwrap();
    let response = svc.handle(
        &ctx(&f, &f.settings, true),
        &Request::PasskeyCreateConfirm {
            token: "t".into(),
            request_id: 77,
            entry_id: None,
            replace: false,
            pairing: None,
        },
    );
    assert!(matches!(
        response,
        Response::PasskeyCreateComplete { error: Some(_), .. }
    ));
    assert_eq!(before, f.session.with_db(Clone::clone).unwrap());
}

#[test]
fn cancel_during_presence_prevents_replacement_and_get() {
    for creating in [true, false] {
        let (f, _) = passkey_fx();
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let enabled = cancel.clone();
        let slot = Arc::new(Mutex::new(None::<std::sync::Weak<PasskeyService>>));
        let callback = slot.clone();
        let presence_session = f.session.clone();
        let presence_settings = f.settings.clone();
        let svc = PasskeyService::with_presence(
            f.sched.clone(),
            f.ui.clone(),
            Arc::new(move |_, _| {
                if enabled.load(std::sync::atomic::Ordering::SeqCst) {
                    let service = callback
                        .lock()
                        .unwrap()
                        .as_ref()
                        .unwrap()
                        .upgrade()
                        .unwrap();
                    let response = service.handle(
                        &PasskeyContext {
                            session: &presence_session,
                            settings: &presence_settings,
                            unlocked_incarnation: Some(
                                presence_session.unlocked_incarnation().unwrap(),
                            ),
                        },
                        &Request::PasskeyCancel {
                            token: "t".into(),
                            request_id: 77,
                            pairing: None,
                        },
                    );
                    assert!(matches!(
                        response,
                        Response::PasskeyCancelled { request_id: 77 }
                    ));
                }
                Ok(true)
            }),
        );
        *slot.lock().unwrap() = Some(Arc::downgrade(&svc));
        svc.put_create(svc.epoch(), 76, f.session.with_db(pc_for).unwrap());
        let response = svc.handle(
            &ctx(&f, &f.settings, true),
            &Request::PasskeyCreateConfirm {
                token: "t".into(),
                request_id: 76,
                entry_id: None,
                replace: false,
                pairing: None,
            },
        );
        assert!(matches!(
            response,
            Response::PasskeyCreateComplete { error: None, .. }
        ));
        let id = f
            .session
            .with_db(|db| db.root.entries.last().unwrap().uuid)
            .unwrap();
        let before = f.session.with_db(Clone::clone).unwrap();
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        let response = if creating {
            let pending = f
                .session
                .with_db(|db| PendingCreate::new(db, pending::tests::create_request(), vec![id]))
                .unwrap();
            svc.put_create(svc.epoch(), 77, pending);
            svc.handle(
                &ctx(&f, &f.settings, true),
                &Request::PasskeyCreateConfirm {
                    token: "t".into(),
                    request_id: 77,
                    entry_id: Some(id.to_string()),
                    replace: true,
                    pairing: None,
                },
            )
        } else {
            let pending = f
                .session
                .with_db(|db| PendingGet::new(db, pending::tests::get_request(), vec![id]))
                .unwrap();
            svc.put_get(svc.epoch(), 77, pending);
            svc.handle(
                &ctx(&f, &f.settings, true),
                &Request::PasskeyGetApprove {
                    token: "t".into(),
                    request_id: 77,
                    entry_id: id.to_string(),
                    pairing: None,
                },
            )
        };
        assert!(matches!(
            response,
            Response::PasskeyCreateComplete { error: Some(_), .. }
                | Response::PasskeyGetComplete { error: Some(_), .. }
        ));
        assert_eq!(before, f.session.with_db(Clone::clone).unwrap());
    }
}

#[test]
fn inflight_claim_revocation_survives_request_id_reuse_and_epoch_clear() {
    use std::sync::atomic::Ordering;
    let mut pending = Pending::new();
    let old = pending.claim(1);
    pending.remove_both(1);
    let fresh = pending.claim(1);
    assert!(old
        .compare_exchange(0, 2, Ordering::SeqCst, Ordering::SeqCst)
        .is_err());
    assert_eq!(fresh.load(Ordering::SeqCst), 0);
    pending.clear();
    assert!(fresh
        .compare_exchange(0, 2, Ordering::SeqCst, Ordering::SeqCst)
        .is_err());
}
