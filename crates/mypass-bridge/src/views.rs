//! Wire helpers shared by the handlers: entry ids on the wire and the mapping of internal errors
//! to protocol responses.
//!
//! The mappings are exhaustive (no wildcard arm) and every message is a fixed string: no internal
//! error text, path, secret or store detail ever reaches the extension.

#![deny(clippy::wildcard_enum_match_arm)]

use mypass_core::entry_ext::{EntryExt, EntryType};
use mypass_kdbx::Entry;
use mypass_session::fields::EntryFields;
use mypass_session::queries::{address_of, person_of};
use mypass_session::session::SessionError;
use mypass_session::sign_in::{sign_in_host, sign_in_of};
use uuid::Uuid;

use crate::pairing::PairingError;
use crate::protocol::{ExtensionAddress, ExtensionCredentialSummary, ExtensionPerson, Response};

/// The id of an entry as the extension sees it: uppercase, hyphenated (the Swift `uuidString`).
#[must_use]
pub fn wire_id(id: Uuid) -> String {
    id.hyphenated()
        .encode_upper(&mut Uuid::encode_buffer())
        .to_owned()
}

/// Parses an id sent by the extension: hyphenated or simple form, either case.
#[must_use]
pub fn parse_wire_id(s: &str) -> Option<Uuid> {
    Uuid::parse_str(s.trim()).ok()
}

/// `Response::Error` with a fixed message.
#[must_use]
pub fn error(message: &str) -> Response {
    Response::Error {
        message: message.to_owned(),
    }
}

/// Non-protected, non-empty, trimmed values of the custom fields: what the extension may compare
/// with an identifier on a page. Protected values never leave the app.
fn identifiers(entry: &Entry) -> Vec<String> {
    entry
        .fields
        .iter()
        .filter(|f| !f.protected && !Entry::is_reserved_key(&f.key))
        .map(|f| f.value().trim())
        .filter(|v| !v.is_empty())
        .map(str::to_owned)
        .collect()
}

/// An unscoped row for passkey choosers and as the base of credential summaries.
/// It carries no password, TOTP secret, URL or sign-in provider.
#[must_use]
pub fn summary(entry: &Entry) -> ExtensionCredentialSummary {
    ExtensionCredentialSummary {
        id: wire_id(entry.uuid),
        title: entry.title().to_owned(),
        username: entry.field("UserName").unwrap_or("").to_owned(),
        // The same non-empty `otp` test as the `codes` category, as in the earlier app.
        has_totp: entry.otp_source().is_some(),
        has_passkey: entry.has_passkey(),
        url: None,
        entry_type: None,
        sign_in_provider: None,
        identifiers: identifiers(entry),
        address_ids: Vec::new(),
    }
}

/// A site-match row. A page learns only the provider recorded for its own HTTPS host,
/// while the toolbar popup can show any recognized provider and the entry type.
#[must_use]
pub fn credential_summary(
    entry: &Entry,
    page_host: Option<&str>,
    for_popup: bool,
) -> ExtensionCredentialSummary {
    let mut row = summary(entry);
    let kind = entry.entry_type();
    if for_popup {
        row.entry_type = Some(entry_type_name(kind).to_owned());
    }
    if kind == EntryType::Login
        && (for_popup || page_host.is_some_and(|host| sign_in_host(entry) == Some(host)))
    {
        row.sign_in_provider =
            sign_in_of(entry).map(|sign_in| sign_in.provider.as_str().to_owned());
    }
    row
}

/// The wire spelling of an entry type (the Swift raw value).
fn entry_type_name(t: EntryType) -> &'static str {
    match t {
        EntryType::Login => "Login",
        EntryType::Address => "Address",
        EntryType::Person => "Person",
        EntryType::Card => "Card",
        EntryType::Notes => "Notes",
        EntryType::Files => "Files",
    }
}

/// A browse row: the match row plus the saved URL (omitted when empty) and the entry type. The
/// username of an address is its full name. A person row carries only its title and its linked
/// address ids: every person field (label, names, email, birth date) is stored protected, and a
/// browse row reaches the content script and the page's inline panel before the user picks
/// anyone, so its username is left empty.
#[must_use]
pub fn browse_summary(entry: &Entry, for_popup: bool) -> ExtensionCredentialSummary {
    let mut row = credential_summary(entry, None, for_popup);
    let kind = entry.entry_type();
    if kind == EntryType::Address {
        row.username = std::mem::take(&mut address_of(entry).full_name);
    }
    if kind == EntryType::Person {
        let p = person_of(entry);
        row.username = String::new();
        row.address_ids = p
            .address_ids
            .iter()
            .filter_map(|id| parse_wire_id(id))
            .map(wire_id)
            .collect();
    }
    let url = entry.field("URL").unwrap_or("");
    row.url = (!url.is_empty()).then(|| url.to_owned());
    row.entry_type
        .get_or_insert_with(|| entry_type_name(kind).to_owned());
    row
}

/// The address an entry carries, with its wire id.
#[must_use]
pub fn address(entry: &Entry) -> ExtensionAddress {
    // The fields are taken, not copied: the DTO is left with empty strings and wipes those on drop.
    let mut a = address_of(entry);
    ExtensionAddress {
        id: wire_id(entry.uuid),
        label: std::mem::take(&mut a.label),
        full_name: std::mem::take(&mut a.full_name),
        given_name: std::mem::take(&mut a.given_name),
        family_name: std::mem::take(&mut a.family_name),
        organization: std::mem::take(&mut a.organization),
        address_line1: std::mem::take(&mut a.address_line1),
        address_line2: std::mem::take(&mut a.address_line2),
        city: std::mem::take(&mut a.city),
        region: std::mem::take(&mut a.region),
        postal_code: std::mem::take(&mut a.postal_code),
        country_code: std::mem::take(&mut a.country_code),
        country_name: std::mem::take(&mut a.country_name),
        phone: std::mem::take(&mut a.phone),
        email: std::mem::take(&mut a.email),
    }
}

/// The person an entry carries, with its wire id. The full name is the given and family names.
#[must_use]
pub fn person(entry: &Entry) -> ExtensionPerson {
    let mut p = person_of(entry);
    let full_name = [p.given_name.trim(), p.family_name.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    ExtensionPerson {
        id: wire_id(entry.uuid),
        label: std::mem::take(&mut p.label),
        full_name,
        given_name: std::mem::take(&mut p.given_name),
        middle_name: std::mem::take(&mut p.middle_name),
        family_name: std::mem::take(&mut p.family_name),
        email: std::mem::take(&mut p.email),
        birth_date: std::mem::take(&mut p.birth_date),
    }
}

/// The protocol answer for a session failure. A locked or absent vault is `Locked` (the extension
/// then offers an unlock); everything else is a fixed, detail-free message.
#[must_use]
pub fn session_error_response(e: &SessionError) -> Response {
    match e {
        SessionError::Locked | SessionError::NoVault => Response::Locked,
        SessionError::Quitting => error("MyPass is quitting"),
        SessionError::NotFound => error("entry not found"),
        SessionError::InvalidInput(_) => error("invalid request"),
        SessionError::LimitExceeded(_) => error("limit exceeded"),
        SessionError::SyncKdfLimitExceeded => error("vault KDF cost above the sync limit"),
        SessionError::VaultTooLarge => error("the vault would be too large"),
        SessionError::ChangedOnDisk => error("the vault file changed, try again"),
        SessionError::Downloading => error("the vault is still downloading from iCloud, try again"),
        SessionError::WrongPassword
        | SessionError::AlreadyExists
        | SessionError::Corrupt(_)
        | SessionError::Unsupported(_)
        | SessionError::Io(_)
        | SessionError::GeneratorRules(_) => error("the vault could not be used"),
    }
}

/// The protocol answer for a pairing store failure.
#[must_use]
pub fn pairing_error_response(e: &PairingError) -> Response {
    match e {
        PairingError::TooMany => error("too many paired browsers, revoke one in MyPass settings"),
        PairingError::Store(_) | PairingError::Corrupt => error("pairing is unavailable"),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    #[test]
    fn wire_id_is_uppercase_hyphenated_and_parse_accepts_simple_and_lowercase() {
        let id = Uuid::parse_str("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0").unwrap();
        let wire = wire_id(id);
        assert_eq!(wire, "0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0");
        assert_eq!(parse_wire_id(&wire), Some(id));
        assert_eq!(
            parse_wire_id("0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"),
            Some(id)
        );
        assert_eq!(parse_wire_id("0f1e2d3c4b5a69788796a5b4c3d2e1f0"), Some(id));
        assert_eq!(parse_wire_id("not an id"), None);
        assert_eq!(parse_wire_id(""), None);
    }

    #[test]
    fn has_totp_is_true_for_an_unparseable_otp_like_the_codes_category() {
        let mut e = Entry::new(mypass_kdbx::Timestamp(0));
        e.set_field("Title", "T", false);
        assert!(!summary(&e).has_totp);
        e.set_field("otp", "not base32 !!", true);
        assert!(e.totp().is_none());
        assert!(summary(&e).has_totp);
        e.set_field("otp", "", true);
        assert!(!summary(&e).has_totp);
    }

    #[test]
    fn session_errors_map_without_internal_detail() {
        assert_eq!(
            session_error_response(&SessionError::Locked),
            Response::Locked
        );
        assert_eq!(
            session_error_response(&SessionError::NoVault),
            Response::Locked
        );
        let leaky = SessionError::Io("/Users/x/secret-vault.kdbx: permission denied".into());
        let Response::Error { message } = session_error_response(&leaky) else {
            panic!("expected Error");
        };
        assert!(!message.contains("secret-vault"));
        let store = PairingError::Store("keychain said hunter2".into());
        let Response::Error { message } = pairing_error_response(&store) else {
            panic!("expected Error");
        };
        assert!(!message.contains("hunter2"));
    }
}
