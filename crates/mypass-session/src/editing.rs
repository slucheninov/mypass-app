//! Lossless entry editing, entry and group operations, attachments and history restore.
//!
//! The editor works on an [`EntryEditModel`], the plain values of one entry (the one sanctioned
//! place where secrets cross into the webview, see `dto.rs`). Saving applies the model to the
//! stored entry *field by field*, so everything the editor does not own survives: passkey fields,
//! `KP2A_URL` arrays, unknown custom fields, protection flags set by another KeePass client, and
//! attachments beyond today's limits. Every real change goes through `Database::update_entry`, so
//! it snapshots history (trimmed to the vault's `history_max_*`); a save that changes nothing is
//! `Ok` and records nothing.
//!
//! Protection flags of the app's own fields follow the Swift app (the on-disk contract shared with
//! KeePassXC users): password, TOTP, card number, CVV and every address field are protected; user
//! name, URL, notes, the notes body, card holder and expiry are not. An existing field keeps the
//! flag it already has.

use crate::dto::{
    timestamp_ms, AddressDto, AttachmentMeta, AttachmentOp, CardEdit, CustomFieldEdit,
    EntryEditModel, EntryMergeRequest, EntryTypeDto, FieldRef, HistoryItem, HistoryReveal,
    PersonDto, SignInEdit,
};
use crate::fields::{
    bin_id, is_valid_birth_date, require_not_history, EntryFields, ADDRESS_FIELDS, ADDRESS_LABELS,
    ADDRESS_PREFIX, CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER, FAVORITE, GROUP_EMOJI,
    NOTES_BODY, OTP, PERSON_ADDRESS_IDS, PERSON_FIELDS, PERSON_PREFIX,
};
use crate::queries::{
    has_passkey_material, live_entries, passkey_fingerprint, passkey_meta, person_of, text_block,
    totp_now,
};
use crate::session::{SessionError, VaultSession};
use crate::sign_in::{
    forget_sign_in_use, set_sign_in_provider, sign_in_of, SignInProvider, SIGN_IN_PROVIDER,
};
use mypass_core::duplicates::{are_duplicate_logins, merge_login_content};
use mypass_core::entry_ext::{
    is_sign_in_field, EntryExt, EntryType, UriMatchMode, ENTRY_TYPE_FIELD,
};
use mypass_core::passkey::PasskeyRecord;
use mypass_core::TotpConfig;
use mypass_kdbx::{Attachment, Database, Entry, Group};
use std::collections::HashSet;
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

/// Address entries a person may link to.
pub const MAX_PERSON_ADDRESSES: usize = 64;

/// Attachments an entry may hold; only further adds are refused beyond it.
pub const MAX_ATTACHMENTS_PER_ENTRY: usize = 8;
/// The largest attachment file that can be added.
pub const MAX_ATTACHMENT_BYTES: usize = 5 * 1024 * 1024;

fn io_error(e: &std::io::Error) -> SessionError {
    SessionError::Io(e.to_string())
}

fn parse_id(text: &str) -> Result<Uuid, SessionError> {
    Uuid::parse_str(text).map_err(|_| SessionError::InvalidInput("malformed id".into()))
}

fn count_u32(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn core_type(kind: EntryTypeDto) -> EntryType {
    match kind {
        EntryTypeDto::Login => EntryType::Login,
        EntryTypeDto::Address => EntryType::Address,
        EntryTypeDto::Person => EntryType::Person,
        EntryTypeDto::Card => EntryType::Card,
        EntryTypeDto::Notes => EntryType::Notes,
        EntryTypeDto::Files => EntryType::Files,
    }
}

/// The stored value of the type marker; `None` for a login (the field is absent).
fn type_marker(kind: EntryTypeDto) -> Option<&'static str> {
    match kind {
        EntryTypeDto::Login => None,
        EntryTypeDto::Address => Some("Address"),
        EntryTypeDto::Person => Some("Person"),
        EntryTypeDto::Card => Some("Card"),
        EntryTypeDto::Notes => Some("Notes"),
        EntryTypeDto::Files => Some("Files"),
    }
}

/// The field that holds the free text of an entry: the notes body of a notes entry, `Notes`
/// otherwise.
fn notes_key(kind: EntryType) -> &'static str {
    if kind == EntryType::Notes {
        NOTES_BODY
    } else {
        "Notes"
    }
}

fn find_entry(db: &Database, id: Uuid) -> Result<&Entry, SessionError> {
    db.find_entry(id).ok_or(SessionError::NotFound)
}

fn require_group(db: &Database, id: Uuid) -> Result<&Group, SessionError> {
    db.find_group(id).ok_or(SessionError::NotFound)
}

// ---- the model ----

/// Pure defaults for a new entry of `entry_type` in `group_id`; changes nothing in the vault.
pub fn new_model(entry_type: EntryTypeDto, group_id: Uuid) -> EntryEditModel {
    EntryEditModel {
        id: None,
        entry_type,
        group_id: group_id.simple().to_string(),
        title: String::new(),
        favorite: false,
        username: String::new(),
        password: String::new(),
        urls: Vec::new(),
        uri_match_mode: UriMatchMode::RegistrableDomain.as_str().to_owned(),
        totp: String::new(),
        notes: String::new(),
        address: (entry_type == EntryTypeDto::Address).then(|| AddressDto::with_label("Home")),
        person: (entry_type == EntryTypeDto::Person).then(PersonDto::empty),
        card: (entry_type == EntryTypeDto::Card).then(CardEdit::default),
        custom_fields: Vec::new(),
        attachments: Vec::new(),
        attachment_ops: Vec::new(),
        passkey: None,
        remove_passkey: false,
        passkey_ref: None,
        browser_update_session: None,
        restore: false,
        sign_in_provider: None,
        sign_in_edit: SignInEdit::Unchanged,
    }
}

fn field_or_empty(entry: &Entry, key: &str) -> String {
    entry.field(key).unwrap_or("").to_owned()
}

/// The address as stored: no synthesised full name (so editing the parts cannot freeze an old
/// synthesised name), an unknown label folded to `Other`.
fn stored_address(entry: &Entry) -> AddressDto {
    let get = |name: &str| field_or_empty(entry, &format!("{ADDRESS_PREFIX}{name}"));
    let mut label = get("label");
    if !ADDRESS_LABELS.contains(&label.as_str()) {
        label = "Other".into();
    }
    AddressDto {
        label,
        full_name: get("fullName"),
        given_name: get("givenName"),
        family_name: get("familyName"),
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

/// The address values in the order of [`ADDRESS_FIELDS`].
fn address_values(a: &AddressDto) -> [&str; 14] {
    let label = if ADDRESS_LABELS.contains(&a.label.as_str()) {
        a.label.as_str()
    } else {
        "Other"
    };
    [
        label,
        &a.full_name,
        &a.given_name,
        &a.family_name,
        &a.organization,
        &a.address_line1,
        &a.address_line2,
        &a.city,
        &a.region,
        &a.postal_code,
        &a.country_code,
        &a.country_name,
        &a.phone,
        &a.email,
    ]
}

/// The edit model of an existing entry, with the plain values (the user explicitly opened Edit).
pub fn edit_model(db: &Database, id: Uuid) -> Result<EntryEditModel, SessionError> {
    let entry = find_entry(db, id)?;
    let group = db.parent_of_entry(id).ok_or(SessionError::NotFound)?;
    let kind = entry.entry_type();
    let dto_kind = EntryTypeDto::from(kind);
    Ok(EntryEditModel {
        id: Some(id.simple().to_string()),
        entry_type: dto_kind,
        group_id: group.simple().to_string(),
        title: field_or_empty(entry, "Title"),
        favorite: entry.is_favorite(),
        username: field_or_empty(entry, "UserName"),
        password: field_or_empty(entry, "Password"),
        urls: entry.urls(),
        uri_match_mode: entry.uri_match_mode().as_str().to_owned(),
        totp: entry.otp_source().unwrap_or("").to_owned(),
        notes: field_or_empty(entry, notes_key(kind)),
        address: (kind == EntryType::Address).then(|| stored_address(entry)),
        person: (kind == EntryType::Person).then(|| person_of(entry)),
        card: (kind == EntryType::Card).then(|| CardEdit {
            holder: field_or_empty(entry, CARD_HOLDER),
            number: field_or_empty(entry, CARD_NUMBER),
            expiry: field_or_empty(entry, CARD_EXPIRY),
            cvv: field_or_empty(entry, CARD_CVV),
        }),
        // Another client can store the same key twice; the first one is the one the editor shows
        // (and `Entry::field` returns), the extras are dropped by the next real save.
        custom_fields: {
            let mut seen = HashSet::new();
            entry
                .fields
                .iter()
                .filter(|f| !Entry::is_reserved_key(&f.key) && seen.insert(f.key.as_str()))
                .map(|f| CustomFieldEdit {
                    key: f.key.clone(),
                    value: f.value().to_owned(),
                    protected: f.protected,
                })
                .collect()
        },
        attachments: entry
            .attachments
            .iter()
            .map(|a| AttachmentMeta {
                name: a.name.clone(),
                size: a.data.len() as f64,
            })
            .collect(),
        attachment_ops: Vec::new(),
        // Display data only; the `KPEX_PASSKEY_*` values themselves never enter the model.
        passkey: passkey_meta(entry),
        remove_passkey: false,
        passkey_ref: passkey_fingerprint(entry),
        browser_update_session: None,
        restore: false,
        sign_in_provider: sign_in_of(entry).map(|s| s.provider),
        sign_in_edit: SignInEdit::Unchanged,
    })
}

// ---- saving ----

/// An attachment change with its file already read (reads happen before the session lock).
enum ResolvedOp {
    /// The file bytes are wiped on drop (an attachment can be a key file or a document); on a
    /// successful save the buffer is moved into the vault entry, so no copy is left behind.
    Add {
        name: String,
        data: Zeroizing<Vec<u8>>,
    },
    Remove {
        name: String,
    },
}

/// Writes `value` to `key`, keeping the protection flag of an existing field (`protected` is the
/// flag of a new one). An absent field is created only for a non-empty value, or when
/// `create_empty` is set; an unchanged value is not touched at all.
pub(crate) fn put(entry: &mut Entry, key: &str, value: &str, protected: bool, create_empty: bool) {
    match entry.fields.iter().find(|f| f.key == key) {
        Some(f) if f.value() == value => {}
        Some(f) => {
            let keep = f.protected;
            entry.set_field(key, value, keep);
        }
        None if create_empty || !value.is_empty() => entry.set_field(key, value, protected),
        None => {}
    }
}

fn validate(model: &EntryEditModel) -> Result<UriMatchMode, SessionError> {
    let mode = UriMatchMode::parse(&model.uri_match_mode)
        .ok_or_else(|| SessionError::InvalidInput("unknown URL match mode".into()))?;
    let totp = model.totp.trim();
    if !totp.is_empty() && TotpConfig::parse(totp).is_none() {
        return Err(SessionError::InvalidInput(
            "the TOTP value is neither a base32 secret nor an otpauth URI".into(),
        ));
    }
    match model.entry_type {
        EntryTypeDto::Address if model.address.is_none() => {
            return Err(SessionError::InvalidInput(
                "an address entry needs its address".into(),
            ));
        }
        EntryTypeDto::Card if model.card.is_none() => {
            return Err(SessionError::InvalidInput(
                "a card entry needs its card".into(),
            ));
        }
        EntryTypeDto::Person => match &model.person {
            None => {
                return Err(SessionError::InvalidInput(
                    "a person entry needs its person".into(),
                ));
            }
            Some(person) => validate_person(person)?,
        },
        _ => {}
    }
    let mut seen = HashSet::new();
    for field in &model.custom_fields {
        if field.key.is_empty() {
            return Err(SessionError::InvalidInput(
                "a custom field has an empty name".into(),
            ));
        }
        if Entry::is_reserved_key(&field.key) {
            return Err(SessionError::InvalidInput(format!(
                "custom field name is reserved: {}",
                field.key
            )));
        }
        if !seen.insert(field.key.as_str()) {
            return Err(SessionError::InvalidInput(format!(
                "duplicate custom field name: {}",
                field.key
            )));
        }
    }
    Ok(mode)
}

/// A person's birth date is empty or a real `YYYY-MM-DD` date, and its links are well-formed
/// entry ids within [`MAX_PERSON_ADDRESSES`].
fn validate_person(person: &PersonDto) -> Result<(), SessionError> {
    let birth = person.birth_date.trim();
    if !birth.is_empty() && !is_valid_birth_date(birth) {
        return Err(SessionError::InvalidInput(
            "the birth date is not a YYYY-MM-DD date".into(),
        ));
    }
    if person.address_ids.len() > MAX_PERSON_ADDRESSES {
        return Err(SessionError::LimitExceeded(format!(
            "a person links at most {MAX_PERSON_ADDRESSES} addresses"
        )));
    }
    for id in &person.address_ids {
        parse_id(id)?;
    }
    Ok(())
}

/// The stored form of a person's links: hyphenated lowercase ids, comma-separated, in order,
/// duplicates dropped.
fn address_ids_value(person: &PersonDto) -> String {
    let mut seen = HashSet::new();
    person
        .address_ids
        .iter()
        .filter_map(|id| Uuid::parse_str(id.trim()).ok())
        .filter(|id| seen.insert(*id))
        .map(|id| id.hyphenated().to_string())
        .collect::<Vec<_>>()
        .join(",")
}

/// The person values in the order of [`PERSON_FIELDS`].
fn person_values(p: &PersonDto) -> [Zeroizing<String>; 7] {
    [
        Zeroizing::new(p.label.trim().to_owned()),
        Zeroizing::new(p.given_name.trim().to_owned()),
        Zeroizing::new(p.family_name.trim().to_owned()),
        Zeroizing::new(p.middle_name.trim().to_owned()),
        Zeroizing::new(p.email.trim().to_owned()),
        Zeroizing::new(p.birth_date.trim().to_owned()),
        Zeroizing::new(address_ids_value(p)),
    ]
}

/// The attachment name a file at `path` would get (the same rule as [`read_attachment_file`]).
fn file_name_of(path: &Path) -> Option<String> {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
}

fn resolve_ops(ops: &[AttachmentOp]) -> Result<Vec<ResolvedOp>, SessionError> {
    // Cheap checks first, so nothing is read from disk for a model that is refused anyway.
    let mut added = HashSet::new();
    let mut adds = 0usize;
    for op in ops {
        if let AttachmentOp::Add { path } = op {
            adds += 1;
            if adds > MAX_ATTACHMENTS_PER_ENTRY {
                return Err(SessionError::LimitExceeded(format!(
                    "an entry holds at most {MAX_ATTACHMENTS_PER_ENTRY} attachments"
                )));
            }
            if let Some(name) = file_name_of(Path::new(path)) {
                if !added.insert(name.clone()) {
                    return Err(SessionError::InvalidInput(format!(
                        "two attachments are named {name}"
                    )));
                }
            }
        }
    }
    ops.iter()
        .map(|op| match op {
            AttachmentOp::Add { path } => read_attachment_file(Path::new(path))
                .map(|(name, data)| ResolvedOp::Add { name, data }),
            AttachmentOp::Remove { name } => Ok(ResolvedOp::Remove { name: name.clone() }),
        })
        .collect()
}

/// Removes the later duplicates of every custom key (the first one wins, like `Entry::field`).
fn dedupe_custom_fields(entry: &mut Entry) {
    let mut seen: HashSet<String> = HashSet::new();
    entry
        .fields
        .retain(|f| Entry::is_reserved_key(&f.key) || seen.insert(f.key.clone()));
}

/// Wipes the bytes of the last `added` attachments of a draft entry that is about to be
/// discarded because a later step of the same edit failed.
fn wipe_added_attachments(entry: &mut Entry, added: usize) {
    for attachment in entry.attachments.iter_mut().rev().take(added) {
        attachment.data.zeroize();
    }
}

/// Applies a validated model to an entry. Errors (attachment limits, a removal of a file that is
/// not there) leave the entry half edited; the caller discards it by returning the error from
/// `VaultSession::mutate`, which rolls back.
fn apply(
    entry: &mut Entry,
    model: &EntryEditModel,
    mode: UriMatchMode,
    ops: Vec<ResolvedOp>,
    sign_in_now: SystemTime,
) -> Result<(), SessionError> {
    let old_kind = entry.entry_type();
    let new_kind = core_type(model.entry_type);
    if new_kind != old_kind {
        match type_marker(model.entry_type) {
            Some(marker) => entry.set_field(ENTRY_TYPE_FIELD, marker, false),
            None => entry.remove_field(ENTRY_TYPE_FIELD),
        }
    }
    let title = match (&model.address, model.entry_type) {
        (Some(a), EntryTypeDto::Address) if model.title.trim().is_empty() => {
            address_values(a)[0].to_owned()
        }
        (_, EntryTypeDto::Address) => model.title.trim().to_owned(),
        _ => match (&model.person, model.entry_type) {
            (Some(p), EntryTypeDto::Person) if model.title.trim().is_empty() => {
                let label = p.label.trim();
                if label.is_empty() {
                    p.full_name()
                } else {
                    label.to_owned()
                }
            }
            (_, EntryTypeDto::Person) => model.title.trim().to_owned(),
            _ => model.title.clone(),
        },
    };
    put(entry, "Title", &title, false, true);
    put(entry, "UserName", &model.username, false, false);
    put(entry, "Password", &model.password, true, false);

    let mut urls: Vec<String> = Vec::new();
    for url in model
        .urls
        .iter()
        .map(|u| u.trim())
        .filter(|u| !u.is_empty())
    {
        if !urls.iter().any(|seen| seen == url) {
            urls.push(url.to_owned());
        }
    }
    if urls != entry.urls() {
        entry.set_urls(&urls);
    }
    if mode != entry.uri_match_mode() {
        entry.set_uri_match_mode(mode);
    }

    let totp = model.totp.trim();
    if totp.is_empty() {
        entry.remove_field(OTP);
    } else {
        put(entry, OTP, totp, true, true);
    }
    if model.favorite != entry.is_favorite() {
        entry.set_favorite(model.favorite);
    }
    // The free text lives in `Notes` or `MyPass.NotesBody` by type. On a type change the model's
    // text goes to the new type's key, unless that key already holds a different non-empty text
    // (a value from another client): that one is never overwritten, the text stays in (or is
    // written to) the old type's key instead, so no notes text is lost.
    let target = notes_key(new_kind);
    let foreign = new_kind != old_kind
        && notes_key(old_kind) != target
        && entry
            .field(target)
            .is_some_and(|v| !v.is_empty() && v != model.notes);
    let notes_at = if foreign { notes_key(old_kind) } else { target };
    put(entry, notes_at, &model.notes, false, false);

    if let (EntryTypeDto::Card, Some(card)) = (model.entry_type, &model.card) {
        put(entry, CARD_HOLDER, &card.holder, false, false);
        put(entry, CARD_NUMBER, &card.number, true, false);
        put(entry, CARD_EXPIRY, &card.expiry, false, false);
        put(entry, CARD_CVV, &card.cvv, true, false);
    }
    if let (EntryTypeDto::Address, Some(address)) = (model.entry_type, &model.address) {
        // A new address entry gets all fourteen fields (the Swift layout); an existing one is
        // only touched where a value changed.
        let fresh = !entry
            .fields
            .iter()
            .any(|f| f.key.starts_with(ADDRESS_PREFIX));
        for (name, value) in ADDRESS_FIELDS.iter().zip(address_values(address)) {
            let key = format!("{ADDRESS_PREFIX}{name}");
            put(entry, &key, value, true, fresh);
        }
    }
    if let (EntryTypeDto::Person, Some(person)) = (model.entry_type, &model.person) {
        // Every person value is protected; a field is created only for a non-empty value.
        for (name, value) in PERSON_FIELDS.iter().zip(person_values(person)) {
            let key = format!("{PERSON_PREFIX}{name}");
            put(entry, &key, &value, true, false);
        }
    }

    // Custom fields: the model lists every non-reserved field, so a missing one was removed.
    let keep: HashSet<&str> = model.custom_fields.iter().map(|f| f.key.as_str()).collect();
    entry
        .fields
        .retain(|f| Entry::is_reserved_key(&f.key) || keep.contains(f.key.as_str()));
    for field in &model.custom_fields {
        // Compare with the first stored field of the key (the one that is shown and written).
        let same = entry
            .fields
            .iter()
            .find(|f| f.key == field.key)
            .is_some_and(|f| f.value() == field.value && f.protected == field.protected);
        if !same {
            entry.set_field(&field.key, &field.value, field.protected);
        }
    }

    // The sign-in method has its own select; its reserved fields survive the rebuild above and
    // change only when the user picked something. `unchanged` writes nothing, so a method the
    // browser recorded after the editor opened is never overwritten by a stale model.
    match model.sign_in_edit {
        SignInEdit::Unchanged => {}
        SignInEdit::Set { provider } => set_sign_in_provider(entry, Some(provider), sign_in_now),
        SignInEdit::Clear => set_sign_in_provider(entry, None, sign_in_now),
    }

    // The passkey is removed only on an explicit request, after the field rebuild above (which
    // keeps every reserved `KPEX_PASSKEY_*` field), and inside `update_entry`, so the history
    // snapshot taken before this edit still holds the key. `model.passkey` is never an input.
    // Only the passkey the editor showed is removed: when the stored one no longer matches
    // `passkey_ref` (a browser stored a replacement, with the user's consent in the popup, while
    // the editor was open), the removal is skipped and the rest of the edit is saved. The
    // passkey the user asked to remove is already gone in that case, and the new one is not
    // deleted unseen; the detail pane shows it after the save. A missing reference never
    // matches, and the reference only ever selects this entry's own passkey.
    if model.remove_passkey
        && model.passkey_ref.is_some()
        && passkey_fingerprint(entry) == model.passkey_ref
    {
        PasskeyRecord::clear(entry);
        if sign_in_of(entry).is_some_and(|method| method.provider == SignInProvider::Passkey) {
            set_sign_in_provider(entry, None, sign_in_now);
        }
    }

    // Removals first, so "remove X then add X" in one model is the supported replace.
    let (removes, adds): (Vec<_>, Vec<_>) = ops
        .into_iter()
        .partition(|op| matches!(op, ResolvedOp::Remove { .. }));
    // How many attachments this call pushed (the adds run after the removals, so they are the
    // last `added` ones). A failed add discards the whole draft, and the bytes the earlier adds
    // already moved into it must not be freed unwiped.
    let mut added = 0usize;
    for op in removes.into_iter().chain(adds) {
        match op {
            ResolvedOp::Remove { name } => {
                let pos = entry
                    .attachments
                    .iter()
                    .position(|a| a.name == name)
                    .ok_or(SessionError::NotFound)?;
                entry.attachments.remove(pos);
            }
            ResolvedOp::Add { name, mut data } => {
                if entry.attachments.iter().any(|a| a.name == name) {
                    wipe_added_attachments(entry, added);
                    return Err(SessionError::InvalidInput(format!(
                        "an attachment named {name} already exists"
                    )));
                }
                if entry.attachments.len() >= MAX_ATTACHMENTS_PER_ENTRY {
                    // Only adds are limited: an entry that already exceeds it stays editable.
                    wipe_added_attachments(entry, added);
                    return Err(SessionError::LimitExceeded(format!(
                        "an entry holds at most {MAX_ATTACHMENTS_PER_ENTRY} attachments"
                    )));
                }
                entry.attachments.push(Attachment {
                    name,
                    data: std::mem::take(&mut *data),
                    protected: false,
                });
                added += 1;
            }
        }
    }
    Ok(())
}

/// Creates the entry (`model.id` is `None`) or saves the edit. Attachment files are read before
/// the vault is touched. Returns the entry id.
///
/// Both rules below are checked inside the same transaction that writes, so a delete that lands
/// between the editor's last look and the save cannot be overwritten or undone silently:
/// - the destination group must be live: one that is gone answers `NotFound`, the recycle bin or
///   anything below it answers `InvalidInput`, and nothing is written (the editor keeps its draft
///   and asks for another group, see `EntryEditor.svelte`);
/// - an entry that sits in the recycle bin is saved only with `model.restore`, the user's explicit
///   choice to bring it back to the destination group; otherwise `InvalidInput`, nothing written.
///   This covers the entry that was deleted alone and the one deleted with its group.
pub fn save_entry(session: &VaultSession, model: EntryEditModel) -> Result<Uuid, SessionError> {
    let id = model.id.as_deref().map(parse_id).transpose()?;
    // Restoring or recreating a reviewed Login changes how the entry is found, but the
    // browser proposal still authorizes a write only in the original vault incarnation.
    let browser_session = model
        .browser_update_session
        .as_deref()
        .map(|session| {
            if model.entry_type != EntryTypeDto::Login {
                return Err(SessionError::NotFound);
            }
            session.parse::<u64>().map_err(|_| SessionError::NotFound)
        })
        .transpose()?;
    let group = parse_id(&model.group_id)?;
    let mode = validate(&model)?;
    let ops = resolve_ops(&model.attachment_ops)?;
    let save = |db: &mut Database, now| {
        require_not_history(db, group)?;
        if db.is_bin_or_below(group) {
            return Err(SessionError::InvalidInput("the group was deleted".into()));
        }
        if let Some(id) = id {
            if db.is_in_recycle_bin(id) && !model.restore {
                return Err(SessionError::InvalidInput(
                    "the item was deleted; restore it explicitly".into(),
                ));
            }
        }
        match id {
            None => {
                let mut entry = Entry::new(now);
                apply(&mut entry, &model, mode, ops, session.wall_now())?;
                let id = entry.uuid;
                db.add_entry(group, entry, now)?;
                Ok((id, true))
            }
            Some(id) => {
                let entry = find_entry(db, id)?;
                if browser_session.is_some() && entry.entry_type() != EntryType::Login {
                    return Err(SessionError::NotFound);
                }
                let mut failure = None;
                let changed = db.update_entry(id, now, |entry| {
                    let before = entry.clone();
                    failure = apply(entry, &model, mode, ops, session.wall_now()).err();
                    // Duplicate custom keys (another client) are dropped only with a real change;
                    // an unchanged save stays a no-op.
                    if failure.is_none() && !entry.content_eq(&before) {
                        dedupe_custom_fields(entry);
                    }
                })?;
                if let Some(error) = failure {
                    return Err(error);
                }
                let moved = db.parent_of_entry(id) != Some(group);
                if moved {
                    db.move_entry(id, group, now)?;
                }
                Ok((id, changed || moved))
            }
        }
    };
    match browser_session {
        Some(incarnation) => session
            .mutate_if_incarnation(incarnation, save)?
            .ok_or(SessionError::NotFound),
        None => session.mutate_tracked(save),
    }
}

// ---- reveal ----

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// One plain value of an entry, after an explicit user action. `Totp` is the current code.
///
/// The returned buffer is wiped when dropped. The command layer has to hand the value to the
/// webview as a plain `String` (the IPC serialisation copy is outside our control), so callers
/// take it out of the wrapper only at that last step.
pub fn reveal(
    db: &Database,
    id: Uuid,
    field: &FieldRef,
) -> Result<Zeroizing<String>, SessionError> {
    reveal_at(db, id, field, unix_now())
}

/// [`reveal`] at an explicit time (Unix seconds), for the TOTP code.
pub fn reveal_at(
    db: &Database,
    id: Uuid,
    field: &FieldRef,
    unix_secs: u64,
) -> Result<Zeroizing<String>, SessionError> {
    let entry = find_entry(db, id)?;
    match field {
        FieldRef::Totp => totp_now(db, id, unix_secs)
            .map(|mut t| Zeroizing::new(std::mem::take(&mut t.code)))
            .ok_or(SessionError::NotFound),
        other => plain_value(entry, other),
    }
}

/// The stored value of every field kind except `Totp` (a code is computed from the live entry).
fn plain_value(entry: &Entry, field: &FieldRef) -> Result<Zeroizing<String>, SessionError> {
    let plain = |key: &str| Ok(Zeroizing::new(field_or_empty(entry, key)));
    match field {
        FieldRef::Username => plain("UserName"),
        FieldRef::Password => plain("Password"),
        FieldRef::Url => Ok(Zeroizing::new(
            entry.urls().into_iter().next().unwrap_or_default(),
        )),
        FieldRef::UrlAt { index } => entry
            .urls()
            .into_iter()
            .nth(*index as usize)
            .map(Zeroizing::new)
            .ok_or(SessionError::NotFound),
        FieldRef::NotesBody => plain(notes_key(entry.entry_type())),
        FieldRef::CardNumber => plain(CARD_NUMBER),
        FieldRef::CardHolder => plain(CARD_HOLDER),
        FieldRef::CardExpiry => plain(CARD_EXPIRY),
        FieldRef::CardCvv => plain(CARD_CVV),
        FieldRef::Block => Ok(Zeroizing::new(text_block(entry).0.join("\n"))),
        FieldRef::Address { name } => {
            if !ADDRESS_FIELDS.contains(&name.as_str()) {
                return Err(SessionError::InvalidInput("unknown address field".into()));
            }
            plain(&format!("{ADDRESS_PREFIX}{name}"))
        }
        FieldRef::Person { name } => {
            if !PERSON_FIELDS.contains(&name.as_str()) || name == PERSON_ADDRESS_IDS {
                return Err(SessionError::InvalidInput("unknown person field".into()));
            }
            plain(&format!("{PERSON_PREFIX}{name}"))
        }
        FieldRef::Totp => Err(SessionError::InvalidInput(
            "a one-time code is computed from the current entry only".into(),
        )),
        FieldRef::Custom { key } => {
            if Entry::is_reserved_key(key) {
                return Err(SessionError::InvalidInput(format!(
                    "not a custom field: {key}"
                )));
            }
            entry
                .field(key)
                .map(|v| Zeroizing::new(v.to_owned()))
                .ok_or(SessionError::NotFound)
        }
    }
}

/// One plain value of an earlier version of an entry, named by the `revision` that [`history`]
/// listed (never by position: a sync can add a version between the listing and the click, and a
/// position would then name another password). A version that is gone is `NotFound`. This is the
/// only way a history value leaves the backend: [`history`] itself carries titles and field
/// names, never values. `Totp` is refused.
pub fn reveal_history(
    db: &Database,
    id: Uuid,
    revision: &str,
    field: &FieldRef,
) -> Result<Zeroizing<String>, SessionError> {
    let entry = find_entry(db, id)?;
    let version = history_revision(entry, revision).ok_or(SessionError::NotFound)?;
    plain_value(version, field)
}

// ---- entry operations ----

/// Sets or clears the favorite marker. A raw edit: no history snapshot, `modified` moves so a
/// merge keeps the newer state.
pub fn set_favorite(session: &VaultSession, id: Uuid, value: bool) -> Result<(), SessionError> {
    session.mutate_tracked(|db, now| {
        find_entry(db, id)?;
        let mut changed = false;
        if let Some(entry) = db.find_entry_mut(id) {
            if entry.is_favorite() != value {
                entry.set_favorite(value);
                entry.modified = now;
                changed = true;
            }
        }
        Ok(((), changed))
    })
}

/// Moves an entry to `group` (a no-op when it is already there). The generator history group is
/// not a valid target; the recycle bin is accepted (delete is the usual way in).
pub fn move_entry(session: &VaultSession, id: Uuid, group: Uuid) -> Result<(), SessionError> {
    session.mutate_tracked(|db, now| {
        find_entry(db, id)?;
        require_not_history(db, group)?;
        if db.parent_of_entry(id) == Some(group) {
            return Ok(((), false));
        }
        db.move_entry(id, group, now)?;
        Ok(((), true))
    })
}

/// A title no entry of `group` has: `title (2)`, `title (3)` and so on.
fn copy_title(group: &Group, title: &str) -> String {
    let taken: HashSet<&str> = group.entries.iter().map(Entry::title).collect();
    (2u32..)
        .map(|n| format!("{title} ({n})"))
        .find(|t| !taken.contains(t.as_str()))
        .unwrap_or_else(|| title.to_owned())
}

/// Adds a copy of a live entry to the same group and returns its id. The copy starts its own
/// history, dates and usage, and is no favorite. It carries no passkey: a credential id belongs to
/// one entry, and a second holder would make the browser offer the same key twice. Nor does it say
/// that it was ever signed in with.
pub fn clone_entry(session: &VaultSession, id: Uuid) -> Result<Uuid, SessionError> {
    session.mutate(|db, now| {
        if db.is_in_recycle_bin(id) {
            return Err(SessionError::InvalidInput(
                "a deleted entry cannot be duplicated".into(),
            ));
        }
        let mut copy = find_entry(db, id)?.clone();
        let parent = db.parent_of_entry(id).ok_or(SessionError::NotFound)?;
        require_not_history(db, parent)?;
        let title = copy_title(require_group(db, parent)?, copy.title());
        copy.uuid = Uuid::new_v4();
        copy.previous_parent = None;
        copy.history.clear();
        (copy.created, copy.modified, copy.accessed) = (now, now, now);
        copy.usage_count = 0;
        copy.set_field("Title", &title, false);
        copy.remove_field(FAVORITE);
        // Without its passkey the copy cannot be signed in with one. A method noted by hand on an
        // entry that holds no passkey (it lives elsewhere) stays.
        if has_passkey_material(&copy)
            && sign_in_of(&copy).is_some_and(|s| s.provider == SignInProvider::Passkey)
        {
            copy.remove_field(SIGN_IN_PROVIDER);
        }
        forget_sign_in_use(&mut copy);
        PasskeyRecord::clear(&mut copy);
        let copy_id = copy.uuid;
        db.add_entry(parent, copy, now)?;
        Ok(copy_id)
    })
}

/// Moves the entry to the recycle bin (purges it when the bin is disabled or it is already in it).
pub fn delete_entry(session: &VaultSession, id: Uuid) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        find_entry(db, id)?;
        db.delete_entry(id, now)?;
        Ok(())
    })
}

pub(crate) fn stale_duplicate() -> SessionError {
    SessionError::InvalidInput("Duplicate entries changed. Refresh and try again".into())
}

pub(crate) fn merge_duplicates(
    session: &VaultSession,
    incarnation: u64,
    keeper_id: Uuid,
    donor_id: Uuid,
    request: &EntryMergeRequest,
) -> Result<(), SessionError> {
    session
        .mutate_if_incarnation(incarnation, |db, now| {
            if keeper_id == donor_id {
                return Err(stale_duplicate());
            }
            let keeper = db.find_entry(keeper_id).ok_or(SessionError::NotFound)?;
            let donor = db.find_entry(donor_id).ok_or(SessionError::NotFound)?;
            // Check the exact entries the mutation API will resolve, even in a vault with
            // repeated UUIDs. A copy of the donor UUID in the bin would make delete purge it.
            let live_count = live_entries(db)
                .filter(|entry| std::ptr::eq(*entry, keeper) || std::ptr::eq(*entry, donor))
                .take(2)
                .count();
            if live_count != 2 || db.is_in_recycle_bin(donor_id) {
                return Err(SessionError::NotFound);
            }
            if duplicate_revision(db, keeper).as_deref() != Some(&request.keeper_revision)
                || duplicate_revision(db, donor).as_deref() != Some(&request.donor_revision)
                || !are_duplicate_logins(keeper, donor)
            {
                return Err(stale_duplicate());
            }
            if !db.meta.recycle_bin_enabled {
                return Err(SessionError::InvalidInput(
                    "Enable Deleted before merging entries".into(),
                ));
            }

            let mut snapshot = keeper.clone();
            snapshot.history.clear();
            let donor = donor.clone();
            let max_items = db.meta.history_max_items;
            let max_size = db.meta.history_max_size;
            let changed =
                db.update_entry(keeper_id, now, |keeper| merge_login_content(keeper, &donor))?;
            let keeper = db.find_entry_mut(keeper_id).ok_or(SessionError::NotFound)?;
            if !changed {
                // The regular edit API does not record history for identical content. A merge still
                // removes a live entry, so it always needs a recovery point.
                keeper.history.push(snapshot.clone());
                keeper.modified = now;
                keeper.trim_history(max_items, max_size);
            }
            if keeper.history.last() != Some(&snapshot) {
                return Err(SessionError::InvalidInput(
                    "History settings cannot retain a pre-merge snapshot".into(),
                ));
            }
            db.delete_entry(donor_id, now)?;
            Ok(((), true))
        })?
        .ok_or_else(stale_duplicate)
}

/// Moves an entry out of the recycle bin into `group`, or, with `None`, back to the group it was
/// deleted from (the KDBX 4.1 `PreviousParentGroup`), falling back to the root when that group no
/// longer exists or is itself in the bin.
pub fn restore_entry(
    session: &VaultSession,
    id: Uuid,
    group: Option<Uuid>,
) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        find_entry(db, id)?;
        if !db.is_in_recycle_bin(id) {
            return Err(SessionError::InvalidInput(
                "entry is not in the recycle bin".into(),
            ));
        }
        let group = group.unwrap_or_else(|| db.restore_target_of_entry(id));
        require_not_history(db, group)?;
        db.restore_entry(id, group, now)?;
        Ok(())
    })
}

/// Moves a deleted group out of the recycle bin into `parent`, or, with `None`, back under the
/// group it was deleted from (root fallback as for [`restore_entry`]).
pub fn restore_group(
    session: &VaultSession,
    id: Uuid,
    parent: Option<Uuid>,
) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        if db.find_group(id).is_none() {
            return Err(SessionError::NotFound);
        }
        let parent = parent.unwrap_or_else(|| db.restore_target_of_group(id));
        require_not_history(db, parent)?;
        db.restore_group(id, parent, now)?;
        Ok(())
    })
}

/// Permanently removes an entry and tombstones it.
pub fn purge_entry(session: &VaultSession, id: Uuid) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        find_entry(db, id)?;
        db.purge_entry(id, now)?;
        Ok(())
    })
}

fn count_entries(group: &Group) -> usize {
    group.entries.len() + group.groups.iter().map(count_entries).sum::<usize>()
}

/// The recycle bin group (see [`bin_id`]).
fn bin_of(db: &Database) -> Option<&Group> {
    bin_id(db).and_then(|id| db.find_group(id))
}

/// Permanently removes everything in the recycle bin; returns how many entries went.
pub fn empty_bin(session: &VaultSession) -> Result<u32, SessionError> {
    empty_bin_removed(session).map(|(count, _)| count)
}

/// [`empty_bin`], also returning the ids of the entries that were removed (collected inside the
/// same mutation, so they are exactly what went).
pub fn empty_bin_removed(session: &VaultSession) -> Result<(u32, Vec<Uuid>), SessionError> {
    let nothing = session.with_db(|db| {
        bin_of(db).is_none_or(|bin| count_entries(bin) == 0 && bin.groups.is_empty())
    })?;
    if nothing {
        return Ok((0, Vec::new()));
    }
    session.mutate(|db, now| {
        let Some(bin) = bin_id(db) else {
            return Ok((0, Vec::new()));
        };
        let removed = crate::fields::entry_ids_under(db, bin);
        let Some(bin) = bin_of(db) else {
            return Ok((0, Vec::new()));
        };
        let count = count_entries(bin);
        let entries: Vec<Uuid> = bin.entries.iter().map(|e| e.uuid).collect();
        let groups: Vec<Uuid> = bin.groups.iter().map(|g| g.uuid).collect();
        for id in entries {
            db.purge_entry(id, now)?;
        }
        for id in groups {
            db.purge_group(id, now)?;
        }
        Ok((count_u32(count), removed))
    })
}

// ---- history ----

/// Names of what differs between an older snapshot and the version that replaced it.
fn changed_fields(older: &Entry, newer: &Entry) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |key: &str| {
        if !out.iter().any(|k| k == key) {
            out.push(key.to_owned());
        }
    };
    for f in &older.fields {
        let same = newer
            .fields
            .iter()
            .any(|n| n.key == f.key && n.value() == f.value() && n.protected == f.protected);
        if !same {
            push(&f.key);
        }
    }
    for n in &newer.fields {
        if !older.fields.iter().any(|f| f.key == n.key) {
            push(&n.key);
        }
    }
    for array in older.string_arrays.iter().chain(&newer.string_arrays) {
        let find = |e: &Entry| e.string_arrays.iter().find(|a| a.key == array.key).cloned();
        if find(older) != find(newer) {
            push(&array.key);
        }
    }
    if older.attachments != newer.attachments {
        push("Attachments");
    }
    out
}

/// The earlier versions of an entry, newest first (`index` 0 is the newest).
pub fn history(db: &Database, id: Uuid) -> Result<Vec<HistoryItem>, SessionError> {
    let entry = find_entry(db, id)?;
    let versions = &entry.history;
    Ok(versions
        .iter()
        .enumerate()
        .rev()
        .enumerate()
        .map(|(index, (pos, old))| {
            let newer = versions.get(pos.saturating_add(1)).unwrap_or(entry);
            let changed = changed_fields(old, newer);
            HistoryItem {
                index: count_u32(index),
                revision: revision_of(old),
                modified: timestamp_ms(old.modified),
                title: old.title().to_owned(),
                revealable: revealable_fields(old, &changed),
                changed_fields: changed,
            }
        })
        .collect())
}

/// A per-run secret that keeps revision names from revealing (or letting anyone test guesses
/// against) the values they cover.
fn revision_salt() -> &'static [u8; 32] {
    static SALT: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();
    SALT.get_or_init(|| {
        let mut salt = [0u8; 32];
        let (a, b) = salt.split_at_mut(16);
        a.copy_from_slice(Uuid::new_v4().as_bytes());
        b.copy_from_slice(Uuid::new_v4().as_bytes());
        salt
    })
}

/// The opaque revision of a history version.
fn revision_of(version: &Entry) -> String {
    revision_in_group(version, None)
}

/// Duplicate reviews also show the entry's current location.
pub(crate) fn duplicate_revision(db: &Database, entry: &Entry) -> Option<String> {
    let group = db.find_group(db.parent_of_entry(entry.uuid)?)?;
    Some(revision_in_group(entry, Some((group.uuid, &group.name))))
}

/// Include the modification date, fields and attachments, with lengths to frame each value.
pub(crate) fn revision_in_group(version: &Entry, group: Option<(Uuid, &str)>) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(revision_salt());
    let mut part = |bytes: &[u8]| {
        hash.update((bytes.len() as u64).to_be_bytes());
        hash.update(bytes);
    };
    part(&version.modified.0.to_be_bytes());
    part(&(version.fields.len() as u64).to_be_bytes());
    for field in &version.fields {
        part(field.key.as_bytes());
        part(field.value().as_bytes());
        part(&[u8::from(field.protected)]);
    }
    part(&(version.string_arrays.len() as u64).to_be_bytes());
    for array in &version.string_arrays {
        part(array.key.as_bytes());
        part(&(array.values.len() as u64).to_be_bytes());
        for value in &array.values {
            part(value.as_bytes());
        }
    }
    part(&(version.attachments.len() as u64).to_be_bytes());
    for attachment in &version.attachments {
        part(attachment.name.as_bytes());
        part(&attachment.data);
        part(&[u8::from(attachment.protected)]);
    }
    if let Some((id, name)) = group {
        part(id.as_bytes());
        part(name.as_bytes());
    }
    hash.finalize()
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The version of an entry's history with this revision name.
fn history_revision<'a>(entry: &'a Entry, revision: &str) -> Option<&'a Entry> {
    entry.history.iter().find(|v| revision_of(v) == revision)
}

/// What can be revealed of `version` among the fields that `changed` names: only a field the
/// version actually holds, only a kind [`plain_value`] serves (never the code, passkey material or
/// the app's reserved keys), once per kind.
fn revealable_fields(version: &Entry, changed: &[String]) -> Vec<HistoryReveal> {
    let mut out: Vec<HistoryReveal> = Vec::new();
    for key in changed {
        let field = match key.as_str() {
            "UserName" => version.field("UserName").map(|_| FieldRef::Username),
            "Password" => version.field("Password").map(|_| FieldRef::Password),
            "URL" => (!version.urls().is_empty()).then_some(FieldRef::Url),
            "Notes" | NOTES_BODY => version
                .field(notes_key(version.entry_type()))
                .map(|_| FieldRef::NotesBody),
            CARD_NUMBER => version.field(CARD_NUMBER).map(|_| FieldRef::CardNumber),
            CARD_CVV => version.field(CARD_CVV).map(|_| FieldRef::CardCvv),
            other if Entry::is_reserved_key(other) => None,
            other => version.field(other).map(|_| FieldRef::Custom {
                key: other.to_owned(),
            }),
        };
        if let Some(field) = field {
            if !out.iter().any(|r| r.field == field) {
                out.push(HistoryReveal {
                    key: key.clone(),
                    field,
                });
            }
        }
    }
    out
}

/// Restores the version named by `revision` (as listed by [`history`]), never by its position,
/// which shifts when a sync adds or trims a version: a stale name answers `NotFound` and changes
/// nothing. The current state is snapshotted into history first, so the restore is itself undoable.
/// The live sign-in state survives the restore.
pub fn restore_history(
    session: &VaultSession,
    id: Uuid,
    revision: &str,
) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        let entry = find_entry(db, id)?;
        let mut old = history_revision(entry, revision)
            .cloned()
            .ok_or(SessionError::NotFound)?;
        db.update_entry(id, now, |entry| {
            old.fields.retain(|field| !is_sign_in_field(&field.key));
            entry.fields.retain(|field| is_sign_in_field(&field.key));
            old.fields.append(&mut entry.fields);
            entry.fields = old.fields;
            entry.string_arrays = old.string_arrays;
            entry.attachments = old.attachments;
        })?;
        Ok(())
    })
}

// ---- attachments ----

/// Reads a file to attach: its name and bytes. The size is checked from the metadata before
/// reading and again on a read bounded to the limit plus one byte; symlinks are followed,
/// directories and other non-files are refused. The bytes are wiped on drop, and the buffer is
/// sized from the metadata up front so the read does not grow (and free, unwiped) a smaller one;
/// only a file that grows during the read can still reallocate.
pub fn read_attachment_file(path: &Path) -> Result<(String, Zeroizing<Vec<u8>>), SessionError> {
    let meta = std::fs::metadata(path).map_err(|e| io_error(&e))?;
    if meta.is_dir() {
        return Err(SessionError::InvalidInput(
            "an attachment cannot be a directory".into(),
        ));
    }
    if !meta.is_file() {
        return Err(SessionError::InvalidInput(
            "an attachment must be a regular file".into(),
        ));
    }
    let too_big = || {
        SessionError::LimitExceeded(format!(
            "an attachment is at most {MAX_ATTACHMENT_BYTES} bytes"
        ))
    };
    if meta.len() > MAX_ATTACHMENT_BYTES as u64 {
        return Err(too_big());
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| SessionError::InvalidInput("the path has no file name".into()))?;
    let file = std::fs::File::open(path).map_err(|e| io_error(&e))?;
    let mut data = Zeroizing::new(Vec::with_capacity(
        usize::try_from(meta.len())
            .unwrap_or(MAX_ATTACHMENT_BYTES)
            .saturating_add(1),
    ));
    file.take(MAX_ATTACHMENT_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| io_error(&e))?;
    if data.len() > MAX_ATTACHMENT_BYTES {
        return Err(too_big());
    }
    Ok((name, data))
}

/// A copy of an attachment's bytes, taken under the session lock so the (slow) write to disk
/// happens outside it, see [`write_attachment`].
pub fn attachment_bytes(
    db: &Database,
    id: Uuid,
    name: &str,
) -> Result<Zeroizing<Vec<u8>>, SessionError> {
    find_entry(db, id)?
        .attachments
        .iter()
        .find(|a| a.name == name)
        .map(|a| Zeroizing::new(a.data.clone()))
        .ok_or(SessionError::NotFound)
}

/// Writes attachment bytes to `dest` atomically. Needs no session lock. The destination comes
/// from the save dialog, so confirming an overwrite is the dialog's job.
pub fn write_attachment(dest: &Path, bytes: &[u8]) -> Result<(), SessionError> {
    mypass_kdbx::write_atomic(dest, bytes)?;
    Ok(())
}

// ---- groups ----

fn clean_name(name: &str) -> Result<&str, SessionError> {
    let name = name.trim();
    if name.is_empty() {
        Err(SessionError::InvalidInput("a group needs a name".into()))
    } else {
        Ok(name)
    }
}

/// Stores the emoji in the group's custom data, or removes it for `None` or an empty string.
fn set_emoji(group: &mut Group, emoji: Option<&str>) {
    match emoji.filter(|e| !e.is_empty()) {
        Some(e) => group.set_custom(GROUP_EMOJI, e),
        None => group.remove_custom(GROUP_EMOJI),
    }
}

pub fn create_group(
    session: &VaultSession,
    parent: Uuid,
    name: &str,
    emoji: Option<&str>,
) -> Result<Uuid, SessionError> {
    let name = clean_name(name)?;
    session.mutate(|db, now| {
        require_not_history(db, parent)?;
        let mut group = Group::new(name, now);
        set_emoji(&mut group, emoji);
        let id = group.uuid;
        db.add_group(parent, group, now)?;
        Ok(id)
    })
}

/// Renames a group and sets or clears its emoji.
pub fn update_group(
    session: &VaultSession,
    id: Uuid,
    name: &str,
    emoji: Option<&str>,
) -> Result<(), SessionError> {
    let name = clean_name(name)?;
    session.mutate_tracked(|db, now| {
        let group = db.find_group_mut(id).ok_or(SessionError::NotFound)?;
        let before = (
            group.name.clone(),
            group.custom(GROUP_EMOJI).map(str::to_owned),
        );
        group.name = name.to_owned();
        set_emoji(group, emoji);
        let changed = before
            != (
                group.name.clone(),
                group.custom(GROUP_EMOJI).map(str::to_owned),
            );
        if changed {
            group.modified = now;
        }
        Ok(((), changed))
    })
}

/// Moves a group; into itself or a descendant is `InvalidInput`.
pub fn move_group(session: &VaultSession, id: Uuid, parent: Uuid) -> Result<(), SessionError> {
    session.mutate(|db, now| {
        require_group(db, id)?;
        require_not_history(db, parent)?;
        db.move_group(id, parent, now)?;
        Ok(())
    })
}

/// Moves a group (with its entries) to the recycle bin; the root and the bin cannot be deleted.
pub fn delete_group(session: &VaultSession, id: Uuid) -> Result<(), SessionError> {
    delete_group_removed(session, id).map(|_| ())
}

/// [`delete_group`], also returning the ids of the entries that went to the bin with it
/// (collected inside the same mutation).
pub fn delete_group_removed(session: &VaultSession, id: Uuid) -> Result<Vec<Uuid>, SessionError> {
    session.mutate(|db, now| {
        require_group(db, id)?;
        if id == db.root_id() || db.meta.recycle_bin_uuid == Some(id) {
            return Err(SessionError::InvalidInput(
                "the root group and the recycle bin cannot be deleted".into(),
            ));
        }
        let removed = crate::fields::entry_ids_under(db, id);
        db.delete_group(id, now)?;
        Ok(removed)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dto::PasskeyMeta;
    use crate::fields::{
        bin_id, CARD_CVV, CARD_EXPIRY, CARD_HOLDER, CARD_NUMBER, GROUP_EMOJI, NOTES_BODY,
    };
    use crate::fields::{
        PASSKEY_CREDENTIAL_ID, PASSKEY_PREFIX, PASSKEY_PRIVATE_KEY_PEM, PASSKEY_RELYING_PARTY,
        PASSKEY_USER_HANDLE,
    };
    use crate::queries::totp_now;
    use crate::scheduler::ManualScheduler;
    use crate::session::{SaveState, SessionDeps};
    use crate::settings::SettingsStore;
    use crate::sign_in::{record_sign_in, SIGN_IN_EDITED, SIGN_IN_HOST, SIGN_IN_LAST_USED};
    use crate::testing::fast_database;
    use crate::testing::{
        add_test_passkey, TEST_PASSKEY_CREDENTIAL_ID, TEST_PASSKEY_PEM, TEST_PASSKEY_USER_HANDLE,
    };
    use mypass_core::entry_ext::ENTRY_TYPE_FIELD;
    use mypass_kdbx::{PlainFileIo, StringArray, Timestamp};
    use secrecy::SecretString;
    use std::fs;
    use std::sync::Arc;
    use std::time::{Duration, UNIX_EPOCH};
    use tempfile::TempDir;

    const NOW: Timestamp = Timestamp(1_700_000_000);
    const TOTP_SECRET: &str = "JBSWY3DPEHPK3PXP";

    struct Fx {
        dir: TempDir,
        session: VaultSession,
        root: Uuid,
    }

    fn fx_with(db: Database) -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let session = VaultSession::new(SessionDeps {
            settings: SettingsStore::in_memory(),
            scheduler: ManualScheduler::new(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
            backups_root: dir.path().join("backups"),
            file_io: Arc::new(PlainFileIo),
        });
        let root = db.root_id();
        session
            .create_vault_with(
                &dir.path().join("v.kdbx"),
                SecretString::from("pw".to_owned()),
                db,
            )
            .unwrap();
        Fx { dir, session, root }
    }

    fn fx() -> Fx {
        fx_with(fast_database("T"))
    }

    #[test]
    fn browser_password_review_preserves_history_and_cannot_save_after_reunlock() {
        let f = fx();
        let id = f.create(|model| {
            model.title = "Existing account".into();
            model.password = "old-password".into();
        });
        let incarnation = f.session.unlocked_incarnation().unwrap().to_string();
        let editor = |password: &str| -> EntryEditModel {
            let mut wire = serde_json::to_value(f.model(id)).unwrap();
            wire["password"] = serde_json::json!(password);
            wire["browserUpdateSession"] = serde_json::json!(incarnation);
            serde_json::from_value(wire).unwrap()
        };
        let stale = editor("stale-password");
        let review = editor("new-password");
        assert_eq!(save_entry(&f.session, review).unwrap(), id);
        let entry = f.entry(id);
        assert_eq!(entry.field("Password"), Some("new-password"));
        assert_eq!(
            entry.history.last().unwrap().field("Password"),
            Some("old-password")
        );
        f.session.lock(crate::session::LockReason::Manual);
        f.session
            .unlock(SecretString::from("pw".to_owned()))
            .unwrap();
        assert!(save_entry(&f.session, stale).is_err());
        assert_eq!(f.entry(id).field("Password"), Some("new-password"));
    }

    #[test]
    fn browser_password_review_can_restore_or_recreate_only_in_the_original_unlock() {
        let f = fx();
        let id = f.create(|model| model.title = "Existing account".into());
        let mut restore = f.model(id);
        restore.browser_update_session =
            Some(f.session.unlocked_incarnation().unwrap().to_string());
        restore.restore = true;
        restore.password = "reviewed-password".into();
        let mut recreate = restore.clone();
        recreate.id = None;
        recreate.restore = false;

        delete_entry(&f.session, id).unwrap();
        assert_eq!(save_entry(&f.session, restore.clone()).unwrap(), id);
        delete_entry(&f.session, id).unwrap();
        purge_entry(&f.session, id).unwrap();
        let recreated = save_entry(&f.session, recreate.clone()).unwrap();
        assert_ne!(recreated, id);
        assert_eq!(
            f.entry(recreated).field("Password"),
            Some("reviewed-password")
        );

        // Exercise stale restore on an existing, binned entry and stale recreate without an id.
        let mut stale_restore = restore;
        stale_restore.id = Some(recreated.to_string());
        delete_entry(&f.session, recreated).unwrap();
        f.session.lock(crate::session::LockReason::Manual);
        f.session
            .unlock(SecretString::from("pw".to_owned()))
            .unwrap();
        assert!(save_entry(&f.session, recreate).is_err());
        assert!(save_entry(&f.session, stale_restore).is_err());
        assert!(f.db(|db| db.is_in_recycle_bin(recreated)));
    }

    impl Fx {
        fn db<R>(&self, f: impl FnOnce(&Database) -> R) -> R {
            self.session.with_db(f).unwrap()
        }

        fn entry(&self, id: Uuid) -> Entry {
            self.db(|d| d.find_entry(id).unwrap().clone())
        }

        fn model(&self, id: Uuid) -> EntryEditModel {
            self.db(|d| edit_model(d, id).unwrap())
        }

        fn create_as(&self, kind: EntryTypeDto, edit: impl FnOnce(&mut EntryEditModel)) -> Uuid {
            let mut m = new_model(kind, self.root);
            edit(&mut m);
            save_entry(&self.session, m).unwrap()
        }

        fn create(&self, edit: impl FnOnce(&mut EntryEditModel)) -> Uuid {
            self.create_as(EntryTypeDto::Login, edit)
        }

        fn edit(&self, id: Uuid, edit: impl FnOnce(&mut EntryEditModel)) {
            let mut m = self.model(id);
            edit(&mut m);
            save_entry(&self.session, m).unwrap();
        }

        fn write_file(&self, name: &str, bytes: &[u8]) -> std::path::PathBuf {
            let p = self.dir.path().join(name);
            fs::write(&p, bytes).unwrap();
            p
        }
    }

    fn protected(e: &Entry, key: &str) -> Option<bool> {
        e.fields.iter().find(|f| f.key == key).map(|f| f.protected)
    }

    fn titled(title: &str) -> Entry {
        let mut e = Entry::new(NOW);
        e.set_field("Title", title, false);
        e
    }

    fn db_with(entry: Entry) -> (Database, Uuid) {
        let mut db = fast_database("T");
        let id = entry.uuid;
        let root = db.root_id();
        db.add_entry(root, entry, NOW).unwrap();
        (db, id)
    }

    /// Type-level pin: every session-side copy of a secret that these functions hand out is a
    /// `Zeroizing` buffer (wiped on drop). A change back to a plain `String` or `Vec<u8>` stops
    /// compiling here.
    #[test]
    fn secret_returning_functions_hand_out_wiping_buffers() {
        type Text = Result<Zeroizing<String>, SessionError>;
        type Bytes = Result<Zeroizing<Vec<u8>>, SessionError>;
        type Read = Result<(String, Zeroizing<Vec<u8>>), SessionError>;
        let _: fn(&Database, Uuid, &FieldRef) -> Text = reveal;
        let _: fn(&Database, Uuid, &FieldRef, u64) -> Text = reveal_at;
        let _: fn(&Database, Uuid, &str, &FieldRef) -> Text = reveal_history;
        let _: fn(&Path) -> Read = read_attachment_file;
        let _: fn(&Database, Uuid, &str) -> Bytes = attachment_bytes;
        let _: fn(&Database, Uuid) -> Text = crate::generator_service::history_reveal;
    }

    #[test]
    fn a_copy_is_a_fresh_entry_without_passkey_history_or_favorite() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "Bank".into();
            m.password = "pw1".into();
            m.favorite = true;
        });
        f.edit(id, |m| m.password = "pw2".into());
        f.session
            .mutate(|db, _| {
                add_test_passkey(db.find_entry_mut(id).unwrap(), true);
                Ok(())
            })
            .unwrap();
        let copy_id = clone_entry(&f.session, id).unwrap();
        let (source, copy) = (f.entry(id), f.entry(copy_id));
        assert_ne!(copy_id, id);
        assert_eq!(copy.title(), "Bank (2)");
        assert_eq!(copy.field("Password"), Some("pw2"));
        assert_eq!(protected(&copy, "Password"), Some(true));
        assert!(copy.history.is_empty() && !source.history.is_empty());
        assert!(!copy.has_passkey() && source.has_passkey());
        assert!(!copy.is_favorite() && source.is_favorite());
        assert_eq!(copy.usage_count, 0);
        assert_eq!(f.db(|d| d.parent_of_entry(copy_id)), Some(f.root));
        let third = clone_entry(&f.session, id).unwrap();
        assert_eq!(f.entry(third).title(), "Bank (3)");
    }

    /// A copy was never signed in with, and the passkey stays with the original.
    #[test]
    fn a_copy_forgets_sign_in_use_and_a_passkey_method_without_its_passkey() {
        let copy_of = |provider: SignInProvider, passkey: bool| {
            let f = fx();
            let id = f.create(|m| m.title = "Bank".into());
            f.session
                .mutate(|db, _| {
                    let e = db.find_entry_mut(id).ok_or(SessionError::NotFound)?;
                    if passkey {
                        add_test_passkey(e, true);
                    }
                    record_sign_in(e, provider, "bank.example", Timestamp(1_700_000_000));
                    e.set_field(SIGN_IN_EDITED, "2023-11-14T22:13:20Z", false);
                    Ok(())
                })
                .unwrap();
            let before = f.entry(id);
            let copy = f.entry(clone_entry(&f.session, id).unwrap());
            assert_eq!(f.entry(id), before, "the original keeps its record");
            for key in [SIGN_IN_LAST_USED, SIGN_IN_HOST, SIGN_IN_EDITED] {
                assert_eq!(copy.field(key), None, "{key}");
            }
            sign_in_of(&copy).map(|s| s.provider)
        };
        assert_eq!(copy_of(SignInProvider::Passkey, true), None);
        // The user's own note about a passkey kept elsewhere, and any other method, still hold.
        assert_eq!(
            copy_of(SignInProvider::Passkey, false),
            Some(SignInProvider::Passkey)
        );
        assert_eq!(
            copy_of(SignInProvider::Google, true),
            Some(SignInProvider::Google)
        );
    }

    #[test]
    fn a_copy_drops_the_sign_in_method_of_damaged_passkey_material() {
        let (f, id) = passkey_login();
        f.session
            .mutate(|db, _| {
                let entry = db.find_entry_mut(id).unwrap();
                entry.remove_field(PASSKEY_CREDENTIAL_ID);
                record_sign_in(
                    entry,
                    SignInProvider::Passkey,
                    "example.com",
                    Timestamp(1_700_000_000),
                );
                Ok(())
            })
            .unwrap();
        assert!(!f.entry(id).has_passkey());
        let copy = f.entry(clone_entry(&f.session, id).unwrap());
        assert_eq!(sign_in_of(&copy), None);
        assert!(passkey_fields(&copy).is_empty());
        assert_eq!(
            sign_in_of(&f.entry(id)).unwrap().provider,
            SignInProvider::Passkey
        );
    }

    /// Every copy adds references the deduplicated file stores once but an open counts in full.
    #[test]
    fn a_copy_that_would_not_reopen_is_refused() {
        let f = fx();
        let id = f.create(|m| m.title = "Bank".into());
        f.session
            .mutate(|db, _| {
                let e = db.find_entry_mut(id).ok_or(SessionError::NotFound)?;
                e.attachments.push(Attachment {
                    name: "scan".into(),
                    data: vec![7; 1_000_000],
                    protected: false,
                });
                Ok(())
            })
            .unwrap();
        f.session.set_size_limit(2_500_000);
        clone_entry(&f.session, id).unwrap();
        let before = f.session.with_db(Database::clone).unwrap();
        assert_eq!(
            clone_entry(&f.session, id),
            Err(SessionError::VaultTooLarge)
        );
        assert!(f.session.with_db(|db| *db == before).unwrap());
        f.session.flush().unwrap();
    }

    #[test]
    fn a_deleted_or_unknown_entry_cannot_be_copied() {
        let f = fx();
        let id = f.create(|m| m.title = "Bank".into());
        delete_entry(&f.session, id).unwrap();
        assert!(matches!(
            clone_entry(&f.session, id),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(matches!(
            clone_entry(&f.session, Uuid::new_v4()),
            Err(SessionError::NotFound)
        ));
    }

    #[test]
    fn card_text_and_the_formatted_block_can_be_copied() {
        let mut card = titled("Card");
        card.set_field(ENTRY_TYPE_FIELD, "Card", false);
        card.set_field(CARD_HOLDER, "ANN DOE", true);
        card.set_field(CARD_EXPIRY, "12/30", true);
        let (db, id) = db_with(card);
        let read = |field: &FieldRef| reveal(&db, id, field).unwrap().to_string();
        assert_eq!(read(&FieldRef::CardHolder), "ANN DOE");
        assert_eq!(read(&FieldRef::CardExpiry), "12/30");
        let mut address = titled("Home");
        address.set_field(ENTRY_TYPE_FIELD, "Address", false);
        address.set_field("MyPass.Address.city", "Kyiv", true);
        address.set_field("MyPass.Address.postalCode", "01001", true);
        address.set_field("MyPass.Address.countryName", "Ukraine", true);
        let (db, id) = db_with(address);
        assert_eq!(
            reveal(&db, id, &FieldRef::Block).unwrap().as_str(),
            "01001 Kyiv\nUkraine"
        );
    }

    #[test]
    fn new_login_saves_fields_and_urls() {
        let f = fx();
        let both = vec![
            "https://bank.test".to_owned(),
            "https://m.bank.test".to_owned(),
        ];
        let id = f.create(|m| {
            m.title = "Bank".into();
            m.username = "bob".into();
            m.password = "pw1".into();
            m.urls = both.clone();
        });
        let e = f.entry(id);
        assert_eq!(e.urls(), both);
        assert_eq!(e.field("UserName"), Some("bob"));
        assert_eq!(e.field("Title"), Some("Bank"));
        assert_eq!(protected(&e, "Password"), Some(true));
        assert_eq!(protected(&e, "UserName"), Some(false));
        assert!(e.field(ENTRY_TYPE_FIELD).is_none());
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
    }

    #[test]
    fn new_card_protects_number_and_cvv() {
        let f = fx();
        let id = f.create_as(EntryTypeDto::Card, |m| {
            m.title = "Visa".into();
            m.card = Some(CardEdit {
                holder: "Jane Doe".into(),
                number: "4111111111111111".into(),
                expiry: "09/28".into(),
                cvv: "123".into(),
            });
        });
        let e = f.entry(id);
        // The flags are the on-disk contract of the Swift app (KdbxEntryConvenienceTests).
        assert_eq!(protected(&e, CARD_NUMBER), Some(true));
        assert_eq!(protected(&e, CARD_CVV), Some(true));
        assert_eq!(protected(&e, CARD_HOLDER), Some(false));
        assert_eq!(protected(&e, CARD_EXPIRY), Some(false));
        assert_eq!(e.field(CARD_NUMBER), Some("4111111111111111"));
        assert_eq!(e.field(ENTRY_TYPE_FIELD), Some("Card"));
    }

    #[test]
    fn new_notes_entry_stores_body_unprotected_and_type_marker() {
        let f = fx();
        let id = f.create_as(EntryTypeDto::Notes, |m| {
            m.title = "Memo".into();
            m.notes = "# Heading\n\nbody".into();
        });
        let e = f.entry(id);
        assert_eq!(e.field(NOTES_BODY), Some("# Heading\n\nbody"));
        assert_eq!(protected(&e, NOTES_BODY), Some(false));
        assert_eq!(e.field(ENTRY_TYPE_FIELD), Some("Notes"));
        assert!(e.field("Notes").is_none());
        assert_eq!(f.model(id).notes, "# Heading\n\nbody");
    }

    #[test]
    fn login_type_removes_entry_type_field() {
        let f = fx();
        let id = f.create_as(EntryTypeDto::Files, |m| m.title = "Files".into());
        assert_eq!(f.entry(id).field(ENTRY_TYPE_FIELD), Some("Files"));
        f.edit(id, |m| m.entry_type = EntryTypeDto::Login);
        assert!(f.entry(id).field(ENTRY_TYPE_FIELD).is_none());
    }

    #[test]
    fn address_empty_title_uses_label() {
        let f = fx();
        let id = f.create_as(EntryTypeDto::Address, |m| {
            m.title = "   ".into();
            m.notes = "Delivery".into();
            if let Some(a) = m.address.as_mut() {
                a.label = "Work".into();
                a.given_name = "Ada".into();
                a.city = "Warsaw".into();
            }
        });
        let e = f.entry(id);
        assert_eq!(e.title(), "Work");
        assert_eq!(e.field(ENTRY_TYPE_FIELD), Some("Address"));
        assert_eq!(e.field("MyPass.Address.city"), Some("Warsaw"));
        assert_eq!(e.field("Notes"), Some("Delivery"));
        for key in ADDRESS_FIELDS {
            assert_eq!(
                protected(&e, &format!("{ADDRESS_PREFIX}{key}")),
                Some(true),
                "{key}"
            );
        }
        // The stored full name is not synthesised from the parts.
        assert_eq!(f.model(id).address.clone().unwrap().full_name, "");
    }

    fn new_person(f: &Fx, edit: impl FnOnce(&mut PersonDto)) -> Uuid {
        f.create_as(EntryTypeDto::Person, |m| {
            if let Some(p) = m.person.as_mut() {
                edit(p);
            }
        })
    }

    #[test]
    fn new_person_stores_protected_fields_type_marker_and_ordered_links() {
        let f = fx();
        let home = Uuid::from_u128(0xa1);
        let work = Uuid::from_u128(0xa2);
        let id = new_person(&f, |p| {
            p.given_name = "Olena".into();
            p.middle_name = "Petrivna".into();
            p.family_name = "Kovalenko".into();
            p.email = " olena@example.test ".into();
            p.birth_date = "1990-05-17".into();
            p.address_ids = vec![
                work.simple().to_string(),
                home.hyphenated().to_string().to_uppercase(),
                work.simple().to_string(),
            ];
        });
        let e = f.entry(id);
        assert_eq!(e.field(ENTRY_TYPE_FIELD), Some("Person"));
        // No label: the title is the full name.
        assert_eq!(e.title(), "Olena Petrivna Kovalenko");
        assert_eq!(e.field("MyPass.Person.email"), Some("olena@example.test"));
        assert_eq!(e.field("MyPass.Person.birthDate"), Some("1990-05-17"));
        assert_eq!(
            e.field("MyPass.Person.addressIds"),
            Some(format!("{},{}", work.hyphenated(), home.hyphenated()).as_str())
        );
        for key in [
            "givenName",
            "middleName",
            "familyName",
            "email",
            "birthDate",
            "addressIds",
        ] {
            assert_eq!(
                protected(&e, &format!("{PERSON_PREFIX}{key}")),
                Some(true),
                "{key}"
            );
        }
        // An empty label is never written.
        assert!(e.field("MyPass.Person.label").is_none());
        let model = f.model(id);
        let p = model.person.as_ref().unwrap();
        assert_eq!(
            p.address_ids,
            [work.simple().to_string(), home.simple().to_string()]
        );
        assert_eq!(p.middle_name, "Petrivna");
        // None of the person fields shows up as a custom field.
        assert!(model.custom_fields.is_empty());
    }

    #[test]
    fn person_title_prefers_the_title_then_the_label_then_the_name() {
        let f = fx();
        let labelled = new_person(&f, |p| {
            p.label = "Me".into();
            p.given_name = "Ada".into();
        });
        assert_eq!(f.entry(labelled).title(), "Me");
        let titled = f.create_as(EntryTypeDto::Person, |m| {
            m.title = "  Mum ".into();
            m.person.as_mut().unwrap().label = "Home".into();
        });
        assert_eq!(f.entry(titled).title(), "Mum");
    }

    #[test]
    fn person_save_refuses_bad_birth_dates_bad_links_and_a_missing_person() {
        let f = fx();
        let save = |edit: &dyn Fn(&mut EntryEditModel)| {
            let mut m = new_model(EntryTypeDto::Person, f.root);
            edit(&mut m);
            save_entry(&f.session, m)
        };
        for bad in ["2023-02-29", "17.05.1990", "1990-5-17"] {
            let r = save(&|m| m.person.as_mut().unwrap().birth_date = bad.into());
            assert!(matches!(r, Err(SessionError::InvalidInput(_))), "{bad}");
        }
        let r = save(&|m| m.person.as_mut().unwrap().address_ids = vec!["nope".into()]);
        assert!(matches!(r, Err(SessionError::InvalidInput(_))));
        let r = save(&|m| {
            m.person.as_mut().unwrap().address_ids = (0..=MAX_PERSON_ADDRESSES as u128)
                .map(|n| Uuid::from_u128(n + 1).simple().to_string())
                .collect();
        });
        assert!(matches!(r, Err(SessionError::LimitExceeded(_))));
        let r = save(&|m| m.person = None);
        assert!(matches!(r, Err(SessionError::InvalidInput(_))));
        assert!(save(&|m| m.person.as_mut().unwrap().birth_date = "2024-02-29".into()).is_ok());
    }

    #[test]
    fn person_fields_reveal_by_name_but_not_the_links() {
        let f = fx();
        let id = new_person(&f, |p| {
            p.middle_name = "Ivanovych".into();
            p.address_ids = vec![Uuid::from_u128(7).simple().to_string()];
        });
        let reveal = |name: &str| {
            f.db(|d| {
                reveal(
                    d,
                    id,
                    &FieldRef::Person {
                        name: name.to_owned(),
                    },
                )
            })
        };
        assert_eq!(reveal("middleName").unwrap().as_str(), "Ivanovych");
        assert_eq!(reveal("email").unwrap().as_str(), "");
        for bad in ["addressIds", "nickname", "city"] {
            assert!(
                matches!(reveal(bad), Err(SessionError::InvalidInput(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn clearing_a_person_link_list_keeps_the_field_empty() {
        let f = fx();
        let id = new_person(&f, |p| {
            p.given_name = "Ada".into();
            p.address_ids = vec![Uuid::from_u128(9).simple().to_string()];
        });
        f.edit(id, |m| m.person.as_mut().unwrap().address_ids.clear());
        assert_eq!(f.entry(id).field("MyPass.Person.addressIds"), Some(""));
        assert!(f.model(id).person.as_ref().unwrap().address_ids.is_empty());
    }

    #[test]
    fn edit_creates_history_snapshot_and_honours_history_max_items() {
        let mut db = fast_database("T");
        db.meta.history_max_items = 3;
        let f = fx_with(db);
        let id = f.create(|m| m.title = "t0".into());
        assert!(f.entry(id).history.is_empty());
        for n in 1..=6 {
            f.edit(id, |m| m.title = format!("t{n}"));
        }
        let e = f.entry(id);
        assert_eq!(e.history.len(), 3);
        assert_eq!(e.title(), "t6");
        assert_eq!(e.history.last().map(Entry::title), Some("t5"));
    }

    #[test]
    fn unchanged_save_records_nothing() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "x".into();
            m.password = "p".into();
        });
        let before = f.entry(id);
        f.session.flush().unwrap();
        f.edit(id, |_| {});
        assert_eq!(f.entry(id), before);
        assert!(f.entry(id).history.is_empty());
        assert_eq!(f.session.status().save.state, SaveState::Idle);
    }

    #[test]
    fn edit_preserves_passkey_and_unknown_custom_fields() {
        let mut e = titled("Site");
        e.set_field("KPEX_PASSKEY_CREDENTIAL_ID", "abc", false);
        e.set_field("KPEX_PASSKEY_PRIVATE_KEY_PEM", "pem", true);
        e.set_field("Recovery codes", "1111 2222", true);
        e.set_field("URL", "https://site.test", false);
        e.string_arrays.push(StringArray {
            key: "KP2A_URL".into(),
            values: vec!["https://a.test".into(), "https://b.test".into()],
        });
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let model = f.model(id);
        assert_eq!(model.custom_fields.len(), 1);
        assert_eq!(model.custom_fields[0].key, "Recovery codes");
        assert!(model.urls.len() == 3);
        f.edit(id, |m| m.title = "Renamed".into());
        let e = f.entry(id);
        assert_eq!(e.title(), "Renamed");
        assert_eq!(e.field("KPEX_PASSKEY_CREDENTIAL_ID"), Some("abc"));
        assert_eq!(e.field("KPEX_PASSKEY_PRIVATE_KEY_PEM"), Some("pem"));
        assert_eq!(protected(&e, "KPEX_PASSKEY_PRIVATE_KEY_PEM"), Some(true));
        assert_eq!(e.field("Recovery codes"), Some("1111 2222"));
        assert_eq!(protected(&e, "Recovery codes"), Some(true));
        assert_eq!(
            e.string_arrays,
            vec![StringArray {
                key: "KP2A_URL".into(),
                values: vec!["https://a.test".into(), "https://b.test".into()],
            }]
        );
        assert_eq!(e.history.len(), 1);
    }

    // ---- passkeys (ports of the Swift EntryEditSaveLogicTests) ----

    fn passkey_fields(e: &Entry) -> Vec<(String, String, bool)> {
        e.fields
            .iter()
            .filter(|f| f.key.starts_with(PASSKEY_PREFIX))
            .map(|f| (f.key.clone(), f.value().to_owned(), f.protected))
            .collect()
    }

    /// A login with a password, a TOTP secret, a custom field and a full MyPass passkey.
    fn passkey_login() -> (Fx, Uuid) {
        let mut e = titled("Example");
        e.set_field("UserName", "alice", false);
        e.set_field("Password", "hunter2", true);
        e.set_field(OTP, TOTP_SECRET, true);
        e.set_field("Recovery code", "abc", false);
        add_test_passkey(&mut e, true);
        let (db, id) = db_with(e);
        (fx_with(db), id)
    }

    #[test]
    fn edit_preserves_passkey_fields() {
        let (f, id) = passkey_login();
        let before = passkey_fields(&f.entry(id));
        assert_eq!(before.len(), 8);
        f.edit(id, |m| m.title = "Renamed".into());
        let e = f.entry(id);
        assert_eq!(e.title(), "Renamed");
        // Byte-identical values and unchanged protection flags, in the same order.
        assert_eq!(passkey_fields(&e), before);
        for key in [
            PASSKEY_CREDENTIAL_ID,
            PASSKEY_PRIVATE_KEY_PEM,
            PASSKEY_USER_HANDLE,
        ] {
            assert_eq!(protected(&e, key), Some(true), "{key}");
        }
        assert!(e.has_passkey());
        assert_eq!(e.history.len(), 1);
    }

    #[test]
    fn edit_model_never_carries_passkey_secrets() {
        let (f, id) = passkey_login();
        let model = f.model(id);
        let json = serde_json::to_string(&model).unwrap();
        for secret in [
            TEST_PASSKEY_PEM,
            "BEGIN",
            "TestPasskeyBodyXyz",
            TEST_PASSKEY_CREDENTIAL_ID,
            TEST_PASSKEY_USER_HANDLE,
            PASSKEY_PREFIX,
        ] {
            assert!(!json.contains(secret), "{secret}");
        }
        // The read-only meta is there, and nothing asks for a removal.
        let meta = model.passkey.clone().unwrap();
        assert_eq!(meta.relying_party, "example.com");
        assert_eq!(meta.username, "alice@example.com");
        assert_eq!(meta.created, Some(1_700_000_000_000.0));
        assert!(!model.remove_passkey);
        assert!(model
            .custom_fields
            .iter()
            .all(|c| !c.key.starts_with(PASSKEY_PREFIX)));
        // A new entry has neither.
        let fresh = new_model(EntryTypeDto::Login, f.root);
        assert!(fresh.passkey.is_none() && !fresh.remove_passkey);
    }

    #[test]
    fn edit_model_without_new_fields_still_deserialises() {
        // An encrypted draft stored before `passkey` / `removePasskey` existed.
        let f = fx();
        let mut json = serde_json::to_value(new_model(EntryTypeDto::Login, f.root)).unwrap();
        let obj = json.as_object_mut().unwrap();
        obj.remove("passkey");
        obj.remove("removePasskey");
        obj.remove("passkeyRef");
        let model: EntryEditModel = serde_json::from_value(json).unwrap();
        assert!(model.passkey.is_none() && !model.remove_passkey && model.passkey_ref.is_none());
        // A draft whose passkey meta predates `usable` loads too (as not usable; display only).
        let mut json = serde_json::to_value(new_model(EntryTypeDto::Login, f.root)).unwrap();
        json["passkey"] =
            serde_json::json!({"relyingParty": "example.com", "username": "a", "created": null});
        let model: EntryEditModel = serde_json::from_value(json).unwrap();
        assert!(!model.passkey.clone().unwrap().usable);
    }

    #[test]
    fn kpex_keys_are_not_offered_as_custom_fields_and_cannot_be_created() {
        let (f, id) = passkey_login();
        let keys: Vec<String> = f
            .model(id)
            .custom_fields
            .iter()
            .map(|c| c.key.clone())
            .collect();
        assert_eq!(keys, ["Recovery code"]);
        for key in [
            PASSKEY_PRIVATE_KEY_PEM,
            PASSKEY_CREDENTIAL_ID,
            PASSKEY_USER_HANDLE,
            "KPEX_PASSKEY_SOMETHING_NEW",
        ] {
            let mut m = f.model(id);
            m.custom_fields.push(CustomFieldEdit {
                key: key.into(),
                value: "attacker".into(),
                protected: false,
            });
            let err = save_entry(&f.session, m).unwrap_err();
            assert!(
                matches!(err, SessionError::InvalidInput(_)),
                "{key}: {err:?}"
            );
        }
        assert_eq!(
            f.entry(id).field(PASSKEY_PRIVATE_KEY_PEM),
            Some(TEST_PASSKEY_PEM)
        );
    }

    #[test]
    fn model_passkey_is_ignored_as_input() {
        let (f, id) = passkey_login();
        let before = passkey_fields(&f.entry(id));
        // Clearing or rewriting the display data changes nothing on save.
        f.edit(id, |m| {
            m.title = "Changed".into();
            m.passkey = None;
        });
        f.edit(id, |m| {
            m.passkey = Some(PasskeyMeta {
                relying_party: "evil.test".into(),
                username: "mallory".into(),
                created: None,
                usable: true,
            });
        });
        assert_eq!(passkey_fields(&f.entry(id)), before);
        // And a new entry cannot be given a passkey through it.
        let new_id = f.create(|m| {
            m.title = "Fresh".into();
            m.passkey = Some(PasskeyMeta {
                relying_party: "evil.test".into(),
                username: "mallory".into(),
                created: None,
                usable: true,
            });
        });
        assert!(passkey_fields(&f.entry(new_id)).is_empty());
    }

    #[test]
    fn remove_is_deferred_until_save_and_cancel_keeps_it() {
        let (f, id) = passkey_login();
        let before = passkey_fields(&f.entry(id));
        // The user ticks "remove" and cancels: the model is dropped, nothing is saved.
        let mut cancelled = f.model(id);
        cancelled.remove_passkey = true;
        drop(cancelled);
        assert_eq!(passkey_fields(&f.entry(id)), before);
        // A save without the flag keeps it.
        f.edit(id, |m| m.title = "Kept".into());
        assert_eq!(passkey_fields(&f.entry(id)), before);
        let history_before = f.entry(id).history.len();
        // A save with the flag removes every `KPEX_PASSKEY_*` field, including unknown ones.
        f.session
            .mutate(|db, _| {
                db.find_entry_mut(id)
                    .unwrap()
                    .set_field("KPEX_PASSKEY_FUTURE_FIELD", "x", false);
                Ok(())
            })
            .unwrap();
        f.edit(id, |m| m.remove_passkey = true);
        let e = f.entry(id);
        assert!(passkey_fields(&e).is_empty());
        assert!(!e.has_passkey());
        assert!(f.model(id).passkey.is_none());
        // The history snapshot taken by the save still holds the key.
        assert_eq!(e.history.len(), history_before + 1);
        let last = e.history.last().unwrap();
        assert_eq!(last.field(PASSKEY_PRIVATE_KEY_PEM), Some(TEST_PASSKEY_PEM));
        assert!(last.has_passkey());
    }

    #[test]
    fn remove_leaves_rest_of_entry_intact() {
        let (f, id) = passkey_login();
        f.edit(id, |m| m.remove_passkey = true);
        let e = f.entry(id);
        assert_eq!(e.title(), "Example");
        assert_eq!(e.field("UserName"), Some("alice"));
        assert_eq!(e.field("Password"), Some("hunter2"));
        assert_eq!(e.otp_source(), Some(TOTP_SECRET));
        assert_eq!(e.field("Recovery code"), Some("abc"));
        assert!(passkey_fields(&e).is_empty());
    }

    #[test]
    fn removing_the_stored_passkey_clears_its_sign_in_method() {
        for (replacement, expected) in [
            (SignInEdit::Unchanged, None),
            (
                SignInEdit::Set {
                    provider: SignInProvider::Passkey,
                },
                None,
            ),
            (
                SignInEdit::Set {
                    provider: SignInProvider::Password,
                },
                Some(SignInProvider::Password),
            ),
        ] {
            let (f, id) = passkey_login();
            f.edit(id, |m| {
                m.sign_in_edit = SignInEdit::Set {
                    provider: SignInProvider::Passkey,
                };
            });
            f.edit(id, |m| {
                m.remove_passkey = true;
                m.sign_in_edit = replacement;
            });
            let entry = f.entry(id);
            assert!(!entry.has_passkey());
            assert_eq!(sign_in_of(&entry).map(|method| method.provider), expected);
            assert!(entry.field(SIGN_IN_EDITED).is_some());
        }
    }

    /// What a browser replace does to the entry (popup consent): a fresh key and credential id.
    fn replace_passkey(f: &Fx, id: Uuid) {
        f.session
            .mutate(|db, _| {
                let e = db.find_entry_mut(id).unwrap();
                e.set_field(PASSKEY_CREDENTIAL_ID, "BAUGBwgJCgs", true);
                e.set_field(PASSKEY_PRIVATE_KEY_PEM, "replacement-key", true);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn remove_skips_a_passkey_stored_after_the_editor_opened() {
        let (f, id) = passkey_login();
        // The editor opens and the user ticks Remove; meanwhile the browser replaces the passkey.
        let mut m = f.model(id);
        m.title = "Edited".into();
        m.remove_passkey = true;
        replace_passkey(&f, id);
        let replaced = passkey_fields(&f.entry(id));
        save_entry(&f.session, m).unwrap();
        let e = f.entry(id);
        // The rest of the edit is saved, the passkey the user never saw is kept.
        assert_eq!(e.title(), "Edited");
        assert_eq!(passkey_fields(&e), replaced);
        assert_eq!(e.field(PASSKEY_PRIVATE_KEY_PEM), Some("replacement-key"));
        // A fresh editor sees the new passkey and can remove that one.
        f.edit(id, |m| m.remove_passkey = true);
        assert!(passkey_fields(&f.entry(id)).is_empty());
    }

    #[test]
    fn remove_needs_the_reference_of_this_entrys_passkey() {
        let (f, id) = passkey_login();
        let before = passkey_fields(&f.entry(id));
        // No reference, or a made-up one: nothing is removed.
        for forged in [None, Some("0".repeat(32)), Some(String::new())] {
            f.edit(id, |m| {
                m.remove_passkey = true;
                m.passkey_ref = forged.clone();
            });
            assert_eq!(passkey_fields(&f.entry(id)), before, "{forged:?}");
        }
        // The reference of another entry's passkey does not match this one either.
        let other = f.create(|m| m.title = "Other".into());
        f.session
            .mutate(|db, _| {
                let e = db.find_entry_mut(other).unwrap();
                add_test_passkey(e, true);
                e.set_field(PASSKEY_CREDENTIAL_ID, "CQoLDA0ODxA", true);
                Ok(())
            })
            .unwrap();
        let foreign = f.model(other).passkey_ref.clone();
        assert!(foreign.is_some());
        f.edit(id, |m| {
            m.remove_passkey = true;
            m.passkey_ref = foreign.clone();
        });
        assert_eq!(passkey_fields(&f.entry(id)), before);
        assert!(f.entry(other).has_passkey());
    }

    #[test]
    fn damaged_passkey_is_in_the_model_and_can_be_removed() {
        let mut e = titled("Broken");
        add_test_passkey(&mut e, true);
        e.set_field(PASSKEY_CREDENTIAL_ID, "not base64!", true);
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let m = f.model(id);
        let meta = m.passkey.clone().unwrap();
        assert!(!meta.usable);
        assert!(m.passkey_ref.is_some());
        let json = serde_json::to_string(&m).unwrap();
        assert!(!json.contains("not base64!") && !json.contains(TEST_PASSKEY_PEM));
        f.edit(id, |m| m.remove_passkey = true);
        assert!(passkey_fields(&f.entry(id)).is_empty());
        assert!(f.model(id).passkey.is_none());
    }

    #[test]
    fn remove_on_entry_without_passkey_is_a_no_op() {
        let f = fx();
        let id = f.create(|m| m.title = "Plain".into());
        f.session.flush().unwrap();
        let before = f.entry(id);
        f.edit(id, |m| m.remove_passkey = true);
        assert_eq!(f.entry(id), before);
        assert!(f.entry(id).history.is_empty());
    }

    #[test]
    fn reveal_refuses_passkey_fields() {
        let (f, id) = passkey_login();
        for key in [
            PASSKEY_PRIVATE_KEY_PEM,
            PASSKEY_CREDENTIAL_ID,
            PASSKEY_USER_HANDLE,
            PASSKEY_RELYING_PARTY,
        ] {
            let field = FieldRef::Custom { key: key.into() };
            let err = f.db(|d| reveal_at(d, id, &field, 0)).unwrap_err();
            assert!(
                matches!(err, SessionError::InvalidInput(_)),
                "{key}: {err:?}"
            );
        }
    }

    #[test]
    fn custom_fields_are_replaced_added_and_removed() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "x".into();
            m.custom_fields = vec![
                CustomFieldEdit {
                    key: "a".into(),
                    value: "1".into(),
                    protected: false,
                },
                CustomFieldEdit {
                    key: "b".into(),
                    value: "2".into(),
                    protected: true,
                },
            ];
        });
        f.edit(id, |m| {
            m.custom_fields.remove(0);
            m.custom_fields.push(CustomFieldEdit {
                key: "c".into(),
                value: "3".into(),
                protected: false,
            });
        });
        let e = f.entry(id);
        assert!(e.field("a").is_none());
        assert_eq!(e.field("b"), Some("2"));
        assert_eq!(protected(&e, "b"), Some(true));
        assert_eq!(e.field("c"), Some("3"));
    }

    #[test]
    fn custom_field_with_reserved_key_rejected() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        for key in [
            "Password",
            "KPEX_PASSKEY_CREDENTIAL_ID",
            "KP2A_URL",
            "MyPass.CVV",
        ] {
            let mut m = f.model(id);
            m.custom_fields.push(CustomFieldEdit {
                key: key.into(),
                value: "v".into(),
                protected: false,
            });
            assert!(
                matches!(
                    save_entry(&f.session, m),
                    Err(SessionError::InvalidInput(_))
                ),
                "{key}"
            );
        }
        let mut m = f.model(id);
        let dup = CustomFieldEdit {
            key: "dup".into(),
            value: "v".into(),
            protected: false,
        };
        m.custom_fields = vec![dup.clone(), dup];
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
        let mut m = f.model(id);
        m.custom_fields.push(CustomFieldEdit {
            key: String::new(),
            value: "v".into(),
            protected: false,
        });
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.entry(id).history.is_empty());
    }

    #[test]
    fn invalid_totp_rejected_valid_otpauth_and_base32_accepted() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        let mut m = f.model(id);
        m.totp = "!!! not a secret".into();
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.entry(id).field("otp").is_none());

        f.edit(id, |m| m.totp = TOTP_SECRET.into());
        assert_eq!(f.entry(id).field("otp"), Some(TOTP_SECRET));
        assert_eq!(protected(&f.entry(id), "otp"), Some(true));

        let uri = format!("otpauth://totp/Acme:bob?secret={TOTP_SECRET}&digits=8");
        f.edit(id, |m| m.totp = uri.clone());
        assert_eq!(f.entry(id).field("otp"), Some(uri.as_str()));

        f.edit(id, |m| m.totp = String::new());
        assert!(f.entry(id).field("otp").is_none());
    }

    #[test]
    fn adding_ninth_attachment_rejected() {
        let mut e = titled("Full");
        for n in 0..MAX_ATTACHMENTS_PER_ENTRY {
            e.attachments.push(Attachment {
                name: format!("f{n}"),
                data: vec![1],
                protected: false,
            });
        }
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let path = f.write_file("extra.txt", b"x");
        let before = f.entry(id);
        let mut m = f.model(id);
        m.title = "changed".into();
        m.attachment_ops = vec![AttachmentOp::Add {
            path: path.to_string_lossy().into_owned(),
        }];
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::LimitExceeded(_))
        ));
        assert_eq!(f.entry(id), before);
    }

    #[test]
    fn file_over_5_mib_rejected_5_mib_exactly_accepted() {
        let f = fx();
        let exact = f.write_file("exact.bin", &vec![7u8; MAX_ATTACHMENT_BYTES]);
        let (name, data) = read_attachment_file(&exact).unwrap();
        assert_eq!(name, "exact.bin");
        assert_eq!(data.len(), MAX_ATTACHMENT_BYTES);
        let over = f.write_file("over.bin", &vec![7u8; MAX_ATTACHMENT_BYTES + 1]);
        assert!(matches!(
            read_attachment_file(&over),
            Err(SessionError::LimitExceeded(_))
        ));
    }

    #[test]
    fn oversized_existing_attachments_survive_title_edit() {
        let mut e = titled("Legacy");
        for n in 0..10 {
            e.attachments.push(Attachment {
                name: format!("f{n}"),
                data: vec![n as u8; if n == 3 { 6 * 1024 * 1024 } else { 4 }],
                protected: false,
            });
        }
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let before = f.entry(id).attachments;
        assert_eq!(f.model(id).attachments.len(), 10);
        f.edit(id, |m| m.title = "Renamed".into());
        let e = f.entry(id);
        assert_eq!(e.title(), "Renamed");
        assert_eq!(e.attachments, before);
        assert_eq!(e.attachments.len(), 10);
    }

    #[test]
    fn attachment_add_reads_name_and_bytes_from_path() {
        let f = fx();
        let path = f.write_file("note.txt", b"abc");
        let id = f.create(|m| {
            m.title = "x".into();
            m.attachment_ops = vec![AttachmentOp::Add {
                path: path.to_string_lossy().into_owned(),
            }];
        });
        let e = f.entry(id);
        assert_eq!(e.attachments.len(), 1);
        assert_eq!(e.attachments[0].name, "note.txt");
        assert_eq!(e.attachments[0].data, b"abc");
        let meta = f.model(id).attachments.clone();
        assert_eq!(meta[0].name, "note.txt");
        assert_eq!(meta[0].size, 3.0);
    }

    #[test]
    fn attachment_directory_refused() {
        let f = fx();
        assert!(matches!(
            read_attachment_file(f.dir.path()),
            Err(SessionError::InvalidInput(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn attachment_symlink_to_file_followed() {
        let f = fx();
        let target = f.write_file("target.txt", b"real");
        let link = f.dir.path().join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let (name, data) = read_attachment_file(&link).unwrap();
        assert_eq!(name, "link.txt");
        assert_eq!(data.as_slice(), b"real");
    }

    #[test]
    fn attachment_missing_file_is_io_error() {
        let f = fx();
        assert!(matches!(
            read_attachment_file(&f.dir.path().join("absent")),
            Err(SessionError::Io(_))
        ));
    }

    #[test]
    fn attachment_remove_by_name() {
        let mut e = titled("Files");
        for name in ["a", "b"] {
            e.attachments.push(Attachment {
                name: name.into(),
                data: vec![1],
                protected: false,
            });
        }
        let (db, id) = db_with(e);
        let f = fx_with(db);
        f.edit(id, |m| {
            m.attachment_ops = vec![AttachmentOp::Remove { name: "a".into() }];
        });
        let names: Vec<String> = f
            .entry(id)
            .attachments
            .into_iter()
            .map(|a| a.name)
            .collect();
        assert_eq!(names, ["b"]);
        let mut m = f.model(id);
        m.attachment_ops = vec![AttachmentOp::Remove { name: "zzz".into() }];
        assert_eq!(save_entry(&f.session, m), Err(SessionError::NotFound));
    }

    #[test]
    fn export_attachment_writes_exact_bytes() {
        let mut e = titled("Files");
        e.attachments.push(Attachment {
            name: "blob".into(),
            data: vec![0, 1, 2, 255],
            protected: false,
        });
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let dest = f.dir.path().join("out.bin");
        let bytes = f.db(|d| attachment_bytes(d, id, "blob")).unwrap();
        write_attachment(&dest, &bytes).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), [0, 1, 2, 255]);
        assert_eq!(
            f.db(|d| attachment_bytes(d, id, "nope"))
                .map(|b| b.to_vec()),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn delete_moves_to_bin_and_restore_returns() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        delete_entry(&f.session, id).unwrap();
        assert!(f.db(|d| d.is_in_recycle_bin(id)));
        restore_entry(&f.session, id, Some(f.root)).unwrap();
        assert!(!f.db(|d| d.is_in_recycle_bin(id)));
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
        assert_eq!(
            restore_entry(&f.session, id, Some(f.root)),
            Err(SessionError::InvalidInput(
                "entry is not in the recycle bin".into()
            ))
        );
        assert_eq!(
            delete_entry(&f.session, Uuid::new_v4()),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn purge_tombstones() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        purge_entry(&f.session, id).unwrap();
        assert!(f.db(|d| d.find_entry(id).is_none()));
        assert!(f.db(|d| d.deleted_objects.iter().any(|o| o.uuid == id)));
    }

    #[test]
    fn empty_bin_purges_all_and_returns_count() {
        let f = fx();
        assert_eq!(empty_bin(&f.session), Ok(0));
        let ids: Vec<Uuid> = (0..3)
            .map(|n| f.create(|m| m.title = format!("e{n}")))
            .collect();
        let keep = f.create(|m| m.title = "keep".into());
        let group = create_group(&f.session, f.root, "G", None).unwrap();
        let nested = f.create(|m| {
            m.title = "nested".into();
            m.group_id = group.simple().to_string();
        });
        for id in &ids {
            delete_entry(&f.session, *id).unwrap();
        }
        delete_group(&f.session, group).unwrap();
        assert_eq!(empty_bin(&f.session), Ok(4));
        f.db(|d| {
            for id in ids.iter().chain([&nested]) {
                assert!(d.find_entry(*id).is_none());
            }
            assert!(d.find_entry(keep).is_some());
            assert!(d.find_group(group).is_none());
            let bin = d
                .meta
                .recycle_bin_uuid
                .and_then(|b| d.find_group(b))
                .unwrap();
            assert!(bin.entries.is_empty() && bin.groups.is_empty());
        });
        assert_eq!(empty_bin(&f.session), Ok(0));
    }

    #[test]
    fn move_entry_changes_group() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        let g = create_group(&f.session, f.root, "G", None).unwrap();
        move_entry(&f.session, id, g).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(g));
        assert_eq!(
            move_entry(&f.session, id, Uuid::new_v4()),
            Err(SessionError::NotFound)
        );
        // Saving the edit model with another group moves too.
        f.edit(id, |m| m.group_id = f.root.simple().to_string());
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
    }

    #[test]
    fn set_favorite_toggles_without_history() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        set_favorite(&f.session, id, true).unwrap();
        assert!(f.entry(id).is_favorite());
        assert!(f.model(id).favorite);
        set_favorite(&f.session, id, false).unwrap();
        assert!(!f.entry(id).is_favorite());
        assert!(f.entry(id).history.is_empty());
        assert_eq!(
            set_favorite(&f.session, Uuid::new_v4(), true),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn reveal_returns_each_field_kind() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "Bank".into();
            m.username = "bob".into();
            m.password = "hunter2".into();
            m.urls = vec!["https://bank.test".into()];
            m.totp = TOTP_SECRET.into();
            m.notes = "n".into();
            m.custom_fields = vec![CustomFieldEdit {
                key: "Recovery".into(),
                value: "r-1".into(),
                protected: true,
            }];
        });
        let card = f.create_as(EntryTypeDto::Card, |m| {
            m.card = Some(CardEdit {
                holder: "J".into(),
                number: "4111".into(),
                expiry: "09/28".into(),
                cvv: "7391".into(),
            });
        });
        let note = f.create_as(EntryTypeDto::Notes, |m| m.notes = "secret body".into());
        f.db(|d| {
            let r = |id, field: FieldRef| reveal(d, id, &field).unwrap().to_string();
            assert_eq!(r(id, FieldRef::Username), "bob");
            assert_eq!(r(id, FieldRef::Password), "hunter2");
            assert_eq!(r(id, FieldRef::Url), "https://bank.test");
            assert_eq!(r(id, FieldRef::NotesBody), "n");
            assert_eq!(
                r(
                    id,
                    FieldRef::Custom {
                        key: "Recovery".into()
                    }
                ),
                "r-1"
            );
            assert_eq!(r(card, FieldRef::CardCvv), "7391");
            assert_eq!(r(card, FieldRef::CardNumber), "4111");
            assert_eq!(r(note, FieldRef::NotesBody), "secret body");
            let secs = 1_700_000_000;
            let code = reveal_at(d, id, &FieldRef::Totp, secs).unwrap();
            assert_eq!(code.len(), 6);
            assert_eq!(*code, totp_now(d, id, secs).unwrap().code);
            // The clock-reading variant also yields a code.
            assert_eq!(reveal(d, id, &FieldRef::Totp).unwrap().len(), 6);
            assert_eq!(
                reveal(d, id, &FieldRef::Custom { key: "nope".into() }),
                Err(SessionError::NotFound)
            );
            assert!(matches!(
                reveal(
                    d,
                    id,
                    &FieldRef::Custom {
                        key: "Password".into()
                    }
                ),
                Err(SessionError::InvalidInput(_))
            ));
            assert_eq!(
                reveal(d, card, &FieldRef::Totp),
                Err(SessionError::NotFound)
            );
        });
    }

    #[test]
    fn reveal_missing_entry_not_found() {
        let f = fx();
        f.db(|d| {
            assert_eq!(
                reveal(d, Uuid::new_v4(), &FieldRef::Password),
                Err(SessionError::NotFound)
            );
        });
    }

    #[test]
    fn history_lists_newest_first_with_changed_field_names() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "A".into();
            m.password = "p1".into();
        });
        f.edit(id, |m| m.password = "p2".into());
        let items = f.db(|d| history(d, id)).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].index, 0);
        assert_eq!(items[0].title, "A");
        assert_eq!(items[0].changed_fields, ["Password"]);
        assert_eq!(items[0].modified, NOW.0 as f64 * 1000.0);

        f.edit(id, |m| m.title = "B".into());
        f.edit(id, |m| m.title = "C".into());
        let items = f.db(|d| history(d, id)).unwrap();
        let titles: Vec<&str> = items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles, ["B", "A", "A"]);
        assert_eq!(items[1].changed_fields, ["Title"]);
        assert_eq!(items[2].changed_fields, ["Password"]);
        assert_eq!(items[0].changed_fields, ["Title"]);
        assert_eq!(items.iter().map(|i| i.index).collect::<Vec<_>>(), [0, 1, 2]);
    }

    fn revision(f: &Fx, id: Uuid, index: usize) -> String {
        f.db(|d| history(d, id)).unwrap()[index].revision.clone()
    }

    #[test]
    fn reveal_history_returns_the_value_of_that_version_only() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "A".into();
            m.username = "old-user".into();
            m.password = "p1".into();
        });
        f.edit(id, |m| m.password = "p2".into());
        f.edit(id, |m| {
            m.password = "p3".into();
            m.username = "new-user".into();
        });
        // Newest first: index 0 is the state before the last edit, index 1 the original.
        let newest = revision(&f, id, 0);
        let oldest = revision(&f, id, 1);
        assert_ne!(newest, oldest);
        let reveal = |rev: &str, field: FieldRef| {
            f.db(|d| reveal_history(d, id, rev, &field))
                .map(|v| v.to_string())
        };
        assert_eq!(reveal(&newest, FieldRef::Password), Ok("p2".into()));
        assert_eq!(reveal(&oldest, FieldRef::Password), Ok("p1".into()));
        assert_eq!(reveal(&oldest, FieldRef::Username), Ok("old-user".into()));
        // The live value is untouched and still comes from `reveal`.
        assert_eq!(
            f.db(|d| reveal_at(d, id, &FieldRef::Password, 0))
                .map(|v| v.to_string()),
            Ok("p3".into())
        );
        assert_eq!(
            reveal("no-such-revision", FieldRef::Password),
            Err(SessionError::NotFound)
        );
        assert_eq!(
            f.db(|d| reveal_history(d, Uuid::new_v4(), &newest, &FieldRef::Password)),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn a_revision_names_the_same_version_after_one_is_prepended() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "Same".into();
            m.password = "first".into();
        });
        // Same title every time: only the password tells the versions apart.
        f.edit(id, |m| m.password = "second".into());
        f.edit(id, |m| m.password = "third".into());
        let listed = f.db(|d| history(d, id)).unwrap();
        assert_eq!(listed[0].title, listed[1].title);
        assert_ne!(listed[0].revision, listed[1].revision);
        let second = listed[0].revision.clone();
        // A sync or edit lands a newer version between the listing and the click: the old index
        // 0 now names another version, the revision still names the one the user looked at.
        f.edit(id, |m| m.password = "fourth".into());
        let now = f.db(|d| history(d, id)).unwrap();
        assert_ne!(now[0].revision, second);
        assert_eq!(now[1].revision, second);
        assert_eq!(
            f.db(|d| reveal_history(d, id, &second, &FieldRef::Password))
                .map(|v| v.to_string()),
            Ok("second".into())
        );
        // A version that was trimmed away answers NotFound instead of another password.
        f.session
            .mutate(|db, _| {
                if let Some(entry) = db.find_entry_mut(id) {
                    entry
                        .history
                        .retain(|v| v.field("Password") != Some("second"));
                }
                Ok(())
            })
            .unwrap();
        assert_eq!(
            f.db(|d| reveal_history(d, id, &second, &FieldRef::Password)),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn identical_versions_share_a_revision_and_the_name_is_not_a_digest_of_the_value() {
        let f = fx();
        let id = f.create(|m| m.password = "hunter2".into());
        f.edit(id, |m| m.password = "next".into());
        let rev = revision(&f, id, 0);
        assert_eq!(rev.len(), 32);
        // Salted: guessing the password and hashing it does not reproduce the revision.
        use sha2::{Digest, Sha256};
        let guess: String = Sha256::digest(b"hunter2")
            .iter()
            .take(16)
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_ne!(rev, guess);
        // Stable for the same version across listings.
        assert_eq!(revision(&f, id, 0), rev);
    }

    #[test]
    fn reveal_history_refuses_a_code_and_reserved_custom_keys() {
        let f = fx();
        let id = f.create(|m| m.title = "A".into());
        f.edit(id, |m| m.title = "B".into());
        let rev = revision(&f, id, 0);
        let refused = |field: FieldRef| {
            matches!(
                f.db(|d| reveal_history(d, id, &rev, &field)),
                Err(SessionError::InvalidInput(_))
            )
        };
        assert!(refused(FieldRef::Totp));
        assert!(refused(FieldRef::Custom {
            key: "Password".into()
        }));
    }

    #[test]
    fn history_lists_exactly_the_fields_a_version_can_reveal() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "A".into();
            m.password = "p1".into();
            m.custom_fields = vec![CustomFieldEdit {
                key: "MyPass.Project".into(),
                value: "alpha".into(),
                protected: false,
            }];
        });
        f.session
            .mutate(|db, _| {
                crate::testing::add_test_passkey(db.find_entry_mut(id).unwrap(), true);
                Ok(())
            })
            .unwrap();
        // The newest snapshot holds the password, the project and a passkey; the edit changes
        // the password and project, adds a field the snapshot never had and removes the passkey.
        f.edit(id, |m| {
            m.password = "p2".into();
            m.custom_fields = vec![
                CustomFieldEdit {
                    key: "MyPass.Project".into(),
                    value: "beta".into(),
                    protected: false,
                },
                CustomFieldEdit {
                    key: "Brand new".into(),
                    value: "v".into(),
                    protected: false,
                },
            ];
            m.remove_passkey = true;
        });
        let items = f.db(|d| history(d, id)).unwrap();
        let newest = &items[0];
        assert!(newest.changed_fields.iter().any(|k| k == "Brand new"));
        assert!(newest
            .changed_fields
            .iter()
            .any(|k| k.starts_with("KPEX_PASSKEY")));
        let keys: Vec<&str> = newest.revealable.iter().map(|r| r.key.as_str()).collect();
        // The old snapshot held the password and the project; it never held "Brand new", and
        // passkey material is never offered.
        assert_eq!(keys.len(), 2, "{keys:?}");
        assert!(newest.revealable.iter().any(|r| r.field
            == FieldRef::Custom {
                key: "MyPass.Project".into()
            }));
        assert!(newest
            .revealable
            .iter()
            .any(|r| r.field == FieldRef::Password));
        assert!(!newest.revealable.iter().any(|r| r.key == "Brand new"));
        assert!(!newest
            .revealable
            .iter()
            .any(|r| r.key.starts_with("KPEX_PASSKEY")));
        // Every descriptor is accepted by the reveal command, with the value of that snapshot.
        for r in &newest.revealable {
            assert!(f
                .db(|d| reveal_history(d, id, &newest.revision, &r.field))
                .is_ok());
        }
        assert_eq!(
            f.db(|d| reveal_history(
                d,
                id,
                &newest.revision,
                &FieldRef::Custom {
                    key: "MyPass.Project".into()
                }
            ))
            .map(|v| v.to_string()),
            Ok("alpha".into())
        );
    }

    #[test]
    fn history_listing_never_carries_values() {
        let f = fx();
        let id = f.create(|m| m.password = "very-secret-old".into());
        f.edit(id, |m| m.password = "very-secret-new".into());
        let items = f.db(|d| history(d, id)).unwrap();
        let wire = format!("{items:?}");
        assert!(!wire.contains("very-secret"));
    }

    #[test]
    fn history_of_missing_entry_is_not_found() {
        let f = fx();
        assert_eq!(
            f.db(|d| history(d, Uuid::new_v4())),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn restore_history_is_itself_snapshotted() {
        let f = fx();
        let id = f.create(|m| {
            m.title = "A".into();
            m.password = "old".into();
        });
        f.edit(id, |m| m.password = "new".into());
        assert_eq!(f.entry(id).history.len(), 1);
        restore_history(&f.session, id, &revision(&f, id, 0)).unwrap();
        let e = f.entry(id);
        assert_eq!(e.field("Password"), Some("old"));
        assert_eq!(e.history.len(), 2);
        // Undoable: the snapshot taken first holds the state that was replaced.
        assert_eq!(
            e.history.last().and_then(|h| h.field("Password")),
            Some("new")
        );
        assert_eq!(
            restore_history(&f.session, id, "no-such-revision"),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn restore_history_preserves_current_sign_in_method_or_clear() {
        use crate::sign_in::{
            SignInProvider, SIGN_IN_EDITED, SIGN_IN_HOST, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER,
        };

        for clear in [false, true] {
            let f = fx();
            let id = f.create(|m| m.password = "old".into());
            f.session
                .mutate(|db, _| {
                    let entry = db.find_entry_mut(id).unwrap();
                    entry.set_field(SIGN_IN_PROVIDER, "google", false);
                    entry.set_field(SIGN_IN_HOST, "old.example.com", false);
                    entry.set_field(SIGN_IN_LAST_USED, "2023-11-14T22:12:20Z", false);
                    Ok(())
                })
                .unwrap();
            f.edit(id, |m| {
                m.password = "new".into();
                m.sign_in_edit = if clear {
                    SignInEdit::Clear
                } else {
                    SignInEdit::Set {
                        provider: SignInProvider::Github,
                    }
                };
            });
            if !clear {
                f.session
                    .mutate(|db, _| {
                        let entry = db.find_entry_mut(id).unwrap();
                        entry.set_field(SIGN_IN_HOST, "new.example.com", false);
                        entry.set_field(SIGN_IN_LAST_USED, "2023-11-14T22:14:20Z", false);
                        Ok(())
                    })
                    .unwrap();
            }
            let before = f.entry(id);
            assert!(before.field(SIGN_IN_EDITED).is_some());
            restore_history(&f.session, id, &revision(&f, id, 0)).unwrap();
            let restored = f.entry(id);
            assert_eq!(restored.field("Password"), Some("old"));
            for key in [
                SIGN_IN_PROVIDER,
                SIGN_IN_HOST,
                SIGN_IN_LAST_USED,
                SIGN_IN_EDITED,
            ] {
                assert_eq!(
                    restored.field(key),
                    before.field(key),
                    "{key} after clear={clear}"
                );
            }
        }
    }

    #[test]
    fn restore_history_restores_the_listed_version_after_one_is_prepended() {
        let f = fx();
        let id = f.create(|m| m.password = "first".into());
        f.edit(id, |m| m.password = "second".into());
        f.edit(id, |m| m.password = "third".into());
        // The user looked at the oldest version (index 1: "first").
        let shown = revision(&f, id, 1);
        // A sync lands a newer version before the click: index 1 now names another version.
        f.edit(id, |m| m.password = "fourth".into());
        restore_history(&f.session, id, &shown).unwrap();
        assert_eq!(f.entry(id).field("Password"), Some("first"));
    }

    #[test]
    fn restore_history_with_a_trimmed_revision_changes_nothing() {
        let f = fx();
        let id = f.create(|m| m.password = "first".into());
        f.edit(id, |m| m.password = "second".into());
        f.edit(id, |m| m.password = "third".into());
        let shown = revision(&f, id, 1);
        f.session
            .mutate(|db, _| {
                if let Some(entry) = db.find_entry_mut(id) {
                    entry
                        .history
                        .retain(|v| v.field("Password") != Some("first"));
                }
                Ok(())
            })
            .unwrap();
        let before = f.entry(id);
        assert_eq!(
            restore_history(&f.session, id, &shown),
            Err(SessionError::NotFound)
        );
        let after = f.entry(id);
        assert_eq!(after.field("Password"), before.field("Password"));
        assert_eq!(after.history.len(), before.history.len());
    }

    #[test]
    fn restore_history_restores_attachments_too() {
        let f = fx();
        let path = f.write_file("a.txt", b"1");
        let id = f.create(|m| {
            m.title = "A".into();
            m.attachment_ops = vec![AttachmentOp::Add {
                path: path.to_string_lossy().into_owned(),
            }];
        });
        f.edit(id, |m| {
            m.attachment_ops = vec![AttachmentOp::Remove {
                name: "a.txt".into(),
            }];
        });
        assert!(f.entry(id).attachments.is_empty());
        restore_history(&f.session, id, &revision(&f, id, 0)).unwrap();
        assert_eq!(f.entry(id).attachments.len(), 1);
    }

    #[test]
    fn restore_history_distinguishes_same_second_attachments() {
        let f = fx();
        let id = f.create(|m| m.title = "A".into());
        f.session
            .mutate(|db, _| {
                let entry = db.find_entry_mut(id).unwrap();
                for (data, protected) in [(b"one", false), (b"two", false), (b"two", true)] {
                    let mut version = entry.clone();
                    version.history.clear();
                    version.attachments = vec![Attachment {
                        name: "a.txt".into(),
                        data: data.to_vec(),
                        protected,
                    }];
                    entry.history.push(version);
                }
                Ok(())
            })
            .unwrap();

        let revisions = [
            revision(&f, id, 2),
            revision(&f, id, 1),
            revision(&f, id, 0),
        ];
        for (revision, (data, protected)) in
            revisions
                .iter()
                .zip([(b"one", false), (b"two", false), (b"two", true)])
        {
            restore_history(&f.session, id, revision).unwrap();
            let restored = f.entry(id);
            assert_eq!(restored.attachments[0].data, data);
            assert_eq!(restored.attachments[0].protected, protected);
        }
    }

    #[test]
    fn group_emoji_round_trip_and_clear() {
        let f = fx();
        let g = create_group(&f.session, f.root, " Work ", Some("\u{1F525}")).unwrap();
        f.db(|d| {
            let group = d.find_group(g).unwrap();
            assert_eq!(group.name, "Work");
            assert_eq!(group.custom(GROUP_EMOJI), Some("\u{1F525}"));
        });
        update_group(&f.session, g, "Play", Some("\u{1F3AE}")).unwrap();
        f.db(|d| {
            let group = d.find_group(g).unwrap();
            assert_eq!(group.name, "Play");
            assert_eq!(group.custom(GROUP_EMOJI), Some("\u{1F3AE}"));
        });
        update_group(&f.session, g, "Play", None).unwrap();
        f.db(|d| assert!(d.find_group(g).unwrap().custom(GROUP_EMOJI).is_none()));
        assert!(matches!(
            create_group(&f.session, f.root, "  ", None),
            Err(SessionError::InvalidInput(_))
        ));
        assert_eq!(
            update_group(&f.session, Uuid::new_v4(), "x", None),
            Err(SessionError::NotFound)
        );
        assert_eq!(
            create_group(&f.session, Uuid::new_v4(), "x", None),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn group_delete_goes_to_bin_with_entries() {
        let f = fx();
        let g = create_group(&f.session, f.root, "G", None).unwrap();
        let id = f.create(|m| {
            m.title = "x".into();
            m.group_id = g.simple().to_string();
        });
        delete_group(&f.session, g).unwrap();
        assert!(f.db(|d| d.is_in_recycle_bin(id)));
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(g));
        assert_eq!(
            delete_group(&f.session, Uuid::new_v4()),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn cannot_delete_root_or_bin() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        delete_entry(&f.session, id).unwrap();
        let bin = f.db(|d| d.meta.recycle_bin_uuid).unwrap();
        assert!(matches!(
            delete_group(&f.session, f.root),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(matches!(
            delete_group(&f.session, bin),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| d.find_group(bin).is_some()));
    }

    #[test]
    fn group_move_into_descendant_invalid() {
        let f = fx();
        let a = create_group(&f.session, f.root, "A", None).unwrap();
        let b = create_group(&f.session, a, "B", None).unwrap();
        assert!(matches!(
            move_group(&f.session, a, b),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(matches!(
            move_group(&f.session, a, a),
            Err(SessionError::InvalidInput(_))
        ));
        move_group(&f.session, b, f.root).unwrap();
        f.db(|d| assert!(d.root.groups.iter().any(|g| g.uuid == b)));
    }

    #[test]
    fn edit_model_round_trips_to_identical_entry() {
        let f = fx();
        let login = f.create(|m| {
            m.title = "Bank".into();
            m.favorite = true;
            m.username = "bob".into();
            m.password = "pw".into();
            m.urls = vec!["https://a.test".into(), "https://b.test".into()];
            m.uri_match_mode = "host".into();
            m.totp = TOTP_SECRET.into();
            m.notes = "notes".into();
            m.custom_fields = vec![CustomFieldEdit {
                key: "k".into(),
                value: "v".into(),
                protected: true,
            }];
        });
        let card = f.create_as(EntryTypeDto::Card, |m| {
            m.card = Some(CardEdit {
                holder: "H".into(),
                number: "4111111111111111".into(),
                expiry: "09/28".into(),
                cvv: "1".into(),
            });
        });
        let address = f.create_as(EntryTypeDto::Address, |m| {
            if let Some(a) = m.address.as_mut() {
                a.city = "Kyiv".into();
            }
        });
        let notes = f.create_as(EntryTypeDto::Notes, |m| m.notes = "body".into());
        let files = f.create_as(EntryTypeDto::Files, |m| m.title = "F".into());
        f.session.flush().unwrap();
        for id in [login, card, address, notes, files] {
            let before = f.entry(id);
            let m = f.model(id);
            assert_eq!(m.id.as_deref(), Some(id.simple().to_string().as_str()));
            assert_eq!(save_entry(&f.session, m), Ok(id));
            assert_eq!(f.entry(id), before);
            assert!(before.history.is_empty());
            assert_eq!(f.session.status().save.state, SaveState::Idle);
        }
        assert_eq!(f.model(login).uri_match_mode, "host");
    }

    #[test]
    fn round_trip_of_foreign_entry_keeps_protection_flags() {
        let mut e = titled("Foreign");
        e.set_field("UserName", "u", true);
        e.set_field("Password", "p", false);
        e.set_field("URL", "https://x.test", true);
        e.set_field("Notes", "n", true);
        e.set_field("Odd", "1", false);
        e.set_field("MyPass.Address.stray", "s", false);
        let (db, id) = db_with(e);
        let f = fx_with(db);
        let before = f.entry(id);
        f.edit(id, |_| {});
        assert_eq!(f.entry(id), before);
        f.edit(id, |m| {
            m.username = "u2".into();
            m.password = "p2".into();
            m.urls = vec!["https://y.test".into()];
        });
        let e = f.entry(id);
        assert_eq!(protected(&e, "UserName"), Some(true));
        assert_eq!(protected(&e, "Password"), Some(false));
        assert_eq!(protected(&e, "URL"), Some(true));
        assert_eq!(e.field("Odd"), Some("1"));
        assert_eq!(e.field("MyPass.Address.stray"), Some("s"));
    }

    #[test]
    fn save_entry_missing_id_or_group_is_not_found() {
        let f = fx();
        let mut m = new_model(EntryTypeDto::Login, f.root);
        m.id = Some(Uuid::new_v4().simple().to_string());
        assert_eq!(save_entry(&f.session, m), Err(SessionError::NotFound));
        let m = new_model(EntryTypeDto::Login, Uuid::new_v4());
        assert_eq!(save_entry(&f.session, m), Err(SessionError::NotFound));
        let mut m = new_model(EntryTypeDto::Login, f.root);
        m.group_id = "not-a-uuid".into();
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
        let mut m = new_model(EntryTypeDto::Login, f.root);
        m.uri_match_mode = "bogus".into();
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
    }

    #[test]
    fn debug_of_the_edit_model_never_prints_values() {
        let mut m = new_model(EntryTypeDto::Card, Uuid::nil());
        m.password = "hunter2-secret".into();
        m.totp = "TOTPSECRET".into();
        m.notes = "private-notes".into();
        m.card = Some(CardEdit {
            holder: "H".into(),
            number: "4111-secret".into(),
            expiry: "e".into(),
            cvv: "7391".into(),
        });
        m.custom_fields = vec![CustomFieldEdit {
            key: "k".into(),
            value: "custom-secret".into(),
            protected: true,
        }];
        let text = format!("{m:?} {:?}", m.custom_fields);
        for secret in [
            "hunter2",
            "TOTPSECRET",
            "private-notes",
            "4111",
            "7391",
            "custom-secret",
        ] {
            assert!(!text.contains(secret), "{secret}");
        }
    }

    #[test]
    fn new_model_has_type_specific_defaults() {
        let g = Uuid::new_v4();
        let m = new_model(EntryTypeDto::Card, g);
        assert!(m.id.is_none() && m.card.is_some() && m.address.is_none());
        assert_eq!(m.group_id, g.simple().to_string());
        assert_eq!(m.uri_match_mode, "registrable-domain");
        let m = new_model(EntryTypeDto::Address, g);
        assert_eq!(m.address.as_ref().map(|a| a.label.as_str()), Some("Home"));
        assert!(m.person.is_none());
        let m = new_model(EntryTypeDto::Person, g);
        assert!(m.person.is_some() && m.address.is_none() && m.card.is_none());
        let m = new_model(EntryTypeDto::Login, g);
        assert!(m.card.is_none() && m.address.is_none());
    }

    // ---- branch review fixes ----

    fn history_group(f: &Fx, marker_only: bool) -> Uuid {
        f.session
            .mutate(|db, now| {
                let mut g = Group::new("H", now);
                if marker_only {
                    g.set_custom(crate::fields::GENERATOR_HISTORY_MARKER, "1");
                } else {
                    g.uuid = mypass_core::entry_ext::GENERATOR_HISTORY_GROUP_UUID;
                }
                let id = g.uuid;
                let root = db.root_id();
                db.add_group(root, g, now)?;
                Ok(id)
            })
            .unwrap()
    }

    fn invalid<T: std::fmt::Debug>(r: Result<T, SessionError>) {
        assert!(matches!(r, Err(SessionError::InvalidInput(_))), "{r:?}");
    }

    #[test]
    fn history_tree_is_refused_as_a_write_target() {
        for marker_only in [false, true] {
            let f = fx();
            let hist = history_group(&f, marker_only);
            let nested = f
                .session
                .mutate(|db, now| {
                    let g = Group::new("N", now);
                    let id = g.uuid;
                    db.add_group(hist, g, now)?;
                    Ok(id)
                })
                .unwrap();
            let id = f.create(|m| m.title = "x".into());
            let other = create_group(&f.session, f.root, "G", None).unwrap();
            for target in [hist, nested] {
                let mut m = new_model(EntryTypeDto::Login, target);
                m.title = "new".into();
                invalid(save_entry(&f.session, m));
                let mut m = f.model(id);
                m.group_id = target.simple().to_string();
                invalid(save_entry(&f.session, m));
                invalid(move_entry(&f.session, id, target));
                invalid(create_group(&f.session, target, "sub", None));
                invalid(move_group(&f.session, other, target));
                delete_entry(&f.session, id).unwrap();
                invalid(restore_entry(&f.session, id, Some(target)));
                restore_entry(&f.session, id, Some(f.root)).unwrap();
            }
            assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
        }
    }

    #[test]
    fn saving_into_a_removed_group_is_refused_and_changes_nothing() {
        let f = fx();
        let work = create_group(&f.session, f.root, "work", None).unwrap();
        let id = f.create(|m| m.title = "x".into());
        // Gone for good: NotFound, for an edit and for a new entry alike.
        let gone = create_group(&f.session, f.root, "gone", None).unwrap();
        f.session
            .mutate(|db, now| {
                db.purge_group(gone, now)?;
                Ok(())
            })
            .unwrap();
        let before = f.db(Clone::clone);
        let mut edit = f.model(id);
        edit.title = "changed".into();
        edit.group_id = gone.simple().to_string();
        assert_eq!(save_entry(&f.session, edit), Err(SessionError::NotFound));
        let mut new = new_model(EntryTypeDto::Login, f.root);
        new.title = "new".into();
        new.group_id = gone.simple().to_string();
        assert_eq!(save_entry(&f.session, new), Err(SessionError::NotFound));
        assert!(f.db(|d| *d == before));
        // Deleted (in the bin): InvalidInput.
        delete_group(&f.session, work).unwrap();
        let before = f.db(Clone::clone);
        let mut edit = f.model(id);
        edit.title = "changed".into();
        edit.group_id = work.simple().to_string();
        assert!(matches!(
            save_entry(&f.session, edit),
            Err(SessionError::InvalidInput(_))
        ));
        let mut new = new_model(EntryTypeDto::Login, f.root);
        new.title = "new".into();
        new.group_id = work.simple().to_string();
        assert!(matches!(
            save_entry(&f.session, new),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| *d == before));
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
    }

    #[test]
    fn an_entry_deleted_with_its_group_needs_an_explicit_restore_to_be_saved() {
        let f = fx();
        let work = create_group(&f.session, f.root, "work", None).unwrap();
        let id = f.create(|m| {
            m.title = "x".into();
            m.group_id = work.simple().to_string();
        });
        // The editor looked while the group was live; the group is deleted before the save lands.
        let mut stale = f.model(id);
        stale.title = "kept".into();
        delete_group(&f.session, work).unwrap();
        let before = f.db(Clone::clone);
        assert!(matches!(
            save_entry(&f.session, stale.clone()),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| *d == before), "a refused save writes nothing");
        // Even with the explicit choice, the destination must be live.
        stale.restore = true;
        assert!(matches!(
            save_entry(&f.session, stale.clone()),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| *d == before));
        // Explicit restore into a live group saves the edit and brings the entry back.
        stale.group_id = f.root.simple().to_string();
        save_entry(&f.session, stale).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
        assert_eq!(
            f.db(|d| d.find_entry(id).map(|e| e.title().to_owned())),
            Some("kept".into())
        );
    }

    #[test]
    fn a_save_never_silently_undoes_the_deletion_of_the_entry_alone() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        let mut stale = f.model(id);
        stale.title = "edited".into();
        delete_entry(&f.session, id).unwrap();
        let before = f.db(Clone::clone);
        // The old destination is still live, yet the save is refused without the explicit choice.
        assert!(matches!(
            save_entry(&f.session, stale.clone()),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| *d == before));
        assert!(f.db(|d| d.is_in_recycle_bin(id)));
        // The explicit restore to the original (root) group works, also in a root-only vault.
        stale.restore = true;
        save_entry(&f.session, stale).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
        assert!(!f.db(|d| d.is_in_recycle_bin(id)));
    }

    #[test]
    fn saving_into_the_recycle_bin_itself_is_refused() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        delete_entry(&f.session, id).unwrap();
        let bin = f.db(|d| d.meta.recycle_bin_uuid).unwrap();
        let mut m = f.model(id);
        m.group_id = bin.simple().to_string();
        m.restore = true;
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::InvalidInput(_))
        ));
        assert!(f.db(|d| d.is_in_recycle_bin(id)));
    }

    #[test]
    fn restore_without_a_target_returns_to_the_original_group() {
        let f = fx();
        let work = create_group(&f.session, f.root, "work", None).unwrap();
        let id = f.create(|m| {
            m.title = "x".into();
            m.group_id = work.simple().to_string();
        });
        delete_entry(&f.session, id).unwrap();
        assert_eq!(
            f.db(|d| d.parent_of_entry(id)),
            f.db(|d| d.meta.recycle_bin_uuid)
        );
        restore_entry(&f.session, id, None).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(work));
    }

    #[test]
    fn restore_without_a_target_falls_back_to_the_root() {
        let f = fx();
        let work = create_group(&f.session, f.root, "work", None).unwrap();
        let id = f.create(|m| {
            m.title = "x".into();
            m.group_id = work.simple().to_string();
        });
        delete_entry(&f.session, id).unwrap();
        // Emptying the bin cannot take the entry, but deleting its group for good can.
        f.session
            .mutate(|db, now| {
                db.purge_group(work, now)?;
                Ok(())
            })
            .unwrap();
        restore_entry(&f.session, id, None).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
    }

    #[test]
    fn restore_without_a_target_skips_an_original_group_that_is_in_the_bin() {
        let f = fx();
        let work = create_group(&f.session, f.root, "work", None).unwrap();
        let id = f.create(|m| {
            m.title = "x".into();
            m.group_id = work.simple().to_string();
        });
        delete_entry(&f.session, id).unwrap();
        delete_group(&f.session, work).unwrap();
        restore_entry(&f.session, id, None).unwrap();
        assert_eq!(f.db(|d| d.parent_of_entry(id)), Some(f.root));
    }

    #[test]
    fn restore_group_returns_to_the_original_parent_or_the_root() {
        let f = fx();
        let parent = create_group(&f.session, f.root, "parent", None).unwrap();
        let child = create_group(&f.session, parent, "child", None).unwrap();
        let loner = create_group(&f.session, parent, "loner", None).unwrap();
        delete_group(&f.session, child).unwrap();
        delete_group(&f.session, loner).unwrap();
        restore_group(&f.session, child, None).unwrap();
        assert!(f.db(|d| d
            .find_group(parent)
            .is_some_and(|p| p.groups.iter().any(|g| g.uuid == child))));
        // Its parent is purged for good: the root takes it.
        f.session
            .mutate(|db, now| {
                db.purge_group(parent, now)?;
                Ok(())
            })
            .unwrap();
        restore_group(&f.session, loner, None).unwrap();
        assert!(f.db(|d| d.root.groups.iter().any(|g| g.uuid == loner)));
        // A group that is not in the bin is refused.
        assert!(restore_group(&f.session, loner, None).is_err());
        assert_eq!(
            restore_group(&f.session, Uuid::new_v4(), None),
            Err(SessionError::NotFound)
        );
    }

    #[test]
    fn bin_uuid_pointing_at_the_root_is_no_bin() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        let root = f.root;
        f.session
            .mutate(|db, _| {
                db.meta.recycle_bin_uuid = Some(root);
                Ok(())
            })
            .unwrap();
        assert_eq!(f.db(bin_id), None);
        assert_eq!(empty_bin(&f.session), Ok(0));
        assert!(f.db(|d| d.find_entry(id).is_some()));
        f.edit(id, |m| m.title = "y".into());
    }

    #[test]
    fn same_value_operations_leave_the_session_idle() {
        let f = fx();
        let id = f.create(|m| m.title = "x".into());
        let g = create_group(&f.session, f.root, "G", Some("a")).unwrap();
        set_favorite(&f.session, id, true).unwrap();
        f.session.flush().unwrap();
        let idle = || assert_eq!(f.session.status().save.state, SaveState::Idle);
        let before = f.db(|d| d.clone());
        set_favorite(&f.session, id, true).unwrap();
        idle();
        update_group(&f.session, g, "G", Some("a")).unwrap();
        idle();
        move_entry(&f.session, id, f.root).unwrap();
        idle();
        assert!(f.db(|d| *d == before));
        set_favorite(&f.session, id, false).unwrap();
        assert_eq!(f.session.status().save.state, SaveState::Pending);
    }

    fn two_files(f: &Fx) -> (String, String) {
        let one = f.write_file("note.txt", b"one");
        std::fs::create_dir(f.dir.path().join("sub")).unwrap();
        let two = f.write_file("sub/note.txt", b"two");
        (
            one.to_string_lossy().into_owned(),
            two.to_string_lossy().into_owned(),
        )
    }

    #[test]
    fn attachment_add_of_an_existing_name_is_refused_unless_removed_first() {
        let f = fx();
        let (one, two) = two_files(&f);
        let id = f.create(|m| {
            m.title = "x".into();
            m.attachment_ops = vec![AttachmentOp::Add { path: one }];
        });
        let mut m = f.model(id);
        m.attachment_ops = vec![AttachmentOp::Add { path: two.clone() }];
        let r = save_entry(&f.session, m);
        assert!(
            matches!(&r, Err(SessionError::InvalidInput(msg)) if msg.contains("note.txt")),
            "{r:?}"
        );
        assert_eq!(f.entry(id).attachments[0].data, b"one");
        // Remove then add in one model is the replace, whatever the order of the two ops.
        let mut m = f.model(id);
        m.attachment_ops = vec![
            AttachmentOp::Add { path: two },
            AttachmentOp::Remove {
                name: "note.txt".into(),
            },
        ];
        save_entry(&f.session, m).unwrap();
        let e = f.entry(id);
        assert_eq!(e.attachments.len(), 1);
        assert_eq!(e.attachments[0].data, b"two");
    }

    #[test]
    fn a_failed_second_attachment_wipes_the_first_ones_bytes_in_the_discarded_draft() {
        let mut entry = Entry::new(Timestamp(0));
        entry.attachments.push(Attachment {
            name: "taken.txt".into(),
            data: b"existing".to_vec(),
            protected: false,
        });
        let model = new_model(EntryTypeDto::Login, Uuid::new_v4());
        let mode = validate(&model).unwrap();
        let ops = vec![
            ResolvedOp::Add {
                name: "key.bin".into(),
                data: Zeroizing::new(b"key file bytes".to_vec()),
            },
            ResolvedOp::Add {
                name: "taken.txt".into(),
                data: Zeroizing::new(b"second".to_vec()),
            },
        ];
        let r = apply(&mut entry, &model, mode, ops, UNIX_EPOCH);
        assert!(matches!(r, Err(SessionError::InvalidInput(_))), "{r:?}");
        let key = entry
            .attachments
            .iter()
            .find(|a| a.name == "key.bin")
            .unwrap();
        assert!(key.data.is_empty(), "the draft kept the added bytes");
        let kept = entry
            .attachments
            .iter()
            .find(|a| a.name == "taken.txt")
            .unwrap();
        assert_eq!(
            kept.data, b"existing",
            "a committed attachment is untouched"
        );
    }

    #[test]
    fn two_adds_with_the_same_name_are_refused() {
        let f = fx();
        let (one, two) = two_files(&f);
        let mut m = new_model(EntryTypeDto::Login, f.root);
        m.attachment_ops = vec![
            AttachmentOp::Add { path: one },
            AttachmentOp::Add { path: two },
        ];
        let r = save_entry(&f.session, m);
        assert!(
            matches!(&r, Err(SessionError::InvalidInput(msg)) if msg.contains("note.txt")),
            "{r:?}"
        );
    }

    #[test]
    fn too_many_adds_are_refused_before_any_file_is_read() {
        let f = fx();
        // None of these files exists: reading one would be an `Io` error, not `LimitExceeded`.
        let mut m = new_model(EntryTypeDto::Login, f.root);
        m.attachment_ops = (0..=MAX_ATTACHMENTS_PER_ENTRY)
            .map(|i| AttachmentOp::Add {
                path: f
                    .dir
                    .path()
                    .join(format!("absent{i}"))
                    .to_string_lossy()
                    .into_owned(),
            })
            .collect();
        assert!(matches!(
            save_entry(&f.session, m),
            Err(SessionError::LimitExceeded(_))
        ));
    }

    #[test]
    fn duplicate_custom_keys_from_another_client_stay_saveable() {
        let mut e = titled("Dup");
        e.fields
            .push(mypass_kdbx::Field::new("dup", "first", false));
        e.fields
            .push(mypass_kdbx::Field::new("dup", "second", false));
        let (db, id) = db_with(e);
        let f = fx_with(db);
        f.session.flush().unwrap();
        let m = f.model(id);
        assert_eq!(m.custom_fields.len(), 1);
        assert_eq!(m.custom_fields[0].value, "first");
        // Unchanged: a no-op, the extra stays.
        let before = f.entry(id);
        save_entry(&f.session, m).unwrap();
        assert_eq!(f.entry(id), before);
        assert_eq!(f.session.status().save.state, SaveState::Idle);
        // A real change drops the extra and keeps the first.
        f.edit(id, |m| m.title = "Renamed".into());
        let e = f.entry(id);
        let dups: Vec<&str> = e
            .fields
            .iter()
            .filter(|x| x.key == "dup")
            .map(|x| x.value())
            .collect();
        assert_eq!(dups, ["first"]);
        // Editing the value to what the extra held is a real edit of the first one.
        f.edit(id, |m| m.custom_fields[0].value = "second".into());
        assert_eq!(f.entry(id).field("dup"), Some("second"));
    }

    #[test]
    fn type_change_never_overwrites_a_foreign_notes_value() {
        let mut e = titled("N");
        e.set_field(ENTRY_TYPE_FIELD, "Notes", false);
        e.set_field(NOTES_BODY, "body", false);
        e.set_field("Notes", "foreign", false);
        let (db, id) = db_with(e);
        let f = fx_with(db);
        // Unchanged text: the foreign value stays in `Notes`, the body stays in place.
        f.edit(id, |m| m.entry_type = EntryTypeDto::Login);
        let e = f.entry(id);
        assert_eq!(e.field("Notes"), Some("foreign"));
        assert_eq!(e.field(NOTES_BODY), Some("body"));
        // Edited text during a type change goes to the old key, never over `Notes`.
        let mut e = titled("N2");
        e.set_field(ENTRY_TYPE_FIELD, "Notes", false);
        e.set_field(NOTES_BODY, "body", false);
        e.set_field("Notes", "foreign", false);
        let (db, id) = db_with(e);
        let f = fx_with(db);
        f.edit(id, |m| {
            m.entry_type = EntryTypeDto::Login;
            m.notes = "edited".into();
        });
        let e = f.entry(id);
        assert_eq!(e.field("Notes"), Some("foreign"));
        assert_eq!(e.field(NOTES_BODY), Some("edited"));
        // Without a foreign value the text follows the type as before.
        let id = f.create(|m| m.notes = "plain".into());
        f.edit(id, |m| m.entry_type = EntryTypeDto::Notes);
        assert_eq!(f.entry(id).field(NOTES_BODY), Some("plain"));
    }

    #[test]
    fn history_max_size_trims_through_save_entry() {
        let f = fx();
        f.session
            .mutate(|db, _| {
                db.meta.history_max_size = 2_500;
                Ok(())
            })
            .unwrap();
        let big = |c: char| CustomFieldEdit {
            key: "k".into(),
            value: c.to_string().repeat(1_000),
            protected: false,
        };
        let id = f.create(|m| {
            m.title = "x".into();
            m.custom_fields = vec![big('a')];
        });
        for c in ['b', 'c', 'd', 'e'] {
            f.edit(id, |m| m.custom_fields = vec![big(c)]);
        }
        let e = f.entry(id);
        // Each snapshot is about 1 KiB: two fit in 2500 bytes, the older ones were dropped.
        assert_eq!(e.history.len(), 2);
        assert_eq!(e.field("k"), Some("e".repeat(1_000).as_str()));
        let newest = e.history.last().unwrap();
        assert_eq!(newest.field("k"), Some("d".repeat(1_000).as_str()));
    }

    #[test]
    fn sign_in_method_round_trips_through_the_editor_detail_and_list() {
        use crate::dto::{Category, EntryQuery, Scope, SortKey, SortOrder};
        use crate::queries::{entry_detail, list_entries, SearchScope};
        use crate::sign_in::{
            record_sign_in, SignInProvider, SIGN_IN_EDITED, SIGN_IN_HOST, SIGN_IN_LAST_USED,
            SIGN_IN_PROVIDER,
        };
        let f = fx();
        let id = f.create(|m| {
            m.title = "example.com".into();
            m.urls = vec!["https://example.com".into()];
            m.sign_in_edit = SignInEdit::Set {
                provider: SignInProvider::Google,
            };
        });
        let e = f.entry(id);
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("google"));
        assert!(e.field(SIGN_IN_EDITED).is_some());
        assert_eq!(e.field(SIGN_IN_LAST_USED), None);
        assert_eq!(f.model(id).sign_in_provider, Some(SignInProvider::Google));
        // Reserved: never a custom-field row in the detail or the editor.
        assert!(f.model(id).custom_fields.is_empty());
        let detail = f.db(|d| entry_detail(d, id).unwrap());
        assert!(detail.custom_fields.is_empty());
        assert_eq!(
            detail.sign_in.as_ref().map(|s| s.provider),
            Some(SignInProvider::Google)
        );
        assert_eq!(detail.sign_in.as_ref().and_then(|s| s.last_used), None);

        // A browser-recorded date shows in the detail and survives an unrelated edit.
        f.session
            .mutate(|db, now| {
                db.update_entry(id, now, |e| {
                    record_sign_in(e, SignInProvider::Google, "example.com", NOW)
                })?;
                Ok(())
            })
            .unwrap();
        let detail = f.db(|d| entry_detail(d, id).unwrap());
        assert_eq!(
            detail.sign_in.and_then(|s| s.last_used),
            Some(1_700_000_000_000.0)
        );
        f.edit(id, |m| m.title = "Example".into());
        assert!(f.entry(id).field(SIGN_IN_LAST_USED).is_some());

        // The list shows it in the logins it belongs to, with a badge and no empty-password flag.
        let q = EntryQuery {
            scope: Scope::Category {
                category: Category::All,
            },
            search: String::new(),
            sort: SortKey::Title,
            order: SortOrder::Ascending,
        };
        let rows = f.db(|d| list_entries(d, &q, SearchScope::App));
        let row = rows
            .iter()
            .find(|r| r.id == id.simple().to_string())
            .unwrap();
        assert_eq!(row.sign_in_provider, Some(SignInProvider::Google));
        assert!(row.flags.is_empty(), "{:?}", row.flags);

        // Changing the provider in the editor also clears the browser-recorded host and date.
        f.edit(id, |m| {
            m.sign_in_edit = SignInEdit::Set {
                provider: SignInProvider::Apple,
            }
        });
        let edited = f.entry(id);
        assert_eq!(edited.field(SIGN_IN_PROVIDER), Some("apple"));
        assert_eq!(edited.field(SIGN_IN_LAST_USED), None);
        assert_eq!(edited.field(SIGN_IN_HOST), None);
        f.edit(id, |m| m.sign_in_edit = SignInEdit::Clear);
        let e = f.entry(id);
        assert_eq!(e.field(SIGN_IN_PROVIDER), None);
        let rows = f.db(|d| list_entries(d, &q, SearchScope::App));
        let row = rows
            .iter()
            .find(|r| r.id == id.simple().to_string())
            .unwrap();
        assert_eq!(row.sign_in_provider, None);
        assert!(row.flags.contains(&crate::dto::SecurityFlag::EmptyPassword));
    }

    #[test]
    fn editor_method_switch_and_clear_survive_merging_stale_use() {
        use crate::sign_in::{record_sign_in, sign_in_host, SignInProvider};

        for edit in [
            SignInEdit::Set {
                provider: SignInProvider::Apple,
            },
            SignInEdit::Clear,
        ] {
            let f = fx();
            let id = f.create(|m| m.title = "Example".into());
            f.session
                .mutate(|db, now| {
                    let entry = db.find_entry_mut(id).unwrap();
                    entry.modified = Timestamp(now.0 - 120);
                    record_sign_in(
                        entry,
                        SignInProvider::Google,
                        "example.com",
                        Timestamp(now.0 - 60),
                    );
                    Ok(())
                })
                .unwrap();
            let stale = f.db(Clone::clone);
            let expected = match edit {
                SignInEdit::Set { provider } => Some(provider),
                _ => None,
            };
            f.edit(id, |m| m.sign_in_edit = edit);
            let edited = f.db(Clone::clone);
            let mut later = stale.clone();
            record_sign_in(
                later.find_entry_mut(id).unwrap(),
                SignInProvider::Github,
                "example.com",
                Timestamp(NOW.0 + 1),
            );
            for (local, remote) in [(&stale, &edited), (&edited, &stale)] {
                let merged = mypass_core::merge::merge(local, remote);
                let entry = merged.find_entry(id).unwrap();
                assert_eq!(sign_in_of(entry).map(|s| s.provider), expected);
                assert_eq!(sign_in_of(entry).and_then(|s| s.last_used), None);
                assert_eq!(sign_in_host(entry), None);
                for (left, right) in [(&merged, &later), (&later, &merged)] {
                    let used_again = mypass_core::merge::merge(left, right);
                    assert_eq!(
                        sign_in_of(used_again.find_entry(id).unwrap()).map(|s| s.provider),
                        Some(SignInProvider::Github)
                    );
                }
            }
        }
    }

    #[test]
    fn sign_in_x_alias_is_read_without_migration_and_canonical_on_write() {
        use crate::sign_in::{
            sign_in_host, sign_in_of, SignIn, SignInProvider, SIGN_IN_HOST, SIGN_IN_LAST_USED,
            SIGN_IN_PROVIDER,
        };

        let f = fx();
        let id = f.create(|m| m.title = "example.com".into());
        let last_used = "2023-11-14T22:13:20Z";
        f.session
            .mutate(|db, now| {
                db.update_entry(id, now, |e| {
                    e.set_field(SIGN_IN_PROVIDER, "twitter", false);
                    e.set_field(SIGN_IN_HOST, "www.example.com", false);
                    e.set_field(SIGN_IN_LAST_USED, last_used, false);
                })?;
                Ok(())
            })
            .unwrap();

        let expected = Some(SignIn {
            provider: SignInProvider::X,
            last_used: Some(Timestamp(1_700_000_000)),
        });
        assert_eq!(sign_in_of(&f.entry(id)), expected);
        assert_eq!(f.model(id).sign_in_provider, Some(SignInProvider::X));

        f.edit(id, |m| m.title = "Example".into());
        let entry = f.entry(id);
        assert_eq!(entry.title(), "Example");
        assert_eq!(entry.field(SIGN_IN_PROVIDER), Some("twitter"));
        assert_eq!(entry.field(SIGN_IN_LAST_USED), Some(last_used));
        assert_eq!(sign_in_host(&entry), Some("www.example.com"));

        f.edit(id, |m| {
            m.sign_in_edit = SignInEdit::Set {
                provider: SignInProvider::X,
            };
        });
        let explicit_x = f.entry(id);
        assert_eq!(explicit_x.field(SIGN_IN_PROVIDER), Some("x"));
        assert_eq!(explicit_x.field(SIGN_IN_LAST_USED), Some(last_used));
        assert_eq!(sign_in_of(&explicit_x), expected);
        assert_eq!(sign_in_host(&explicit_x), Some("www.example.com"));
    }

    #[test]
    fn edit_model_without_sign_in_provider_still_deserialises() {
        let f = fx();
        let mut json = serde_json::to_value(new_model(EntryTypeDto::Login, f.root)).unwrap();
        json.as_object_mut().unwrap().remove("signInProvider");
        json.as_object_mut().unwrap().remove("signInEdit");
        let model: EntryEditModel = serde_json::from_value(json).unwrap();
        assert_eq!(model.sign_in_provider, None);
        assert_eq!(model.sign_in_edit, SignInEdit::Unchanged);
    }

    #[test]
    fn sign_in_edit_has_a_tagged_wire_shape() {
        assert_eq!(
            serde_json::to_value(SignInEdit::Unchanged).unwrap(),
            serde_json::json!({"op": "unchanged"})
        );
        assert_eq!(
            serde_json::to_value(SignInEdit::Set {
                provider: crate::sign_in::SignInProvider::Apple
            })
            .unwrap(),
            serde_json::json!({"op": "set", "provider": "apple"})
        );
        assert_eq!(
            serde_json::to_value(SignInEdit::Clear).unwrap(),
            serde_json::json!({"op": "clear"})
        );
    }

    #[test]
    fn a_stale_editor_save_keeps_a_sign_in_the_browser_recorded_meanwhile() {
        use crate::sign_in::{record_sign_in, SignInProvider, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER};
        let f = fx();
        let id = f.create(|m| {
            m.title = "example.com".into();
            m.urls = vec!["https://example.com".into()];
        });
        // The editor opens: no sign-in method yet.
        let mut stale = f.model(id);
        assert_eq!(stale.sign_in_provider, None);
        // Meanwhile the browser records a click on "Sign in with Google".
        f.session
            .mutate(|db, now| {
                db.update_entry(id, now, |e| {
                    record_sign_in(e, SignInProvider::Google, "example.com", NOW)
                })?;
                Ok(())
            })
            .unwrap();
        // The editor saves a title edit from the model it opened with.
        stale.title = "Example".into();
        save_entry(&f.session, stale).unwrap();
        let e = f.entry(id);
        assert_eq!(e.field("Title"), Some("Example"));
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("google"));
        assert!(e.field(SIGN_IN_LAST_USED).is_some());

        // An explicit pick still wins over what the browser recorded.
        let mut m = f.model(id);
        m.sign_in_edit = SignInEdit::Set {
            provider: SignInProvider::Apple,
        };
        f.session
            .mutate(|db, now| {
                db.update_entry(id, now, |e| {
                    record_sign_in(e, SignInProvider::Github, "example.com", NOW)
                })?;
                Ok(())
            })
            .unwrap();
        save_entry(&f.session, m).unwrap();
        assert_eq!(f.entry(id).field(SIGN_IN_PROVIDER), Some("apple"));
        let mut m = f.model(id);
        m.sign_in_edit = SignInEdit::Clear;
        save_entry(&f.session, m).unwrap();
        assert_eq!(f.entry(id).field(SIGN_IN_PROVIDER), None);
    }
}
