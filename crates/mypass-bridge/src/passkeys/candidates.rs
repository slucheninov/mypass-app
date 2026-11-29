//! Which entries a passkey ceremony may touch. Pure functions over a `&Database`: none of them
//! touches the session, so phase one calls them inside its `with_db` read and confirm calls them
//! again inside its one `mutate`, against the vault as it is at that moment.
//!
//! Create uses `matcher::credential_candidates` for origin matches, then adds same-RP passkeys
//! and logins for the same account on a shared registrable domain. Create excludes entries with
//! a foreign stored rpId. Get looks up the stored rpId. Each lookup excludes never-mode
//! entries, the bin and generator history.
//! Relying party ids are compared as `psl::canonical_host` on both sides (R13): KeePassXC and
//! other tools may have stored `Example.COM`.

use std::cmp::Reverse;
use std::collections::HashSet;
use std::net::IpAddr;

use mypass_core::entry_ext::{EntryExt, EntryType, UriMatchMode, GENERATOR_HISTORY_GROUP_UUID};
use mypass_core::matcher::{credential_candidates, host_of};
use mypass_core::passkey::{has_passkey, PasskeyRecord};
use mypass_core::psl::{canonical_host, registrable_domain};
use mypass_kdbx::{Database, Entry};
use uuid::Uuid;

/// Whether the rpId stored on `entry` is `rp_id`, both compared in canonical form. An entry
/// without a stored rpId, or with one that does not canonicalise, never matches.
pub(crate) fn stored_rp_is(entry: &Entry, rp_id: &str) -> bool {
    let Some(wanted) = canonical_host(rp_id) else {
        return false;
    };
    PasskeyRecord::relying_party(entry)
        .and_then(canonical_host)
        .is_some_and(|stored| stored == wanted)
}

/// A nonempty stored rpId must match before a registration can target the entry.
pub(crate) fn has_foreign_rp(entry: &Entry, rp_id: &str) -> bool {
    PasskeyRecord::relying_party(entry).is_some_and(|rp| !rp.is_empty())
        && !stored_rp_is(entry, rp_id)
}

/// Entries carrying a passkey (the R1 predicate) for `rp_id`. Never offered: Address and Files
/// entries (app-only, even if one somehow carries passkey fields), never-mode entries (the user
/// told MyPass not to offer the entry to the browser), the recycle bin and the generator history
/// group. Document order.
#[must_use]
pub fn passkey_entries<'a>(db: &'a Database, rp_id: &str) -> Vec<&'a Entry> {
    db.entries_excluding(&[GENERATOR_HISTORY_GROUP_UUID])
        .into_iter()
        .filter(|e| !matches!(e.entry_type(), EntryType::Address | EntryType::Files))
        .filter(|e| e.uri_match_mode() != UriMatchMode::Never)
        .filter(|e| has_passkey(e) && stored_rp_is(e, rp_id))
        // Last: the bin walk is the expensive test and few entries reach it.
        .filter(|e| !db.is_in_recycle_bin(e.uuid))
        .collect()
}

pub struct CreateCandidates<'a> {
    pub matches: Vec<&'a Entry>,
    /// A save target suggested for the same account. Confirm still requires an explicit choice.
    pub preferred_entry_id: Option<Uuid>,
}

/// The save targets for a validated create request, in order: origin matches, same-RP passkeys,
/// then same-account logins on a shared registrable domain. Each entry appears once.
#[must_use]
pub fn create_candidates<'a>(
    db: &'a Database,
    origin: &str,
    rp_id: &str,
    user_name: &str,
) -> CreateCandidates<'a> {
    let account_matches = account_matches(db, origin, rp_id, user_name);
    let preferred_entry_id = account_matches
        .iter()
        .min_by_key(|entry| {
            (
                PasskeyRecord::has_private_key(entry),
                Reverse(entry.field("Password").is_some_and(|p| !p.is_empty())),
                Reverse(entry.modified),
                entry.uuid,
            )
        })
        .map(|entry| entry.uuid);
    let mut seen = HashSet::new();
    let matches = credential_candidates(db, origin)
        .into_iter()
        .filter(|entry| !has_foreign_rp(entry, rp_id))
        .chain(passkey_entries(db, rp_id))
        .chain(account_matches)
        .filter(|entry| seen.insert(entry.uuid))
        .collect();
    CreateCandidates {
        matches,
        preferred_entry_id,
    }
}

fn account_matches<'a>(
    db: &'a Database,
    origin: &str,
    rp_id: &str,
    user_name: &str,
) -> Vec<&'a Entry> {
    let user_name = user_name.trim();
    if user_name.is_empty() {
        return Vec::new();
    }
    let domains = [account_domain(origin), account_domain(rp_id)];
    let user_name = user_name.to_lowercase();
    let mut excluded = vec![GENERATOR_HISTORY_GROUP_UUID];
    excluded.extend(db.meta.recycle_bin_uuid);
    db.entries_excluding(&excluded)
        .into_iter()
        .filter(|entry| entry.entry_type() == EntryType::Login)
        .filter(|entry| entry.uri_match_mode() != UriMatchMode::Never)
        .filter(|entry| {
            entry
                .field("UserName")
                .is_some_and(|stored| stored.trim().to_lowercase() == user_name)
        })
        .filter(|entry| !has_foreign_rp(entry, rp_id))
        .filter(|entry| {
            entry
                .urls()
                .iter()
                .filter_map(|url| account_domain(url))
                .any(|domain| domains.contains(&Some(domain)))
        })
        .collect()
}

fn account_domain(url_or_host: &str) -> Option<String> {
    let host = host_of(url_or_host)?;
    if host.parse::<IpAddr>().is_ok() {
        return None;
    }
    registrable_domain(&host)
}

/// Whether a live entry already holds one of the credentials the page listed in
/// `excludeCredentials` for `rp_id`. An authenticator ownership check, not an autofill match:
/// the URI match mode and the entry type do not matter, only the recycle bin does (a binned
/// passkey is not a live credential). Ids are compared as decoded bytes.
#[must_use]
pub fn excluded_credential_exists(db: &Database, rp_id: &str, exclude: &[Vec<u8>]) -> bool {
    if exclude.is_empty() {
        return false;
    }
    db.entries_excluding(&[]).into_iter().any(|e| {
        has_passkey(e)
            && stored_rp_is(e, rp_id)
            && PasskeyRecord::credential_id(e).is_some_and(|id| exclude.contains(&id))
            && !db.is_in_recycle_bin(e.uuid)
    })
}
