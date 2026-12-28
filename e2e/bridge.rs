//! Test-only process wiring for the Linux browser lab.
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use mypass_bridge::diagnostics::DiagnosticsStore;
use mypass_bridge::endpoint::EndpointStore;
use mypass_bridge::host_local::{run_host, LaunchResult};
use mypass_bridge::pairing::{PairedBrowserStore, PairingChallenge, PairingManager};
use mypass_bridge::passkeys::{PasskeyService, PresenceError};
use mypass_bridge::protocol::NewEntryKind;
use mypass_bridge::relay::{load_endpoint, RelayOptions};
use mypass_bridge::server::{LoopbackServer, ServerConfig};
use mypass_bridge::service::{BridgeDeps, BridgeService};
use mypass_bridge::ui::{BridgeUi, ProposalStore};
use mypass_bridge::unlock::{DeviceOffer, UnlockFailure, VaultUnlocker};
use mypass_kdbx::{Database, Entry, Timestamp};
use mypass_platform::testing::fake_platform;
use mypass_platform::{shared_store, AppPaths, SharedStoreKind};
use mypass_session::app_core::ErrorCode;
use mypass_session::scheduler::ManualScheduler;
use mypass_session::session::AttemptStart;
use mypass_session::settings::SettingsStore;
use mypass_session::testing::fast_database;
use mypass_session::AppCore;
use secrecy::SecretString;
use serde_json::json;
use uuid::Uuid;

const HOME: &str = "/tmp/lab";
const PASSWORD: &str = "lab-only-master-password";
const WALL_SECONDS: u64 = 1_700_000_000;

struct LabUi;

impl BridgeUi for LabUi {
    fn pairing_code(&self, challenge: &PairingChallenge) {
        // A private pipe replaces the app's display of the pairing challenge.
        println!("{}", json!({"pairingCode": challenge.code}));
    }
    fn pairing_finished(&self) {
        println!("{}", json!({"event": "paired"}));
    }
    fn save_login_proposal(&self, _: &str, _: &str, _: &str) {
        println!("{}", json!({"event": "loginProposal"}));
    }
    fn save_totp_proposal(&self, _: &str, _: &str, _: Option<Uuid>) {}
    fn unlock_requested(&self) {
        println!("{}", json!({"event": "unlockRequested"}));
    }
    fn open_app_requested(&self) {}
    fn new_entry_requested(&self, _: NewEntryKind) {}
    fn open_browser_settings_requested(&self) {}
    fn credential_filled(&self, _: Uuid) {
        println!("{}", json!({"event": "credentialFilled"}));
    }
}

struct LabUnlocker(Arc<AppCore>);

impl VaultUnlocker for LabUnlocker {
    fn unlock_with_password(
        &self,
        password: SecretString,
        start: AttemptStart,
    ) -> Result<(), UnlockFailure> {
        self.0
            .vault_unlock_since(password, start)
            .map(|_| ())
            .map_err(|error| {
                if error.code == ErrorCode::WrongPassword {
                    UnlockFailure::WrongPassword
                } else {
                    UnlockFailure::Failed
                }
            })
    }

    fn unlock_with_device(&self, _: bool) -> Result<(), UnlockFailure> {
        Err(UnlockFailure::DeviceUnavailable)
    }

    fn device_offer(&self) -> DeviceOffer {
        DeviceOffer::default()
    }
}

fn seed_vault() -> Result<Database, Box<dyn std::error::Error>> {
    let now = Timestamp::now();
    let mut db = fast_database("Browser lab");
    let root = db.root_id();
    for (host, name) in [
        ("example.test", "alice"),
        ("multi.test", "alice"),
        ("multi.test", "bob"),
        ("otp.test", "alice"),
        ("change.test", "alice"),
        ("offer.test", "alice"),
    ] {
        let mut entry = Entry::new(now);
        entry.set_field("Title", &format!("Lab {name}"), false);
        entry.set_field("URL", &format!("https://{host}"), false);
        if host == "multi.test" {
            entry.string_arrays.push(mypass_kdbx::StringArray {
                key: "KP2A_URL".into(),
                values: vec!["https://other-login.test".into()],
            });
        }
        entry.set_field("UserName", name, false);
        entry.set_field("Password", &format!("{name}-lab-password"), true);
        if host == "otp.test" {
            entry.set_field(
                "otp",
                "otpauth://totp/Lab?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
                true,
            );
        }
        db.add_entry(root, entry, now)?;
    }

    for (title, number, holder, cvv) in [
        ("Lab card", "4111111111111111", "Alice Example", "123"),
        ("Lab Amex", "378282246310005", "Alice Example", "1234"),
    ] {
        let mut card = Entry::new(now);
        card.set_field("Title", title, false);
        card.set_field("MyPass.EntryType", "Card", false);
        card.set_field("MyPass.CardNumber", number, true);
        card.set_field("MyPass.CardholderName", holder, false);
        card.set_field("MyPass.ExpiryDate", "01/35", false);
        card.set_field("MyPass.CVV", cvv, true);
        db.add_entry(root, card, now)?;
    }

    add_identity(
        &mut db,
        "Lab person",
        "1990-03-14",
        &[
            ("fullName", "Alice Example"),
            ("givenName", "Alice"),
            ("familyName", "Example"),
            ("organization", "Example Company"),
            ("addressLine1", "12 Example Lane"),
            ("addressLine2", "Unit 3"),
            ("city", "Example City"),
            ("region", "California"),
            ("postalCode", "90210"),
            ("countryCode", "US"),
            ("countryName", "United States"),
            ("phone", "+12025550123"),
            ("email", "alice@example.test"),
        ],
    )?;
    add_identity(
        &mut db,
        "Lab Berlin",
        "1985-11-02",
        &[
            ("fullName", "Erika Muster"),
            ("givenName", "Erika"),
            ("familyName", "Muster"),
            ("addressLine1", "Musterweg 7"),
            ("city", "Berlin"),
            ("postalCode", "10115"),
            ("countryCode", "DE"),
            ("countryName", "Germany"),
            ("phone", "+49 (0)30 1234567"),
            ("email", "erika@example.test"),
        ],
    )?;
    Ok(db)
}

/// A Person and the Address it links to.
fn add_identity(
    db: &mut Database,
    title: &str,
    birth_date: &str,
    fields: &[(&str, &str)],
) -> Result<(), Box<dyn std::error::Error>> {
    let now = Timestamp::now();
    let root = db.root_id();
    let mut address = Entry::new(now);
    address.set_field("Title", &format!("{title} address"), false);
    address.set_field("MyPass.EntryType", "Address", false);
    for (field, value) in fields {
        address.set_field(&format!("MyPass.Address.{field}"), value, true);
    }
    let address_id = address.uuid;
    db.add_entry(root, address, now)?;

    let mut person = Entry::new(now);
    person.set_field("Title", title, false);
    person.set_field("MyPass.EntryType", "Person", false);
    for (field, value) in fields {
        if ["givenName", "familyName", "email"].contains(field) {
            person.set_field(&format!("MyPass.Person.{field}"), value, true);
        }
    }
    person.set_field("MyPass.Person.birthDate", birth_date, true);
    person.set_field("MyPass.Person.addressIds", &address_id.to_string(), true);
    db.add_entry(root, person, now)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if !cfg!(target_os = "linux") || !Path::new("/.dockerenv").is_file() {
        return Err("the browser lab runs inside its Linux container".into());
    }
    let paths = AppPaths::macos(Path::new(HOME));
    let endpoint = Arc::new(EndpointStore::new(Arc::new(shared_store(&paths))));
    if std::env::args_os().next().as_deref() == Some("/tmp/lab/linux-relay".as_ref()) {
        // The shipping main cannot resolve AppPaths on Linux. Use its real File-store policy,
        // endpoint load, native frame processing, peer handshake and relay with explicit paths.
        let record = load_endpoint(&endpoint);
        let pid = record.as_ref().map_or(0, |record| record.pid);
        let _ = run_host(
            io::stdin().lock(),
            io::stdout(),
            record,
            &RelayOptions::default(),
            &|port| {
                mypass_platform::peer_process::endpoint_peer_is_trusted(
                    SharedStoreKind::File,
                    port,
                    pid,
                )
            },
            &|| LaunchResult::Unavailable,
        );
        return Ok(());
    }

    let fake = fake_platform();
    let scheduler = ManualScheduler::new(UNIX_EPOCH + Duration::from_secs(WALL_SECONDS));
    let core = Arc::new(AppCore::with_parts(
        paths,
        fake.platform,
        scheduler.clone(),
        SettingsStore::in_memory(),
    ));
    core.session.create_vault_with(
        &Path::new(HOME).join("test.kdbx"),
        SecretString::from(PASSWORD.to_owned()),
        seed_vault()?,
    )?;
    let ui = Arc::new(LabUi);
    let pairing = Arc::new(PairingManager::new(
        PairedBrowserStore::new(fake.secrets),
        scheduler.clone(),
    )?);
    let device = fake.device_unlock;
    let passkeys = PasskeyService::with_presence(
        scheduler.clone(),
        ui.clone(),
        Arc::new(move |_, _| {
            use mypass_platform::DeviceUnlock;
            device
                .verify_presence("Browser lab fixture")
                .map(|()| true)
                .map_err(|_| PresenceError::Cancelled)
        }),
    );
    let service = BridgeService::new(BridgeDeps {
        session: core.session.clone(),
        autolock: core.autolock.clone(),
        settings: core.settings.clone(),
        scheduler: scheduler.clone(),
        pairing,
        diagnostics: Arc::new(DiagnosticsStore::new()),
        proposals: Arc::new(ProposalStore::new(scheduler)),
        ui,
        unlocker: Arc::new(LabUnlocker(core.clone())),
        passkeys,
    });
    let _server = LoopbackServer::start(
        ServerConfig::default(),
        endpoint,
        Arc::new(move |request| service.handle(request)),
    )?;
    println!("{}", json!({"event": "ready"}));

    // Out-of-band setup for scenarios only. The browser does not have access to this pipe.
    for command in io::stdin().lock().lines() {
        let command = command?;
        match command.as_str() {
            "lock" => core.vault_lock()?,
            "unlock" => {
                core.vault_unlock(SecretString::from(PASSWORD.to_owned()))?;
            }
            "quit" => break,
            _ => return Err("unknown browser lab control command".into()),
        }
        println!("{}", json!({"event": command}));
        io::stdout().flush()?;
    }
    Ok(())
}
