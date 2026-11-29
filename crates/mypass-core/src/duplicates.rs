//! Local duplicate login detection and content merging.

use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashSet},
    net::IpAddr,
};

use mypass_kdbx::{Attachment, Entry, Field, StringArray};
use zeroize::Zeroizing;

use crate::{
    entry_ext::{EntryExt, EntryType, ADDITIONAL_URLS_KEY, ENTRY_TYPE_FIELD, URI_MATCH_MODE_FIELD},
    matcher::host_of,
    passkey::record::{
        PASSKEY_CREDENTIAL_ID, PASSKEY_LEGACY_USER_HANDLE, PASSKEY_PREFIX, PASSKEY_PRIVATE_KEY_PEM,
        PASSKEY_USER_HANDLE,
    },
    psl,
};

/// Logins with a shared account and registrable domain.
pub struct DuplicateGroup<'a> {
    pub domain: String,
    /// Password-bearing entries first, then newest modification time, then ascending UUID.
    pub members: Vec<&'a Entry>,
}

/// Group eligible entries by registrable domain and lowercase account. An entry can appear
/// in several groups when its URLs span domains. The caller selects the eligible live entries.
pub fn duplicate_groups<'a>(
    entries: impl IntoIterator<Item = &'a Entry>,
) -> Vec<DuplicateGroup<'a>> {
    let mut buckets = BTreeMap::new();
    for entry in entries {
        let Some(account) = login_account(entry) else {
            continue;
        };
        for domain in login_domains(entry) {
            buckets
                .entry((domain, account.clone()))
                .or_insert_with(BTreeMap::new)
                .entry(entry.uuid)
                .or_insert(entry);
        }
    }
    buckets
        .into_iter()
        .filter(|(_, entries)| entries.len() >= 2)
        .map(|((domain, _), entries)| {
            let mut members: Vec<_> = entries.into_values().collect();
            members.sort_unstable_by_key(|entry| {
                (
                    Reverse(has_password(entry)),
                    Reverse(entry.modified),
                    entry.uuid,
                )
            });
            DuplicateGroup { domain, members }
        })
        .collect()
}

/// Check whether two distinct entries share a duplicate group.
pub fn are_duplicate_logins(left: &Entry, right: &Entry) -> bool {
    left.uuid != right.uuid
        && login_account(left).is_some_and(|account| login_account(right) == Some(account))
        && !login_domains(left).is_disjoint(&login_domains(right))
}

/// Whether any Password field contains a value, including repeated fields in imported entries.
pub fn has_password(entry: &Entry) -> bool {
    entry
        .fields
        .iter()
        .any(|field| field.key == "Password" && !field.value().is_empty())
}

fn login_account(entry: &Entry) -> Option<String> {
    if entry.entry_type() != EntryType::Login {
        return None;
    }
    entry
        .field("UserName")
        .map(str::trim)
        .filter(|account| !account.is_empty())
        .map(str::to_lowercase)
}

fn login_domains(entry: &Entry) -> HashSet<String> {
    all_urls(entry)
        .filter_map(host_of)
        .filter(|host| host.parse::<IpAddr>().is_err())
        .filter_map(|host| psl::registrable_domain(&host))
        .collect()
}

/// Merge a validated login pair's content into the keeper. The keeper retains its UUID,
/// location, timestamps and history. The caller owns history updates and donor removal.
pub fn merge_login_content(keeper: &mut Entry, donor: &Entry) {
    let donor_notes = donor.field("Notes");
    let mut first_fields = HashSet::new();
    let mut conflicts = Vec::new();
    for field in &donor.fields {
        let key = field.key.as_str();
        if key == "URL" || key.starts_with(PASSKEY_PREFIX) {
            continue;
        }
        let first = first_fields.insert(key);
        if key == "Notes" && donor_notes == Some(field.value()) {
            if first {
                let protected = donor.fields.iter().any(|note| {
                    note.key == "Notes" && note.value() == field.value() && note.protected
                });
                merge_notes(keeper, field.value(), protected);
            }
        } else if !merge_field(keeper, field, first) {
            conflicts.push(field);
        }
    }
    // Give a real donor field its own name before allocating archive names.
    for field in conflicts {
        archive_field(
            keeper,
            &format!("Merged {}", field.key),
            field,
            field.protected || matches!(field.key.as_str(), "Password" | "otp"),
        );
    }
    merge_passkeys(keeper, donor);
    merge_urls(keeper, donor);
    let keeper_array_keys: HashSet<_> = keeper
        .string_arrays
        .iter()
        .map(|array| array.key.as_str())
        .collect();
    let donor_arrays: Vec<_> = donor
        .string_arrays
        .iter()
        .filter(|array| {
            array.key != ADDITIONAL_URLS_KEY && !keeper_array_keys.contains(array.key.as_str())
        })
        .cloned()
        .collect();
    keeper.string_arrays.extend(donor_arrays);
    for attachment in &donor.attachments {
        merge_attachment(keeper, attachment, &donor.attachments);
    }
}

/// Merge an exact match or fill the canonical slot. Distinct values that cannot occupy
/// that slot are returned to the caller for archiving.
fn merge_field(keeper: &mut Entry, donor: &Field, first: bool) -> bool {
    let key = donor.key.as_str();
    let standard = matches!(
        key,
        "Title" | "UserName" | "Password" | "otp" | "Notes" | "URL"
    );
    let mut existing = keeper.fields.iter_mut().filter(|field| field.key == key);
    // An absent match mode or type still defines the keeper's active defaults.
    let reserved_preference = matches!(key, URI_MATCH_MODE_FIELD | ENTRY_TYPE_FIELD);
    match existing.next() {
        Some(slot) if standard && slot.value().is_empty() && !donor.value().is_empty() => {
            let mut protected = slot.protected || donor.protected;
            for field in existing.filter(|field| field.value() == donor.value()) {
                field.protected |= donor.protected;
                protected |= field.protected;
            }
            *slot = Field::new(key, donor.value(), protected);
            true
        }
        Some(slot) => {
            upgrade_equal(std::iter::once(slot).chain(existing), donor)
                || (standard && donor.value().is_empty())
        }
        None if !reserved_preference && (!standard || first) => {
            keeper.fields.push(donor.clone());
            true
        }
        None => false,
    }
}

fn upgrade_equal<'a>(fields: impl IntoIterator<Item = &'a mut Field>, donor: &Field) -> bool {
    let mut matched = false;
    for field in fields {
        if field.value() == donor.value() {
            field.protected |= donor.protected;
            matched = true;
        }
    }
    matched
}

fn merge_notes(keeper: &mut Entry, incoming: &str, donor_protected: bool) {
    let existing = keeper.fields.iter_mut().find(|field| field.key == "Notes");
    let Some(existing) = existing else {
        keeper
            .fields
            .push(Field::new("Notes", incoming, donor_protected));
        return;
    };
    let text = existing.value();
    let protected = existing.protected || donor_protected;
    if text.is_empty() {
        *existing = Field::new("Notes", incoming, protected);
    } else if incoming.is_empty()
        || text == incoming
        || text
            .strip_suffix(incoming)
            .is_some_and(|prefix| prefix.ends_with("\n\n"))
    {
        existing.protected = protected;
    } else {
        let combined = Zeroizing::new(format!("{text}\n\n{incoming}"));
        *existing = Field::new("Notes", &combined, protected);
    }
}

fn merge_passkeys(keeper: &mut Entry, donor: &Entry) {
    let mut incoming: Vec<_> = donor
        .fields
        .iter()
        .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
        .collect();
    if incoming.is_empty() {
        return;
    }
    let mut active: Vec<_> = keeper
        .fields
        .iter_mut()
        .filter(|field| field.key.starts_with(PASSKEY_PREFIX))
        .collect();
    if active.is_empty() {
        keeper.fields.extend(incoming.into_iter().map(|field| {
            let mut field = field.clone();
            field.protected |= matches!(
                field.key.as_str(),
                PASSKEY_PRIVATE_KEY_PEM
                    | PASSKEY_CREDENTIAL_ID
                    | PASSKEY_USER_HANDLE
                    | PASSKEY_LEGACY_USER_HANDLE
            );
            field
        }));
        return;
    }

    // Compare the raw tuple, including unknown extensions and repeated values.
    // Stable sorting keeps the first value of each repeated key in its active position.
    active.sort_by(|left, right| left.key.cmp(&right.key));
    incoming.sort_by_key(|field| &field.key);
    if active.len() == incoming.len()
        && active
            .iter()
            .zip(&incoming)
            .all(|(left, right)| left.key == right.key && left.value() == right.value())
    {
        for (left, right) in active.into_iter().zip(incoming) {
            left.protected |= right.protected;
        }
    } else {
        for field in incoming {
            archive_field(
                keeper,
                &format!("Merged Passkey {} {}", donor.uuid, field.key),
                field,
                true,
            );
        }
    }
}

fn merge_urls(keeper: &mut Entry, donor: &Entry) {
    let donor_urls = donor.fields.iter().filter(|field| field.key == "URL");
    for (index, field) in donor_urls.clone().enumerate() {
        merge_field(keeper, field, index == 0);
        if field.protected
            && !field.value().is_empty()
            && keeper.field("URL") != Some(field.value())
        {
            archive_field(keeper, "Merged URL", field, true);
        }
    }

    let protected_urls: HashSet<_> = keeper
        .fields
        .iter()
        .chain(&donor.fields)
        .filter(|field| field.key == "URL" && field.protected)
        .map(Field::value)
        .collect();
    let primary = keeper.field("URL");
    let mut seen = HashSet::new();
    // The keeper may already match on a URL that the donor stores protected.
    // Keep that existing match and avoid introducing a new unprotected copy.
    let donor_extras = all_urls(donor)
        .chain(donor_urls.skip(1).map(Field::value))
        .filter(|url| !protected_urls.contains(url));
    let mut extras = Some(
        all_urls(keeper)
            .chain(donor_extras)
            .filter(|url| !url.is_empty() && Some(*url) != primary && seen.insert(*url))
            .map(str::to_owned)
            .collect::<Vec<_>>(),
    );
    // Coalescing KP2A_URL arrays drops only empty or redundant values. Protected donor
    // URLs remain in the primary or archived fields. Update the first array in place
    // so unrelated arrays keep their relative order.
    keeper.string_arrays.retain_mut(|array| {
        if array.key != ADDITIONAL_URLS_KEY {
            return true;
        }
        if let Some(values) = extras.take().filter(|values| !values.is_empty()) {
            array.values = values;
            return true;
        }
        false
    });
    if let Some(values) = extras.filter(|values| !values.is_empty()) {
        keeper.string_arrays.push(StringArray {
            key: ADDITIONAL_URLS_KEY.into(),
            values,
        });
    }
}

fn all_urls(entry: &Entry) -> impl Iterator<Item = &str> {
    // Imported entries can contain more than one KP2A_URL array.
    entry.field("URL").into_iter().chain(
        entry
            .string_arrays
            .iter()
            .filter(|array| array.key == ADDITIONAL_URLS_KEY)
            .flat_map(|array| array.values.iter().map(String::as_str)),
    )
}

fn archive_field(entry: &mut Entry, base: &str, donor: &Field, protected: bool) {
    let mut occupied = HashSet::new();
    for field in &mut entry.fields {
        if let Some(slot) = name_slot(&field.key, base, " (") {
            if field.value() == donor.value() {
                field.protected |= protected;
                return;
            }
            occupied.insert(slot);
        }
    }
    let key = available_name(base, " (", &occupied);
    entry
        .fields
        .push(Field::new(&key, donor.value(), protected));
}

fn merge_attachment(entry: &mut Entry, donor: &Attachment, donor_attachments: &[Attachment]) {
    let mut occupied = HashSet::new();
    for attachment in &mut entry.attachments {
        if let Some(slot) = name_slot(&attachment.name, &donor.name, " (merged ") {
            if attachment.data == donor.data {
                attachment.protected |= donor.protected;
                return;
            }
            occupied.insert(slot);
        }
    }
    // Leave original donor names available even when they look like generated names.
    occupied.extend(
        donor_attachments
            .iter()
            .filter_map(|attachment| name_slot(&attachment.name, &donor.name, " (merged "))
            .filter(|slot| *slot > 1),
    );
    let mut attachment = donor.clone();
    attachment.name = available_name(&donor.name, " (merged ", &occupied);
    entry.attachments.push(attachment);
}

fn name_slot(name: &str, base: &str, suffix_start: &str) -> Option<usize> {
    let suffix = name.strip_prefix(base)?;
    if suffix.is_empty() {
        return Some(1);
    }
    let digits = suffix.strip_prefix(suffix_start)?.strip_suffix(')')?;
    if digits.starts_with('0') || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|slot| *slot >= 2)
}

fn available_name(base: &str, suffix_start: &str, occupied: &HashSet<usize>) -> String {
    let mut slot = 1;
    while occupied.contains(&slot) {
        slot += 1;
    }
    if slot == 1 {
        base.to_owned()
    } else {
        format!("{base}{suffix_start}{slot})")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        entry_ext::{EntryExt, UriMatchMode, ADDITIONAL_URLS_KEY, ENTRY_TYPE_FIELD},
        passkey::{has_passkey, record::*},
    };
    use mypass_kdbx::{Attachment, CustomDataItem, Entry, Field, RawXml, StringArray, Timestamp};
    use uuid::Uuid;

    fn login(id: u128, modified: i64, user: &str, url: &str) -> Entry {
        let mut entry = Entry::new(Timestamp(0));
        entry.uuid = Uuid::from_u128(id);
        entry.modified = Timestamp(modified);
        entry.set_field("UserName", user, false);
        entry.set_field("URL", url, false);
        entry
    }

    fn array(key: &str, values: &[&str]) -> StringArray {
        StringArray {
            key: key.into(),
            values: values.iter().map(|value| (*value).into()).collect(),
        }
    }

    fn attachment(name: &str, data: u8, protected: bool) -> Attachment {
        Attachment {
            name: name.into(),
            data: vec![data],
            protected,
        }
    }

    fn assert_field(entry: &Entry, key: &str, value: &str, protected: bool) {
        assert_eq!(
            entry.fields.iter().find(|f| f.key == key),
            Some(&Field::new(key, value, protected))
        );
    }

    #[test]
    fn duplicate_groups_use_account_and_psl_domain_without_transitive_merges() {
        let left = login(4, 30, "Alice", "https://one.example.com");
        let mut overlap = login(3, 8, "ALICE", "https://two.example.com");
        overlap
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://three.example.com"]));
        overlap
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://example.net"]));
        overlap.set_field("Password", "sentinel-3", true);
        let different_domain = login(7, 10, "alice", "https://portal.example.net");
        let mut earlier_id = login(1, 8, "alice", "https://example.com");
        earlier_id.set_field("Password", "sentinel-1", true);
        earlier_id.set_uri_match_mode(UriMatchMode::Never);
        let mut older = login(2, 7, "alice", "https://example.com");
        older.set_field("Password", "sentinel-2", true);
        let bob = login(14, 0, "Bob", "https://one.example.com");
        let bob_peer = login(15, 0, "bob", "https://two.example.com");
        let private_left = login(6, 0, "alice", "https://one.github.io");
        let private_right = login(8, 0, "alice", "https://two.github.io");
        let ip = login(9, 0, "alice", "https://192.0.2.1");
        let mut ip_peer = login(10, 0, "alice", "https://192.0.2.1");
        ip_peer
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://[2001:db8::1]"]));
        let ipv6 = login(16, 0, "alice", "https://[2001:db8::1]");
        let blank = login(11, 0, "  ", "https://example.com");
        let blank_peer = login(12, 0, "  ", "https://example.com");
        let mut person = login(13, 0, "alice", "https://example.com");
        person.set_field(ENTRY_TYPE_FIELD, "Person", false);
        let bare_suffix = login(17, 0, "alice", "https://github.io");
        let bare_suffix_peer = login(18, 0, "alice", "https://github.io");

        let groups: Vec<_> = duplicate_groups([
            &different_domain,
            &bob_peer,
            &private_right,
            &older,
            &ip,
            &blank,
            &person,
            &left,
            &overlap,
            &private_left,
            &ip_peer,
            &ipv6,
            &blank_peer,
            &earlier_id,
            &overlap,
            &bob,
            &bare_suffix,
            &bare_suffix_peer,
        ])
        .into_iter()
        .map(|group| {
            (
                group.domain,
                group
                    .members
                    .iter()
                    .map(|e| e.uuid.as_u128())
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
        let expected_groups = vec![
            ("example.com".to_owned(), vec![1, 3, 2, 4]),
            ("example.com".to_owned(), vec![14, 15]),
            ("example.net".to_owned(), vec![3, 7]),
        ];
        assert_eq!(groups, expected_groups);
        assert!(are_duplicate_logins(&left, &overlap));
        assert!(are_duplicate_logins(&overlap, &different_domain));
        assert!(!are_duplicate_logins(&left, &different_domain));
        assert!(!are_duplicate_logins(&overlap, &overlap.clone()));
        assert!(!are_duplicate_logins(&private_left, &private_right));
        assert!(!are_duplicate_logins(&ip, &ip_peer));
        assert!(!are_duplicate_logins(&ip_peer, &ipv6));
        assert!(!are_duplicate_logins(&blank, &blank_peer));
        assert!(!are_duplicate_logins(&left, &person));
        assert!(!are_duplicate_logins(&left, &bob));
        assert!(!are_duplicate_logins(&bare_suffix, &bare_suffix_peer));
    }

    #[test]
    fn group_logins_with_trimmed_accounts_once_per_shared_domain() {
        let mut first = login(1, 0, " Alice ", "https://example.com");
        let mut second = login(2, 0, "alice\t", "https://portal.example.net");
        first.string_arrays.push(array(
            ADDITIONAL_URLS_KEY,
            &["https://example.net", "https://portal.example.com"],
        ));
        second.string_arrays.push(array(
            ADDITIONAL_URLS_KEY,
            &["https://example.com", "https://example.net"],
        ));
        assert!(are_duplicate_logins(&first, &second));
        let groups = duplicate_groups([&first, &second]);
        assert_eq!(
            groups
                .iter()
                .map(|group| group.domain.as_str())
                .collect::<Vec<_>>(),
            ["example.com", "example.net"]
        );
        for group in groups {
            assert_eq!(group.members, [&first, &second]);
        }
    }

    #[test]
    fn group_ranks_an_entry_with_a_later_nonempty_password_first() {
        let mut first = login(2, 0, "alice", "https://example.com");
        first.set_field("Password", "", false);
        first
            .fields
            .push(Field::new("Password", "sentinel-password", true));
        let second = login(1, 1, "alice", "https://example.com");
        let groups = duplicate_groups([&first, &second]);
        assert_eq!(groups[0].members, [&first, &second]);
    }

    #[test]
    fn duplicate_merge_preserves_conflicting_secrets_and_colliding_attachments() {
        let mut keeper = login(1, 11, "Alice", "https://example.com");
        keeper.previous_parent = Some(Uuid::from_u128(10));
        keeper.icon_id = 5;
        keeper.accessed = Timestamp(12);
        keeper.location_changed = Timestamp(13);
        keeper.expires = true;
        keeper.expiry_time = Some(Timestamp(20));
        keeper.usage_count = 7;
        keeper
            .history
            .push(login(1, 1, "old-alice", "https://example.com"));
        keeper.custom_data.push(CustomDataItem {
            key: "keep".into(),
            value: "sentinel-metadata".into(),
            last_modified: None,
        });
        keeper.extra.push(RawXml("<Keeper />".into()));
        keeper.string_arrays.extend([
            array(ADDITIONAL_URLS_KEY, &["https://a.example.com"]),
            array("KeeperArray", &["keeper-array-value"]),
            array(
                ADDITIONAL_URLS_KEY,
                &["https://b.example.com", "https://a.example.com"],
            ),
        ]);
        keeper.set_uri_match_mode(UriMatchMode::Never);
        for (key, value, protected) in [
            ("Title", "Keeper", false),
            ("Password", "sentinel-password", true),
            ("otp", "sentinel-legacy-otp", true),
            ("Notes", "Keeper notes", false),
            ("Merged Password", "sentinel-collision", false),
            ("Merged Password (3)", "sentinel-alternate-password", false),
            ("Untouched", "sentinel-original", true),
            ("Repeat", "sentinel-a", false),
            ("Repeat", "sentinel-keeper-b", false),
            (PASSKEY_RELYING_PARTY, "example.com", false),
            (PASSKEY_CREDENTIAL_ID, "a2VlcGVy", true),
            (PASSKEY_PRIVATE_KEY_PEM, "sentinel-private-keeper", true),
            (PASSKEY_USER_HANDLE, "aGFuZGxl", true),
            ("KPEX_PASSKEY_FUTURE", "sentinel-keeper-extension", true),
        ] {
            keeper.fields.push(Field::new(key, value, protected));
        }
        keeper.attachments.extend([
            attachment("collision.bin", 1, true),
            attachment("collision.bin (merged 2)", 2, false),
            attachment("reused.bin", 3, false),
            attachment("reused.bin (merged 3)", 4, false),
            attachment("equal.bin", 5, false),
        ]);

        let mut donor = login(2, 21, "alice", "https://protected.example.com");
        donor.set_uri_match_mode(UriMatchMode::Exact);
        donor.set_field("URL", "https://protected.example.com", true);
        for (key, value, protected) in [
            ("Title", "Donor", true),
            ("Password", "sentinel-alternate-password", false),
            ("otp", "sentinel-alternate-legacy-otp", false),
            ("Notes", "Donor notes", true),
            ("KP2A_URL", "sentinel-legacy-url-field", true),
            ("Repeat", "sentinel-donor-c", false),
            ("Repeat", "sentinel-keeper-b", true),
            ("Repeat", "sentinel-donor-c", true),
            ("Repeat", "sentinel-donor-d", false),
            (PASSKEY_RELYING_PARTY, "login.example.com", false),
            (PASSKEY_CREDENTIAL_ID, "ZG9ub3I", false),
            (PASSKEY_PRIVATE_KEY_PEM, "sentinel-private-donor", false),
            (PASSKEY_USER_HANDLE, "aGFuZGxl", false),
            ("KPEX_PASSKEY_FUTURE", "sentinel-donor-extension", false),
        ] {
            donor.fields.push(Field::new(key, value, protected));
        }
        let archive_rp = format!("Merged Passkey {} {PASSKEY_RELYING_PARTY}", donor.uuid);
        keeper.set_field(&archive_rp, "sentinel-rp-collision", false);
        donor.string_arrays.extend([
            array(
                ADDITIONAL_URLS_KEY,
                &[
                    "https://protected.example.com",
                    "https://b.example.com",
                    "https://c.example.com",
                ],
            ),
            array(ADDITIONAL_URLS_KEY, &["https://d.example.com"]),
            array("DonorArray", &["donor-array-value"]),
            array("KeeperArray", &["conflicting-donor-array-value"]),
            array("DonorArray", &["another-donor-array-value"]),
        ]);
        donor.attachments.extend([
            attachment("collision.bin", 6, true),
            attachment("reused.bin", 4, true),
            attachment("equal.bin", 5, true),
        ]);
        donor
            .history
            .push(login(2, 1, "old-donor", "https://example.com"));
        donor.extra.push(RawXml("<Donor />".into()));
        let original = keeper.clone();
        let original_donor = donor.clone();
        let original_history_len = keeper.history.len();
        let active_rp_before = keeper.field(PASSKEY_RELYING_PARTY).map(str::to_owned);

        merge_login_content(&mut keeper, &donor);

        assert_eq!(keeper.uuid, original.uuid);
        assert_eq!(keeper.previous_parent, original.previous_parent);
        assert_eq!(keeper.icon_id, original.icon_id);
        assert_eq!(keeper.created, original.created);
        assert_eq!(keeper.modified, original.modified);
        assert_eq!(keeper.accessed, original.accessed);
        assert_eq!(keeper.location_changed, original.location_changed);
        assert_eq!(keeper.expires, original.expires);
        assert_eq!(keeper.expiry_time, original.expiry_time);
        assert_eq!(keeper.usage_count, original.usage_count);
        assert_eq!(keeper.history.len(), original_history_len);
        assert_eq!(keeper.history, original.history);
        assert_eq!(keeper.custom_data, original.custom_data);
        assert_eq!(keeper.extra, original.extra);
        assert_eq!(donor, original_donor);
        assert_field(&keeper, "Title", "Keeper", false);
        assert_field(&keeper, "UserName", "Alice", false);
        assert_field(&keeper, "Password", "sentinel-password", true);
        assert_field(&keeper, "otp", "sentinel-legacy-otp", true);
        assert_field(&keeper, "Untouched", "sentinel-original", true);
        assert_field(&keeper, "Merged Password", "sentinel-collision", false);
        assert_field(
            &keeper,
            "Merged Password (3)",
            "sentinel-alternate-password",
            true,
        );
        assert_field(&keeper, "Merged otp", "sentinel-alternate-legacy-otp", true);
        assert_field(&keeper, "Merged Title", "Donor", true);
        assert_field(&keeper, "Merged UserName", "alice", false);
        assert_field(&keeper, "Merged MyPass.URIMatchMode", "exact", false);
        assert_eq!(keeper.uri_match_mode(), UriMatchMode::Never);
        assert_field(&keeper, "Notes", "Keeper notes\n\nDonor notes", true);
        assert_field(&keeper, "Merged URL", "https://protected.example.com", true);
        assert_field(&keeper, "KP2A_URL", "sentinel-legacy-url-field", true);
        assert_field(&keeper, "Merged Repeat", "sentinel-donor-c", true);
        assert_field(&keeper, "Merged Repeat (2)", "sentinel-donor-d", false);
        assert!(keeper
            .fields
            .iter()
            .any(|f| *f == Field::new("Repeat", "sentinel-keeper-b", true)));

        let active_rp_after = keeper.field(PASSKEY_RELYING_PARTY);
        assert_eq!(active_rp_after, active_rp_before.as_deref());
        assert!(has_passkey(&keeper));
        assert_eq!(
            keeper
                .fields
                .iter()
                .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
                .collect::<Vec<_>>(),
            original
                .fields
                .iter()
                .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
                .collect::<Vec<_>>()
        );
        let archived_passkey_fields: Vec<_> = donor
            .fields
            .iter()
            .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
            .map(|f| {
                let base = format!("Merged Passkey {} {}", donor.uuid, f.key);
                let key = if base == archive_rp {
                    format!("{base} (2)")
                } else {
                    base
                };
                let archived = keeper
                    .fields
                    .iter()
                    .find(|candidate| candidate.key == key)
                    .unwrap();
                assert_eq!(archived.value(), f.value());
                archived
            })
            .collect();
        assert!(archived_passkey_fields.iter().all(|f| f.protected));

        assert_eq!(
            keeper.urls(),
            [
                "https://example.com",
                "https://a.example.com",
                "https://b.example.com",
                "https://c.example.com",
                "https://d.example.com"
            ]
        );
        assert_eq!(
            keeper
                .string_arrays
                .iter()
                .filter(|a| a.key == ADDITIONAL_URLS_KEY)
                .count(),
            1
        );
        assert_eq!(
            keeper
                .string_arrays
                .iter()
                .filter(|a| a.key != ADDITIONAL_URLS_KEY)
                .cloned()
                .collect::<Vec<_>>(),
            [
                array("KeeperArray", &["keeper-array-value"]),
                array("DonorArray", &["donor-array-value"]),
                array("DonorArray", &["another-donor-array-value"]),
            ]
        );
        assert_eq!(
            keeper.attachments,
            [
                attachment("collision.bin", 1, true),
                attachment("collision.bin (merged 2)", 2, false),
                attachment("reused.bin", 3, false),
                attachment("reused.bin (merged 3)", 4, true),
                attachment("equal.bin", 5, true),
                attachment("collision.bin (merged 3)", 6, true),
            ]
        );
        let merged = keeper.clone();
        merge_login_content(&mut keeper, &donor);
        assert_eq!(keeper, merged);
    }

    #[test]
    fn attachment_conflicts_leave_original_donor_names_available() {
        let mut keeper = login(1, 0, "alice", "https://example.com");
        keeper.attachments.push(attachment("report.bin", 1, false));
        let mut donor = login(2, 0, "alice", "https://example.com");
        donor.attachments.extend([
            attachment("report.bin", 2, true),
            attachment("report.bin (merged 2)", 3, false),
        ]);

        merge_login_content(&mut keeper, &donor);
        merge_login_content(&mut keeper, &donor);

        assert_eq!(
            keeper.attachments,
            [
                attachment("report.bin", 1, false),
                attachment("report.bin (merged 3)", 2, true),
                attachment("report.bin (merged 2)", 3, false),
            ]
        );
    }

    #[test]
    fn merge_fills_empty_slots_and_upgrades_equal_protection() {
        let mut keeper = login(1, 0, "alice", "");
        keeper.set_field("Password", "", true);
        keeper.set_field("otp", "sentinel-matching-legacy-otp", false);
        keeper.set_field("Notes", "", true);
        keeper.set_field("Existing", "sentinel-equal", false);
        let mut donor = login(2, 0, "alice", "https://example.com");
        donor.set_uri_match_mode(UriMatchMode::Never);
        for (key, value, protected) in [
            ("Title", "Donor", true),
            ("Password", "sentinel-password", false),
            ("otp", "sentinel-matching-legacy-otp", true),
            ("URL", "https://example.com", true),
            ("Notes", "sentinel-note", false),
            ("Existing", "sentinel-equal", true),
            ("New", "sentinel-first", false),
            ("New", "sentinel-second", true),
        ] {
            donor.set_field(key, value, protected);
        }
        donor.set_field("New", "sentinel-first", false);
        donor
            .fields
            .push(Field::new("New", "sentinel-second", true));

        merge_login_content(&mut keeper, &donor);

        assert_field(&keeper, "Title", "Donor", true);
        assert_field(&keeper, "Password", "sentinel-password", true);
        assert_field(&keeper, "otp", "sentinel-matching-legacy-otp", true);
        assert_field(&keeper, "URL", "https://example.com", true);
        assert_field(&keeper, "Notes", "sentinel-note", true);
        assert_field(&keeper, "Existing", "sentinel-equal", true);
        assert_field(&keeper, "New", "sentinel-first", false);
        assert_field(&keeper, "Merged New", "sentinel-second", true);
        assert_field(&keeper, "Merged MyPass.URIMatchMode", "never", false);
        assert_eq!(keeper.uri_match_mode(), UriMatchMode::RegistrableDomain);

        keeper.set_field("URL", "https://example.com", false);
        merge_login_content(&mut keeper, &donor);
        assert_field(&keeper, "URL", "https://example.com", true);
        assert_field(&keeper, "Notes", "sentinel-note", true);
        assert!(keeper.field("Merged URL").is_none());
    }

    #[test]
    fn merge_keeps_partial_passkeys_separate_and_moves_the_whole_prefix_into_an_empty_slot() {
        let mut keeper = login(1, 0, "alice", "https://example.com");
        let extension = "KPEX_PASSKEY_FUTURE";
        keeper.set_field(extension, "sentinel-keeper-extension", false);
        let mut donor = login(2, 0, "alice", "https://example.com");
        for (key, value, protected) in [
            (PASSKEY_CREDENTIAL_ID, "Y3JlZGVudGlhbA", false),
            (PASSKEY_PRIVATE_KEY_PEM, "sentinel-private-donor", false),
            (PASSKEY_USER_HANDLE, "aGFuZGxl", false),
            (PASSKEY_LEGACY_USER_HANDLE, "bGVnYWN5", false),
            (extension, "sentinel-donor-extension", true),
        ] {
            donor.set_field(key, value, protected);
        }

        merge_login_content(&mut keeper, &donor);
        assert!(!has_passkey(&keeper));
        assert_field(&keeper, extension, "sentinel-keeper-extension", false);
        assert!(keeper.field(PASSKEY_CREDENTIAL_ID).is_none());
        assert_field(
            &keeper,
            &format!("Merged Passkey {} {extension}", donor.uuid),
            "sentinel-donor-extension",
            true,
        );

        let mut empty = login(3, 0, "alice", "https://example.com");
        merge_login_content(&mut empty, &donor);
        assert!(has_passkey(&empty));
        for field in donor
            .fields
            .iter()
            .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
        {
            assert_field(&empty, &field.key, field.value(), true);
        }
        let merged = empty.clone();
        merge_login_content(&mut empty, &donor);
        assert_eq!(empty, merged);

        // A change to just an unknown field still means the complete prefix set differs.
        donor.set_field(extension, "sentinel-changed-extension", true);
        merge_login_content(&mut empty, &donor);
        assert_field(&empty, extension, "sentinel-donor-extension", true);
        assert_field(
            &empty,
            &format!("Merged Passkey {} {PASSKEY_PRIVATE_KEY_PEM}", donor.uuid),
            "sentinel-private-donor",
            true,
        );
    }

    #[test]
    fn merging_identical_content_leaves_the_keeper_unchanged() {
        let mut keeper = login(1, 0, "alice", "https://example.com");
        keeper.set_field("Notes", "sentinel-notes", true);
        keeper.set_field("Password", "sentinel-password", true);
        keeper.set_field("otp", "", true);
        keeper.set_field("Custom", "sentinel-custom", false);
        keeper.set_field(PASSKEY_RELYING_PARTY, "example.com", false);
        keeper
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://www.example.com"]));
        keeper.attachments.push(attachment("same.bin", 1, true));
        let mut donor = keeper.clone();
        donor.uuid = Uuid::from_u128(2);
        let original = keeper.clone();

        merge_login_content(&mut keeper, &donor);

        assert_eq!(keeper, original);
    }

    #[test]
    fn merge_handles_repeated_standard_fields_without_losing_active_values() {
        let mut keeper = login(1, 0, "alice", "https://example.com");
        keeper.set_field("Password", "", false);
        keeper
            .fields
            .push(Field::new("Password", "sentinel-password", true));
        keeper.set_field("Notes", "Keeper notes", false);
        keeper
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://first.example.com"]));
        let mut donor = login(2, 0, "alice", "https://primary.example.com");
        donor.set_field("Password", "sentinel-password", false);
        donor.set_field("Notes", "Donor notes", false);
        donor.fields.push(Field::new("Notes", "Donor notes", true));
        donor
            .fields
            .push(Field::new("Notes", "Extra notes field", true));
        donor
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &["https://last.example.com"]));

        merge_login_content(&mut keeper, &donor);

        assert_field(&keeper, "Password", "sentinel-password", true);
        assert_field(&keeper, "Notes", "Keeper notes\n\nDonor notes", true);
        assert_field(&keeper, "Merged Notes", "Extra notes field", true);
        assert!(keeper.field("Merged Notes (2)").is_none());
        assert_eq!(
            keeper.urls(),
            [
                "https://example.com",
                "https://first.example.com",
                "https://primary.example.com",
                "https://last.example.com"
            ]
        );
    }

    #[test]
    fn later_donor_value_fills_the_empty_keeper_slot() {
        let mut keeper = login(1, 0, "alice", "https://example.com");
        keeper.set_field("Password", "", true);
        let mut donor = keeper.clone();
        donor.uuid = Uuid::from_u128(2);
        donor
            .fields
            .push(Field::new("Password", "sentinel-password", false));
        donor
            .fields
            .push(Field::new("Password", "sentinel-alternate", false));

        merge_login_content(&mut keeper, &donor);

        assert_field(&keeper, "Password", "sentinel-password", true);
        assert_field(&keeper, "Merged Password", "sentinel-alternate", true);
        assert!(keeper.field("Merged Password (2)").is_none());
    }

    #[test]
    fn donor_array_does_not_duplicate_the_keepers_protected_primary() {
        let primary = "https://example.com";
        let extra = "https://portal.example.net";
        let mut keeper = login(1, 0, "alice", primary);
        keeper.set_field("URL", primary, true);
        let mut donor = login(2, 0, "alice", "");
        donor.fields.push(Field::new("URL", primary, false));
        donor
            .fields
            .push(Field::new("URL", "https://secret.example.net", true));
        donor
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &[primary, "", extra, extra]));

        merge_login_content(&mut keeper, &donor);

        assert_field(&keeper, "URL", primary, true);
        assert_field(&keeper, "Merged URL", "https://secret.example.net", true);
        assert_eq!(keeper.string_arrays, [array(ADDITIONAL_URLS_KEY, &[extra])]);
    }

    #[test]
    fn archiving_a_protected_primary_keeps_matching_keeper_urls_active() {
        let url = "https://portal.example.net";
        let mut keeper = login(1, 0, "alice", "https://example.com");
        keeper
            .string_arrays
            .push(array(ADDITIONAL_URLS_KEY, &[url]));
        let mut donor = login(2, 0, "alice", url);
        donor.set_field("URL", url, true);

        merge_login_content(&mut keeper, &donor);

        assert_eq!(keeper.urls(), ["https://example.com", url]);
        assert_field(&keeper, "Merged URL", url, true);
    }
}
