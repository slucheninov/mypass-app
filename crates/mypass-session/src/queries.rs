//! Entry listing, search, sidebar and detail queries over an open database.
//!
//! Visibility rule shared by every query: the generator history group (by its fixed UUID or by the
//! `MyPass.GeneratorHistory` marker) is never visible, and the recycle bin subtree is visible only
//! to the `Deleted` category (and to a group scope that targets the bin itself).
//!
//! Nothing here returns a secret: summaries and details carry flags and metadata only. The
//! password is read in memory for the security audit (compared by SHA-256) and dropped.

use crate::dto::{
    timestamp_ms, AddressDto, AttachmentMeta, CardDto, CardExpiryDto, Category, CategoryCount,
    CustomFieldDto, DuplicateDifferencesDto, DuplicateGroupDto, DuplicateMemberDto, EntryDetailDto,
    EntryQuery, EntrySummary, EntryTypeDto, GroupNode, LinkedAddressDto, PasskeyDetails,
    PasskeyMeta, PersonDto, Scope, SecurityFlag, Sidebar, SignInDto, SortKey, SortOrder, TextBlock,
    TotpDto,
};
use crate::editing::revision_in_group;
use crate::fields::{
    bin_id, is_history_group, parse_address_ids, EntryFields, ADDRESS_FIELDS, ADDRESS_LABELS,
    ADDRESS_PREFIX, CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER, GROUP_EMOJI, NOTES_BODY, OTP,
    PASSKEY_CREATED, PASSKEY_CREDENTIAL_ID, PASSKEY_PREFIX, PASSKEY_RELYING_PARTY,
    PASSKEY_USERNAME, PERSON_ADDRESS_IDS, PERSON_FIELDS, PERSON_PREFIX,
};
use crate::session::SessionError;
use crate::sign_in::sign_in_of;
use mypass_core::card::{card_brand, card_digits, card_last4, parse_card_expiry};
use mypass_core::duplicates::{are_duplicate_logins, duplicate_groups, has_password};
use mypass_core::entry_ext::{EntryExt, EntryType};
use mypass_core::matcher::host_of;
use mypass_core::passkey::{b64url, parse_created, PasskeyRecord};
use mypass_kdbx::{Database, Entry, Group};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// The sidebar order of the smart categories.
const CATEGORY_ORDER: [Category; 13] = [
    Category::All,
    Category::Favorites,
    Category::Codes,
    Category::Passkeys,
    Category::Security,
    Category::Logins,
    Category::Cards,
    Category::People,
    Category::Addresses,
    Category::Notes,
    Category::Files,
    Category::SignIn,
    Category::Deleted,
];

/// A passwords shorter than this is weak.
const MIN_PASSWORD_LEN: usize = 8;
/// A password of a single character class is weak below this length.
const SINGLE_CLASS_MIN_LEN: usize = 12;
/// How many trailing card digits the detail shows.
const CARD_LAST_DIGITS: usize = 4;

struct Item<'a> {
    entry: &'a Entry,
    group_id: Uuid,
    group_name: &'a str,
    in_bin: bool,
}

struct Walk<'a> {
    items: Vec<Item<'a>>,
    /// Ids of the recycle bin group and every group below it.
    bin_groups: HashSet<Uuid>,
}

fn walk(db: &Database) -> Walk<'_> {
    let mut out = Walk {
        items: Vec::new(),
        bin_groups: HashSet::new(),
    };
    walk_group(bin_id(db), &db.root, false, &mut out);
    out
}

fn walk_group<'a>(bin: Option<Uuid>, group: &'a Group, parent_in_bin: bool, out: &mut Walk<'a>) {
    let in_bin = parent_in_bin || bin == Some(group.uuid);
    if in_bin {
        out.bin_groups.insert(group.uuid);
    }
    for entry in &group.entries {
        out.items.push(Item {
            entry,
            group_id: group.uuid,
            group_name: &group.name,
            in_bin,
        });
    }
    for child in group.groups.iter().filter(|g| !is_history_group(g)) {
        walk_group(bin, child, in_bin, out);
    }
}

/// The entries duplicate queries and merges can consider, excluding Deleted and generator history.
pub(crate) fn live_entries(db: &Database) -> impl Iterator<Item = &Entry> {
    walk(db)
        .items
        .into_iter()
        .filter(|item| !item.in_bin)
        .map(|item| item.entry)
}

pub(crate) fn duplicates(db: &Database) -> Vec<DuplicateGroupDto> {
    let walked = walk(db);
    let live = walked.items.iter().filter(|item| !item.in_bin);
    // Find locations in one walk instead of searching the vault for each duplicate member.
    let locations: HashMap<_, _> = live
        .clone()
        .map(|item| {
            (
                std::ptr::from_ref(item.entry),
                (item.group_id, item.group_name),
            )
        })
        .collect();
    duplicate_groups(live.map(|item| item.entry))
        .into_iter()
        .map(|group| DuplicateGroupDto {
            domain: group.domain,
            members: group
                .members
                .into_iter()
                .filter_map(|entry| {
                    let group = locations.get(&std::ptr::from_ref(entry)).copied()?;
                    Some(DuplicateMemberDto {
                        id: entry.uuid.simple().to_string(),
                        title: entry.title().to_owned(),
                        has_password: has_password(entry),
                        modified: timestamp_ms(entry.modified),
                        revision: revision_in_group(entry, Some(group)),
                    })
                })
                .collect(),
        })
        .collect()
}

/// What differs between two possible duplicates. Only a live pair of [`duplicates`] is compared, so
/// the answer cannot be used to test one entry's secrets against another's.
pub(crate) fn duplicate_pair(
    db: &Database,
    left: Uuid,
    right: Uuid,
) -> Result<(&Entry, &Entry), SessionError> {
    // Visit the whole live set once. Either missing ID has the same result and search path.
    let mut found = (None, None);
    for entry in live_entries(db) {
        if entry.uuid == left {
            found.0.get_or_insert(entry);
        }
        if entry.uuid == right {
            found.1.get_or_insert(entry);
        }
    }
    let (Some(left), Some(right)) = found else {
        return Err(SessionError::NotFound);
    };
    // A detail read must resolve the same entry, including with repeated imported UUIDs.
    if !db
        .find_entry(left.uuid)
        .is_some_and(|entry| std::ptr::eq(entry, left))
        || !db
            .find_entry(right.uuid)
            .is_some_and(|entry| std::ptr::eq(entry, right))
    {
        return Err(SessionError::NotFound);
    }
    if !are_duplicate_logins(left, right) {
        return Err(SessionError::InvalidInput(
            "The entries are not duplicates".into(),
        ));
    }
    Ok((left, right))
}

pub(crate) fn duplicate_differences(left: &Entry, right: &Entry) -> DuplicateDifferencesDto {
    let differs = |key: &str| !values_of(left, key).eq(values_of(right, key));
    let mut custom_fields: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for field in left.fields.iter().chain(&right.fields) {
        if !Entry::is_reserved_key(&field.key) && seen.insert(&field.key) && differs(&field.key) {
            custom_fields.push(field.key.clone());
        }
    }
    // The same secret can be written in more than one way, so usable setups compare as parsed.
    let totp = match (left.totp(), right.totp()) {
        (None, None) => differs(OTP),
        (left, right) => left != right,
    };
    DuplicateDifferencesDto {
        password: differs("Password"),
        totp,
        passkey: passkey_values(left) != passkey_values(right),
        notes: differs("Notes") || differs(NOTES_BODY),
        attachments: left.attachments != right.attachments,
        custom_fields,
    }
}

/// The values stored under `key`; an empty value is as good as none.
fn values_of<'a>(entry: &'a Entry, key: &'a str) -> impl Iterator<Item = &'a str> {
    entry
        .fields
        .iter()
        .filter(move |field| field.key == key && !field.value().is_empty())
        .map(|field| field.value())
}

/// Everything stored for a passkey, in a stable order.
fn passkey_values(entry: &Entry) -> Vec<(&str, &str)> {
    let mut values: Vec<_> = entry
        .fields
        .iter()
        .filter(|field| field.key.starts_with(PASSKEY_PREFIX))
        .map(|field| (field.key.as_str(), field.value()))
        .collect();
    values.sort_by_key(|(key, _)| *key);
    values
}

/// Passwords that occur on at least two visible entries, as SHA-256 digests.
struct Audit {
    reused: HashSet<[u8; 32]>,
}

fn digest(password: &str) -> [u8; 32] {
    Sha256::digest(password.as_bytes()).into()
}

impl Audit {
    fn new(items: &[Item<'_>]) -> Self {
        let mut counts: HashMap<[u8; 32], u32> = HashMap::new();
        for item in items.iter().filter(|i| !i.in_bin) {
            if let Some(pw) = item.entry.field("Password").filter(|p| !p.is_empty()) {
                *counts.entry(digest(pw)).or_default() += 1;
            }
        }
        Self {
            reused: counts
                .into_iter()
                .filter(|(_, n)| *n >= 2)
                .map(|(d, _)| d)
                .collect(),
        }
    }

    fn flags(&self, entry: &Entry) -> Vec<SecurityFlag> {
        let mut flags = Vec::new();
        if entry.entry_type() != EntryType::Login {
            return flags;
        }
        let password = entry.field("Password").unwrap_or("");
        if password.is_empty() {
            // A login used through a social sign-in button has no password of its own.
            if sign_in_of(entry).is_none() {
                flags.push(SecurityFlag::EmptyPassword);
            }
        } else {
            if self.reused.contains(&digest(password)) {
                flags.push(SecurityFlag::Reused);
            }
            if is_weak(password) {
                flags.push(SecurityFlag::Weak);
            }
        }
        if entry
            .urls()
            .iter()
            .any(|u| u.trim_start().to_ascii_lowercase().starts_with("http://"))
        {
            flags.push(SecurityFlag::InsecureUrl);
        }
        flags
    }
}

fn is_weak(password: &str) -> bool {
    let len = password.chars().count();
    if len < MIN_PASSWORD_LEN {
        return true;
    }
    let classes = [
        password.chars().any(|c| c.is_lowercase()),
        password.chars().any(|c| c.is_uppercase()),
        password.chars().any(|c| c.is_ascii_digit()),
        password.chars().any(|c| !c.is_alphanumeric()),
    ]
    .into_iter()
    .filter(|present| *present)
    .count();
    classes <= 1 && len < SINGLE_CLASS_MIN_LEN
}

fn in_category(category: Category, item: &Item<'_>, audit: &Audit) -> bool {
    let e = item.entry;
    if category == Category::Deleted {
        return item.in_bin;
    }
    if item.in_bin {
        return false;
    }
    match category {
        Category::All => true,
        Category::Favorites => e.is_favorite(),
        Category::Codes => e.otp_source().is_some(),
        Category::Passkeys => e.has_passkey(),
        Category::Logins => e.entry_type() == EntryType::Login,
        Category::SignIn => e.entry_type() == EntryType::Login && sign_in_of(e).is_some(),
        Category::Addresses => e.entry_type() == EntryType::Address,
        Category::People => e.entry_type() == EntryType::Person,
        Category::Cards => e.entry_type() == EntryType::Card,
        Category::Notes => e.entry_type() == EntryType::Notes,
        Category::Files => e.entry_type() == EntryType::Files,
        Category::Security => !audit.flags(e).is_empty(),
        Category::Deleted => false,
    }
}

fn group_subtree(group: &Group, out: &mut HashSet<Uuid>) {
    out.insert(group.uuid);
    for child in group.groups.iter().filter(|g| !is_history_group(g)) {
        group_subtree(child, out);
    }
}

fn contains_ci(haystack: &str, needle_lower: &str) -> bool {
    haystack.to_lowercase().contains(needle_lower)
}

/// Which fields a search looks at. Never searched in any scope: passwords, TOTP secrets, card
/// number, CVV, protected custom values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchScope {
    /// The in-app search: everything the user can see in the detail pane. Title, username, every
    /// URL, the KeePass notes, `MyPass.NotesBody`, the group name, the 14 address fields of
    /// ADDRESS entries only, the person fields of PERSON entries only (not the address links),
    /// and attachment names.
    App,
    /// The stage 3 browser bridge (`searchEntries`). Only what picking a login to autofill needs:
    /// title, username and every URL (the `URL` field, the `KP2A_URL` array and any `KP2A_URL*`
    /// field). Notes, the group name, address fields and attachment names are never matched, so a
    /// page-adjacent query cannot probe free text or file names the extension has no use for.
    Autofill,
}

/// The one search predicate: a case-insensitive substring, over the fields `scope` allows.
pub fn entry_matches(entry: &Entry, group_name: &str, query: &str, scope: SearchScope) -> bool {
    if query.is_empty() {
        return true;
    }
    let q = query.to_lowercase();
    let hit = |s: &str| contains_ci(s, &q);
    let app = scope == SearchScope::App;
    if hit(entry.title())
        || hit(entry.field("UserName").unwrap_or(""))
        || (app
            && (hit(entry.field("Notes").unwrap_or(""))
                || hit(entry.field(NOTES_BODY).unwrap_or(""))
                || hit(group_name)))
    {
        return true;
    }
    if entry.urls().iter().any(|u| hit(u))
        || entry
            .fields
            .iter()
            .filter(|f| {
                f.key
                    .starts_with(mypass_core::entry_ext::ADDITIONAL_URLS_KEY)
            })
            .any(|f| hit(f.value()))
        || entry
            .string_arrays
            .iter()
            .filter(|a| {
                a.key
                    .starts_with(mypass_core::entry_ext::ADDITIONAL_URLS_KEY)
            })
            .any(|a| a.values.iter().any(|v| hit(v)))
    {
        return true;
    }
    if !app {
        return false;
    }
    if entry.entry_type() == EntryType::Address
        && entry.fields.iter().any(|f| {
            f.key
                .strip_prefix(ADDRESS_PREFIX)
                .is_some_and(|name| ADDRESS_FIELDS.contains(&name))
                && hit(f.value())
        })
    {
        return true;
    }
    if entry.entry_type() == EntryType::Person
        && entry.fields.iter().any(|f| {
            f.key
                .strip_prefix(PERSON_PREFIX)
                .is_some_and(|name| name != PERSON_ADDRESS_IDS && PERSON_FIELDS.contains(&name))
                && hit(f.value())
        })
    {
        return true;
    }
    entry.attachments.iter().any(|a| hit(&a.name))
}

/// The person fields of an entry as stored (no synthesised values); the links as entry ids in
/// order, malformed parts and duplicates dropped. Shared with the editor and the browser bridge.
pub fn person_of(entry: &Entry) -> PersonDto {
    let get = |name: &str| {
        entry
            .field(&format!("{PERSON_PREFIX}{name}"))
            .unwrap_or("")
            .to_owned()
    };
    let ids = entry
        .field(&format!("{PERSON_PREFIX}{PERSON_ADDRESS_IDS}"))
        .map(parse_address_ids)
        .unwrap_or_default();
    PersonDto {
        label: get("label"),
        given_name: get("givenName"),
        family_name: get("familyName"),
        middle_name: get("middleName"),
        email: get("email"),
        birth_date: get("birthDate"),
        address_ids: ids.iter().map(|id| id.simple().to_string()).collect(),
    }
}

/// The Address entries a person links to that exist outside the recycle bin, in the person's
/// order. A missing, deleted or non-address link is skipped silently.
pub fn linked_addresses<'a>(db: &'a Database, person: &Entry) -> Vec<&'a Entry> {
    let Some(text) = person.field(&format!("{PERSON_PREFIX}{PERSON_ADDRESS_IDS}")) else {
        return Vec::new();
    };
    parse_address_ids(text)
        .into_iter()
        .filter_map(|id| db.find_entry(id))
        .filter(|e| e.entry_type() == EntryType::Address && !db.is_in_recycle_bin(e.uuid))
        .collect()
}

/// The 14 address fields of an entry, the label normalised to Home, Work or Other and an empty full
/// name filled from the given and family names. Shared with the browser bridge.
pub fn address_of(entry: &Entry) -> AddressDto {
    let get = |name: &str| {
        entry
            .field(&format!("{ADDRESS_PREFIX}{name}"))
            .unwrap_or("")
            .to_owned()
    };
    let mut label = get("label");
    if !ADDRESS_LABELS.contains(&label.as_str()) {
        label = "Other".into();
    }
    let given = get("givenName");
    let family = get("familyName");
    let mut full_name = get("fullName");
    if full_name.is_empty() {
        // Never split a full name by guessing; join the explicit parts only.
        full_name = [given.as_str(), family.as_str()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
    }
    AddressDto {
        label,
        full_name,
        given_name: given,
        family_name: family,
        organization: get("organization"),
        address_line1: get("addressLine1"),
        address_line2: get("addressLine2"),
        city: get("city"),
        region: get("region"),
        postal_code: get("postalCode"),
        country_code: get("countryCode"),
        country_name: get("countryName"),
        phone: get("phone"),
        email: get("email"),
    }
}

fn subtitle(entry: &Entry) -> String {
    match entry.entry_type() {
        EntryType::Login => {
            let user = entry.field("UserName").unwrap_or("");
            if !user.is_empty() {
                return user.to_owned();
            }
            entry
                .urls()
                .first()
                .map(|u| host_of(u).unwrap_or_else(|| u.clone()))
                .unwrap_or_default()
        }
        EntryType::Address => {
            let a = address_of(entry);
            [a.label.as_str(), a.full_name.as_str(), a.city.as_str()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" \u{b7} ")
        }
        EntryType::Person => {
            let p = person_of(entry);
            let name = p.full_name();
            [name.as_str(), p.email.as_str()]
                .into_iter()
                .filter(|s| !s.is_empty() && *s != entry.title())
                .collect::<Vec<_>>()
                .join(" \u{b7} ")
        }
        EntryType::Card => public_cardholder(entry).to_owned(),
        // Notes are secrets: nothing of them in a list row.
        EntryType::Notes => String::new(),
        EntryType::Files => format!("{} files", entry.attachments.len()),
    }
}

fn count_u32(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn summary(item: &Item<'_>, audit: &Audit) -> EntrySummary {
    let e = item.entry;
    EntrySummary {
        id: e.uuid.simple().to_string(),
        title: e.title().to_owned(),
        subtitle: subtitle(e),
        entry_type: e.entry_type().into(),
        favorite: e.is_favorite(),
        has_totp: e.otp_source().is_some(),
        has_passkey: e.has_passkey(),
        attachment_count: count_u32(e.attachments.len()),
        created: timestamp_ms(e.created),
        modified: timestamp_ms(e.modified),
        accessed: timestamp_ms(e.accessed),
        group_id: item.group_id.simple().to_string(),
        in_recycle_bin: item.in_bin,
        flags: audit.flags(e),
        sign_in_provider: sign_in_of(e).map(|s| s.provider),
        card: card_of(e),
    }
}

/// Lists the entries of `q.scope`, filtered by `q.search` and sorted by `q.sort`.
///
/// A category scope searches inside the category; a group scope with a non-empty search searches
/// the whole vault (like the old app), and never the bin unless the group is in the bin.
/// `scope` is `SearchScope::App` for the in-app command and `SearchScope::Autofill` for the stage 3 bridge.
pub fn list_entries(db: &Database, q: &EntryQuery, scope: SearchScope) -> Vec<EntrySummary> {
    let walked = walk(db);
    let audit = Audit::new(&walked.items);
    let searching = !q.search.is_empty();
    let selected: Vec<&Item<'_>> = match &q.scope {
        Scope::Category { category } => walked
            .items
            .iter()
            .filter(|i| in_category(*category, i, &audit))
            .collect(),
        Scope::Group { group_id } => {
            let Ok(target) = Uuid::parse_str(group_id) else {
                return Vec::new();
            };
            let Some(group) = db.find_group(target) else {
                return Vec::new();
            };
            if is_history_group(group) {
                return Vec::new();
            }
            let target_in_bin = walked.bin_groups.contains(&target);
            let mut subtree = HashSet::new();
            group_subtree(group, &mut subtree);
            walked
                .items
                .iter()
                .filter(|i| {
                    let visible = target_in_bin || !i.in_bin;
                    visible && (searching || subtree.contains(&i.group_id))
                })
                .collect()
        }
    };
    let mut keyed: Vec<(SortData, EntrySummary)> = Vec::new();
    for item in selected {
        if entry_matches(item.entry, item.group_name, &q.search, scope) {
            let row = summary(item, &audit);
            keyed.push((SortData::new(item.entry, &row), row));
        }
    }
    keyed.sort_by(|(a, _), (b, _)| a.compare(b, q.sort, q.order));
    keyed.into_iter().map(|(_, row)| row).collect()
}

/// What [`list_entries`] sorts by, taken once per row.
struct SortData {
    title: String,
    created: i64,
    modified: i64,
    accessed: i64,
    usage_count: u32,
    id: String,
}

impl SortData {
    fn new(entry: &Entry, row: &EntrySummary) -> Self {
        Self {
            title: row.title.to_lowercase(),
            created: entry.created.0,
            modified: entry.modified.0,
            accessed: entry.accessed.0,
            usage_count: entry.usage_count,
            id: row.id.clone(),
        }
    }

    /// The key in the chosen direction, then title A to Z, then id: a total, stable order.
    fn compare(&self, other: &Self, key: SortKey, order: SortOrder) -> std::cmp::Ordering {
        let primary = match key {
            SortKey::Title => self.title.cmp(&other.title),
            SortKey::Created => self.created.cmp(&other.created),
            SortKey::Modified => self.modified.cmp(&other.modified),
            SortKey::Accessed => self.accessed.cmp(&other.accessed),
            SortKey::UsageCount => self.usage_count.cmp(&other.usage_count),
        };
        let primary = match order {
            SortOrder::Ascending => primary,
            SortOrder::Descending => primary.reverse(),
        };
        primary
            .then_with(|| self.title.cmp(&other.title))
            .then_with(|| self.id.cmp(&other.id))
    }
}

fn group_node(group: &Group, bin: Option<Uuid>) -> GroupNode {
    let is_bin = bin == Some(group.uuid);
    let mut children: Vec<GroupNode> = group
        .groups
        .iter()
        .filter(|g| !is_history_group(g))
        .map(|g| group_node(g, bin))
        .collect();
    // Stable: the recycle bin moves behind its siblings, everything else keeps document order.
    children.sort_by_key(|c| c.is_recycle_bin);
    let count = group.entries.len() + children.iter().map(|c| c.count as usize).sum::<usize>();
    GroupNode {
        id: group.uuid.simple().to_string(),
        name: group.name.clone(),
        emoji: group
            .custom(GROUP_EMOJI)
            .filter(|e| !e.is_empty())
            .map(str::to_owned),
        count: count_u32(count),
        is_recycle_bin: is_bin,
        children,
    }
}

/// The category counts and the group tree (the children of the root, recycle bin last).
pub fn sidebar(db: &Database) -> Sidebar {
    let walked = walk(db);
    let audit = Audit::new(&walked.items);
    let categories = CATEGORY_ORDER
        .into_iter()
        .map(|category| CategoryCount {
            category,
            count: count_u32(
                walked
                    .items
                    .iter()
                    .filter(|i| in_category(category, i, &audit))
                    .count(),
            ),
        })
        .collect();
    let bin = bin_id(db);
    let mut groups: Vec<GroupNode> = db
        .root
        .groups
        .iter()
        .filter(|g| !is_history_group(g))
        .map(|g| group_node(g, bin))
        .collect();
    groups.sort_by_key(|g| g.is_recycle_bin);
    Sidebar {
        categories,
        root_group_id: db.root_id().simple().to_string(),
        groups,
        recycle_bin_enabled: db.meta.recycle_bin_enabled,
    }
}

fn public_cardholder(entry: &Entry) -> &str {
    entry
        .fields
        .iter()
        .find(|field| field.key == CARD_HOLDER)
        .filter(|field| !field.protected)
        .map_or("", mypass_kdbx::Field::value)
}

/// What a row and the detail show of a card: never the full number or the CVV.
fn card_of(entry: &Entry) -> Option<CardDto> {
    if entry.entry_type() != EntryType::Card {
        return None;
    }
    let number = entry.field(CARD_NUMBER).unwrap_or("");
    let expiry = entry.field(CARD_EXPIRY).unwrap_or("");
    // `None` for anything but digits, spaces and dashes: an imported field can hold any text, and
    // the end of a text is not the end of a card number.
    let digits = card_digits(number);
    Some(CardDto {
        holder: public_cardholder(entry).to_owned(),
        // A number too short to hide anything shows nothing.
        number_last4: digits
            .as_ref()
            .filter(|digits| digits.len() > CARD_LAST_DIGITS)
            .map(|digits| card_last4(digits).to_owned())
            .unwrap_or_default(),
        brand: digits
            .as_ref()
            .and_then(|digits| card_brand(digits))
            .map(|brand| brand.name().to_owned()),
        has_expiry: !expiry.is_empty(),
        expires: parse_card_expiry(expiry).map(|e| CardExpiryDto {
            month: e.month,
            year: e.year,
        }),
        has_number: !number.is_empty(),
        has_cvv: entry.field(CARD_CVV).is_some_and(|v| !v.is_empty()),
    })
}

/// The flags of a live login and the titles of the other live logins with the same password.
fn warnings(db: &Database, entry: &Entry) -> (Vec<SecurityFlag>, Vec<String>) {
    let walked = walk(db);
    let flags = Audit::new(&walked.items).flags(entry);
    let password = entry.field("Password").unwrap_or("");
    let mut titles: Vec<String> = if flags.contains(&SecurityFlag::Reused) {
        walked
            .items
            .iter()
            .filter(|i| !i.in_bin && i.entry.uuid != entry.uuid)
            .filter(|i| i.entry.field("Password") == Some(password))
            .map(|i| i.entry.title().to_owned())
            .collect()
    } else {
        Vec::new()
    };
    titles.sort_by_cached_key(|t| t.to_lowercase());
    (flags, titles)
}

/// Countries that write the region and the postal code after the city on one line.
const CITY_REGION_POSTAL: [&str; 3] = ["US", "CA", "AU"];

/// The address or person of `entry` as the lines the detail shows and `FieldRef::Block` copies.
/// Empty parts leave no blank lines or stray punctuation.
pub(crate) fn text_block(entry: &Entry) -> TextBlock {
    let join = |parts: &[&str], separator: &str| {
        parts
            .iter()
            .map(|p| p.trim())
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(separator)
    };
    let mut lines = match entry.entry_type() {
        EntryType::Address => {
            let a = address_of(entry);
            let code = a.country_code.trim().to_ascii_uppercase();
            let locality = if CITY_REGION_POSTAL.contains(&code.as_str()) {
                let tail = join(&[&a.region, &a.postal_code], " ");
                vec![join(&[&a.city, &tail], ", ")]
            } else {
                vec![join(&[&a.postal_code, &a.city], " "), a.region.clone()]
            };
            let country = if a.country_name.trim().is_empty() {
                &a.country_code
            } else {
                &a.country_name
            };
            let mut lines = vec![
                a.full_name.clone(),
                a.organization.clone(),
                a.address_line1.clone(),
                a.address_line2.clone(),
            ];
            lines.extend(locality);
            lines.push(country.clone());
            lines
        }
        EntryType::Person => {
            let p = person_of(entry);
            vec![p.full_name(), p.email.clone(), p.birth_date.clone()]
        }
        _ => Vec::new(),
    };
    lines.retain(|line| !line.trim().is_empty());
    TextBlock(lines)
}

/// The secret-free detail of one entry (also for an entry in the bin, flagged `in_recycle_bin`).
/// Protected custom values, the password, TOTP secret, notes body, card number and CVV are never
/// included; only whether they exist.
pub fn entry_detail(db: &Database, id: Uuid) -> Option<EntryDetailDto> {
    let entry = db.find_entry(id)?;
    let group_id = db.parent_of_entry(id)?;
    let group_name = db
        .find_group(group_id)
        .map(|g| g.name.clone())
        .unwrap_or_default();
    let entry_type = entry.entry_type();
    let urls = entry.urls();
    let totp = entry.totp();
    let passkey = passkey_meta(entry);
    let in_recycle_bin = db.is_in_recycle_bin(id);
    let (flags, reused_with) = if in_recycle_bin || entry_type != EntryType::Login {
        (Vec::new(), Vec::new())
    } else {
        warnings(db, entry)
    };
    let has_notes = ["Notes", NOTES_BODY]
        .into_iter()
        .any(|k| entry.field(k).is_some_and(|v| !v.is_empty()));
    let custom_fields = entry
        .fields
        .iter()
        .filter(|f| !Entry::is_reserved_key(&f.key))
        .map(|f| CustomFieldDto {
            key: f.key.clone(),
            protected: f.protected,
            value: (!f.protected).then(|| f.value().to_owned()),
        })
        .collect();
    Some(EntryDetailDto {
        id: id.simple().to_string(),
        title: entry.title().to_owned(),
        entry_type: EntryTypeDto::from(entry_type),
        group_id: group_id.simple().to_string(),
        group_name,
        favorite: entry.is_favorite(),
        created: timestamp_ms(entry.created),
        modified: timestamp_ms(entry.modified),
        username: entry.field("UserName").unwrap_or("").to_owned(),
        url: urls.first().cloned(),
        urls,
        uri_match_mode: entry.uri_match_mode().as_str().to_owned(),
        has_password: entry.field("Password").is_some_and(|p| !p.is_empty()),
        totp_period: totp.as_ref().map(|t| t.period),
        totp_digits: totp.as_ref().map(|t| t.digits),
        passkey,
        address: (entry_type == EntryType::Address).then(|| address_of(entry)),
        person: (entry_type == EntryType::Person).then(|| person_of(entry)),
        person_addresses: if entry_type == EntryType::Person {
            linked_addresses(db, entry)
                .into_iter()
                .map(|a| LinkedAddressDto {
                    id: a.uuid.simple().to_string(),
                    title: a.title().to_owned(),
                    subtitle: subtitle(a),
                })
                .collect()
        } else {
            Vec::new()
        },
        block: text_block(entry),
        card: card_of(entry),
        has_notes,
        custom_fields,
        attachments: entry
            .attachments
            .iter()
            .map(|a| AttachmentMeta {
                name: a.name.clone(),
                size: a.data.len() as f64,
            })
            .collect(),
        history_count: count_u32(entry.history.len()),
        in_recycle_bin,
        flags,
        reused_with,
        sign_in: sign_in_of(entry).map(|s| SignInDto {
            provider: s.provider,
            last_used: s.last_used.map(timestamp_ms),
        }),
    })
}

/// The entry holds passkey key material: a usable passkey (the one `has_passkey` predicate) or
/// a non-empty private key PEM next to a missing or undecodable credential id (a damaged one).
pub fn has_passkey_material(entry: &Entry) -> bool {
    entry.has_passkey() || PasskeyRecord::has_private_key(entry)
}

/// The secret-free passkey metadata of `entry` (relying party, account name, creation time), or
/// `None` when it holds no passkey key material. `usable` is the one `has_passkey` predicate; a
/// damaged passkey (`usable: false`) is shown only so the user can remove it, and counts nowhere
/// (category, badge, bridge, matching). Shared by the detail DTO and the edit model.
pub fn passkey_meta(entry: &Entry) -> Option<PasskeyMeta> {
    has_passkey_material(entry).then(|| PasskeyMeta {
        relying_party: entry.field(PASSKEY_RELYING_PARTY).unwrap_or("").to_owned(),
        username: entry.field(PASSKEY_USERNAME).unwrap_or("").to_owned(),
        created: entry
            .field(PASSKEY_CREATED)
            .and_then(parse_created)
            .map(timestamp_ms),
        usable: entry.has_passkey(),
    })
}

/// An opaque reference to the passkey the editor showed: a truncated SHA-256 of the stored
/// credential id text (domain-separated), so the model carries no `KPEX_PASSKEY_*` value. `None`
/// without passkey key material. Every replace writes a fresh random credential id, so a
/// passkey stored after the editor opened has a different reference.
pub fn passkey_fingerprint(entry: &Entry) -> Option<String> {
    if !has_passkey_material(entry) {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(b"MyPass passkey editor reference v1\0");
    hash.update(entry.field(PASSKEY_CREDENTIAL_ID).unwrap_or("").as_bytes());
    let digest = hash.finalize();
    Some(digest.iter().take(16).map(|b| format!("{b:02x}")).collect())
}

/// The passkey of entry `id` with its credential id, after an explicit click: `NotFound` for an
/// unknown entry, `None` for an entry without a usable passkey. Never the PEM or the user handle.
pub fn passkey_details(db: &Database, id: Uuid) -> Result<Option<PasskeyDetails>, SessionError> {
    let entry = db.find_entry(id).ok_or(SessionError::NotFound)?;
    let Some(meta) = passkey_meta(entry).filter(|m| m.usable) else {
        return Ok(None);
    };
    let Some(credential_id) = PasskeyRecord::credential_id(entry) else {
        return Ok(None);
    };
    Ok(Some(PasskeyDetails {
        relying_party: meta.relying_party,
        username: meta.username,
        created: meta.created,
        credential_id: b64url::encode(&credential_id),
    }))
}

/// The current TOTP code of an entry, from its own `otp` parameters (digits, period, algorithm).
pub fn totp_now(db: &Database, id: Uuid, unix_secs: u64) -> Option<TotpDto> {
    entry_totp_now(db.find_entry(id)?, unix_secs)
}

fn entry_totp_now(entry: &Entry, unix_secs: u64) -> Option<TotpDto> {
    let config = entry.totp()?;
    let code = config.code_at(unix_secs).ok()?;
    Some(TotpDto {
        code,
        expires_at: unix_secs
            .saturating_add(u64::from(config.seconds_remaining(unix_secs)))
            .saturating_mul(1000) as f64,
        period: config.period,
    })
}

/// The current codes of list rows, in the order of `ids`. `None` for an entry that has no code to
/// show in a list: unknown, without a usable secret, or in the recycle bin.
pub fn totps_now(db: &Database, ids: &[String], unix_secs: u64) -> Vec<Option<TotpDto>> {
    let ids: Vec<_> = ids.iter().map(|id| Uuid::parse_str(id).ok()).collect();
    let mut missing: HashSet<_> = ids.iter().flatten().copied().collect();
    let mut codes = HashMap::with_capacity(missing.len());
    if !missing.is_empty() {
        for entry in live_entries(db) {
            if missing.remove(&entry.uuid) {
                codes.insert(entry.uuid, entry_totp_now(entry, unix_secs));
            }
            if missing.is_empty() {
                break;
            }
        }
    }
    ids.into_iter()
        .map(|id| id.and_then(|id| codes.get(&id).cloned().flatten()))
        .collect()
}

// ---- tests ----
#[cfg(test)]
mod tests {
    use super::*;
    use crate::fields::{EntryFields, PASSKEY_CREDENTIAL_ID, PASSKEY_PRIVATE_KEY_PEM};
    use crate::testing::{fast_database, has_passkey_cases};
    use mypass_core::entry_ext::{EntryExt, ENTRY_TYPE_FIELD, GENERATOR_HISTORY_GROUP_UUID};
    use mypass_kdbx::{Attachment, Group, StringArray, Timestamp};

    const NOW: Timestamp = Timestamp(1_700_000_000);

    fn simple(id: Uuid) -> String {
        id.simple().to_string()
    }

    struct Sample {
        db: Database,
        a: Uuid,
        b: Uuid,
        c: Uuid,
        d: Uuid,
        e: Uuid,
        f: Uuid,
        g: Uuid,
        h: Uuid,
        personal: Uuid,
        docs: Uuid,
    }

    fn entry(title: &str) -> Entry {
        let mut e = Entry::new(NOW);
        e.set_field("Title", title, false);
        e
    }

    fn login(title: &str, user: &str, password: &str, url: &str) -> Entry {
        let mut e = entry(title);
        e.set_field("UserName", user, false);
        e.set_field("Password", password, true);
        e.set_field("URL", url, false);
        e
    }

    fn typed(mut e: Entry, kind: &str) -> Entry {
        e.set_field(ENTRY_TYPE_FIELD, kind, false);
        e
    }

    fn attachment(name: &str, bytes: usize) -> Attachment {
        Attachment {
            name: name.into(),
            data: vec![7; bytes],
            protected: false,
        }
    }

    fn sample_database() -> Sample {
        let mut db = fast_database("Sample");
        let root = db.root_id();

        // G is deleted first, so the recycle bin is created before the other groups and is not
        // last in document order.
        let g_entry = login("Old Login", "gone", "oldpassword", "https://old.test");
        let g = g_entry.uuid;
        db.add_entry(root, g_entry, NOW).unwrap();
        db.delete_entry(g, NOW).unwrap();

        let history = {
            let mut grp = Group::new("Password Generator History", NOW);
            grp.uuid = GENERATOR_HISTORY_GROUP_UUID;
            grp
        };
        db.add_group(root, history, NOW).unwrap();
        let personal_group = Group::new("Personal", NOW);
        let personal = personal_group.uuid;
        db.add_group(root, personal_group, NOW).unwrap();
        let docs_group = Group::new("Docs", NOW);
        let docs = docs_group.uuid;
        db.add_group(personal, docs_group, NOW).unwrap();

        let mut a = login("GitHub", "alice", "hunter2", "https://github.com");
        a.set_field("Favorite", "1", false);
        a.set_field("otp", "JBSWY3DPEHPK3PXP", true);
        a.attachments.push(attachment("a.txt", 3));
        a.set_field("MyPass.Address.city", "Lviv", false);
        a.string_arrays.push(StringArray {
            key: "KP2A_URL".into(),
            values: vec!["https://gh.example".into()],
        });
        let a_id = a.uuid;
        db.add_entry(root, a, NOW).unwrap();

        let mut b = login("Passkey Site", "", "", "");
        b.set_field(PASSKEY_CREDENTIAL_ID, "abc", true);
        b.set_field(PASSKEY_PRIVATE_KEY_PEM, "pem", true);
        let b_id = b.uuid;
        db.add_entry(root, b, NOW).unwrap();

        let mut c = typed(entry("Home Address"), "Address");
        c.set_field("MyPass.Address.label", "Home", true);
        c.set_field("MyPass.Address.fullName", "Alice Example", true);
        c.set_field("MyPass.Address.addressLine1", "1 Khreshchatyk", true);
        c.set_field("MyPass.Address.city", "Kyiv", true);
        let c_id = c.uuid;
        db.add_entry(personal, c, NOW).unwrap();

        let mut d = typed(entry("Visa Card"), "Card");
        d.set_field("MyPass.CardholderName", "Alice A", false);
        d.set_field("MyPass.CardNumber", "4111111111111111", true);
        d.set_field("MyPass.ExpiryDate", "12/30", false);
        d.set_field("MyPass.CVV", "7391", true);
        let d_id = d.uuid;
        db.add_entry(personal, d, NOW).unwrap();

        let mut e = typed(entry("Journal"), "Notes");
        e.set_field("MyPass.NotesBody", "secret note text", false);
        let e_id = e.uuid;
        db.add_entry(docs, e, NOW).unwrap();

        let mut f = typed(entry("Documents"), "Files");
        f.attachments.push(attachment("one.pdf", 10));
        f.attachments.push(attachment("two.pdf", 20));
        let f_id = f.uuid;
        db.add_entry(root, f, NOW).unwrap();

        let h = login("Generated", "", "gen-password-1", "");
        let h_id = h.uuid;
        db.add_entry(GENERATOR_HISTORY_GROUP_UUID, h, NOW).unwrap();

        Sample {
            db,
            a: a_id,
            b: b_id,
            c: c_id,
            d: d_id,
            e: e_id,
            f: f_id,
            g,
            h: h_id,
            personal,
            docs,
        }
    }

    fn cat(c: Category, search: &str) -> EntryQuery {
        EntryQuery {
            scope: Scope::Category { category: c },
            search: search.into(),
            sort: SortKey::Title,
            order: SortOrder::Ascending,
        }
    }

    fn ids(list: &[EntrySummary]) -> Vec<String> {
        list.iter().map(|s| s.id.clone()).collect()
    }

    fn titles(list: &[EntrySummary]) -> Vec<String> {
        list.iter().map(|s| s.title.clone()).collect()
    }

    fn search_ids(s: &Sample, text: &str) -> Vec<String> {
        ids(&list_entries(
            &s.db,
            &cat(Category::All, text),
            SearchScope::App,
        ))
    }

    #[test]
    fn category_counts_match_spec() {
        let s = sample_database();
        let counts = sidebar(&s.db).categories;
        let get = |c: Category| counts.iter().find(|x| x.category == c).unwrap().count;
        assert_eq!(get(Category::All), 6);
        assert_eq!(get(Category::Favorites), 1);
        assert_eq!(get(Category::Codes), 1);
        assert_eq!(get(Category::Passkeys), 1);
        assert_eq!(get(Category::SignIn), 0);
        assert_eq!(get(Category::Addresses), 1);
        assert_eq!(get(Category::Cards), 1);
        assert_eq!(get(Category::Notes), 1);
        assert_eq!(get(Category::Files), 1);
        assert_eq!(get(Category::Deleted), 1);
        // GitHub has a weak password; the passkey-only login has an empty one.
        assert_eq!(get(Category::Security), 2);
        assert_eq!(get(Category::Logins), 2);
        assert_eq!(get(Category::People), 0);
        assert_eq!(counts.len(), 13);
    }

    #[test]
    fn card_rows_show_last4_brand_and_expiry_but_never_the_number() {
        let s = sample_database();
        let list = list_entries(&s.db, &cat(Category::All, ""), SearchScope::App);
        let row = |id: Uuid| list.iter().find(|r| r.id == simple(id)).unwrap();
        let card = row(s.d).card.as_ref().unwrap();
        assert_eq!(card.number_last4, "1111");
        assert_eq!(card.brand.as_deref(), Some("Visa"));
        assert!(card.has_expiry);
        assert_eq!(
            card.expires,
            Some(CardExpiryDto {
                month: 12,
                year: 2030
            })
        );
        assert!(card.has_cvv && card.has_number);
        assert!(row(s.a).card.is_none());
        let json = serde_json::to_string(&list).unwrap();
        for secret in ["4111", "7391", "hunter2", "JBSWY3", "secret note"] {
            assert!(!json.contains(secret), "{secret}");
        }
        assert_eq!(entry_detail(&s.db, s.d).unwrap().card.as_ref(), Some(card));
    }

    /// An imported card can hold any text in these fields, protected or not.
    #[test]
    fn a_card_row_never_carries_raw_expiry_or_number_text() {
        for (number, expiry) in [
            ("4111 1111 1111 PIN-hunter", "secret 12/30"),
            ("hunter2", "see note"),
            ("4111111111111111x", "ask Bob"),
        ] {
            let mut e = typed(entry("Imported"), "Card");
            e.set_field(CARD_NUMBER, number, true);
            e.set_field(CARD_EXPIRY, expiry, true);
            let card = card_of(&e).unwrap();
            assert_eq!(card.number_last4, "", "{number}");
            assert_eq!(card.expires, None, "{expiry}");
            assert!(card.has_number);
            let json = serde_json::to_string(&card).unwrap();
            assert!(!json.contains(expiry), "{json}");
        }
    }

    #[test]
    fn a_card_without_a_number_or_with_a_free_text_expiry_says_so() {
        let mut e = typed(entry("Gift"), "Card");
        e.set_field("MyPass.ExpiryDate", "never", false);
        let card = card_of(&e).unwrap();
        assert_eq!((card.brand, card.expires), (None, None));
        assert!(card.has_expiry);
        assert!(!card.has_number && !card.has_cvv);
    }

    #[test]
    fn a_protected_cardholder_is_not_in_passive_card_views() {
        let mut s = sample_database();
        let entry = s.db.find_entry_mut(s.d).unwrap();
        entry.set_field(CARD_HOLDER, "protected-cardholder-sentinel", true);
        let walked = walk(&s.db);
        let item = walked
            .items
            .iter()
            .find(|item| item.entry.uuid == s.d)
            .unwrap();
        let row = summary(item, &Audit::new(&walked.items));
        assert_eq!(row.subtitle, "");
        assert_eq!(row.card.unwrap().holder, "");
        assert_eq!(entry_detail(&s.db, s.d).unwrap().card.unwrap().holder, "");
    }

    #[test]
    fn summaries_carry_the_dates_the_list_sections_need() {
        let mut s = sample_database();
        let e = s.db.find_entry_mut(s.a).unwrap();
        e.created = Timestamp(10);
        e.accessed = Timestamp(30);
        e.modified = Timestamp(20);
        let list = list_entries(&s.db, &cat(Category::Favorites, ""), SearchScope::App);
        let row = &list[0];
        assert_eq!(
            (row.created, row.modified, row.accessed),
            (10_000.0, 20_000.0, 30_000.0)
        );
    }

    #[test]
    fn detail_names_the_other_live_logins_with_the_same_password() {
        let mut db = fast_database("reuse");
        let root = db.root_id();
        let shared = "Str0ng!Passw0rd#2";
        let mut ids = Vec::new();
        for title in ["GitHub", "zoom", "Dropbox", "Binned"] {
            let e = login(title, "u", shared, "https://x.test");
            ids.push(e.uuid);
            db.add_entry(root, e, NOW).unwrap();
        }
        let single = login("Single", "u", "Another!Passw0rd#3", "https://y.test");
        let single_id = single.uuid;
        db.add_entry(root, single, NOW).unwrap();
        db.delete_entry(ids[3], NOW).unwrap();
        let detail = entry_detail(&db, ids[0]).unwrap();
        assert_eq!(detail.flags, [SecurityFlag::Reused]);
        assert_eq!(detail.reused_with, ["Dropbox", "zoom"]);
        let fine = entry_detail(&db, single_id).unwrap();
        assert!(fine.flags.is_empty() && fine.reused_with.is_empty());
        // A deleted login warns about nothing.
        let binned = entry_detail(&db, ids[3]).unwrap();
        assert!(binned.flags.is_empty() && binned.reused_with.is_empty());
        assert!(!serde_json::to_string(&detail).unwrap().contains(shared));
    }

    #[test]
    fn text_block_follows_the_country_and_skips_empty_parts() {
        let block = |fields: &[(&str, &str)]| {
            let mut e = typed(entry("A"), "Address");
            for (k, v) in fields {
                e.set_field(&format!("MyPass.Address.{k}"), v, true);
            }
            text_block(&e).0.clone()
        };
        assert_eq!(
            block(&[
                ("fullName", "Ann Doe"),
                ("addressLine1", "1 Main St"),
                ("city", "Springfield"),
                ("region", "IL"),
                ("postalCode", "62701"),
                ("countryCode", "us"),
                ("countryName", "United States"),
            ]),
            [
                "Ann Doe",
                "1 Main St",
                "Springfield, IL 62701",
                "United States"
            ]
        );
        assert_eq!(
            block(&[
                ("givenName", "Ann"),
                ("familyName", "Doe"),
                ("city", "Kyiv"),
                ("postalCode", "01001"),
                ("countryCode", "UA"),
            ]),
            ["Ann Doe", "01001 Kyiv", "UA"]
        );
        assert_eq!(
            block(&[("city", "Austin"), ("countryCode", "US")]),
            ["Austin", "US"]
        );
        assert!(block(&[]).is_empty());
        let mut p = typed(entry("Me"), "Person");
        p.set_field("MyPass.Person.givenName", "Ann", true);
        p.set_field("MyPass.Person.birthDate", "1990-01-02", true);
        assert_eq!(text_block(&p).0, ["Ann", "1990-01-02"]);
        assert!(text_block(&login("x", "u", "p", "")).0.is_empty());
        assert!(!format!("{:?}", text_block(&p)).contains("Ann"));
    }

    /// The sample vault plus a person linking, in order: a missing id, the live Home Address, a
    /// deleted address and a login (not an address).
    fn with_person(s: &mut Sample) -> Uuid {
        let root = s.db.root_id();
        let gone = typed(entry("Old Address"), "Address");
        let gone_id = gone.uuid;
        s.db.add_entry(root, gone, NOW).unwrap();
        s.db.delete_entry(gone_id, NOW).unwrap();
        let mut p = typed(entry("Me"), "Person");
        p.set_field("MyPass.Person.label", "Me", true);
        p.set_field("MyPass.Person.givenName", "Alice", true);
        p.set_field("MyPass.Person.middleName", "Q", true);
        p.set_field("MyPass.Person.familyName", "Example", true);
        p.set_field("MyPass.Person.email", "alice@example.test", true);
        p.set_field("MyPass.Person.birthDate", "1990-01-02", true);
        let ids = [Uuid::from_u128(42), s.c, gone_id, s.a]
            .map(|id| id.hyphenated().to_string())
            .join(",");
        p.set_field("MyPass.Person.addressIds", &ids, true);
        let id = p.uuid;
        s.db.add_entry(root, p, NOW).unwrap();
        id
    }

    #[test]
    fn person_detail_lists_only_live_linked_addresses_in_order() {
        let mut s = sample_database();
        let id = with_person(&mut s);
        let d = entry_detail(&s.db, id).unwrap();
        assert_eq!(d.entry_type, EntryTypeDto::Person);
        let p = d.person.as_ref().unwrap();
        assert_eq!(p.middle_name, "Q");
        assert_eq!(p.birth_date, "1990-01-02");
        // The stored links are all kept in the person (the editor shows them as they are)...
        assert_eq!(p.address_ids.len(), 4);
        // ...but the detail resolves only the live Address entries.
        assert_eq!(
            d.person_addresses,
            [LinkedAddressDto {
                id: simple(s.c),
                title: "Home Address".into(),
                subtitle: "Home \u{b7} Alice Example \u{b7} Kyiv".into(),
            }]
        );
        assert!(d.address.is_none() && d.custom_fields.is_empty());
        let address = entry_detail(&s.db, s.c).unwrap();
        assert!(address.person.is_none() && address.person_addresses.is_empty());
    }

    #[test]
    fn people_category_counts_persons_and_search_reads_person_fields_not_links() {
        let mut s = sample_database();
        let id = with_person(&mut s);
        let list = list_entries(&s.db, &cat(Category::People, ""), SearchScope::App);
        assert_eq!(ids(&list), [simple(id)]);
        assert_eq!(list[0].entry_type, EntryTypeDto::Person);
        assert_eq!(
            list[0].subtitle,
            "Alice Q Example \u{b7} alice@example.test"
        );
        let counts = sidebar(&s.db).categories;
        let people = counts
            .iter()
            .find(|c| c.category == Category::People)
            .unwrap();
        assert_eq!(people.count, 1);
        assert_eq!(search_ids(&s, "example.test"), [simple(id)]);
        assert_eq!(search_ids(&s, "1990-01-02"), [simple(id)]);
        // The link value is never searched.
        assert!(search_ids(&s, &Uuid::from_u128(42).hyphenated().to_string()).is_empty());
        // A login is never a person, whatever stray person fields it holds.
        s.db.find_entry_mut(s.a)
            .unwrap()
            .set_field("MyPass.Person.email", "zz-stray@x.test", true);
        assert!(search_ids(&s, "zz-stray").is_empty());
        let autofill = list_entries(
            &s.db,
            &cat(Category::All, "alice@example"),
            SearchScope::Autofill,
        );
        assert!(
            autofill.is_empty(),
            "the bridge search never reads person fields"
        );
    }

    #[test]
    fn bin_uuid_pointing_at_the_root_means_no_bin() {
        let mut s = sample_database();
        let root = s.db.root_id();
        s.db.meta.recycle_bin_uuid = Some(root);
        assert_eq!(bin_id(&s.db), None);
        assert!(list_entries(&s.db, &cat(Category::Deleted, ""), SearchScope::App).is_empty());
        let all = list_entries(&s.db, &cat(Category::All, ""), SearchScope::App);
        assert!(all.iter().all(|e| !e.in_recycle_bin));
        assert!(ids(&all).contains(&simple(s.a)));
        assert!(!entry_detail(&s.db, s.a).unwrap().in_recycle_bin);
        let sb = sidebar(&s.db);
        let count = |c: Category| {
            sb.categories
                .iter()
                .find(|x| x.category == c)
                .unwrap()
                .count
        };
        assert_eq!(count(Category::Deleted), 0);
        assert!(sb.groups.iter().all(|g| !g.is_recycle_bin));
    }

    #[test]
    fn sidebar_reports_whether_the_recycle_bin_is_enabled() {
        let mut s = sample_database();
        s.db.meta.recycle_bin_enabled = true;
        assert!(sidebar(&s.db).recycle_bin_enabled);
        s.db.meta.recycle_bin_enabled = false;
        assert!(!sidebar(&s.db).recycle_bin_enabled);
    }

    #[test]
    fn deleted_lists_bin_only() {
        let s = sample_database();
        let list = list_entries(&s.db, &cat(Category::Deleted, ""), SearchScope::App);
        assert_eq!(ids(&list), [simple(s.g)]);
        assert!(list[0].in_recycle_bin);
    }

    #[test]
    fn history_group_entries_never_listed_or_counted() {
        let s = sample_database();
        let h = simple(s.h);
        for c in [
            Category::All,
            Category::Deleted,
            Category::Security,
            Category::Codes,
        ] {
            assert!(!ids(&list_entries(&s.db, &cat(c, ""), SearchScope::App)).contains(&h));
        }
        assert!(!search_ids(&s, "Generated").contains(&h));
        let q = EntryQuery {
            scope: Scope::Group {
                group_id: simple(GENERATOR_HISTORY_GROUP_UUID),
            },
            search: String::new(),
            sort: SortKey::Title,
            order: SortOrder::Ascending,
        };
        assert!(list_entries(&s.db, &q, SearchScope::App).is_empty());
        // Recognised by the marker as well, whatever the UUID.
        let mut db = fast_database("m");
        let root = db.root_id();
        let mut grp = Group::new("Hidden", NOW);
        grp.set_custom(crate::fields::GENERATOR_HISTORY_MARKER, "1");
        let gid = grp.uuid;
        db.add_group(root, grp, NOW).unwrap();
        db.add_entry(gid, entry("x"), NOW).unwrap();
        assert!(list_entries(&db, &cat(Category::All, ""), SearchScope::App).is_empty());
    }

    #[test]
    fn search_matches_title_user_url_group_case_insensitively() {
        let s = sample_database();
        assert_eq!(search_ids(&s, "ALICE"), [simple(s.a), simple(s.c)]);
        assert_eq!(search_ids(&s, "github.com"), [simple(s.a)]);
        assert_eq!(search_ids(&s, "GITHUB"), [simple(s.a)]);
        // The group name matches every entry directly inside that group.
        assert_eq!(search_ids(&s, "docs"), [simple(s.e)]);
        assert_eq!(search_ids(&s, "personal"), [simple(s.c), simple(s.d)]);
    }

    #[test]
    fn search_finds_notes_body() {
        let mut s = sample_database();
        assert_eq!(search_ids(&s, "secret note"), [simple(s.e)]);
        let a = s.a;
        s.db.find_entry_mut(a)
            .unwrap()
            .set_field("Notes", "plain keepass note", true);
        assert_eq!(search_ids(&s, "keepass note"), [simple(s.a)]);
    }

    #[test]
    fn search_finds_kp2a_additional_urls() {
        let s = sample_database();
        assert_eq!(search_ids(&s, "gh.example"), [simple(s.a)]);
        let mut e = entry("Field style");
        e.set_field("KP2A_URL_1", "https://third.example", false);
        assert!(entry_matches(
            &e,
            "",
            "third.example",
            SearchScope::Autofill
        ));
    }

    #[test]
    fn search_finds_address_fields_for_address_entries_only() {
        let s = sample_database();
        assert_eq!(search_ids(&s, "khreshchatyk"), [simple(s.c)]);
        // `MyPass.Address.city=Lviv` sits on a login, so it is not searched.
        assert!(search_ids(&s, "lviv").is_empty());
    }

    #[test]
    fn search_does_not_match_card_number_cvv_or_passwords() {
        let s = sample_database();
        for q in ["4111", "7391", "hunter2", "JBSWY3"] {
            assert!(search_ids(&s, q).is_empty(), "{q}");
        }
    }

    #[test]
    fn app_search_finds_attachment_names_bridge_does_not() {
        let s = sample_database();
        let q = cat(Category::All, "a.txt");
        assert_eq!(
            ids(&list_entries(&s.db, &q, SearchScope::App)),
            [simple(s.a)]
        );
        assert!(list_entries(&s.db, &q, SearchScope::Autofill).is_empty());
    }

    #[test]
    fn app_scope_matches_notes_group_and_address_fields() {
        let s = sample_database();
        let hits = |text: &str| {
            ids(&list_entries(
                &s.db,
                &cat(Category::All, text),
                SearchScope::App,
            ))
        };
        assert_eq!(hits("secret note"), [simple(s.e)]);
        assert_eq!(hits("khreshchatyk"), [simple(s.c)]);
        assert_eq!(hits("docs"), [simple(s.e)]);
        assert_eq!(hits("a.txt"), [simple(s.a)]);
        assert_eq!(hits("github.com"), [simple(s.a)]);
    }

    #[test]
    fn autofill_scope_matches_only_title_username_and_urls() {
        let mut s = sample_database();
        let a = s.a;
        s.db.find_entry_mut(a)
            .unwrap()
            .set_field("Notes", "plain keepass note", true);
        let hits = |text: &str| {
            ids(&list_entries(
                &s.db,
                &cat(Category::All, text),
                SearchScope::Autofill,
            ))
        };
        // Title, username, URL and additional URLs still match.
        assert_eq!(hits("GITHUB"), [simple(s.a)]);
        // `c` also matches "ALICE" in the app scope, through a field autofill does not read.
        assert_eq!(hits("ALICE"), [simple(s.a)]);
        assert_eq!(hits("github.com"), [simple(s.a)]);
        assert_eq!(hits("gh.example"), [simple(s.a)]);
        // Notes, group name, address fields and attachment names do not.
        assert!(hits("secret note").is_empty());
        assert!(hits("plain keepass note").is_empty());
        assert!(hits("docs").is_empty());
        assert!(hits("khreshchatyk").is_empty());
        assert!(hits("a.txt").is_empty());
    }

    #[test]
    fn has_passkey_contract_table() {
        for (fields, expected) in has_passkey_cases() {
            let mut e = Entry::new(NOW);
            for (k, v) in &fields {
                e.set_field(k, v, true);
            }
            assert_eq!(e.has_passkey(), expected, "{fields:?}");
        }
    }

    #[test]
    fn has_passkey_shared_test_extended_with_undecodable_credential_id() {
        let cases = has_passkey_cases();
        // The shared table carries the undecodable and the empty-after-decode rows, both false
        // next to a usable PEM, and the core predicate agrees with `EntryFields` on every row.
        for id in ["!!", ""] {
            assert!(
                cases.iter().any(|(fields, expected)| !expected
                    && fields.contains(&(PASSKEY_CREDENTIAL_ID, id))
                    && fields.contains(&(PASSKEY_PRIVATE_KEY_PEM, "pem"))),
                "{id:?}"
            );
        }
        for (fields, expected) in cases {
            let mut e = Entry::new(NOW);
            for (k, v) in &fields {
                e.set_field(k, v, true);
            }
            assert_eq!(
                mypass_core::passkey::has_passkey(&e),
                expected,
                "{fields:?}"
            );
            assert_eq!(e.has_passkey(), expected, "{fields:?}");
            assert_eq!(
                passkey_meta(&e).is_some_and(|m| m.usable),
                expected,
                "{fields:?}"
            );
        }
    }

    fn sorted(mut v: Vec<String>) -> Vec<String> {
        v.sort();
        v
    }

    #[test]
    fn category_passkeys_requires_usable_passkey_and_excludes_bin_and_history() {
        let (db, expected) = crate::testing::passkey_category_database();
        // The fixture really holds every case (a failed setup step would make this vacuous).
        let mut total = 0;
        let mut stack = vec![&db.root];
        while let Some(g) = stack.pop() {
            total += g.entries.len();
            stack.extend(g.groups.iter());
        }
        assert_eq!(total, 9);
        let listed = list_entries(&db, &cat(Category::Passkeys, ""), SearchScope::App);
        let want = sorted(expected.iter().copied().map(simple).collect());
        assert_eq!(sorted(ids(&listed)), want);
        let count = sidebar(&db)
            .categories
            .into_iter()
            .find(|c| c.category == Category::Passkeys)
            .unwrap()
            .count;
        assert_eq!(count, 2);
        // Search narrows the category.
        let only = list_entries(&db, &cat(Category::Passkeys, "only"), SearchScope::App);
        assert_eq!(ids(&only), [simple(expected[0])]);
    }

    #[test]
    fn category_sign_in_counts_only_live_logins_with_recognised_methods() {
        use crate::sign_in::{set_sign_in_provider, SignInProvider, SIGN_IN_PROVIDER};

        let mut db = fast_database("Sign-in methods");
        let root = db.root_id();
        let with_provider = |title: &str, provider: &str| {
            let mut e = entry(title);
            e.set_field(SIGN_IN_PROVIDER, provider, false);
            e
        };
        let alias = with_provider("Alias login", "twitter");
        let alias_login_id = simple(alias.uuid);
        let mut manual = entry("Manual login");
        set_sign_in_provider(
            &mut manual,
            Some(SignInProvider::Google),
            std::time::UNIX_EPOCH,
        );
        let manual_login_id = simple(manual.uuid);
        let deleted = with_provider("Deleted login", "github");
        let deleted_id = deleted.uuid;
        for e in [
            alias,
            manual,
            with_provider("Unknown login", "unknown"),
            typed(with_provider("Card", "apple"), "Card"),
            deleted,
        ] {
            db.add_entry(root, e, NOW).unwrap();
        }
        db.delete_entry(deleted_id, NOW).unwrap();
        let mut history = Group::new("Password Generator History", NOW);
        history.uuid = GENERATOR_HISTORY_GROUP_UUID;
        db.add_group(root, history, NOW).unwrap();
        db.add_entry(
            GENERATOR_HISTORY_GROUP_UUID,
            with_provider("History login", "facebook"),
            NOW,
        )
        .unwrap();

        let category: Category = serde_json::from_value(serde_json::json!("signIn")).unwrap();
        let listed_ids = ids(&list_entries(&db, &cat(category, ""), SearchScope::App));
        assert_eq!(listed_ids, [alias_login_id, manual_login_id]);

        let categories = sidebar(&db).categories;
        let passkeys_index = categories
            .iter()
            .position(|c| c.category == Category::Passkeys)
            .unwrap();
        let count = categories
            .iter()
            .find(|c| c.category == category)
            .unwrap()
            .count;
        assert_eq!(count, 2);
        assert_eq!(categories[passkeys_index + 1].category, Category::Security);
        let order: Vec<Category> = categories.iter().map(|c| c.category).collect();
        assert_eq!(order, CATEGORY_ORDER);
    }

    #[test]
    fn passkey_badge_on_summaries_matches_the_category() {
        let (db, expected) = crate::testing::passkey_category_database();
        let all = list_entries(&db, &cat(Category::All, ""), SearchScope::App);
        let badged: Vec<String> = all
            .iter()
            .filter(|s| s.has_passkey)
            .map(|s| s.id.clone())
            .collect();
        assert_eq!(
            sorted(badged),
            sorted(expected.into_iter().map(simple).collect())
        );
    }

    #[test]
    fn detail_dto_passkey_meta_has_rp_username_created() {
        let mut db = fast_database("p");
        let root = db.root_id();
        let mut e = entry("pk");
        crate::testing::add_test_passkey(&mut e, true);
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let meta = entry_detail(&db, id).unwrap().passkey.unwrap();
        assert_eq!(
            meta,
            PasskeyMeta {
                relying_party: "example.com".into(),
                username: "alice@example.com".into(),
                created: Some(1_700_000_000_000.0),
                usable: true,
            }
        );
        // The detail never shows a passkey field as a custom field, nor any of its secrets.
        let json = serde_json::to_string(&entry_detail(&db, id).unwrap()).unwrap();
        for secret in [
            crate::testing::TEST_PASSKEY_PEM,
            crate::testing::TEST_PASSKEY_CREDENTIAL_ID,
            crate::testing::TEST_PASSKEY_USER_HANDLE,
            "KPEX_",
        ] {
            assert!(!json.contains(secret), "{secret}");
        }
    }

    #[test]
    fn damaged_passkey_is_shown_as_unusable_and_counts_nowhere() {
        let (db, _) = crate::testing::passkey_category_database();
        let by_title = |t: &str| {
            db.root
                .entries
                .iter()
                .find(|e| e.title() == t)
                .unwrap()
                .uuid
        };
        // A private key with an undecodable or an empty credential id: damaged, shown.
        for title in ["Malformed ID", "Empty ID"] {
            let id = by_title(title);
            let meta = entry_detail(&db, id).unwrap().passkey.unwrap();
            assert!(!meta.usable, "{title}");
            assert_eq!(meta.relying_party, "example.com");
            assert_eq!(passkey_details(&db, id).unwrap(), None, "{title}");
            assert!(passkey_fingerprint(db.find_entry(id).unwrap()).is_some());
        }
        // No key material: nothing to show.
        for title in ["Missing key", "Empty key"] {
            let id = by_title(title);
            assert_eq!(entry_detail(&db, id).unwrap().passkey, None, "{title}");
            assert!(passkey_fingerprint(db.find_entry(id).unwrap()).is_none());
        }
        // Usable ones say so; the damaged ones carry no badge.
        let only = by_title("Passkey only");
        assert!(entry_detail(&db, only).unwrap().passkey.unwrap().usable);
        let all = list_entries(&db, &cat(Category::All, ""), SearchScope::App);
        let badge = |id: Uuid| all.iter().find(|s| s.id == simple(id)).unwrap().has_passkey;
        assert!(badge(only));
        assert!(!badge(by_title("Malformed ID")) && !badge(by_title("Empty ID")));
    }

    #[test]
    fn passkey_fingerprint_follows_the_credential_id_and_hides_it() {
        let mut e = entry("pk");
        crate::testing::add_test_passkey(&mut e, true);
        let first = passkey_fingerprint(&e).unwrap();
        assert_eq!(first.len(), 32);
        assert!(!first.contains(crate::testing::TEST_PASSKEY_CREDENTIAL_ID));
        // Stable for the same passkey, different after a replace (a new credential id).
        assert_eq!(passkey_fingerprint(&e.clone()), Some(first.clone()));
        e.set_field(PASSKEY_CREDENTIAL_ID, "BAUGBwgJCgs", true);
        assert_ne!(passkey_fingerprint(&e).unwrap(), first);
        assert_eq!(passkey_fingerprint(&entry("none")), None);
    }

    #[test]
    fn passkey_details_never_contain_private_key() {
        let mut db = fast_database("p");
        let root = db.root_id();
        let mut e = entry("pk");
        crate::testing::add_test_passkey(&mut e, true);
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let details = passkey_details(&db, id).unwrap().unwrap();
        assert_eq!(details.relying_party, "example.com");
        assert_eq!(details.username, "alice@example.com");
        assert_eq!(details.created, Some(1_700_000_000_000.0));
        assert_eq!(
            details.credential_id,
            crate::testing::TEST_PASSKEY_CREDENTIAL_ID
        );
        let json = serde_json::to_string(&details).unwrap();
        for secret in [
            "BEGIN",
            "PRIVATE",
            "TestPasskeyBodyXyz",
            crate::testing::TEST_PASSKEY_PEM,
            crate::testing::TEST_PASSKEY_USER_HANDLE,
            "dXNlci1oYW5kbGU",
        ] {
            assert!(!json.contains(secret), "{secret}");
        }
        let keys: Vec<String> = serde_json::to_value(&details)
            .unwrap()
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        assert_eq!(
            sorted(keys),
            ["created", "credentialId", "relyingParty", "username"]
        );
    }

    #[test]
    fn passkey_details_credential_id_is_canonical_base64url() {
        // A KeePassXC-style padded / standard-alphabet id reads leniently and shows canonically.
        let mut db = fast_database("p");
        let root = db.root_id();
        let mut e = entry("pk");
        crate::testing::add_test_passkey(&mut e, false);
        e.set_field(PASSKEY_CREDENTIAL_ID, "+/8=", true);
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        assert_eq!(
            passkey_details(&db, id).unwrap().unwrap().credential_id,
            "-_8"
        );
    }

    #[test]
    fn passkey_details_for_keepassxc_passkey_has_no_created_date() {
        let mut db = fast_database("p");
        let root = db.root_id();
        let mut e = entry("pk");
        crate::testing::add_test_passkey(&mut e, false);
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let details = passkey_details(&db, id).unwrap().unwrap();
        assert_eq!(details.created, None);
        assert_eq!(details.relying_party, "example.com");
        assert_eq!(
            entry_detail(&db, id).unwrap().passkey.unwrap().created,
            None
        );
    }

    #[test]
    fn passkey_details_none_for_entry_without_passkey_and_not_found_for_unknown() {
        let s = sample_database();
        // `a` has no passkey; `b` has one with the minimal fixture fields.
        assert_eq!(passkey_details(&s.db, s.a).unwrap(), None);
        assert!(passkey_details(&s.db, s.b).unwrap().is_some());
        let (db, _) = crate::testing::passkey_category_database();
        // An entry with a PEM but an undecodable credential id is not a passkey here either.
        let malformed = db
            .root
            .entries
            .iter()
            .find(|e| e.title() == "Malformed ID")
            .unwrap()
            .uuid;
        assert_eq!(passkey_details(&db, malformed).unwrap(), None);
        assert!(matches!(
            passkey_details(&s.db, Uuid::new_v4()),
            Err(SessionError::NotFound)
        ));
    }

    #[test]
    fn search_in_deleted_scope_searches_bin_only() {
        let s = sample_database();
        assert_eq!(
            ids(&list_entries(
                &s.db,
                &cat(Category::Deleted, "old login"),
                SearchScope::App
            )),
            [simple(s.g)]
        );
        assert!(search_ids(&s, "old login").is_empty());
        assert!(
            list_entries(&s.db, &cat(Category::Deleted, "github"), SearchScope::App).is_empty()
        );
    }

    #[test]
    fn group_scope_lists_subtree() {
        let s = sample_database();
        let group = |id: Uuid, search: &str| EntryQuery {
            scope: Scope::Group {
                group_id: simple(id),
            },
            search: search.into(),
            sort: SortKey::Title,
            order: SortOrder::Ascending,
        };
        assert_eq!(
            titles(&list_entries(
                &s.db,
                &group(s.personal, ""),
                SearchScope::App
            )),
            ["Home Address", "Journal", "Visa Card"]
        );
        assert_eq!(
            titles(&list_entries(&s.db, &group(s.docs, ""), SearchScope::App)),
            ["Journal"]
        );
        // Searching inside a group searches the whole vault, like the old app.
        assert_eq!(
            ids(&list_entries(
                &s.db,
                &group(s.docs, "github"),
                SearchScope::App
            )),
            [simple(s.a)]
        );
        // The bin group lists its entries; a bad id lists nothing.
        let bin = s.db.meta.recycle_bin_uuid.unwrap();
        assert_eq!(
            ids(&list_entries(&s.db, &group(bin, ""), SearchScope::App)),
            [simple(s.g)]
        );
        let bad = EntryQuery {
            scope: Scope::Group {
                group_id: "nope".into(),
            },
            search: String::new(),
            sort: SortKey::Title,
            order: SortOrder::Ascending,
        };
        assert!(list_entries(&s.db, &bad, SearchScope::App).is_empty());
    }

    #[test]
    fn sort_title_is_case_insensitive_and_title_and_modified_reverse() {
        let mut db = fast_database("s");
        let root = db.root_id();
        let mut ids_by_title = Vec::new();
        for (title, modified) in [("b", 100), ("A", 300), ("c", 200)] {
            let mut e = entry(title);
            e.modified = Timestamp(modified);
            ids_by_title.push(e.uuid);
            db.add_entry(root, e, NOW).unwrap();
        }
        // add_entry may touch times; pin them explicitly.
        for (id, modified) in ids_by_title.iter().zip([100, 300, 200]) {
            db.find_entry_mut(*id).unwrap().modified = Timestamp(modified);
        }
        let mut q = cat(Category::All, "");
        assert_eq!(
            titles(&list_entries(&db, &q, SearchScope::App)),
            ["A", "b", "c"]
        );
        q.sort = SortKey::Modified;
        q.order = SortOrder::Descending;
        let list = list_entries(&db, &q, SearchScope::App);
        assert_eq!(titles(&list), ["A", "c", "b"]);
        assert_eq!(list[0].modified, 300_000.0);
        q.order = SortOrder::Ascending;
        assert_eq!(
            titles(&list_entries(&db, &q, SearchScope::App)),
            ["b", "c", "A"]
        );
        q.sort = SortKey::Title;
        q.order = SortOrder::Descending;
        assert_eq!(
            titles(&list_entries(&db, &q, SearchScope::App)),
            ["c", "b", "A"]
        );
    }

    /// One entry per row: title, created, accessed, usage count. Times are pinned after
    /// `add_entry`, which may set them.
    fn usage_database(rows: &[(&str, i64, i64, u32)]) -> (Database, Vec<Uuid>) {
        let mut db = fast_database("s");
        let root = db.root_id();
        let mut ids = Vec::new();
        for (title, ..) in rows {
            let e = entry(title);
            ids.push(e.uuid);
            db.add_entry(root, e, NOW).unwrap();
        }
        for (id, (_, created, accessed, usage)) in ids.iter().zip(rows) {
            let e = db.find_entry_mut(*id).unwrap();
            e.created = Timestamp(*created);
            e.accessed = Timestamp(*accessed);
            e.usage_count = *usage;
        }
        (db, ids)
    }

    #[test]
    fn sort_by_created_accessed_and_usage_in_both_directions() {
        let (db, _) = usage_database(&[("b", 100, 500, 3), ("A", 300, 400, 9), ("c", 200, 600, 1)]);
        let mut q = cat(Category::All, "");
        let list = |q: &EntryQuery| titles(&list_entries(&db, q, SearchScope::App));
        let cases = [
            (SortKey::Created, ["A", "c", "b"]),
            (SortKey::Accessed, ["c", "b", "A"]),
            (SortKey::UsageCount, ["A", "b", "c"]),
        ];
        for (key, newest_first) in cases {
            q.sort = key;
            q.order = SortOrder::Descending;
            assert_eq!(list(&q), newest_first, "{key:?} descending");
            q.order = SortOrder::Ascending;
            let mut oldest_first = newest_first;
            oldest_first.reverse();
            assert_eq!(list(&q), oldest_first, "{key:?} ascending");
        }
    }

    #[test]
    fn sort_ties_fall_back_to_title_then_id_in_either_direction() {
        // Every entry has the same usage; two share a title, so only the id can order them.
        let (db, ids) = usage_database(&[
            ("same", 1, 1, 4),
            ("Alpha", 1, 1, 4),
            ("same", 1, 1, 4),
            ("beta", 1, 1, 4),
        ]);
        let mut dupes = vec![simple(ids[0]), simple(ids[2])];
        dupes.sort();
        let mut q = cat(Category::All, "");
        q.sort = SortKey::UsageCount;
        for order in [SortOrder::Ascending, SortOrder::Descending] {
            q.order = order;
            let list = list_entries(&db, &q, SearchScope::App);
            assert_eq!(
                titles(&list),
                ["Alpha", "beta", "same", "same"],
                "{order:?}"
            );
            let tail: Vec<String> = list[2..].iter().map(|s| s.id.clone()).collect();
            assert_eq!(tail, dupes, "{order:?}");
        }
        q.sort = SortKey::Title;
        q.order = SortOrder::Descending;
        let list = list_entries(&db, &q, SearchScope::App);
        assert_eq!(titles(&list), ["same", "same", "beta", "Alpha"]);
        let head: Vec<String> = list[..2].iter().map(|s| s.id.clone()).collect();
        assert_eq!(head, dupes);
    }

    #[test]
    fn subtitle_rules() {
        let s = sample_database();
        let list = list_entries(&s.db, &cat(Category::All, ""), SearchScope::App);
        let sub = |id: Uuid| {
            list.iter()
                .find(|x| x.id == simple(id))
                .unwrap()
                .subtitle
                .clone()
        };
        assert_eq!(sub(s.a), "alice");
        assert_eq!(sub(s.c), "Home \u{b7} Alice Example \u{b7} Kyiv");
        assert_eq!(sub(s.d), "Alice A");
        assert_eq!(sub(s.e), "");
        assert_eq!(sub(s.f), "2 files");
        // A login without a username falls back to the URL host.
        let mut db = fast_database("u");
        let root = db.root_id();
        db.add_entry(
            root,
            login("x", "", "pw", "https://www.example.com/path"),
            NOW,
        )
        .unwrap();
        let l = list_entries(&db, &cat(Category::All, ""), SearchScope::App);
        assert_eq!(l[0].subtitle, "www.example.com");
    }

    #[test]
    fn summary_fields() {
        let s = sample_database();
        let list = list_entries(&s.db, &cat(Category::All, ""), SearchScope::App);
        let a = list.iter().find(|x| x.id == simple(s.a)).unwrap();
        assert!(a.favorite && a.has_totp && !a.has_passkey);
        assert_eq!(a.attachment_count, 1);
        assert_eq!(a.entry_type, EntryTypeDto::Login);
        assert_eq!(a.group_id, simple(s.db.root_id()));
        assert!(!a.in_recycle_bin);
        let b = list.iter().find(|x| x.id == simple(s.b)).unwrap();
        assert!(b.has_passkey);
        let c = list.iter().find(|x| x.id == simple(s.c)).unwrap();
        assert_eq!(c.entry_type, EntryTypeDto::Address);
    }

    #[test]
    fn detail_dto_contains_no_secret_values() {
        let mut s = sample_database();
        let mut rec = login("Rec", "u", "pw-rec-1", "https://rec.test");
        rec.set_field("Recovery", "zz-secret-zz", true);
        let rec_id = rec.uuid;
        let root = s.db.root_id();
        s.db.add_entry(root, rec, NOW).unwrap();

        for id in [s.a, s.d, s.e, rec_id] {
            let detail = entry_detail(&s.db, id).unwrap();
            let json = serde_json::to_string(&detail).unwrap();
            for secret in [
                "hunter2",
                "JBSWY3DPEHPK3PXP",
                "4111111111111111",
                "7391",
                "secret note text",
                "zz-secret-zz",
                "pw-rec-1",
            ] {
                assert!(!json.contains(secret), "{secret} leaked in {json}");
            }
        }
        let a = entry_detail(&s.db, s.a).unwrap();
        assert!(a.has_password);
        assert_eq!(a.title, "GitHub");
        assert_eq!(a.username, "alice");
        assert_eq!(a.url.as_deref(), Some("https://github.com"));
        assert_eq!(a.urls, ["https://github.com", "https://gh.example"]);
        assert_eq!(a.uri_match_mode, "registrable-domain");
        assert_eq!(a.totp_period, Some(30));
        assert_eq!(a.totp_digits, Some(6));
        assert_eq!(
            a.attachments,
            [AttachmentMeta {
                name: "a.txt".into(),
                size: 3.0
            }]
        );
        assert_eq!(a.group_name, "Sample");
        assert!(a.favorite && !a.in_recycle_bin);
        // The stray address-named field is reserved, so it is not a custom field row.
        assert!(a.custom_fields.is_empty());

        let d = entry_detail(&s.db, s.d).unwrap();
        let card = d.card.unwrap();
        assert_eq!(card.number_last4, "1111");
        assert_eq!(card.holder, "Alice A");
        assert!(card.has_expiry);
        assert!(card.has_cvv);

        let e = entry_detail(&s.db, s.e).unwrap();
        assert!(e.has_notes);

        let r = entry_detail(&s.db, rec_id).unwrap();
        assert_eq!(r.custom_fields.len(), 1);
        assert_eq!(r.custom_fields[0].key, "Recovery");
        assert!(r.custom_fields[0].protected);
        assert_eq!(r.custom_fields[0].value, None);

        let c = entry_detail(&s.db, s.c).unwrap();
        let addr = c.address.unwrap();
        assert_eq!(addr.label, "Home");
        assert_eq!(addr.city, "Kyiv");

        let b = entry_detail(&s.db, s.b).unwrap();
        assert!(b.passkey.is_some());
        let g = entry_detail(&s.db, s.g).unwrap();
        assert!(g.in_recycle_bin);
    }

    #[test]
    fn detail_for_missing_id_is_none() {
        let s = sample_database();
        assert!(entry_detail(&s.db, Uuid::new_v4()).is_none());
        assert!(totp_now(&s.db, Uuid::new_v4(), 0).is_none());
    }

    #[test]
    fn totp_now_uses_otpauth_params() {
        let mut db = fast_database("t");
        let root = db.root_id();
        let mut e = entry("otp");
        e.set_field(
            "otp",
            "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256",
            true,
        );
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let t = totp_now(&db, id, 1_700_000_000).unwrap();
        assert_eq!(t.period, 60);
        assert_eq!(t.code.len(), 8);
        assert_eq!(
            t.expires_at,
            ((1_700_000_000_u64 / 60 + 1) * 60 * 1000) as f64
        );
        let detail = entry_detail(&db, id).unwrap();
        assert_eq!(
            (detail.totp_period, detail.totp_digits),
            (Some(60), Some(8))
        );
        // An entry without otp has no code.
        let plain = entry("plain");
        let plain_id = plain.uuid;
        db.add_entry(root, plain, NOW).unwrap();
        assert!(totp_now(&db, plain_id, 0).is_none());
    }

    #[test]
    fn security_flags() {
        let mut db = fast_database("sec");
        let root = db.root_id();
        let mut add = |e: Entry| {
            let id = e.uuid;
            db.add_entry(root, e, NOW).unwrap();
            id
        };
        let r1 = add(login("r1", "u", "samepass99", "https://r1.test"));
        let r2 = add(login("r2", "u", "samepass99", "https://r2.test"));
        let weak = add(login("weak", "u", "abc", "https://w.test"));
        let empty = add(login("empty", "u", "", "https://e.test"));
        let insecure = add(login("insecure", "u", "Str0ng!Passw0rd#1", "http://x.test"));
        let fine = add(login("fine", "u", "Str0ng!Passw0rd#2", "https://f.test"));
        let list = list_entries(&db, &cat(Category::All, ""), SearchScope::App);
        let flags = |id: Uuid| {
            list.iter()
                .find(|x| x.id == simple(id))
                .unwrap()
                .flags
                .clone()
        };
        assert_eq!(flags(r1), [SecurityFlag::Reused]);
        assert_eq!(flags(r2), [SecurityFlag::Reused]);
        assert_eq!(flags(weak), [SecurityFlag::Weak]);
        assert_eq!(flags(empty), [SecurityFlag::EmptyPassword]);
        assert_eq!(flags(insecure), [SecurityFlag::InsecureUrl]);
        assert!(flags(fine).is_empty());
    }

    #[test]
    fn weak_rule_boundaries() {
        let weak = |pw: &str| {
            let mut db = fast_database("w");
            let root = db.root_id();
            db.add_entry(root, login("x", "u", pw, "https://x.test"), NOW)
                .unwrap();
            list_entries(&db, &cat(Category::All, ""), SearchScope::App)[0]
                .flags
                .contains(&SecurityFlag::Weak)
        };
        assert!(weak("1234567"));
        assert!(!weak("a1b2c3d4"));
        assert!(weak("abcdefgh"));
        assert!(weak("abcdefghijk"));
        assert!(!weak("abcdefghijkl"));
        assert!(weak("aaaaaaaaa"));
    }

    #[test]
    fn security_scope_lists_only_flagged() {
        let mut db = fast_database("sec2");
        let root = db.root_id();
        db.add_entry(root, login("weak", "u", "abc", "https://w.test"), NOW)
            .unwrap();
        db.add_entry(
            root,
            login("fine", "u", "Str0ng!Passw0rd#2", "https://f.test"),
            NOW,
        )
        .unwrap();
        let list = list_entries(&db, &cat(Category::Security, ""), SearchScope::App);
        assert_eq!(titles(&list), ["weak"]);
    }

    #[test]
    fn sidebar_group_tree_counts_and_bin_last_and_history_omitted() {
        let s = sample_database();
        let sb = sidebar(&s.db);
        assert_eq!(sb.root_group_id, simple(s.db.root_id()));
        let names: Vec<_> = sb.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["Personal", "Recycle Bin"]);
        let personal = &sb.groups[0];
        assert_eq!(personal.count, 3);
        assert!(!personal.is_recycle_bin);
        assert_eq!(personal.children.len(), 1);
        assert_eq!(personal.children[0].name, "Docs");
        assert_eq!(personal.children[0].count, 1);
        let bin = &sb.groups[1];
        assert!(bin.is_recycle_bin);
        assert_eq!(bin.count, 1);
        let mut db = s.db.clone();
        db.find_group_mut(s.personal)
            .unwrap()
            .set_custom(crate::fields::GROUP_EMOJI, "\u{1F3E0}");
        assert_eq!(sidebar(&db).groups[0].emoji.as_deref(), Some("\u{1F3E0}"));
    }

    #[test]
    fn reserved_keys_cover_all_app_fields() {
        for key in [
            "Password",
            "otp",
            "MyPass.CVV",
            "KPEX_PASSKEY_USERNAME",
            "Favorite",
            "KP2A_URL",
            "KP2A_URL_1",
            "MyPass.URIMatchMode",
            "MyPass.EntryType",
            "MyPass.Address.city",
            "MyPass.SignIn.provider",
            "MyPass.SignIn.lastUsed",
            "MyPass.SignIn.host",
            "MyPass.SignIn.edited",
        ] {
            assert!(Entry::is_reserved_key(key), "{key}");
        }
        assert!(!Entry::is_reserved_key("Recovery"));
        assert!(!Entry::is_reserved_key("MyPass.Address.nonsense"));
    }

    #[test]
    fn passkey_created_unparseable_is_none() {
        let mut db = fast_database("p");
        let root = db.root_id();
        let mut e = entry("pk");
        e.set_field(PASSKEY_CREDENTIAL_ID, "abc", true);
        e.set_field(PASSKEY_PRIVATE_KEY_PEM, "pem", true);
        e.set_field(
            crate::fields::PASSKEY_CREATED,
            "2023-11-14T22:13:20Z",
            false,
        );
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let created = |db: &Database| entry_detail(db, id).unwrap().passkey.unwrap().created;
        assert_eq!(created(&db), Some(1_700_000_000_000.0));
        db.find_entry_mut(id).unwrap().set_field(
            crate::fields::PASSKEY_CREATED,
            "2023-02-31T00:00:00Z",
            false,
        );
        assert_eq!(created(&db), None);
    }

    #[test]
    fn address_entry_uses_given_and_family_name_when_full_name_is_empty() {
        let mut db = fast_database("a");
        let root = db.root_id();
        let mut e = typed(entry("addr"), "Address");
        e.set_field("MyPass.Address.givenName", "Ann", true);
        e.set_field("MyPass.Address.familyName", "Lee", true);
        e.set_field("MyPass.Address.label", "Vacation", true);
        let id = e.uuid;
        db.add_entry(root, e, NOW).unwrap();
        let d = entry_detail(&db, id).unwrap().address.unwrap();
        assert_eq!(d.full_name, "Ann Lee");
        assert_eq!(d.label, "Other");
        assert_eq!(
            entry_detail(&db, id).unwrap().entry_type,
            EntryTypeDto::Address
        );
        assert_eq!(
            list_entries(&db, &cat(Category::All, ""), SearchScope::App)[0].subtitle,
            "Other \u{b7} Ann Lee"
        );
        assert_eq!(e_type(&db, id), mypass_core::entry_ext::EntryType::Address);
    }

    fn e_type(db: &Database, id: Uuid) -> mypass_core::entry_ext::EntryType {
        db.find_entry(id).unwrap().entry_type()
    }
}
