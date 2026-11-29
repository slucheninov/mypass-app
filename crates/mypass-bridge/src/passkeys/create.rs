//! `passkeyCreate` (phase one) and `passkeyCreateConfirm` (phase two). Ports the create half of
//! the Swift `ExtensionBridgeService` passkey handling.
//!
//! **Phase one** parses and routes only: it validates the request and its origin, lists the
//! entries the user may save into, and keeps the ceremony in the pending table. It generates no
//! key and writes nothing. `excludeCredentials` is deliberately not checked here: WebAuthn lets
//! an authenticator reveal that it already holds an excluded credential only after user consent,
//! so that answer waits for the Save / Replace click (phase two).
//!
//! **Phase two** takes the ceremony (single use: every answer consumes it), then runs its checks
//! and its write in ONE `session.mutate` (R8): the vault binding, `excludeCredentials` against
//! the vault as it is now, the target against the candidate set recomputed now, the replace
//! consent, then the key generation and the write. Nothing can change between a check and the
//! write, and an error leaves the vault untouched (the clone is dropped). The key is generated
//! inside that closure, written straight into the protected fields and dropped there; only the
//! response JSON (public key, attestation, credential id) leaves it.
//!
//! **Durable before the relying party sees the public key.** After the write, `session.flush()`
//! must succeed before the response JSON is returned (R9). The Swift app answered after an
//! in-memory change only, so a crash inside the save debounce left the site holding a public key
//! whose private half was lost. A hung write therefore holds this bridge connection (and the
//! extension's request) until the write finishes or fails; `flush` has no timeout of its own.
//!
//! **A failed flush is rolled back.** The site never sees the new public key, so leaving the edit
//! in memory for the autosave would make a key nobody registered durable and, on Replace, swap a
//! working passkey for it. A second `mutate` undoes the write instead, but only while the entry
//! is still exactly what the first `mutate` wrote (anything else changed it since: it is left
//! alone): Replace puts the entry back as it was before, history included, so the old key is live
//! again; a new entry is purged outright (removed with a deleted-object record) rather than moved
//! to the recycle bin, because the bin would keep an unregistered private key in the vault, and
//! the entry was created by this ceremony a moment ago, so nothing of the user's is lost. The
//! undo is itself an ordinary edit that the autosave writes; the page gets `NotAllowedError`
//! "Could not save the passkey" either way. When the undo cannot run (the vault was locked or the
//! app is quitting in between), the write stays in memory as before; on Replace the old key is
//! still in the entry's history.
//!
//! The undo is stamped with the time it runs (`modified` = now): when the failed save still
//! reached the file (an error after commit), the next save two-way merges the file back in, and
//! the merge keeps the later side, so the restored entry wins over the written one on disk. The
//! merge then keeps the written version in the entry's history, as it does for any losing side.
//!
//! **Same vault after the flush.** A vault switch can land between the write and the flush, and
//! the flush then reports on the other vault. The binding is re-checked after the flush; when it
//! no longer holds, the answer is "Could not save the passkey", since nothing proves the write
//! reached the file. A lock in that window (the flush first waits for an in-flight write, and a
//! lock saves first) is not a failure: the session keeps the vault identity while locked, and a
//! matching identity after an `Ok` flush means the edit is on disk. A switch away and back to the
//! same vault in that window is not detected.
use mypass_core::passkey::{parse_create, perform_create, BackupFlags, PasskeyRecord};
use mypass_kdbx::{Database, Entry, Timestamp};
use mypass_session::session::SessionError;
use uuid::Uuid;

use super::candidates::{create_candidates, excluded_credential_exists, has_foreign_rp};
use super::errors::{create_error, page_error, INVALID_STATE, NOT_ALLOWED};
use super::pending::PendingCreate;
use super::{PasskeyContext, PasskeyService};
use crate::protocol::Response;
use crate::views::{parse_wire_id, summary, wire_id};

/// The answer when there is no ceremony to confirm (never started, expired, consumed, dropped by
/// a lock, a vault switch or the toggle).
pub(crate) const NO_PENDING: &str = "No pending request";
/// The answer when the write or the flush failed.
pub(crate) const COULD_NOT_SAVE: &str = "Could not save the passkey";

/// `passkeyCreate`. The toggle was checked by the caller (`PasskeyService::handle`).
pub(crate) fn handle_create(
    svc: &PasskeyService,
    ctx: &PasskeyContext<'_>,
    request_id: i64,
    request_details_json: &str,
    origin_url: &str,
) -> Response {
    if ctx.unlocked_incarnation.is_none() {
        return Response::Locked;
    }
    let request = match parse_create(origin_url, request_details_json) {
        Ok(r) => r,
        Err(e) => {
            let (name, message) = page_error(&e);
            return create_error(request_id, name, message);
        }
    };
    // Read the epoch before the vault read: a lock or a switch that lands in between makes the
    // put below fail instead of leaving a ceremony for a vault that is gone (R7).
    let epoch = svc.epoch();
    let ceremony = request.request();
    let read = ctx.session.with_db(|db| {
        let found = create_candidates(
            db,
            request.origin().as_str(),
            request.rp_id(),
            &ceremony.user_name,
        );
        let matches = found.matches.iter().map(|e| summary(e)).collect();
        let ids = found.matches.iter().map(|e| e.uuid).collect();
        let preferred_entry_id = found.preferred_entry_id.map(wire_id);
        (
            matches,
            preferred_entry_id,
            PendingCreate::new(db, request.clone(), ids),
        )
    });
    let Ok((matches, preferred_entry_id, pending)) = read else {
        return Response::Locked;
    };
    // A repeated request id replaces the earlier ceremony (the Swift dictionary semantics).
    if !svc.put_create(epoch, request_id, pending) {
        return Response::Locked;
    }
    Response::PasskeyCreatePending {
        request_id,
        rp_id: request.rp_id().to_owned(),
        // The parser already falls back to the rpId when `rp.name` is absent; this covers an
        // explicit empty `""`, which the popup would otherwise show as a blank site name.
        rp_name: if ceremony.rp_name.is_empty() {
            request.rp_id().to_owned()
        } else {
            ceremony.rp_name.clone()
        },
        matches,
        preferred_entry_id,
    }
}

/// Why confirm refused inside its `mutate`. Each maps to one fixed page error.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    /// The ceremony belongs to another vault (a switch landed after the take).
    OtherVault,
    /// An `excludeCredentials` id is already held for this rpId.
    Excluded,
    /// The chosen entry is not a current candidate (forged, binned, moved off the site), or it
    /// holds a passkey for another relying party.
    NotCandidate,
    /// The chosen entry already holds a private key and `replace` was not set.
    HasKey,
    /// The key could not be generated, or the write failed.
    Failed,
}

impl Refusal {
    fn answer(self, request_id: i64) -> Response {
        let (name, message) = match self {
            Self::OtherVault => (NOT_ALLOWED, NO_PENDING),
            Self::Excluded => (INVALID_STATE, "A passkey for this account already exists"),
            Self::NotCandidate => (NOT_ALLOWED, "Entry not found or domain mismatch"),
            // NotAllowedError, not InvalidStateError: the page must not learn that the user's
            // entry holds a passkey unless it listed that credential in `excludeCredentials`.
            Self::HasKey => (NOT_ALLOWED, "Entry already has a passkey"),
            Self::Failed => (NOT_ALLOWED, COULD_NOT_SAVE),
        };
        create_error(request_id, name, message)
    }
}

/// What the confirm `mutate` closure hands back: the entry written, the response JSON and what
/// undoes the write. The private key leaves the closure only inside those entry copies, which
/// stay in this module and are dropped when the confirm answers.
struct Written {
    entry: Uuid,
    response_json: String,
    undo: Undo,
}

/// How to undo the confirm write after a failed flush. The undo runs only while the live entry
/// still equals `after`. Both snapshots own zeroizing field values, including private keys.
struct Undo {
    /// The entry exactly as the write left it.
    after: Entry,
    /// Replace: the entry as it was before, put back. `None`: a new entry, purged.
    before: Option<Entry>,
}

/// Why the undo left the vault alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kept {
    /// Another vault is open now.
    OtherVault,
    /// The entry is gone or was changed after the write; it is not ours to undo any more.
    Changed,
}

/// `passkeyCreateConfirm`. The toggle was re-checked by the caller. `entry_id` absent means a new
/// entry; `replace` is the user's consent to overwrite an existing key.
pub(crate) fn handle_confirm(
    svc: &PasskeyService,
    ctx: &PasskeyContext<'_>,
    request_id: i64,
    entry_id: Option<&str>,
    replace: bool,
) -> Response {
    let epoch = svc.epoch();
    // Single use: from here on every answer has consumed the ceremony.
    let taken = {
        let mut table = svc.pending();
        table
            .take_create(request_id, svc.scheduler.monotonic_now())
            .map(|p| (p, table.claim(request_id)))
    };
    let Some((pending, claim)) = taken else {
        return create_error(request_id, NOT_ALLOWED, NO_PENDING);
    };
    let verified = match (svc.presence)(true, pending.request.rp_id()) {
        Ok(v) => v,
        Err(super::PresenceError::Cancelled) => {
            return create_error(request_id, NOT_ALLOWED, "Presence verification cancelled")
        }
    };
    if epoch != svc.epoch()
        || !ctx.settings.get().passkey_proxy_enabled
        || (pending.request.request().verification_required && !verified)
    {
        return create_error(request_id, NOT_ALLOWED, NO_PENDING);
    }
    // An id the extension sent but that is not an id at all is a target that cannot match.
    let target = match entry_id.map(parse_wire_id) {
        None => None,
        Some(Some(id)) => Some(id),
        Some(None) => return Refusal::NotCandidate.answer(request_id),
    };

    let mut refusal = None;
    let written = ctx.session.mutate(|db, now| {
        if claim
            .compare_exchange(
                0,
                2,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_err()
            || epoch != svc.epoch()
        {
            return Err(SessionError::InvalidInput(
                "passkey consent withdrawn".into(),
            ));
        }
        confirm_in_vault_verified(db, now, &pending, target, replace, verified).map_err(|r| {
            refusal = Some(r);
            // Aborts the mutate (the draft is dropped); the reason travels in `refusal`.
            SessionError::InvalidInput("passkey confirm refused".into())
        })
    });
    let written = match (written, refusal) {
        (Ok(w), _) => w,
        (Err(_), Some(r)) => return r.answer(request_id),
        (Err(SessionError::Locked | SessionError::NoVault), None) => return Response::Locked,
        // Quitting, or anything else the session refused before the closure ran.
        (Err(_), None) => return Refusal::Failed.answer(request_id),
    };

    // Durable before the relying party sees the public key (see the module docs). `flush` waits
    // for an in-flight background write and is `Ok` only once this edit is on disk.
    if ctx.session.flush().is_err() {
        // The outcome is not reported to the page: it gets the same error whether or not the
        // undo ran (see the module docs).
        let _ = roll_back(ctx, &pending, &written.undo);
        return Refusal::Failed.answer(request_id);
    }
    // The flush reported on the vault open now; it must still be the one written to.
    if !same_vault_after_flush(ctx, &pending) {
        return Refusal::Failed.answer(request_id);
    }
    svc.ui.credential_filled(written.entry);
    Response::PasskeyCreateComplete {
        request_id,
        response_json: Some(written.response_json),
        error: None,
    }
}

/// Whether the vault the successful flush reported on is the one the confirm wrote to. A lock
/// that lands while the flush waits for an in-flight write saves the edit itself (or keeps it and
/// the flush writes it), so a locked session still answers from the vault identity, which the
/// session keeps while locked.
fn same_vault_after_flush(ctx: &PasskeyContext<'_>, pending: &PendingCreate) -> bool {
    match ctx.session.with_db(|db| pending.vault_matches(db)) {
        Ok(same) => same,
        Err(SessionError::Locked) => ctx
            .session
            .vault_id()
            .is_some_and(|id| pending.vault_id_is(&id)),
        Err(_) => false,
    }
}

/// Undoes a confirm write whose flush failed, in its own `mutate`. `Err` when the session
/// refused the edit or the undo left the vault alone.
fn roll_back(
    ctx: &PasskeyContext<'_>,
    pending: &PendingCreate,
    undo: &Undo,
) -> Result<(), Option<Kept>> {
    let mut kept = None;
    let done = ctx.session.mutate(|db, now| {
        undo_in_vault(db, now, pending, undo).map_err(|k| {
            kept = Some(k);
            SessionError::InvalidInput("passkey undo skipped".into())
        })
    });
    done.map_err(|_| kept)
}

/// The body of the undo `mutate`: the vault binding first, then the guard, then the undo.
fn undo_in_vault(
    db: &mut Database,
    now: Timestamp,
    pending: &PendingCreate,
    undo: &Undo,
) -> Result<(), Kept> {
    if !pending.vault_matches(db) {
        return Err(Kept::OtherVault);
    }
    let id = undo.after.uuid;
    let Some(live) = db.find_entry_mut(id) else {
        return Err(Kept::Changed);
    };
    if *live != undo.after {
        return Err(Kept::Changed);
    }
    match &undo.before {
        Some(before) => {
            *live = before.clone();
            // A fresh edit, not a step back in time: when the failed save did reach the file
            // (an error after commit, `VaultFile::save`), the next save sees the file changed and
            // two-way merges it, and the merge keeps the side modified later. With the old stamp
            // the written entry on disk would win and bring the unregistered key back.
            live.modified = now;
            Ok(())
        }
        None => db.purge_entry(id, now).map_err(|_| Kept::Changed),
    }
}

/// The body of the one confirm `mutate` (R8): every check against `db` as it is now, then the key
/// generation and the write. Any `Err` drops the draft.
#[cfg(test)]
fn confirm_in_vault(
    db: &mut Database,
    now: Timestamp,
    pending: &PendingCreate,
    target: Option<Uuid>,
    replace: bool,
) -> Result<Written, Refusal> {
    confirm_in_vault_verified(db, now, pending, target, replace, true)
}
fn confirm_in_vault_verified(
    db: &mut Database,
    now: Timestamp,
    pending: &PendingCreate,
    target: Option<Uuid>,
    replace: bool,
    verified: bool,
) -> Result<Written, Refusal> {
    // First, before reading anything: the ceremony must belong to this vault.
    if !pending.vault_matches(db) {
        return Err(Refusal::OtherVault);
    }
    let request = &pending.request;
    let rp_id = request.rp_id();

    // Re-read now: another registration, a sync or the editor may have added the key while the
    // popup was open.
    let ceremony = request.request();
    if excluded_credential_exists(db, rp_id, &ceremony.exclude_credential_ids) {
        return Err(Refusal::Excluded);
    }

    // Require the offered ID and recompute live eligibility here. The target's account, URLs,
    // match mode or group can change while the popup is open.
    if let Some(id) = target {
        let still_offered = pending.candidates.contains(&id)
            && create_candidates(db, request.origin().as_str(), rp_id, &ceremony.user_name)
                .matches
                .iter()
                .any(|e| e.uuid == id);
        let entry = db.find_entry(id).filter(|_| still_offered);
        let Some(entry) = entry else {
            return Err(Refusal::NotCandidate);
        };
        // `has_private_key` (a non-empty PEM), not `has_passkey`: Swift parity. An entry with a
        // PEM but an undecodable credential id shows "Save" in the popup yet still needs
        // `replace` here; nothing is overwritten without consent, and the user can retry.
        if PasskeyRecord::has_private_key(entry) && !replace {
            return Err(Refusal::HasKey);
        }
        // A passkey stored for another relying party (a sibling subdomain whose entry URL still
        // matches the page) is never overwritten from this one, with or without consent.
        if has_foreign_rp(entry, rp_id) {
            return Err(Refusal::NotCandidate);
        }
    }

    let outcome = perform_create(request, verified).map_err(|_| Refusal::Failed)?;
    let record = PasskeyRecord {
        rp_id: rp_id.to_owned(),
        credential_id: outcome.credential_id.clone(),
        private_key_pem: outcome.private_key_pem.clone(),
        user_handle: Some(ceremony.user_id.clone()),
        username: Some(ceremony.user_name.clone()),
        created: Some(now),
        flags: BackupFlags::default(),
    };

    let (entry, undo) = match target {
        Some(id) => {
            let before = db.find_entry(id).cloned().ok_or(Refusal::NotCandidate)?;
            // `update_entry` keeps the stored version, including any previous private key, in the
            // entry's history. An authenticator cannot know whether the relying party accepted
            // the new credential (Google, for one, may keep asking for the old one), so the old
            // key must stay recoverable.
            db.update_entry(id, now, |e| record.write(e))
                .map_err(|_| Refusal::Failed)?;
            let after = db.find_entry(id).cloned().ok_or(Refusal::Failed)?;
            (
                id,
                Undo {
                    after,
                    before: Some(before),
                },
            )
        }
        None => {
            let mut e = Entry::new(now);
            let title = if ceremony.rp_name.is_empty() {
                rp_id
            } else {
                &ceremony.rp_name
            };
            e.set_field("Title", title, false);
            e.set_field("UserName", &ceremony.user_name, false);
            e.set_field("URL", request.origin().as_str(), false);
            record.write(&mut e);
            let id = e.uuid;
            // The root group, the same target the stage 3 `createEntry` uses.
            let root = db.root_id();
            db.add_entry(root, e, now).map_err(|_| Refusal::Failed)?;
            // Read back, so the guard compares what is actually in the vault.
            let after = db.find_entry(id).cloned().ok_or(Refusal::Failed)?;
            (
                id,
                Undo {
                    after,
                    before: None,
                },
            )
        }
    };
    Ok(Written {
        entry,
        response_json: outcome.response_json,
        undo,
    })
}

#[cfg(test)]
mod tests;
