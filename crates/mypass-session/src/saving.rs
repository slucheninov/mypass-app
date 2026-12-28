//! The save pipeline: debounced autosave, `flush`, `lock`, the concurrent-write merge and the
//! encrypted edits kept after a failed save on lock.
//!
//! # Guarantees
//!
//! - **An edit is never dropped from memory while the app runs.** [`VaultSession::flush`] is
//!   `Ok` only when `saved_gen` has reached `dirty_gen` (every edit is on disk). A failed write
//!   leaves the session dirty, shows `SaveState::Failed` with the message and schedules a retry
//!   after [`PENDING_RETRY`].
//! - **No external change is overwritten or dropped.** Every write goes through the guarded
//!   `VaultFile::save`. When the file changed on disk (another device synced, KeePassXC saved),
//!   the save reloads it and merges it into the LIVE session database (edits made while the
//!   write ran are included, see "Remote content" below), emits `VaultChanged`, and writes the
//!   merge (up to [`MAX_SAVE_ROUNDS`] rounds). The merge result is kept in the session and
//!   reaches disk: this is the fix for the old app's bug that discarded the merged result
//!   (`SyncResult.merged`) until the next unlock.
//! - **A dirty session always has a save job armed.** Every operation that runs outside the
//!   session lock (a write, a retry, an external-change check) ends through one finish path
//!   that clears the in-flight flag and, when the session is still dirty and no save job is
//!   armed, schedules the autosave. A scheduled job that met the operation in flight and
//!   returned is therefore never the last word. A panicking operation (a bug) still clears the
//!   flag, puts the `VaultFile` back and wakes every waiter, so `lock` never hangs on it.
//! - **Locking keeps unsaved edits.** `lock` flushes first. If that fails, the database is
//!   serialised (encrypted with the master password, so safe to hold) into `pending_bytes`
//!   before it is dropped. A timer retries writing them every [`PENDING_RETRY`], but only while
//!   the file on disk is unchanged since the session last read or wrote it. Otherwise they wait
//!   for the next `unlock`, which decrypts them with the supplied password, merges them with the
//!   vault on disk and saves.
//! - **A failing disk does not rotate the backups away.** The snapshot before a write is taken
//!   once per disk state: the retries of a failed write (and of the kept edits) take none until
//!   a write succeeds or the disk is seen changed. The backup manager also skips a snapshot whose
//!   bytes equal the newest backup.
//!
//! - **A vault that could not be opened again is never written.** Opening counts the bytes behind
//!   every attachment reference, history included (`Database::check_size`). Edits are measured
//!   before they are committed ([`VaultSession::mutate`]) and merges before they are applied. When
//!   the MERGE with a newer file is too large, the save fails with `VaultTooLarge`: the live edits
//!   stay unsaved, the file is untouched and keeps its old stamp (nothing overwrites it later), and
//!   the retries succeed once the user has deleted enough. An unlock that meets the same merge
//!   restores exactly that state instead of refusing to open the vault.
//!
//! # Remote content: entries, metadata and save settings
//!
//! `mypass_core::merge::merge` merges entries, groups and tombstones and keeps the LOCAL
//! metadata and save settings. The session applies remote content with these rules:
//!
//! - **Clean session** (no unsaved edits): the remote database is ADOPTED wholesale (entries,
//!   groups, metadata, save settings). The session stays clean and nothing is written: the disk
//!   already holds exactly that.
//! - **Dirty session**: entries and groups are merged by the merge engine. The model has no
//!   per-field change timestamps for the metadata (KeePass `*Changed` elements are not parsed),
//!   so the session remembers the metadata last read from or written to disk (`disk_meta`) as
//!   the base: when the live metadata still equals that base (ignoring the recycle bin id, which
//!   the merge chooses), the remote's metadata is taken; when the user changed it locally, the
//!   local one is kept. The save settings (cipher, compression, KDF and its parameters, minor
//!   version) are ALWAYS taken from the remote: a KDF or cipher change made by another device
//!   is never reverted by our next save (the preserve-KDF rule: a re-save keeps what the file
//!   has; salts and seeds are redrawn on every save anyway).
//! - **Is the disk already what we would write?** The merge result is compared with the remote
//!   through the normalising comparison (`same_content`, which covers entries, groups,
//!   tombstones and metadata) AND the save settings (salt and seed ignored). Equal means clean
//!   and no write; different means dirty and one write. Two sessions over one file therefore
//!   converge: the writer's result is adopted by the clean reader, and nobody writes again.
//!
//! # Ordering between writers
//!
//! A write runs OUTSIDE the session lock (so `status()` and reads stay responsive during the
//! KDF), with `Inner::in_flight` set and the `VaultFile` taken out of the session. Every path
//! that writes or replaces the file (`flush`, the autosave job, the retry jobs, `lock`,
//! `check_external_change`, `unlock`, opening another vault, `relocate`) first waits on the
//! `Shared::idle` condvar until no write is in flight, so two writes never overlap and never
//! land out of order. A scheduled job that finds a write in flight returns at once: the finish
//! path of the running operation re-arms the autosave while the session is dirty, and `flush`
//! loops until nothing is dirty. Scheduled jobs hold only a weak reference to the session and
//! re-check its state when they run (a cancelled job may still run once).
//!
//! `lock` waits for an in-flight write (one KDF plus a write) before it drops the database, so
//! callers on a UI or event thread must not call it directly from a platform event sink:
//! `AutoLock` hands system events to the scheduler for that reason. If the save on lock fails,
//! the re-encryption into `pending_bytes` runs under the session lock (one KDF); `status()`
//! blocks for that time, which only happens on that failure path. If recovery serialization
//! also fails, the session reports the error and keeps the edits accessible.
//!
//! # Recovery when the kept edits cannot be merged
//!
//! The kept edits are encrypted with the master password the session had. If the password was
//! changed elsewhere meanwhile, the disk opens with the new password and the edits only with the
//! old one, so the unlock fails with `WrongPassword` with either password and the edits stay
//! kept. The user has two ways out:
//!
//! 1. Make the file open with the old password again (revert the change on the other device or
//!    restore that file version): the next unlock merges the edits and saves them.
//! 2. Open (or create) another vault, or re-open this one, from the vault picker. Before it
//!    switches, the session writes the kept edits as `unsaved-<unix_secs>[-<n>].kdbx` into this
//!    vault's backup folder (the folder "Reveal backups" opens), still encrypted with the OLD
//!    password, and only then lets them go. That file opens in MyPass or KeePassXC with the old
//!    password, so the edits can be copied into the vault. The copy is written through the
//!    `FileIo` seam to a temporary name and then hard-linked to its final name, which fails
//!    instead of replacing an existing file (the next free `-<n>` suffix is taken). Backup
//!    rotation never deletes `unsaved-*` files. If that copy cannot be written, the switch is
//!    refused and the edits stay kept.
//!
//! Kept edits otherwise live only in memory: `flush` (and `flush_blocking` on the quit path)
//! returns an error while they cannot be written, so the quit flow can tell the user.

use crate::scheduler::lock;
use crate::session::{
    ConflictEvent, Inner, LockReason, Outbox, SaveStatus, SessionError, Shared, VaultSession,
};
use mypass_core::merge::merge;
use mypass_kdbx::{
    Database, FileIo, KdbxError, KdfLimits, KdfParams, Meta, SaveOutcome, SaveSettings, VaultFile,
};
use secrecy::SecretString;
use std::io::ErrorKind;
use std::ops::{Deref, DerefMut};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, MutexGuard, Weak};
use std::time::Duration;

/// Delay between the last edit and the autosave.
pub const AUTOSAVE_DEBOUNCE: Duration = Duration::from_secs(1);
/// Delay before a failed write (or the kept edits after a failed save on lock) is retried.
pub const PENDING_RETRY: Duration = Duration::from_secs(30);
/// How often one save may find the file changed on disk, merge and try again.
pub const MAX_SAVE_ROUNDS: usize = 3;
/// Prefix of the copy of kept edits written before switching vaults (never rotated).
pub const UNSAVED_COPY_PREFIX: &str = "unsaved-";
/// Highest `-<n>` suffix tried for an `unsaved-*` copy within one second.
const MAX_UNSAVED_SUFFIX: u32 = 99;

/// What [`VaultSession::check_external_change`] found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalChange {
    /// The file is as the session last read or wrote it.
    None,
    /// Remote content was merged into (or adopted by) the session: the vault changed in memory.
    Merged,
    /// The file changed on disk but holds nothing new for the user (stamp refreshed; save
    /// settings such as the KDF are still taken over).
    Reloaded,
}

/// Who runs a save.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Caller {
    /// A scheduled job: returns when another write is in flight, reschedules leftovers.
    Job,
    /// `flush`: waits for an in-flight write, loops until nothing is dirty.
    Flush,
}

/// One write taken out of the session for the duration of the I/O (the `VaultFile` travels in
/// the [`InFlight`] guard).
struct Work {
    db: Database,
    password: SecretString,
    gen: u64,
    vault_id: Option<String>,
    first_write: bool,
    /// Take the snapshot before this write (once per disk state, never for a fresh file).
    snapshot: bool,
}

enum WriteResult {
    Saved(u64),
    /// The disk content, and the file as it was known before the reload.
    Remote(Box<Database>, VaultFile),
    Failed(SessionError),
}

enum Step {
    Done,
    Again,
    Fail(SessionError),
}

/// Where the `VaultFile` taken out for an operation goes back.
#[derive(Clone, Copy)]
enum Slot {
    /// `Inner::file` (unlocked session).
    File,
    /// `Inner::pending_file` (locked with kept edits).
    Pending,
}

/// Marks one operation in flight outside the session lock and owns the `VaultFile` meanwhile.
/// [`InFlight::finish`] ends it normally; if it is dropped unfinished (a panic), `Drop` still
/// clears the flag, puts the file back and wakes every waiter, so `lock` and `flush` never
/// hang on a dead operation.
pub(crate) struct InFlight<'a> {
    session: &'a VaultSession,
    file: Option<VaultFile>,
    slot: Slot,
    done: bool,
}

impl<'a> InFlight<'a> {
    fn begin(session: &'a VaultSession, inner: &mut Inner, file: VaultFile, slot: Slot) -> Self {
        inner.in_flight = true;
        inner.in_flight_meta = Some(file.known_metadata());
        Self {
            session,
            file: Some(file),
            slot,
            done: false,
        }
    }

    /// Reserve the write slot for recovery, without taking the current file out of the session.
    pub(crate) fn recovery(session: &'a VaultSession, inner: &mut Inner) -> Self {
        inner.in_flight = true;
        inner.recovering = true;
        Self {
            session,
            file: None,
            slot: Slot::File,
            done: false,
        }
    }

    /// Runs `op` on the file; `None` only if the file is gone (never, by construction).
    fn run<R>(&mut self, op: impl FnOnce(&mut VaultFile) -> R) -> Option<R> {
        self.file.as_mut().map(op)
    }

    fn restore(&mut self, inner: &mut Inner) {
        inner.in_flight = false;
        inner.in_flight_meta = None;
        inner.recovering = false;
        inner.restoring = false;
        if let Some(file) = self.file.take() {
            match self.slot {
                Slot::File => inner.file = Some(file),
                Slot::Pending => inner.pending_file = Some(file),
            }
        }
        self.session.0.idle.notify_all();
    }

    /// Finish a recovery reservation while retaining the publication barrier through install.
    pub(crate) fn finish_unpublished(mut self) -> Finished<'a> {
        let mut inner = self.session.wait_unpublished(lock(&self.session.0.inner));
        self.restore(&mut inner);
        self.done = true;
        Finished {
            session: self.session,
            inner,
        }
    }

    /// Ends the operation: retakes the session lock, clears the flag, puts the file back and
    /// wakes waiters. The returned guard re-arms the autosave when it is dropped (see
    /// [`Finished`]).
    pub(crate) fn finish(mut self) -> Finished<'a> {
        let mut inner = lock(&self.session.0.inner);
        self.restore(&mut inner);
        self.done = true;
        Finished {
            session: self.session,
            inner,
        }
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        let session = self.session;
        let mut inner = lock(&session.0.inner);
        self.restore(&mut inner);
        // Unwinding from a bug: keep the edits on the slow retry timer, not the 1 s debounce.
        let panicking = std::thread::panicking();
        let mut out = Outbox::default();
        if inner.db.is_some() && inner.is_dirty() {
            let delay = if panicking {
                PENDING_RETRY
            } else {
                // Edits during a failed open were not announced. Their timer might still be
                // armed, or it might already have found the write slot taken.
                if inner.save == SaveStatus::idle() {
                    out.save = inner.set_save(SaveStatus::pending());
                }
                AUTOSAVE_DEBOUNCE
            };
            if inner.save_job.is_none() {
                session.schedule_job(&mut inner, delay, false);
            }
        } else if inner.db.is_none() && inner.pending_bytes.is_some() && inner.save_job.is_none() {
            session.schedule_job(&mut inner, PENDING_RETRY, true);
        }
        drop(inner);
        if out.save.is_some() {
            session.emit(out);
        }
    }
}

/// The session lock held at the end of an operation. Dropping it (after the operation applied
/// its result) arms the autosave when the session is dirty and no save job is armed: the one
/// central place that keeps every edit on its way to disk.
pub(crate) struct Finished<'a> {
    session: &'a VaultSession,
    inner: MutexGuard<'a, Inner>,
}

impl Deref for Finished<'_> {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl DerefMut for Finished<'_> {
    fn deref_mut(&mut self) -> &mut Inner {
        &mut self.inner
    }
}

impl Drop for Finished<'_> {
    fn drop(&mut self) {
        let inner = &mut *self.inner;
        if inner.db.is_some() && inner.is_dirty() && inner.save_job.is_none() {
            self.session.schedule_autosave(inner);
        } else if inner.db.is_none() && inner.pending_bytes.is_some() && inner.save_job.is_none() {
            self.session.schedule_job(inner, PENDING_RETRY, true);
        }
    }
}

/// Whether `merged` (a merge output) holds the same content as `other`. The merge sorts children
/// and tombstones by UUID and normalises history, so `other` is compared in that canonical form
/// (`merge(other, other)`), never with a plain `==` that would see a different child order as a
/// change. Covers entries, groups, tombstones and metadata, not the save settings.
pub(crate) fn same_content(merged: &Database, other: &Database) -> bool {
    *merged == merge(other, other)
}

/// Compare arbitrary databases symmetrically, including unsorted insertion order.
pub(crate) fn equivalent_content(a: &Database, b: &Database) -> bool {
    merge(a, a) == merge(b, b)
}

/// The KDF parameters without the salt or seed (redrawn on every save).
fn kdf_shape(kdf: &KdfParams) -> KdfParams {
    let mut kdf = kdf.clone();
    match &mut kdf {
        KdfParams::Argon2 { salt, .. } => salt.clear(),
        KdfParams::AesKdf { seed, .. } => seed.clear(),
    }
    kdf
}

/// Whether two sets of save settings write the same file format (salt and seed ignored).
fn same_save_settings(a: &SaveSettings, b: &SaveSettings) -> bool {
    a.minor_version == b.minor_version
        && a.cipher == b.cipher
        && a.compression == b.compression
        && kdf_shape(&a.kdf) == kdf_shape(&b.kdf)
}

/// Whether writing `db` would put on disk what `remote` (the disk) already holds: the content
/// through the normalising comparison and the save settings.
pub(crate) fn same_on_disk(db: &Database, remote: &Database) -> bool {
    same_content(db, remote) && same_save_settings(&db.settings, &remote.settings)
}

/// Metadata equality ignoring the recycle bin id (the merge chooses the live bin itself).
fn same_meta(a: &Meta, b: &Meta) -> bool {
    let strip = |m: &Meta| Meta {
        recycle_bin_uuid: None,
        ..m.clone()
    };
    strip(a) == strip(b)
}

/// Merges a DIRTY session's `live` database with `remote` (see the module docs): entries and
/// groups through the merge engine; the remote's metadata when the live metadata still equals
/// `base` (the metadata last read from or written to disk), the local one otherwise; the
/// remote's save settings always.
pub(crate) fn reconcile(live: &Database, remote: &Database, base: Option<&Meta>) -> Database {
    let mut merged = merge(live, remote);
    if base.is_some_and(|b| same_meta(b, &live.meta)) {
        let bin = merged.meta.recycle_bin_uuid;
        merged.meta = remote.meta.clone();
        merged.meta.recycle_bin_uuid = bin;
    }
    merged.settings = remote.settings.clone();
    merged
}

fn wrong_password_message() -> String {
    "the vault on disk no longer opens with the current password".to_owned()
}

fn file_unavailable() -> SessionError {
    SessionError::Io("the vault file is not available".into())
}

fn close_unlocked(inner: &mut Inner, reason: LockReason, out: &mut Outbox) {
    inner.db = None;
    inner.password = None;
    inner.file = None;
    inner.incarnation = inner.incarnation.wrapping_add(1);
    inner.lock_reason = Some(reason);
    inner.device_unlock_attempts = Default::default();
    out.state_changed = true;
}

impl VaultSession {
    pub(crate) fn finish_idle(&self) -> Finished<'_> {
        Finished {
            session: self,
            inner: self.wait_quiescent(lock(&self.0.inner)),
        }
    }

    fn weak(&self) -> Weak<Shared> {
        Arc::downgrade(&self.0)
    }

    /// Waits (releasing the lock) until no write or check is in flight.
    pub(crate) fn wait_idle<'a>(&self, mut g: MutexGuard<'a, Inner>) -> MutexGuard<'a, Inner> {
        while g.in_flight {
            g = self
                .0
                .idle
                .wait(g)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        g
    }

    /// Waits until no publication ([`VaultSession::publish_if_current`]) is in progress.
    pub(crate) fn wait_unpublished<'a>(
        &self,
        mut g: MutexGuard<'a, Inner>,
    ) -> MutexGuard<'a, Inner> {
        while g.publishing > 0 {
            g = self
                .0
                .idle
                .wait(g)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        g
    }

    /// Waits until neither a write nor a publication is in progress: what every incarnation
    /// bump waits for, so nothing is published for an incarnation that has ended.
    pub(crate) fn wait_quiescent<'a>(&self, mut g: MutexGuard<'a, Inner>) -> MutexGuard<'a, Inner> {
        while g.in_flight || g.publishing > 0 {
            g = self
                .0
                .idle
                .wait(g)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        g
    }

    fn schedule_job(&self, inner: &mut Inner, after: Duration, pending: bool) {
        inner.cancel_save_job();
        inner.save_job_id = inner.save_job_id.wrapping_add(1);
        let id = inner.save_job_id;
        let weak = self.weak();
        let job = Box::new(move || {
            if let Some(shared) = weak.upgrade() {
                let session = VaultSession(shared);
                {
                    // This job is no longer armed: whoever finishes next may arm a new one.
                    let mut inner = lock(&session.0.inner);
                    if inner.save_job_id == id {
                        inner.save_job = None;
                    }
                }
                if pending {
                    let _ = session.retry_pending(Caller::Job);
                } else {
                    let _ = session.run_save(Caller::Job);
                }
            }
        });
        inner.save_job = Some(self.0.deps.scheduler.schedule(after, job));
    }

    /// (Re)schedules the autosave [`AUTOSAVE_DEBOUNCE`] from now, cancelling the previous one.
    pub(crate) fn schedule_autosave(&self, inner: &mut Inner) {
        self.schedule_job(inner, AUTOSAVE_DEBOUNCE, false);
    }

    /// Takes the next write out of the session, or `None` when there is nothing to write.
    fn take_work(&self, inner: &mut Inner, out: &mut Outbox) -> Option<(Work, InFlight<'_>)> {
        if !inner.is_dirty() {
            return None;
        }
        let (Some(db), Some(password)) = (&inner.db, &inner.password) else {
            return None;
        };
        let (db, password) = (db.clone(), password.clone());
        let file = inner.file.take()?;
        inner.cancel_save_job();
        out.save(inner.set_save(SaveStatus::saving()));
        let fresh_file = std::mem::take(&mut inner.fresh_file);
        let snapshot = !fresh_file && !inner.snapshot_taken;
        if snapshot {
            inner.snapshot_taken = true;
        }
        let work = Work {
            db,
            password,
            gen: inner.dirty_gen,
            vault_id: inner.vault_id.clone(),
            first_write: std::mem::take(&mut inner.first_write_of_session),
            snapshot,
        };
        Some((work, InFlight::begin(self, inner, file, Slot::File)))
    }

    /// Snapshot (once per disk state), then one guarded write; on `ChangedOnDisk` the remote
    /// content is reloaded.
    fn write_work(&self, w: &Work, guard: &mut InFlight<'_>) -> WriteResult {
        let now = self.now().0;
        let backups = &self.0.backups;
        let result = guard.run(|file| {
            if let (true, Some(id)) = (w.snapshot, &w.vault_id) {
                backups.snapshot_before_save(id, file.path(), now, w.first_write);
            }
            match file.save(&w.db, &w.password) {
                Ok(SaveOutcome::Saved) => WriteResult::Saved(w.gen),
                Ok(SaveOutcome::ChangedOnDisk) => {
                    let known = file.clone();
                    match file.reload_with_limits(
                        &w.password,
                        KdfLimits::remote(Some(&w.db.settings.kdf)),
                    ) {
                        Ok(remote) => WriteResult::Remote(Box::new(remote), known),
                        Err(e) => WriteResult::Failed(e.into()),
                    }
                }
                Err(e) => WriteResult::Failed(e.into()),
            }
        });
        result.unwrap_or_else(|| WriteResult::Failed(file_unavailable()))
    }

    /// The core save loop shared by the autosave job, the retry job and `flush`.
    fn run_save(&self, caller: Caller) -> Result<(), SessionError> {
        let mut rounds = 0usize;
        loop {
            let mut out = Outbox::default();
            let taken = {
                let mut inner = lock(&self.0.inner);
                if caller == Caller::Flush {
                    inner = self.wait_idle(inner);
                } else if inner.in_flight {
                    // The running operation re-arms the autosave when it finishes.
                    return Ok(());
                }
                self.take_work(&mut inner, &mut out)
            };
            self.emit(out);
            let Some((work, mut guard)) = taken else {
                return Ok(());
            };
            let result = self.write_work(&work, &mut guard);
            let mut out = Outbox::default();
            let mut hook = None;
            let step = {
                let mut inner = guard.finish();
                let step = match result {
                    WriteResult::Saved(gen) => {
                        inner.saved_gen = gen;
                        inner.snapshot_taken = false;
                        inner.disk_meta = Some(work.db.meta.clone());
                        if inner.is_dirty() {
                            out.save(inner.set_save(SaveStatus::pending()));
                            if caller == Caller::Job {
                                self.schedule_autosave(&mut inner);
                                Step::Done
                            } else {
                                Step::Again
                            }
                        } else {
                            out.save(inner.set_save(SaveStatus::idle()));
                            Step::Done
                        }
                    }
                    WriteResult::Remote(remote, known) => {
                        rounds += 1;
                        if let Err(e) = self.apply_remote(&mut inner, &remote, known, &mut out) {
                            Step::Fail(e)
                        } else {
                            hook = Some((inner.conflict_hook.clone(), ConflictEvent::MergedOnSave));
                            if !inner.is_dirty() {
                                out.save(inner.set_save(SaveStatus::idle()));
                                Step::Done
                            } else if rounds >= MAX_SAVE_ROUNDS {
                                Step::Fail(SessionError::ChangedOnDisk)
                            } else {
                                Step::Again
                            }
                        }
                    }
                    WriteResult::Failed(e) => Step::Fail(e),
                };
                if let Step::Fail(e) = &step {
                    let message = match e {
                        SessionError::WrongPassword => wrong_password_message(),
                        other => other.to_string(),
                    };
                    out.save(inner.set_save(SaveStatus::failed(e, message)));
                    if inner.db.is_some() {
                        self.schedule_job(&mut inner, PENDING_RETRY, false);
                    }
                }
                step
            };
            self.emit(out);
            if let Some((h, ev)) = hook {
                h(ev);
            }
            match step {
                Step::Done => return Ok(()),
                Step::Again => continue,
                Step::Fail(e) => return Err(e),
            }
        }
    }

    /// Applies `remote` (the disk content just read) to the live database, following the rules
    /// in the module docs: a clean session adopts it wholesale and stays clean; a dirty one
    /// [`reconcile`]s and stays dirty only when the result differs from the disk. Returns
    /// whether the live content changed.
    ///
    /// An error when the merge is too large or too deep to be saved and opened again. Nothing changes
    /// then: the live vault keeps its unsaved edits, and the file goes back to its stamp from
    /// before the reload (`known`), so no later save overwrites the remote content.
    fn apply_remote(
        &self,
        inner: &mut Inner,
        remote: &Database,
        known: VaultFile,
        out: &mut Outbox,
    ) -> Result<bool, SessionError> {
        let Some(live) = &inner.db else {
            return Ok(false);
        };
        let dirty = inner.is_dirty();
        let (next, changed, on_disk) = if dirty {
            let merged = reconcile(live, remote, inner.disk_meta.as_ref());
            if let Err(e) = self.check_merged(&merged) {
                inner.file = Some(known);
                return Err(e);
            }
            let changed = !same_content(&merged, live);
            let on_disk = same_on_disk(&merged, remote);
            (merged, changed, on_disk)
        } else {
            let changed = !same_content(&merge(remote, remote), live);
            (remote.clone(), changed, true)
        };
        if let Some(path) = &inner.path {
            // Not a `StateChanged`: background sync is not user activity (auto-lock).
            inner.vault_name = crate::session::vault_name_for(&next, path);
        }
        inner.db = Some(next);
        inner.disk_meta = Some(remote.meta.clone());
        inner.snapshot_taken = false;
        if changed {
            out.vault_changed = true;
        }
        if on_disk {
            inner.saved_gen = inner.dirty_gen;
        } else if changed {
            inner.dirty_gen = inner.dirty_gen.wrapping_add(1);
        }
        Ok(changed)
    }

    /// Writes unsaved edits now. `Ok` ONLY when everything is on disk: if a background write is
    /// in flight it waits for it, and when edits arrived meanwhile it saves again. A failed write
    /// is `Err` and the session stays dirty (`Failed`, retry scheduled). While locked with kept
    /// edits it tries to write them (only over an unchanged file). Works while quitting.
    pub fn flush(&self) -> Result<(), SessionError> {
        let unlocked = {
            let inner = self.wait_idle(lock(&self.0.inner));
            if inner.db.is_none() && inner.pending_bytes.is_none() {
                return Ok(());
            }
            inner.db.is_some()
        };
        if unlocked {
            return self.run_save(Caller::Flush);
        }
        self.retry_pending(Caller::Flush)
    }

    /// [`VaultSession::flush`] with a deadline (the quit path uses 5 s). On expiry it returns
    /// `Err(Io("flush timed out"))` and the session stays dirty; the write keeps running on a
    /// helper thread and completes (or fails) on its own.
    ///
    /// Every call spawns one helper thread (`mypass-flush`) that runs `flush` to its end, even
    /// after the deadline. It is meant for the single call on the quit path; a caller that
    /// loops on it while a write hangs piles up one blocked thread per call (each then waits for
    /// the hung write in turn).
    pub fn flush_blocking(&self, timeout: Duration) -> Result<(), SessionError> {
        let (tx, rx) = mpsc::channel();
        let session = self.clone();
        let spawned = std::thread::Builder::new()
            .name("mypass-flush".into())
            .spawn(move || {
                let _ = tx.send(session.flush());
            });
        if let Err(e) = spawned {
            return Err(SessionError::Io(e.to_string()));
        }
        match rx.recv_timeout(timeout) {
            Ok(r) => r,
            Err(_) => Err(SessionError::Io("flush timed out".into())),
        }
    }

    /// Saves pending edits, then drops the database and the password (zeroized) and keeps the
    /// path. If the save fails, the encrypted bytes are kept (see the module docs). Works while
    /// quitting.
    pub fn lock(&self, reason: LockReason) {
        let _ = self.try_lock(reason);
    }

    pub(crate) fn try_lock(&self, reason: LockReason) -> Result<(), SessionError> {
        self.try_lock_if(reason, |_| true)
    }

    /// Like `try_lock`, with a condition checked under the session lock both before the flush
    /// and before closing. The flush can wait for I/O while the user is active or switches vaults.
    pub(crate) fn try_lock_if(
        &self,
        reason: LockReason,
        still_due: impl Fn(Option<u64>) -> bool,
    ) -> Result<(), SessionError> {
        self.try_lock_when(reason, |inner| {
            still_due(inner.db.as_ref().map(|_| inner.incarnation))
        })
    }

    pub(crate) fn try_system_lock(
        &self,
        event: crate::session::SystemLock,
    ) -> Result<(), SessionError> {
        // A locked vault's pending authorizations are revoked at delivery. An older queued job
        // must leave a vault authenticated after that delivery alone, even after waiting for I/O.
        self.try_lock_when(event.reason(), |inner| {
            inner.db.is_some() && inner.opened_at < event
        })
    }

    fn try_lock_when(
        &self,
        reason: LockReason,
        due: impl Fn(&Inner) -> bool,
    ) -> Result<(), SessionError> {
        {
            let mut inner = lock(&self.0.inner);
            if !due(&inner) {
                return Ok(());
            }
            if inner.db.is_none() {
                // Even a repeated lock revokes any device authorization already in progress.
                inner.incarnation = inner.incarnation.wrapping_add(1);
                return Ok(());
            }
            inner.cancel_save_job();
        }
        let _ = self.flush();
        let mut out = Outbox::default();
        {
            let mut inner = self.wait_quiescent(lock(&self.0.inner));
            if !due(&inner) {
                return Ok(());
            }
            if inner.db.is_none() {
                // Even a repeated lock revokes any device authorization already in progress.
                inner.incarnation = inner.incarnation.wrapping_add(1);
                return Ok(());
            }
            inner.cancel_save_job();
            if inner.is_dirty() {
                let recovery = match (&inner.db, &inner.password) {
                    (Some(db), Some(password)) => db.save(password).map_err(SessionError::from),
                    _ => Err(file_unavailable()),
                };
                let bytes = match recovery {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        out.save(inner.set_save(SaveStatus::failed(&error, error.to_string())));
                        self.schedule_job(&mut inner, PENDING_RETRY, false);
                        drop(inner);
                        self.emit(out);
                        return Err(error);
                    }
                };
                inner.pending_bytes = Some(bytes);
                inner.pending_file = inner.file.take();
                self.schedule_job(&mut inner, PENDING_RETRY, true);
            }
            close_unlocked(&mut inner, reason, &mut out);
        }
        self.emit(out);
        Ok(())
    }

    /// Writes the kept edits while locked, only over an unchanged file. `Ok` when nothing is
    /// kept any more. The snapshot before the write is taken on the first attempt for a disk
    /// state only.
    fn retry_pending(&self, caller: Caller) -> Result<(), SessionError> {
        let (bytes, mut guard, vault_id, snapshot) = {
            let inner = lock(&self.0.inner);
            if caller == Caller::Job && inner.in_flight {
                return Ok(());
            }
            let mut inner = self.wait_idle(inner);
            if inner.db.is_some() {
                drop(inner);
                // Recovery can unlock between flush's state check and this acquisition.
                // A flush must cover its restored edits before acknowledging durability.
                return if caller == Caller::Flush {
                    self.run_save(Caller::Flush)
                } else {
                    Ok(())
                };
            }
            let Some(bytes) = inner.pending_bytes.clone() else {
                return Ok(());
            };
            let Some(file) = inner.pending_file.take() else {
                return Err(SessionError::Io(
                    "unsaved changes are kept until the next unlock".into(),
                ));
            };
            let snapshot = !inner.snapshot_taken;
            inner.snapshot_taken = true;
            let vault_id = inner.vault_id.clone();
            let guard = InFlight::begin(self, &mut inner, file, Slot::Pending);
            (bytes, guard, vault_id, snapshot)
        };
        let now = self.now().0;
        let result = guard
            .run(|file| match file.has_changed_on_disk() {
                Ok(false) => {
                    if let (true, Some(id)) = (snapshot, &vault_id) {
                        self.0
                            .backups
                            .snapshot_before_save(id, file.path(), now, true);
                    }
                    file.save_checked_bytes(&bytes)
                        .map(|outcome| outcome == SaveOutcome::Saved)
                        .map_err(SessionError::from)
                }
                Ok(true) => Ok(false),
                Err(e) => Err(e.into()),
            })
            .unwrap_or_else(|| Err(file_unavailable()));
        let mut out = Outbox::default();
        let r = {
            let mut inner = guard.finish();
            match result {
                Ok(true) => {
                    inner.snapshot_taken = false;
                    if inner.pending_bytes.as_ref() == Some(&bytes) {
                        inner.pending_bytes = None;
                        inner.pending_file = None;
                        inner.saved_gen = inner.dirty_gen;
                        out.save(inner.set_save(SaveStatus::idle()));
                    }
                    Ok(())
                }
                Ok(false) => {
                    // The file changed on disk: the next unlock merges the kept edits.
                    inner.snapshot_taken = false;
                    Err(SessionError::ChangedOnDisk)
                }
                Err(e) => {
                    out.save(inner.set_save(SaveStatus::failed(&e, e.to_string())));
                    self.schedule_job(&mut inner, PENDING_RETRY, true);
                    Err(e)
                }
            }
        };
        self.emit(out);
        r
    }

    /// Before another vault replaces this one: saves the live edits, or (while locked with kept
    /// edits that cannot be written) writes them as an `unsaved-*` copy into this vault's backup
    /// folder. `Err` means the switch must not happen.
    pub(crate) fn prepare_switch(&self) -> Result<(), SessionError> {
        let (unlocked, kept) = {
            let inner = self.wait_idle(lock(&self.0.inner));
            (inner.db.is_some(), inner.pending_bytes.is_some())
        };
        if unlocked {
            return self.flush();
        }
        if !kept || self.retry_pending(Caller::Flush).is_ok() {
            return Ok(());
        }
        self.keep_unsaved_copy().map(|_| ())
    }

    /// The quit path after the user chose to quit although the final save failed: locks (which
    /// keeps the encrypted bytes of the unsaved edits when they cannot be written) and writes
    /// them as an `unsaved-*` copy into the vault's backup folder. `Ok(None)` when nothing was
    /// unsaved; an `Err` means no copy could be written (the caller exits anyway: the user
    /// consented). Works while quitting.
    pub fn keep_unsaved_for_quit(&self) -> Result<Option<PathBuf>, SessionError> {
        self.try_lock(LockReason::Quit)?;
        let kept = lock(&self.0.inner).pending_bytes.is_some();
        if kept {
            self.keep_unsaved_copy().map(Some)
        } else {
            Ok(None)
        }
    }

    /// Writes the kept edits to `<backups>/<vault_id>/unsaved-<secs>[-<n>].kdbx` and lets them
    /// go from memory. Returns the copy's path.
    ///
    /// The bytes go through the `FileIo` seam to a file in a private working directory, then linked
    /// to the first free final name: a hard link fails with `AlreadyExists` instead of replacing
    /// a file, so an existing copy (or anything else of that name) is never overwritten. A file
    /// system without hard links refuses the copy (and so the switch); the edits stay kept.
    fn keep_unsaved_copy(&self) -> Result<PathBuf, SessionError> {
        let (bytes, vault_id) = {
            let inner = self.wait_idle(lock(&self.0.inner));
            match (&inner.pending_bytes, &inner.vault_id) {
                (Some(b), Some(id)) => (b.clone(), id.clone()),
                (None, _) => return Err(SessionError::NotFound),
                (Some(_), None) => {
                    return Err(SessionError::InvalidInput(
                        "the open vault has unsaved changes; unlock it to save them first".into(),
                    ))
                }
            }
        };
        let folder = self.0.backups.ensure_folder(&vault_id)?;
        let secs = self.now().0.max(0);
        let work = folder.join(format!(
            ".{UNSAVED_COPY_PREFIX}{}.tmp",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&work).map_err(|error| SessionError::Io(error.to_string()))?;
        let temp = work.join("vault.kdbx");
        let linked = self
            .0
            .io
            .write_atomic(&temp, &bytes)
            .map_err(SessionError::from)
            .and_then(|()| {
                (0..=MAX_UNSAVED_SUFFIX)
                    .map(|n| match n {
                        0 => folder.join(format!("{UNSAVED_COPY_PREFIX}{secs}.kdbx")),
                        n => folder.join(format!("{UNSAVED_COPY_PREFIX}{secs}-{n}.kdbx")),
                    })
                    .find_map(|path| match std::fs::hard_link(&temp, &path) {
                        Ok(()) => Some(Ok(path)),
                        Err(e) if e.kind() == ErrorKind::AlreadyExists => None,
                        Err(e) => Some(Err(SessionError::Io(e.to_string()))),
                    })
                    .unwrap_or(Err(SessionError::AlreadyExists))
            });
        let _ = std::fs::remove_file(&temp);
        let _ = std::fs::remove_dir(&work);
        let path = linked?;
        let mut inner = lock(&self.0.inner);
        if inner.pending_bytes.as_ref() == Some(&bytes) {
            inner.pending_bytes = None;
            inner.pending_file = None;
            inner.cancel_save_job();
        }
        Ok(path)
    }

    /// Replaces the vault with the backup `backup` (the bytes of a backup file).
    ///
    /// Order: the bytes must open with the CURRENT master password (`InvalidInput` otherwise)
    /// BEFORE anything is written, so a refusal leaves the file, the live database and the backup
    /// folder untouched; then the current edits are flushed, the current file is snapshotted as a
    /// backup, the backup bytes are written atomically over the vault and the file is reloaded
    /// into the live database (`VaultChanged` is emitted). The session stays unlocked and clean.
    /// Refused while quitting and while locked. A reload that fails after the write (the disk
    /// changed again, I/O) is returned as an error and the session is LOCKED (`Manual`): the live
    /// database is the replaced content, and unlocking reads the restored file.
    pub fn restore_from_backup(&self, backup: &[u8]) -> Result<(), SessionError> {
        self.check_not_quitting()?;
        let (incarnation, _, password) = self.identity_with_password()?;
        let mut written = false;
        self.restore_from_backup_for(backup, incarnation, &password, &mut written)
    }

    pub(crate) fn restore_from_backup_for(
        &self,
        backup: &[u8],
        incarnation: u64,
        password: &SecretString,
        written: &mut bool,
    ) -> Result<(), SessionError> {
        self.check_not_quitting()?;
        if !self.is_incarnation(incarnation) {
            return Err(SessionError::ChangedOnDisk);
        }
        let backup_kdf = match Database::open(backup, password) {
            Ok(db) => db.settings.kdf,
            Err(KdbxError::WrongPassword) => {
                return Err(SessionError::InvalidInput(
                    "backup does not open with the current master password".into(),
                ))
            }
            Err(e) => return Err(e.into()),
        };
        self.flush()?;
        let (mut guard, vault_id) = {
            let mut inner = self.wait_quiescent(lock(&self.0.inner));
            if inner.quitting {
                return Err(SessionError::Quitting);
            }
            if inner.incarnation != incarnation {
                return Err(SessionError::ChangedOnDisk);
            }
            if inner.db.is_none() {
                return Err(inner.not_unlocked());
            }
            if inner.is_dirty() {
                // Edits landed after the flush above; never throw them away unsaved.
                return Err(SessionError::InvalidInput(
                    "the vault changed while restoring; try again".into(),
                ));
            }
            let Some(file) = inner.file.take() else {
                return Err(file_unavailable());
            };
            inner.cancel_save_job();
            inner.recovering = true;
            inner.restoring = true;
            let vault_id = inner.vault_id.clone();
            (
                InFlight::begin(self, &mut inner, file, Slot::File),
                vault_id,
            )
        };
        let now = self.now().0;
        let result = guard.run(|file| {
            if let Some(id) = &vault_id {
                // `first_write_of_session`: always due, so the file being replaced is kept.
                self.0
                    .backups
                    .snapshot_before_save(id, file.path(), now, true);
            }
            if file.replace_checked_bytes(backup)? == SaveOutcome::ChangedOnDisk {
                return Err(SessionError::ChangedOnDisk);
            }
            *written = true;
            let known = file.clone();
            file.reload_with_limits(password, KdfLimits::remote(Some(&backup_kdf)))
                .map(|db| (db, known))
                .map_err(SessionError::from)
        });
        let mut out = Outbox::default();
        let r = {
            let mut inner = guard.finish();
            let result = match result {
                None => Err(file_unavailable()),
                Some(Err(e)) => Err(e),
                Some(Ok((db, known))) => {
                    let applied = self.apply_remote(&mut inner, &db, known, &mut out);
                    if applied.is_ok() {
                        inner.incarnation = inner.incarnation.wrapping_add(1);
                        // The restored content is on disk: nothing is pending.
                        out.save(inner.set_save(SaveStatus::idle()));
                    }
                    applied.map(|_| ())
                }
            };
            if result.is_err() && *written {
                // The backup was installed, but readback failed. Close this incarnation while
                // still holding the reservation so the old content cannot be saved over it.
                close_unlocked(&mut inner, LockReason::Manual, &mut out);
            }
            result
        };
        self.emit(out);
        r
    }

    /// Checks whether the vault changed on disk and, if so, applies the remote content to the
    /// session (called on window focus and every 30 s while unlocked; see the module docs for
    /// the rules). A reload that fails with `WrongPassword` (the password was changed elsewhere)
    /// is returned as such and leaves the session untouched.
    pub fn check_external_change(&self) -> Result<ExternalChange, SessionError> {
        let (mut guard, password, conflicts, limits) = {
            let mut inner = self.wait_idle(lock(&self.0.inner));
            let Some(password) = inner.password.clone() else {
                return Err(inner.not_unlocked());
            };
            let limits = KdfLimits::remote(inner.db.as_ref().map(|db| &db.settings.kdf));
            let Some(file) = inner.file.take() else {
                return Err(inner.not_unlocked());
            };
            let conflicts = self.conflict_resolver_for(inner.storage.as_ref());
            (
                InFlight::begin(self, &mut inner, file, Slot::File),
                password,
                conflicts,
                limits,
            )
        };
        let result = guard.run(|file| {
            // iCloud conflict versions and offline edits are merged into the file first, so the
            // check below sees (and applies) the merge, never a single side of it.
            Self::merge_conflicts_before_read(conflicts.as_ref(), file.path(), &password, limits);
            match file.has_changed_on_disk() {
                Ok(false) => Ok(None),
                Ok(true) => {
                    let known = file.clone();
                    file.reload_with_limits(&password, limits)
                        .map(|db| Some((db, known)))
                }
                Err(e) => Err(e),
            }
        });
        let mut out = Outbox::default();
        let mut hook = None;
        let r = {
            let mut inner = guard.finish();
            match result {
                None => Err(file_unavailable()),
                Some(Err(KdbxError::WrongPassword)) => Err(SessionError::WrongPassword),
                Some(Err(e)) => Err(e.into()),
                Some(Ok(None)) => Ok(ExternalChange::None),
                Some(Ok(Some((remote, known)))) => {
                    let was_dirty = inner.is_dirty();
                    match self.apply_remote(&mut inner, &remote, known, &mut out) {
                        Err(e) => {
                            // The finish path re-arms the save, whose retries try again.
                            out.save(inner.set_save(SaveStatus::failed(&e, e.to_string())));
                            Err(e)
                        }
                        Ok(changed) => {
                            if inner.is_dirty() {
                                if !was_dirty || changed {
                                    out.save(inner.set_save(SaveStatus::pending()));
                                }
                                self.schedule_autosave(&mut inner);
                            } else {
                                inner.cancel_save_job();
                                out.save(inner.set_save(SaveStatus::idle()));
                            }
                            let (ev, found) = if changed {
                                (ConflictEvent::MergedOnCheck, ExternalChange::Merged)
                            } else {
                                (ConflictEvent::ReloadedOnCheck, ExternalChange::Reloaded)
                            };
                            hook = Some((inner.conflict_hook.clone(), ev));
                            Ok(found)
                        }
                    }
                }
            }
        };
        self.emit(out);
        if let Some((h, ev)) = hook {
            h(ev);
        }
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::{ManualScheduler, Scheduler, ThreadScheduler};
    use crate::session::{SaveState, SessionDeps, SessionEvent, SessionState};
    use crate::settings::{BackupInterval, SettingsPatch, SettingsStore};
    use crate::testing::fast_database;
    use mypass_kdbx::test_util::FailingFileIo;
    use mypass_kdbx::{Entry, FileMeta, KdfParams, PlainFileIo, Timestamp};
    use std::fs;
    use std::io::ErrorKind;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
    use std::sync::{Condvar, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tempfile::TempDir;

    const T0: i64 = 1_700_000_000;

    fn pw(s: &str) -> SecretString {
        SecretString::from(s.to_owned())
    }

    /// How long a test helper waits for another thread before it fails the test.
    const HELPER_TIMEOUT: Duration = Duration::from_secs(5);

    /// Which `FileIo` call a [`GateIo`] blocks.
    #[derive(Default, Clone, Copy, PartialEq, Eq)]
    enum GateOp {
        #[default]
        Write,
        Metadata,
        Read,
    }

    /// Test-only IO that blocks the next call of the armed kind after `arm` until `release`.
    #[derive(Default)]
    struct Gate {
        armed: bool,
        op: GateOp,
        entered: bool,
        open: bool,
    }

    #[derive(Default)]
    struct GateIo {
        gate: Mutex<Gate>,
        cv: Condvar,
    }

    impl GateIo {
        fn arm(&self) {
            self.arm_on(GateOp::Write);
        }
        fn arm_on(&self, op: GateOp) {
            *self.gate.lock().unwrap() = Gate {
                armed: true,
                op,
                ..Gate::default()
            };
        }
        fn wait_entered(&self) {
            let g = self.gate.lock().unwrap();
            let (g, _) = self
                .cv
                .wait_timeout_while(g, HELPER_TIMEOUT, |g| !g.entered)
                .unwrap();
            assert!(g.entered, "the gated call never started within 5 s");
        }
        /// Opens the gate; never blocks.
        fn release(&self) {
            self.gate.lock().unwrap().open = true;
            self.cv.notify_all();
        }
        /// Blocks the caller while the gate is armed for `op`, at most [`HELPER_TIMEOUT`].
        fn pass(&self, op: GateOp) {
            let mut g = self.gate.lock().unwrap();
            if g.armed && g.op == op {
                g.armed = false;
                g.entered = true;
                self.cv.notify_all();
                let (g, _) = self
                    .cv
                    .wait_timeout_while(g, HELPER_TIMEOUT, |g| !g.open)
                    .unwrap();
                assert!(g.open, "the gate was not released within 5 s");
            }
        }
    }

    impl FileIo for GateIo {
        fn read(&self, path: &Path) -> mypass_kdbx::Result<Vec<u8>> {
            self.pass(GateOp::Read);
            PlainFileIo.read(path)
        }
        fn write_atomic(&self, path: &Path, bytes: &[u8]) -> mypass_kdbx::Result<()> {
            self.pass(GateOp::Write);
            PlainFileIo.write_atomic(path, bytes)
        }
        fn metadata(&self, path: &Path) -> mypass_kdbx::Result<FileMeta> {
            self.pass(GateOp::Metadata);
            PlainFileIo.metadata(path)
        }
    }

    /// Test-only IO whose next `write_atomic` after `arm` panics.
    #[derive(Default)]
    struct PanicIo {
        armed: AtomicBool,
    }

    impl FileIo for PanicIo {
        fn read(&self, path: &Path) -> mypass_kdbx::Result<Vec<u8>> {
            PlainFileIo.read(path)
        }
        fn write_atomic(&self, path: &Path, bytes: &[u8]) -> mypass_kdbx::Result<()> {
            if self.armed.swap(false, AtomicOrdering::SeqCst) {
                panic!("injected write panic");
            }
            PlainFileIo.write_atomic(path, bytes)
        }
        fn metadata(&self, path: &Path) -> mypass_kdbx::Result<FileMeta> {
            PlainFileIo.metadata(path)
        }
    }

    /// Runs `f` on a helper thread and fails the test when it does not return within
    /// [`HELPER_TIMEOUT`].
    fn within_timeout<R: Send + 'static>(what: &str, f: impl FnOnce() -> R + Send + 'static) -> R {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(HELPER_TIMEOUT)
            .unwrap_or_else(|_| panic!("{what} did not return within 5 s"))
    }

    struct Fx {
        dir: TempDir,
        session: VaultSession,
        settings: SettingsStore,
        clock: Arc<ManualScheduler>,
        _thread: Option<Arc<ThreadScheduler>>,
        path: PathBuf,
    }

    fn start() -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(T0 as u64)
    }

    /// A vault `v.kdbx` (password "pw", one entry "first") written outside the session, then
    /// opened through `io`.
    fn setup_with(io: Arc<dyn FileIo>, threaded: bool) -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v.kdbx");
        let mut db = fast_database("Test Vault");
        let mut e = Entry::new(Timestamp(T0 - 1000));
        e.set_field("Title", "first", false);
        let root = db.root_id();
        db.add_entry(root, e, Timestamp(T0 - 1000)).unwrap();
        fs::write(&path, db.save(&pw("pw")).unwrap()).unwrap();
        let path = fs::canonicalize(path).unwrap();
        let settings = SettingsStore::in_memory();
        let clock = ManualScheduler::new(start());
        let thread = threaded.then(|| ThreadScheduler::new("test-scheduler").unwrap());
        let scheduler: Arc<dyn Scheduler> = match &thread {
            Some(t) => t.clone(),
            None => clock.clone(),
        };
        let session = VaultSession::new(SessionDeps {
            settings: settings.clone(),
            scheduler,
            backups_root: dir.path().join("backups"),
            file_io: io,
        });
        session.open_vault(&path, pw("pw")).unwrap();
        Fx {
            dir,
            session,
            settings,
            clock,
            _thread: thread,
            path,
        }
    }

    fn setup() -> Fx {
        setup_with(Arc::new(PlainFileIo), false)
    }

    fn failing_setup() -> (Fx, Arc<FailingFileIo>) {
        let io = Arc::new(FailingFileIo::new(Arc::new(PlainFileIo)));
        (setup_with(io.clone(), false), io)
    }

    fn titles(db: &Database) -> Vec<String> {
        let mut t: Vec<String> = db
            .root
            .entries
            .iter()
            .map(|e| e.field("Title").unwrap_or_default().to_owned())
            .collect();
        t.sort();
        t
    }

    fn disk_titles(path: &Path, password: &str) -> Vec<String> {
        titles(&VaultFile::open(path, &pw(password)).unwrap().1)
    }

    /// Another writer (a second device, KeePassXC) adds an entry through its own handle.
    fn external_add(path: &Path, title: &str, at: i64) {
        let (mut file, mut db) = VaultFile::open(path, &pw("pw")).unwrap();
        let mut e = Entry::new(Timestamp(at));
        e.set_field("Title", title, false);
        let root = db.root_id();
        db.add_entry(root, e, Timestamp(at)).unwrap();
        assert_eq!(file.save(&db, &pw("pw")).unwrap(), SaveOutcome::Saved);
    }

    fn record(session: &VaultSession) -> Arc<Mutex<Vec<SessionEvent>>> {
        let log = Arc::new(Mutex::new(Vec::new()));
        let l = log.clone();
        session.add_observer(Arc::new(move |e: &SessionEvent| {
            l.lock().unwrap().push(e.clone())
        }));
        log
    }

    impl Fx {
        fn add(&self, title: &str) -> Result<(), SessionError> {
            self.session.mutate(|db, now| {
                let mut e = Entry::new(now);
                e.set_field("Title", title, false);
                let root = db.root_id();
                db.add_entry(root, e, now)?;
                Ok(())
            })
        }
        fn titles(&self) -> Vec<String> {
            self.session.with_db(titles).unwrap()
        }
        fn disk(&self) -> Vec<String> {
            disk_titles(&self.path, "pw")
        }
        fn state(&self) -> SaveState {
            self.session.status().save.state
        }
        fn gens(&self) -> (u64, u64) {
            let inner = lock(&self.session.0.inner);
            (inner.saved_gen, inner.dirty_gen)
        }
        fn has_pending_bytes(&self) -> bool {
            lock(&self.session.0.inner).pending_bytes.is_some()
        }
        fn backups(&self) -> usize {
            let id = self.session.vault_id().unwrap();
            self.session.0.backups.list(&id).len()
        }
    }

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn mutation_schedules_save_after_debounce_not_before() {
        let f = setup();
        let before = fs::read(&f.path).unwrap();
        f.add("A").unwrap();
        f.clock.advance(Duration::from_millis(900));
        assert_eq!(fs::read(&f.path).unwrap(), before);
        assert_eq!(f.state(), SaveState::Pending);
        f.clock.advance(Duration::from_millis(100));
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn rapid_mutations_coalesce_into_one_write() {
        let (f, io) = failing_setup();
        let writes = io.write_calls();
        for i in 0..5 {
            f.add(&format!("e{i}")).unwrap();
            f.clock.advance(Duration::from_millis(200));
        }
        assert_eq!(io.write_calls(), writes);
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(io.write_calls(), writes + 1);
        assert_eq!(f.backups(), 1, "exactly one snapshot");
        assert_eq!(f.disk().len(), 6);
    }

    #[test]
    fn lock_flushes_dirty_database_before_dropping_it() {
        let f = setup();
        f.add("A").unwrap();
        f.session.lock(LockReason::Manual);
        assert_eq!(f.session.status().state, SessionState::Locked);
        assert!(!f.has_pending_bytes());
        let other = setup();
        other.session.open_vault(&f.path, pw("pw")).unwrap();
        assert_eq!(other.titles(), v(&["A", "first"]));
    }

    #[test]
    fn unlock_after_lock_sees_saved_edit() {
        let f = setup();
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        f.session.lock(LockReason::Manual);
        f.session.unlock(pw("pw")).unwrap();
        assert_eq!(f.titles(), v(&["A", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn external_change_is_merged_not_overwritten() {
        let f = setup();
        f.add("A").unwrap();
        external_add(&f.path, "B", T0 + 100);
        f.session.flush().unwrap();
        assert_eq!(f.disk(), v(&["A", "B", "first"]));
        assert_eq!(f.titles(), v(&["A", "B", "first"]));
        assert_eq!(f.gens().0, f.gens().1);
    }

    #[test]
    fn primary_displacement_keeps_a_visible_copy_without_retrying_our_bytes() {
        for mode in [
            "autosave",
            "flush",
            "lock",
            "quit",
            "locked retry",
            "restore",
        ] {
            let (f, io) = failing_setup();
            let restore = (mode == "restore").then(|| vault_bytes(&["Mine"], "pw"));
            if restore.is_none() {
                f.add("Mine").unwrap();
            }
            if mode == "locked retry" {
                io.fail_write_atomic(ErrorKind::PermissionDenied);
                f.session.lock(LockReason::Manual);
                assert!(f.has_pending_bytes());
                io.heal();
            }
            let path = f.path.clone();
            let other = vault_bytes(&["Theirs"], "pw");
            let retained_bytes = other.clone();
            io.before_next_aside_move(move |_| fs::write(&path, &other).unwrap());
            let before = io.write_calls();
            match mode {
                "autosave" => f.clock.advance(AUTOSAVE_DEBOUNCE),
                "flush" => f.session.flush().unwrap(),
                "lock" => f.session.lock(LockReason::Manual),
                "quit" => {
                    f.session.begin_quit();
                    f.session.flush().unwrap();
                    assert_eq!(f.session.keep_unsaved_for_quit().unwrap(), None);
                }
                "locked retry" => f.clock.advance(PENDING_RETRY),
                "restore" => f.session.restore_from_backup(&restore.unwrap()).unwrap(),
                _ => unreachable!(),
            }
            let copies = crate::displaced::list(
                &crate::displaced::targets(Some(f.path.clone()), None),
                &[],
                None,
            );
            assert_eq!(copies.count, 1, "{mode}");
            let copy = f.path.with_file_name(&copies.copies[0].name);
            assert_eq!(fs::read(&copy).unwrap(), retained_bytes, "{mode}");
            assert_eq!(f.state(), SaveState::Idle, "{mode}");
            assert!(!f.has_pending_bytes(), "{mode}");
            f.clock.advance(PENDING_RETRY * 2);
            assert_eq!(io.write_calls(), before + 1, "{mode}");
            let wanted = if mode == "restore" {
                v(&["Mine"])
            } else {
                v(&["Mine", "first"])
            };
            assert_eq!(f.disk(), wanted, "{mode}");
        }
    }

    #[test]
    fn primary_displacement_with_a_third_writer_reloads_and_merges_the_primary() {
        let (f, io) = failing_setup();
        f.add("Mine").unwrap();
        let mut third = disk_db(&f.path);
        let mut entry = Entry::new(Timestamp(T0 + 1));
        entry.set_field("Title", "At primary", false);
        third.root.entries.push(entry);
        let primary = third.save(&pw("pw")).unwrap();
        let displaced = vault_bytes(&["Retained"], "pw");
        let original = displaced.clone();
        let path = f.path.clone();
        io.before_next_aside_move(move |_| fs::write(&path, &displaced).unwrap());
        let path = f.path.clone();
        io.after_next_aside_move(move || fs::write(&path, &primary).unwrap());

        assert!(
            matches!(f.session.flush(), Err(SessionError::Io(message)) if message.contains("previous vault is kept"))
        );
        assert_eq!(f.disk(), v(&["At primary", "first"]));
        let copies = crate::displaced::list(
            &crate::displaced::targets(Some(f.path.clone()), None),
            &[],
            None,
        );
        assert_eq!(copies.count, 1);
        assert_eq!(
            fs::read(f.path.with_file_name(&copies.copies[0].name)).unwrap(),
            original
        );
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.disk(), v(&["At primary", "Mine", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn primary_move_aside_hides_the_absence_from_status_and_serializes_vault_operations() {
        let (f, io) = failing_setup();
        f.add("Mine").unwrap();
        let (entered, aside) = mpsc::channel();
        let (release, proceed) = mpsc::channel();
        io.after_next_aside_move(move || {
            entered.send(()).unwrap();
            proceed.recv_timeout(HELPER_TIMEOUT).unwrap();
        });
        let saving = f.session.clone();
        let first = std::thread::spawn(move || saving.flush());
        aside.recv_timeout(HELPER_TIMEOUT).unwrap();
        assert!(!f.path.exists(), "the real file was moved aside");
        let status = f.session.status().file_status;
        let watcher = f.session.clone();
        let second = f.session.clone();
        let creator = f.session.clone();
        let path = f.path.clone();
        let (done, completed) = mpsc::channel();
        let watcher_done = done.clone();
        let second_done = done.clone();
        let check = std::thread::spawn(move || {
            watcher_done
                .send(watcher.check_external_change().map(|_| ()))
                .unwrap();
        });
        let flush = std::thread::spawn(move || {
            second_done.send(second.flush()).unwrap();
        });
        let create = std::thread::spawn(move || {
            done.send(creator.create_vault_with(&path, pw("other"), fast_database("Other")))
                .unwrap();
        });
        let early = completed.recv_timeout(Duration::from_millis(100));
        release.send(()).unwrap();
        assert!(
            early.is_err(),
            "an operation completed while the path was absent"
        );
        first.join().unwrap().unwrap();
        for task in [check, flush, create] {
            task.join().unwrap();
        }
        let outcomes: Vec<_> = completed.try_iter().collect();
        assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 2);
        assert!(outcomes.contains(&Err(SessionError::AlreadyExists)));
        assert!(matches!(
            status,
            crate::vault_files::VaultFileStatus::Connected { .. }
        ));
        assert_eq!(f.disk(), v(&["Mine", "first"]));
    }

    /// Opening another vault holds the write slot during its read and KDF. An edit made then must
    /// show as unsaved and reach disk on the ordinary debounce when that open fails.
    #[test]
    fn an_edit_during_a_failed_open_is_saved_on_the_normal_debounce() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        let other = another_vault(&f);
        io.arm_on(GateOp::Read);
        let opening = f.session.clone();
        let open = std::thread::spawn(move || opening.open_vault(&other, pw("wrong")));
        io.wait_entered();
        f.add("meanwhile").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["first"]), "the write slot is taken");
        io.release();
        assert_eq!(open.join().unwrap(), Err(SessionError::WrongPassword));
        assert_eq!(f.state(), SaveState::Pending);
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["first", "meanwhile"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn a_failed_open_reports_unsaved_edits_before_the_original_debounce() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        let other = another_vault(&f);
        io.arm_on(GateOp::Read);
        let opening = f.session.clone();
        let open = std::thread::spawn(move || opening.open_vault(&other, pw("wrong")));
        io.wait_entered();
        f.add("meanwhile").unwrap();
        io.release();
        assert_eq!(open.join().unwrap(), Err(SessionError::WrongPassword));
        assert_eq!(f.state(), SaveState::Pending);
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["first", "meanwhile"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn unlock_waits_for_a_locked_retry_in_the_move_aside_window() {
        let (f, io) = failing_setup();
        f.add("Mine").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        io.heal();
        let (entered, aside) = mpsc::channel();
        let (release, proceed) = mpsc::channel();
        io.after_next_aside_move(move || {
            entered.send(()).unwrap();
            proceed.recv_timeout(HELPER_TIMEOUT).unwrap();
        });
        let retry = f.session.clone();
        let writing = std::thread::spawn(move || retry.flush());
        aside.recv_timeout(HELPER_TIMEOUT).unwrap();
        assert!(!f.path.exists());
        let unlocking = f.session.clone();
        let (done, completed) = mpsc::channel();
        let unlocking = std::thread::spawn(move || done.send(unlocking.unlock(pw("pw"))).unwrap());
        let early = completed.recv_timeout(Duration::from_millis(100));
        release.send(()).unwrap();
        assert!(early.is_err());
        writing.join().unwrap().unwrap();
        unlocking.join().unwrap();
        completed.try_recv().unwrap().unwrap();
        assert_eq!(f.titles(), v(&["Mine", "first"]));
    }

    #[test]
    fn background_merge_result_is_kept_and_saved() {
        let f = setup();
        let log = record(&f.session);
        external_add(&f.path, "B", T0 + 100);
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        // The old bug: the merged result was dropped until the next unlock.
        assert_eq!(f.titles(), v(&["A", "B", "first"]));
        assert_eq!(f.disk(), v(&["A", "B", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
        let vault_changes = log
            .lock()
            .unwrap()
            .iter()
            .filter(|e| **e == SessionEvent::VaultChanged)
            .count();
        assert_eq!(vault_changes, 2, "the local edit and the merge");
    }

    #[test]
    fn external_edit_of_same_entry_newer_wins_loser_in_history() {
        let f = setup();
        let id = f.session.with_db(|db| db.root.entries[0].uuid).unwrap();
        f.session
            .mutate(|db, now| {
                db.update_entry(id, now, |e| e.set_field("Title", "local", false))?;
                Ok(())
            })
            .unwrap();
        {
            let (mut file, mut db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
            db.update_entry(id, Timestamp(T0 + 100), |e| {
                e.set_field("Title", "remote", false)
            })
            .unwrap();
            file.save(&db, &pw("pw")).unwrap();
        }
        f.session.flush().unwrap();
        for db in [
            f.session.with_db(Clone::clone).unwrap(),
            VaultFile::open(&f.path, &pw("pw")).unwrap().1,
        ] {
            let e = db.find_entry(id).unwrap();
            assert_eq!(e.field("Title"), Some("remote"));
            let history: Vec<_> = e.history.iter().filter_map(|h| h.field("Title")).collect();
            assert!(history.contains(&"local"), "{history:?}");
            assert!(history.contains(&"first"), "{history:?}");
        }
    }

    #[test]
    fn check_external_change_reports_none_when_unchanged() {
        let f = setup();
        assert_eq!(f.session.check_external_change(), Ok(ExternalChange::None));
    }

    #[test]
    fn external_kdf_above_remote_limit_is_neither_adopted_nor_overwritten() {
        let f = setup();
        let before = mypass_kdbx::test_util::vault_header_only(&KdfParams::Argon2 {
            variant: mypass_kdbx::Argon2Variant::Id,
            salt: vec![0; 32],
            memory_bytes: 1024 * 1024,
            iterations: 4097,
            parallelism: 16,
            version: 0x13,
        });
        std::fs::write(&f.path, &before).unwrap();
        assert!(matches!(
            f.session.check_external_change(),
            Err(SessionError::SyncKdfLimitExceeded)
        ));
        assert_eq!(f.titles(), v(&["first"]));
        f.add("local only").unwrap();
        assert!(matches!(
            f.session.flush(),
            Err(SessionError::SyncKdfLimitExceeded)
        ));
        assert_eq!(
            f.session.status().save.error_code,
            Some(crate::app_core::ErrorCode::SyncKdfLimitExceeded)
        );
        assert_eq!(f.titles(), v(&["first", "local only"]));
        assert_eq!(std::fs::read(&f.path).unwrap(), before);

        f.session.lock(LockReason::Manual);
        assert!(f.has_pending_bytes());
        assert_eq!(std::fs::read(&f.path).unwrap(), before);
    }

    #[test]
    fn check_external_change_merges_without_local_edits() {
        let f = setup();
        let log = record(&f.session);
        external_add(&f.path, "B", T0 + 100);
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Merged)
        );
        assert!(log.lock().unwrap().contains(&SessionEvent::VaultChanged));
        assert_eq!(f.titles(), v(&["B", "first"]));
        assert_eq!(
            f.state(),
            SaveState::Idle,
            "the disk already holds the merge"
        );
        assert_eq!(f.clock.pending(), 0);
        assert_eq!(f.session.check_external_change(), Ok(ExternalChange::None));
    }

    #[test]
    fn check_external_change_with_local_edits_schedules_save() {
        let f = setup();
        f.add("A").unwrap();
        external_add(&f.path, "B", T0 + 100);
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Merged)
        );
        assert_eq!(f.state(), SaveState::Pending);
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["A", "B", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn check_external_change_touch_only_is_reloaded() {
        let f = setup();
        let log = record(&f.session);
        let file = fs::File::options().write(true).open(&f.path).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(3600))
            .unwrap();
        drop(file);
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Reloaded)
        );
        assert!(!log.lock().unwrap().contains(&SessionEvent::VaultChanged));
        assert_eq!(f.state(), SaveState::Idle);
        assert_eq!(f.session.check_external_change(), Ok(ExternalChange::None));
    }

    #[test]
    fn check_external_change_wrong_password_reports() {
        let f = setup();
        f.add("A").unwrap();
        let (_, db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
        fs::write(&f.path, db.save(&pw("other")).unwrap()).unwrap();
        assert_eq!(
            f.session.check_external_change(),
            Err(SessionError::WrongPassword)
        );
        assert!(f.session.is_unlocked());
        assert_eq!(f.titles(), v(&["A", "first"]));
        assert_eq!(
            f.session.check_external_change(),
            Err(SessionError::WrongPassword),
            "the stamp was not refreshed"
        );
    }

    #[test]
    fn check_external_change_while_locked_is_locked() {
        let f = setup();
        f.session.lock(LockReason::Manual);
        assert_eq!(f.session.check_external_change(), Err(SessionError::Locked));
    }

    #[test]
    fn failed_flush_on_lock_keeps_pending_bytes_and_retries() {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        assert_eq!(f.session.status().state, SessionState::Locked);
        assert!(f.has_pending_bytes());
        assert_eq!(f.disk(), v(&["first"]));
        io.heal();
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert!(!f.has_pending_bytes());
        assert_eq!(f.state(), SaveState::Idle);
        f.session.unlock(pw("pw")).unwrap();
        assert_eq!(f.titles(), v(&["A", "first"]));
    }

    #[test]
    fn a_failed_recovery_encode_does_not_discard_live_edits() {
        let f = setup();
        f.add("unsaved").unwrap();
        let original = f.session.with_db(|db| db.root.created).unwrap();
        f.session
            .touch(|db, _| db.root.created = Timestamp(i64::MAX))
            .unwrap();

        f.session.lock(LockReason::Manual);
        assert_eq!(f.session.status().state, SessionState::Unlocked);
        assert_eq!(f.state(), SaveState::Failed);
        assert_eq!(f.titles(), v(&["first", "unsaved"]));
        assert_eq!(f.disk(), v(&["first"]));

        f.session.touch(|db, _| db.root.created = original).unwrap();
        f.session.lock(LockReason::Manual);
        assert_eq!(f.session.status().state, SessionState::Locked);
        assert_eq!(f.disk(), v(&["first", "unsaved"]));
    }

    #[test]
    fn failed_save_on_lock_is_saved_by_the_next_unlock() {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        assert_eq!(f.state(), SaveState::Failed);
        io.heal();
        f.session.unlock(pw("pw")).unwrap();
        assert_eq!(f.titles(), v(&["A", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert!(!f.has_pending_bytes());
    }

    #[test]
    fn pending_bytes_merged_on_unlock_when_file_changed() {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        external_add(&f.path, "B", T0 + 100);
        io.heal();
        // The retry timer never writes over the changed file.
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.disk(), v(&["B", "first"]));
        assert!(f.has_pending_bytes());
        assert_eq!(f.session.flush(), Err(SessionError::ChangedOnDisk));
        f.session.unlock(pw("pw")).unwrap();
        assert_eq!(f.titles(), v(&["A", "B", "first"]));
        assert_eq!(f.disk(), v(&["A", "B", "first"]));
        assert!(!f.has_pending_bytes());
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn pending_bytes_survive_a_password_change_and_are_kept_as_a_copy_on_switch() {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        io.heal();
        // Another device changes the master password and adds B.
        let (_, mut db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
        let mut e = Entry::new(Timestamp(T0 + 100));
        e.set_field("Title", "B", false);
        let root = db.root_id();
        db.add_entry(root, e, Timestamp(T0 + 100)).unwrap();
        fs::write(&f.path, db.save(&pw("new")).unwrap()).unwrap();
        assert_eq!(f.session.unlock(pw("pw")), Err(SessionError::WrongPassword));
        assert_eq!(
            f.session.unlock(pw("new")),
            Err(SessionError::WrongPassword)
        );
        assert!(f.has_pending_bytes(), "a failed unlock keeps the edits");
        assert!(f.session.flush().is_err(), "the quit flow sees them");
        // Re-opening the vault with the new password keeps the edits as an `unsaved-*` copy.
        f.session.open_vault(&f.path, pw("new")).unwrap();
        assert_eq!(f.titles(), v(&["B", "first"]));
        assert!(!f.has_pending_bytes());
        let folder = f
            .session
            .0
            .backups
            .folder(&f.session.vault_id().unwrap())
            .unwrap();
        let copies: Vec<_> = fs::read_dir(&folder)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(UNSAVED_COPY_PREFIX)
            })
            .collect();
        assert_eq!(copies.len(), 1, "{copies:?}");
        assert_eq!(disk_titles(&copies[0], "pw"), v(&["A", "first"]));
    }

    #[test]
    fn opening_another_vault_with_kept_edits_writes_a_copy_first() {
        let (f, io) = failing_setup();
        let vault_id = f.session.vault_id().unwrap();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        io.heal();
        external_add(&f.path, "B", T0 + 100);
        let other = f.dir.path().join("other.kdbx");
        f.session
            .create_vault_with(&other, pw("x"), fast_database("Other"))
            .unwrap();
        assert_eq!(f.session.status().vault_name.as_deref(), Some("Other"));
        let folder = f.session.0.backups.folder(&vault_id).unwrap();
        let copy = fs::read_dir(&folder)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(UNSAVED_COPY_PREFIX)
            })
            .unwrap();
        assert_eq!(disk_titles(&copy, "pw"), v(&["A", "first"]));
        assert_eq!(disk_titles(&f.path, "pw"), v(&["B", "first"]));
    }

    #[test]
    fn opening_another_vault_saves_live_edits_first() {
        let f = setup();
        f.add("A").unwrap();
        let other = f.dir.path().join("other.kdbx");
        f.session
            .create_vault_with(&other, pw("x"), fast_database("Other"))
            .unwrap();
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    #[test]
    fn a_completed_save_reports_the_settled_transition_the_vault_pane_refreshes_on() {
        // Without a secondary folder no sync status changes after a save, so the Vault pane's
        // list of retained copies refreshes on this transition (busy, then idle) alone.
        let (f, _io) = failing_setup();
        let log = record(&f.session);
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        let states: Vec<SaveState> = log
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                SessionEvent::SaveChanged(s) => Some(s.state),
                _ => None,
            })
            .collect();
        assert!(
            states.windows(2).any(|w| {
                matches!(w[0], SaveState::Pending | SaveState::Saving) && w[1] == SaveState::Idle
            }),
            "{states:?}"
        );
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    const MB: usize = 1_000_000;

    /// An entry `title` with one attachment of `MB` bytes of its own.
    fn big_entry(title: &str, at: i64) -> Entry {
        let mut e = Entry::new(Timestamp(at));
        e.set_field("Title", title, false);
        e.attachments.push(mypass_kdbx::Attachment {
            name: "file".into(),
            data: vec![title.len() as u8; MB],
            protected: false,
        });
        e
    }

    fn add_big(f: &Fx, title: &str) -> Result<uuid::Uuid, SessionError> {
        f.session.mutate(|db, now| {
            let e = big_entry(title, now.0);
            let id = e.uuid;
            let root = db.root_id();
            db.add_entry(root, e, now)?;
            Ok(id)
        })
    }

    /// The vault holds `first`; this session adds `mine`, another device `theirs`. Each side
    /// fits the limit, their merge does not.
    fn oversized_merge() -> (Fx, uuid::Uuid) {
        let f = setup();
        f.session.set_size_limit(3 * MB as u64 / 2);
        let mine = add_big(&f, "mine").unwrap();
        let (mut file, mut db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
        let root = db.root_id();
        db.add_entry(root, big_entry("theirs", T0 + 1), Timestamp(T0 + 1))
            .unwrap();
        assert_eq!(file.save(&db, &pw("pw")).unwrap(), SaveOutcome::Saved);
        (f, mine)
    }

    fn assert_too_large(f: &Fx, disk: &[u8]) {
        let save = f.session.status().save;
        assert_eq!(save.state, SaveState::Failed);
        assert_eq!(
            save.error_code,
            Some(crate::app_core::ErrorCode::VaultTooLarge)
        );
        assert_eq!(f.session.with_db(titles).unwrap(), ["first", "mine"]);
        assert_eq!(fs::read(&f.path).unwrap(), disk, "their version is intact");
    }

    #[test]
    fn an_edit_that_would_not_reopen_is_refused_and_changes_nothing() {
        let f = setup();
        f.session.set_size_limit(3 * MB as u64 / 2);
        let id = add_big(&f, "mine").unwrap();
        f.session.flush().unwrap();
        let disk = fs::read(&f.path).unwrap();
        // A second entry, and a history snapshot of the first: both repeat the bytes.
        assert_eq!(add_big(&f, "more"), Err(SessionError::VaultTooLarge));
        let edited = f.session.mutate(|db, now| {
            Ok(db.update_entry(id, now, |e| e.set_field("Title", "renamed", false))?)
        });
        assert_eq!(edited, Err(SessionError::VaultTooLarge));
        assert_eq!(f.session.with_db(titles).unwrap(), ["first", "mine"]);
        assert_eq!(f.session.status().save.state, SaveState::Idle);
        f.session.flush().unwrap();
        assert_eq!(fs::read(&f.path).unwrap(), disk);
        // Small edits and deletions still work.
        f.add("small").unwrap();
        f.session.flush().unwrap();
        assert_eq!(disk_titles(&f.path, "pw"), ["first", "mine", "small"]);
    }

    #[test]
    fn an_open_vault_over_the_write_limit_can_edit_back_under_it() {
        let f = setup();
        let old = add_big(&f, "old").unwrap();
        let second = add_big(&f, "second").unwrap();
        add_big(&f, "keep").unwrap();
        f.session.flush().unwrap();
        f.session.set_size_limit(3 * MB as u64 / 2);

        assert_eq!(add_big(&f, "too much"), Err(SessionError::VaultTooLarge));
        assert_eq!(f.titles(), v(&["first", "keep", "old", "second"]));
        for id in [old, second] {
            f.session
                .mutate(|db, _| {
                    db.root.entries.retain(|entry| entry.uuid != id);
                    Ok(())
                })
                .unwrap();
        }
        f.session.flush().unwrap();
        assert_eq!(f.disk(), v(&["first", "keep"]));
    }

    #[test]
    fn an_oversized_merge_on_save_never_overwrites_the_other_version() {
        let (f, mine) = oversized_merge();
        let disk = fs::read(&f.path).unwrap();
        assert_eq!(f.session.flush(), Err(SessionError::VaultTooLarge));
        assert_too_large(&f, &disk);
        // The retry timer, the external check and another flush meet the same refusal.
        f.clock.advance(PENDING_RETRY);
        assert_too_large(&f, &disk);
        assert_eq!(
            f.session.check_external_change(),
            Err(SessionError::VaultTooLarge)
        );
        assert_too_large(&f, &disk);
        assert_eq!(f.session.flush(), Err(SessionError::VaultTooLarge));
        assert_too_large(&f, &disk);
        // Deleting enough lets the next retry merge and save both sides.
        f.session
            .mutate(|db, now| {
                db.delete_entry(mine, now)?;
                db.delete_entry(mine, now)?;
                Ok(())
            })
            .unwrap();
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.session.status().save.state, SaveState::Idle);
        assert_eq!(disk_titles(&f.path, "pw"), ["first", "theirs"]);
    }

    #[test]
    fn an_oversized_merge_survives_lock_and_unlock() {
        let (f, _) = oversized_merge();
        let disk = fs::read(&f.path).unwrap();
        f.session.lock(LockReason::Manual);
        f.clock.advance(PENDING_RETRY);
        assert_eq!(fs::read(&f.path).unwrap(), disk);
        // Both versions are safe, and the user still gets into the vault.
        f.session.unlock(pw("pw")).unwrap();
        assert_too_large(&f, &disk);
        f.session.lock(LockReason::Manual);
        f.session.unlock(pw("pw")).unwrap();
        assert_too_large(&f, &disk);
        f.session.set_size_limit(u64::MAX);
        f.session.flush().unwrap();
        assert_eq!(disk_titles(&f.path, "pw"), ["first", "mine", "theirs"]);
    }

    /// This session moves a group to the deepest allowed level while another device adds an entry
    /// whose history has custom data to it. Each side can be read back, their merge nests one
    /// element too deep (the merge itself caps only the groups).
    #[test]
    fn a_merge_too_deep_to_be_saved_is_refused_and_keeps_both_versions() {
        fn chain(db: &mut Database, mut parent: uuid::Uuid, levels: usize) -> uuid::Uuid {
            for _ in 0..levels {
                let group = mypass_kdbx::Group::new("g", Timestamp(T0));
                let id = group.uuid;
                db.add_group(parent, group, Timestamp(T0)).unwrap();
                parent = id;
            }
            parent
        }
        let f = setup();
        let (bottom, moved) = f
            .session
            .mutate(|db, _| {
                let root = db.root_id();
                Ok((chain(db, root, 91), chain(db, root, 1)))
            })
            .unwrap();
        f.session.flush().unwrap();
        let (mut file, mut db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
        let mut entry = Entry::new(Timestamp(T0));
        let mut old = entry.clone();
        old.custom_data.push(mypass_kdbx::CustomDataItem {
            key: "k".into(),
            value: "v".into(),
            last_modified: None,
        });
        entry.history.push(old);
        db.add_entry(moved, entry, Timestamp(T0)).unwrap();
        assert_eq!(file.save(&db, &pw("pw")).unwrap(), SaveOutcome::Saved);
        let disk = fs::read(&f.path).unwrap();
        f.session
            .mutate(|db, now| Ok(db.move_group(moved, bottom, now)?))
            .unwrap();

        assert!(f.session.flush().is_err());
        assert_eq!(fs::read(&f.path).unwrap(), disk);
        let encodes = || f.session.with_db(|db| db.save(&pw("pw")).is_ok()).unwrap();
        assert!(encodes(), "the live vault still saves and locks");
        f.session.lock(LockReason::Manual);
        assert!(!f.session.is_unlocked());
        f.session.unlock(pw("pw")).unwrap();
        assert!(encodes(), "the kept edits are live again");
        assert_eq!(fs::read(&f.path).unwrap(), disk);
        // Moving the group back up lets both sides merge.
        f.session
            .mutate(|db, now| {
                let root = db.root_id();
                Ok(db.move_group(moved, root, now)?)
            })
            .unwrap();
        f.session.flush().unwrap();
        assert_ne!(fs::read(&f.path).unwrap(), disk);
    }

    #[test]
    fn a_merge_must_fit_even_if_the_live_vault_is_already_too_deep() {
        let f = setup();
        f.add("mine").unwrap();
        // Model a live vault whose preserved XML makes it too deep to write back.
        f.session
            .touch(|db, _| {
                db.meta.extra.push(mypass_kdbx::RawXml(format!(
                    "{}<Leaf/>{}",
                    "<Extra>".repeat(98),
                    "</Extra>".repeat(98)
                )));
            })
            .unwrap();
        external_add(&f.path, "theirs", T0);
        let disk = fs::read(&f.path).unwrap();

        assert_eq!(
            f.session.check_external_change(),
            Err(SessionError::InvalidInput("XML depth".into()))
        );
        assert_eq!(f.state(), SaveState::Failed);
        assert_eq!(f.titles(), v(&["first", "mine"]));
        assert_eq!(fs::read(&f.path).unwrap(), disk);
    }

    #[test]
    fn quitting_with_an_oversized_merge_keeps_the_edits_as_a_copy() {
        let (f, _) = oversized_merge();
        let disk = fs::read(&f.path).unwrap();
        f.session.begin_quit();
        assert_eq!(f.session.flush(), Err(SessionError::VaultTooLarge));
        let copy = f.session.keep_unsaved_for_quit().unwrap().unwrap();
        assert_eq!(disk_titles(&copy, "pw"), ["first", "mine"]);
        assert_eq!(fs::read(&f.path).unwrap(), disk);
    }

    #[test]
    fn save_failed_state_reports_message_and_retries() {
        let (f, io) = failing_setup();
        let log = record(&f.session);
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        let s = f.session.status().save;
        assert_eq!(s.state, SaveState::Failed);
        assert!(s.message.is_some());
        assert!(log.lock().unwrap().iter().any(|e| matches!(
            e,
            SessionEvent::SaveChanged(SaveStatus {
                state: SaveState::Failed,
                ..
            })
        )));
        io.heal();
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.session.status().save, SaveStatus::idle());
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    #[test]
    fn flush_returns_ok_only_when_saved_gen_reaches_dirty_gen() {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        assert!(matches!(f.session.flush(), Err(SessionError::Io(_))));
        assert_eq!(f.state(), SaveState::Failed);
        let (saved, dirty) = f.gens();
        assert_ne!(saved, dirty);
        io.heal();
        f.session.flush().unwrap();
        let (saved, dirty) = f.gens();
        assert_eq!(saved, dirty);
        assert_eq!(f.state(), SaveState::Idle);
        assert_eq!(f.session.flush(), Ok(()), "nothing dirty is Ok");
    }

    #[test]
    fn pending_flush_covers_edits_when_recovery_unlocked_the_session() {
        let f = setup();
        f.add("recovered edit").unwrap();
        // State at a pending flush's second slot acquisition if recovery installed an
        // unlocked, dirty database after flush initially observed the locked session.
        f.session.retry_pending(Caller::Flush).unwrap();
        assert_eq!(f.disk(), v(&["first", "recovered edit"]));
        assert_eq!(f.gens().0, f.gens().1);
    }

    #[test]
    fn flush_waits_for_in_flight_write_then_covers_edits_made_meanwhile() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), true);
        io.arm();
        f.add("A").unwrap();
        io.wait_entered();
        // The write runs outside the session lock: status and edits stay available.
        assert_eq!(f.state(), SaveState::Saving);
        f.add("B").unwrap();
        let releaser = {
            let io = io.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                io.release();
            })
        };
        f.session.flush().unwrap();
        releaser.join().unwrap();
        assert_eq!(f.disk(), v(&["A", "B", "first"]));
        let (saved, dirty) = f.gens();
        assert_eq!(saved, dirty);
    }

    #[test]
    fn lock_waits_for_in_flight_write() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), true);
        io.arm();
        f.add("A").unwrap();
        io.wait_entered();
        let releaser = {
            let io = io.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                io.release();
            })
        };
        f.session.lock(LockReason::Manual);
        releaser.join().unwrap();
        assert_eq!(f.session.status().state, SessionState::Locked);
        assert!(!f.has_pending_bytes());
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    #[test]
    fn flush_blocking_times_out_when_write_hangs() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        io.arm();
        f.add("A").unwrap();
        let r = f.session.flush_blocking(Duration::from_millis(200));
        assert_eq!(r, Err(SessionError::Io("flush timed out".into())));
        assert_ne!(f.state(), SaveState::Idle);
        let (saved, dirty) = f.gens();
        assert_ne!(saved, dirty);
        io.release();
        f.session.flush().unwrap();
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    #[test]
    fn flush_blocking_waits_for_in_flight_save() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), true);
        io.arm();
        f.add("A").unwrap();
        io.wait_entered();
        let releaser = {
            let io = io.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                io.release();
            })
        };
        f.session.flush_blocking(Duration::from_secs(5)).unwrap();
        releaser.join().unwrap();
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    #[test]
    fn conflict_hook_reports_merge_on_save_and_on_check() {
        let f = setup();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        f.session
            .set_conflict_hook(Arc::new(move |e| s.lock().unwrap().push(e)));
        f.add("A").unwrap();
        external_add(&f.path, "B", T0 + 100);
        f.session.flush().unwrap();
        external_add(&f.path, "C", T0 + 200);
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Merged)
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![ConflictEvent::MergedOnSave, ConflictEvent::MergedOnCheck]
        );
    }

    #[test]
    fn first_write_of_session_always_snapshots_even_when_interval_daily() {
        let f = setup();
        f.settings
            .update(SettingsPatch {
                backup_interval: Some(BackupInterval::Daily),
                ..SettingsPatch::default()
            })
            .unwrap();
        f.add("A").unwrap();
        f.session.flush().unwrap();
        assert_eq!(f.backups(), 1);
        f.add("B").unwrap();
        f.session.flush().unwrap();
        assert_eq!(f.backups(), 1, "daily: not due again");
        f.session.lock(LockReason::Manual);
        f.session.unlock(pw("pw")).unwrap();
        f.add("C").unwrap();
        f.session.flush().unwrap();
        assert_eq!(f.backups(), 2, "first write after unlock");
    }

    #[test]
    fn no_snapshot_for_brand_new_file() {
        let f = setup();
        let path = f.dir.path().join("new.kdbx");
        f.session
            .create_vault_with(&path, pw("pw"), fast_database("New"))
            .unwrap();
        f.add("A").unwrap();
        f.session.flush().unwrap();
        assert_eq!(f.backups(), 0, "the fresh file holds nothing of the user's");
        f.add("B").unwrap();
        f.session.flush().unwrap();
        assert_eq!(f.backups(), 1);
    }

    #[test]
    fn same_content_ignores_child_order() {
        let mut a = fast_database("x");
        let root = a.root_id();
        for t in ["one", "two", "three"] {
            let mut e = Entry::new(Timestamp(T0));
            e.set_field("Title", t, false);
            a.add_entry(root, e, Timestamp(T0)).unwrap();
        }
        let mut b = a.clone();
        b.root.entries.reverse();
        let merged = merge(&a, &b);
        assert!(same_content(&merged, &a));
        assert!(same_content(&merged, &b));
        let mut c = a.clone();
        c.root.entries.pop();
        assert!(!same_content(&merged, &c));
    }

    #[test]
    fn scheduled_save_after_the_session_is_dropped_does_nothing() {
        let f = setup();
        f.add("A").unwrap();
        let clock = f.clock.clone();
        let path = f.path.clone();
        let before = fs::read(&path).unwrap();
        drop(f.session);
        clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    // --- Remote metadata and save settings -------------------------------------------------

    /// Another device edits the file through its own handle.
    fn external_edit(path: &Path, edit: impl FnOnce(&mut Database)) {
        let (mut file, mut db) = VaultFile::open(path, &pw("pw")).unwrap();
        edit(&mut db);
        assert_eq!(file.save(&db, &pw("pw")).unwrap(), SaveOutcome::Saved);
    }

    fn kdf_iterations(db: &Database) -> u64 {
        match &db.settings.kdf {
            KdfParams::Argon2 { iterations, .. } => *iterations,
            KdfParams::AesKdf { rounds, .. } => *rounds,
        }
    }

    fn set_kdf_iterations(db: &mut Database, n: u64) {
        if let KdfParams::Argon2 { iterations, .. } = &mut db.settings.kdf {
            *iterations = n;
        }
    }

    fn disk_db(path: &Path) -> Database {
        VaultFile::open(path, &pw("pw")).unwrap().1
    }

    /// A second session (its own scheduler, IO counter and backups) over the same file.
    fn second_session(f: &Fx) -> (VaultSession, Arc<ManualScheduler>, Arc<FailingFileIo>) {
        let io = Arc::new(FailingFileIo::new(Arc::new(PlainFileIo)));
        let clock = ManualScheduler::new(start());
        let session = VaultSession::new(SessionDeps {
            settings: SettingsStore::in_memory(),
            scheduler: clock.clone(),
            backups_root: f.dir.path().join("backups-2"),
            file_io: io.clone(),
        });
        session.open_vault(&f.path, pw("pw")).unwrap();
        (session, clock, io)
    }

    #[test]
    fn clean_session_adopts_remote_metadata_without_writing() {
        let (f, io) = failing_setup();
        external_edit(&f.path, |db| db.meta.database_name = "Renamed".into());
        let before = fs::read(&f.path).unwrap();
        let writes = io.write_calls();
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Merged)
        );
        assert_eq!(
            f.session
                .with_db(|db| db.meta.database_name.clone())
                .unwrap(),
            "Renamed"
        );
        assert_eq!(f.session.status().vault_name.as_deref(), Some("Renamed"));
        assert_eq!(f.state(), SaveState::Idle);
        assert_eq!(f.clock.pending(), 0, "nothing to write");
        f.clock.advance(PENDING_RETRY);
        assert_eq!(io.write_calls(), writes);
        assert_eq!(fs::read(&f.path).unwrap(), before, "disk bytes untouched");
        assert_eq!(f.session.check_external_change(), Ok(ExternalChange::None));
    }

    #[test]
    fn remote_kdf_change_is_kept_by_the_next_local_save() {
        let f = setup();
        f.add("A").unwrap();
        external_edit(&f.path, |db| set_kdf_iterations(db, 2));
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        let disk = disk_db(&f.path);
        assert_eq!(titles(&disk), v(&["A", "first"]));
        assert_eq!(kdf_iterations(&disk), 2, "the other device's KDF is kept");
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn clean_session_adopts_remote_kdf_on_check() {
        let f = setup();
        external_edit(&f.path, |db| set_kdf_iterations(db, 2));
        assert_eq!(
            f.session.check_external_change(),
            Ok(ExternalChange::Reloaded)
        );
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        let disk = disk_db(&f.path);
        assert_eq!(titles(&disk), v(&["A", "first"]));
        assert_eq!(kdf_iterations(&disk), 2);
    }

    #[test]
    fn dirty_session_and_remote_rename_converge_without_ping_pong() {
        let (a, a_io) = failing_setup();
        let (b, b_clock, b_io) = second_session(&a);
        b.mutate(|db, _| {
            db.meta.database_name = "Renamed".into();
            Ok(())
        })
        .unwrap();
        b.flush().unwrap();
        a.add("A").unwrap();
        a.clock.advance(AUTOSAVE_DEBOUNCE);
        let disk = disk_db(&a.path);
        assert_eq!(disk.meta.database_name, "Renamed", "the rename survives");
        assert_eq!(titles(&disk), v(&["A", "first"]));
        assert_eq!(a.state(), SaveState::Idle);
        assert_eq!(b.check_external_change(), Ok(ExternalChange::Merged));
        assert_eq!(b.status().save.state, SaveState::Idle);
        let bytes = fs::read(&a.path).unwrap();
        let writes = (a_io.write_calls(), b_io.write_calls());
        for _ in 0..3 {
            assert_eq!(a.session.check_external_change(), Ok(ExternalChange::None));
            assert_eq!(b.check_external_change(), Ok(ExternalChange::None));
            a.clock.advance(PENDING_RETRY);
            b_clock.advance(PENDING_RETRY);
        }
        assert_eq!((a_io.write_calls(), b_io.write_calls()), writes);
        assert_eq!(fs::read(&a.path).unwrap(), bytes, "nobody writes any more");
        for s in [&a.session, &b] {
            assert_eq!(s.status().vault_name.as_deref(), Some("Renamed"));
            assert_eq!(
                titles(&s.with_db(Clone::clone).unwrap()),
                v(&["A", "first"])
            );
        }
    }

    #[test]
    fn local_rename_wins_over_an_untouched_remote_meta() {
        let f = setup();
        f.session
            .mutate(|db, _| {
                db.meta.database_name = "Local".into();
                Ok(())
            })
            .unwrap();
        external_add(&f.path, "B", T0 + 100);
        f.session.flush().unwrap();
        let disk = disk_db(&f.path);
        assert_eq!(disk.meta.database_name, "Local");
        assert_eq!(titles(&disk), v(&["B", "first"]));
    }

    // --- Autosave kept scheduled ----------------------------------------------------------

    #[test]
    fn autosave_that_meets_an_in_flight_check_is_rescheduled() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        io.arm_on(GateOp::Metadata);
        let checker = {
            let session = f.session.clone();
            std::thread::spawn(move || session.check_external_change())
        };
        io.wait_entered();
        f.add("A").unwrap();
        // The autosave job fires while the check holds the file and returns at once.
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["first"]));
        io.release();
        assert_eq!(checker.join().unwrap(), Ok(ExternalChange::None));
        assert_eq!(f.clock.pending(), 1, "a save job is armed after the check");
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert_eq!(f.state(), SaveState::Idle);
    }

    #[test]
    fn autosave_that_meets_a_failed_check_is_rescheduled() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        // The check reloads a file that no longer opens with the password: `Err`.
        let (_, db) = VaultFile::open(&f.path, &pw("pw")).unwrap();
        let other = f.dir.path().join("other.kdbx");
        fs::write(&other, db.save(&pw("other")).unwrap()).unwrap();
        io.arm_on(GateOp::Metadata);
        let checker = {
            let session = f.session.clone();
            std::thread::spawn(move || session.check_external_change())
        };
        io.wait_entered();
        fs::rename(&other, &f.path).unwrap();
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        io.release();
        assert_eq!(checker.join().unwrap(), Err(SessionError::WrongPassword));
        assert_eq!(
            f.clock.pending(),
            1,
            "a save job is armed after the failed check"
        );
    }

    // --- Panics -----------------------------------------------------------------------------

    #[test]
    fn panicking_write_clears_in_flight_and_lock_does_not_hang() {
        let io = Arc::new(PanicIo::default());
        let f = setup_with(io.clone(), false);
        f.add("A").unwrap();
        io.armed.store(true, AtomicOrdering::SeqCst);
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.session.flush()));
        assert!(r.is_err(), "the injected panic propagates");
        {
            let inner = lock(&f.session.0.inner);
            assert!(!inner.in_flight);
            assert!(inner.file.is_some(), "the VaultFile is put back");
        }
        let session = f.session.clone();
        within_timeout("lock after a panicking write", move || {
            session.lock(LockReason::Manual)
        });
        assert!(!f.has_pending_bytes());
        assert_eq!(f.disk(), v(&["A", "first"]));
    }

    // --- The `unsaved-*` copy ---------------------------------------------------------------

    fn lock_with_kept_edits_and_external_change() -> (Fx, Arc<FailingFileIo>) {
        let (f, io) = failing_setup();
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        io.heal();
        external_add(&f.path, "B", T0 + 100);
        (f, io)
    }

    fn another_vault(f: &Fx) -> PathBuf {
        let other = f.dir.path().join("other.kdbx");
        fs::write(&other, fast_database("Other").save(&pw("x")).unwrap()).unwrap();
        other
    }

    #[test]
    fn unsaved_copy_never_overwrites_an_existing_file() {
        let (f, _io) = lock_with_kept_edits_and_external_change();
        let vault_id = f.session.vault_id().unwrap();
        let folder = f.session.0.backups.ensure_folder(&vault_id).unwrap();
        let secs = f.session.now().0;
        let taken = folder.join(format!("{UNSAVED_COPY_PREFIX}{secs}.kdbx"));
        fs::write(&taken, b"somebody else's file").unwrap();
        let other = another_vault(&f);
        f.session.open_vault(&other, pw("x")).unwrap();
        assert_eq!(fs::read(&taken).unwrap(), b"somebody else's file");
        let copy = folder.join(format!("{UNSAVED_COPY_PREFIX}{secs}-1.kdbx"));
        assert_eq!(disk_titles(&copy, "pw"), v(&["A", "first"]));
        let leftovers: Vec<_> = fs::read_dir(&folder)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(
            leftovers.is_empty(),
            "no temporary file left: {leftovers:?}"
        );
    }

    #[test]
    fn unsaved_copy_does_not_replace_another_operations_temporary_file() {
        let (f, _) = lock_with_kept_edits_and_external_change();
        let vault_id = f.session.vault_id().unwrap();
        let folder = f.session.0.backups.ensure_folder(&vault_id).unwrap();
        let secs = f.session.now().0;
        let other_temp = folder.join(format!(".{UNSAVED_COPY_PREFIX}{secs}.tmp"));
        fs::write(&other_temp, b"other recovery in progress").unwrap();

        let written = f.session.keep_unsaved_copy().unwrap();
        assert_eq!(disk_titles(&written, "pw"), v(&["A", "first"]));
        assert_eq!(fs::read(other_temp).unwrap(), b"other recovery in progress");
    }

    #[test]
    fn unsaved_copy_goes_through_the_file_io_seam() {
        let (f, io) = lock_with_kept_edits_and_external_change();
        let other = another_vault(&f);
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        assert!(f.session.open_vault(&other, pw("x")).is_err());
        assert!(
            f.has_pending_bytes(),
            "the switch is refused and the edits kept"
        );
        let folder = f
            .session
            .0
            .backups
            .folder(&f.session.vault_id().unwrap())
            .unwrap();
        let copies = fs::read_dir(&folder)
            .map(|d| {
                d.filter(|e| {
                    e.as_ref()
                        .unwrap()
                        .file_name()
                        .to_string_lossy()
                        .starts_with(UNSAVED_COPY_PREFIX)
                })
                .count()
            })
            .unwrap_or(0);
        assert_eq!(copies, 0);
    }

    // --- Retries and backups ----------------------------------------------------------------

    fn every_save(f: &Fx) {
        f.settings
            .update(SettingsPatch {
                backup_interval: Some(BackupInterval::EverySave),
                ..SettingsPatch::default()
            })
            .unwrap();
    }

    #[test]
    fn failed_autosave_retries_take_one_backup() {
        let (f, io) = failing_setup();
        every_save(&f);
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        for _ in 0..5 {
            f.clock.advance(PENDING_RETRY);
        }
        assert_eq!(f.state(), SaveState::Failed);
        assert_eq!(f.backups(), 1, "one copy of the unchanged disk");
        io.heal();
        f.clock.advance(PENDING_RETRY);
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert_eq!(f.backups(), 1);
        f.add("B").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        assert_eq!(f.backups(), 2, "a new disk state is backed up again");
    }

    #[test]
    fn failed_pending_retries_take_one_backup() {
        let (f, io) = failing_setup();
        every_save(&f);
        f.add("A").unwrap();
        io.fail_write_atomic(ErrorKind::PermissionDenied);
        f.session.lock(LockReason::Manual);
        assert!(f.has_pending_bytes());
        for _ in 0..5 {
            f.clock.advance(PENDING_RETRY);
        }
        assert_eq!(f.backups(), 1);
        io.heal();
        f.clock.advance(PENDING_RETRY);
        assert!(!f.has_pending_bytes());
        assert_eq!(f.disk(), v(&["A", "first"]));
        assert_eq!(f.backups(), 1);
    }

    /// The vault file as it is now, encrypted with `password`, holding one entry per title.
    fn vault_bytes(titles: &[&str], password: &str) -> Vec<u8> {
        let mut db = fast_database("Test Vault");
        let root = db.root_id();
        for t in titles {
            let mut e = Entry::new(Timestamp(T0 - 10));
            e.set_field("Title", t, false);
            db.add_entry(root, e, Timestamp(T0 - 10)).unwrap();
        }
        db.save(&pw(password)).unwrap()
    }

    #[test]
    fn restore_from_backup_replaces_the_database_and_snapshots_the_current_file() {
        let f = setup();
        f.add("unsaved").unwrap();
        let log = record(&f.session);
        let before = fs::read(&f.path).unwrap();
        f.session
            .restore_from_backup(&vault_bytes(&["old"], "pw"))
            .unwrap();
        assert_eq!(f.titles(), v(&["old"]));
        assert_eq!(f.disk(), v(&["old"]));
        assert_eq!(f.state(), SaveState::Idle);
        assert_eq!(f.gens().0, f.gens().1, "nothing is pending");
        assert!(log.lock().unwrap().contains(&SessionEvent::VaultChanged));
        // The flushed state (the file being replaced) was kept as a backup first.
        let id = f.session.vault_id().unwrap();
        let backups = f.session.backups();
        let kept: Vec<Vec<u8>> = backups
            .list(&id)
            .iter()
            .map(|b| backups.read(&id, &b.id).unwrap())
            .collect();
        assert_eq!(
            kept.len(),
            2,
            "the open-time snapshot and the pre-restore one"
        );
        assert!(kept.iter().any(|bytes| {
            Database::open(bytes, &pw("pw"))
                .map(|d| titles(&d) == v(&["first", "unsaved"]))
                .unwrap_or(false)
        }));
        assert_ne!(fs::read(&f.path).unwrap(), before);
    }

    #[test]
    fn backup_restore_cannot_land_in_a_vault_opened_during_flush() {
        let f = setup();
        let other = another_vault(&f);
        let original = fs::read(&other).unwrap();
        let session = f.session.weak();
        let switched_path = other.clone();
        let switch = std::sync::atomic::AtomicBool::new(true);
        f.session.add_observer(Arc::new(move |event| {
            if matches!(event, SessionEvent::SaveChanged(save) if save.state == SaveState::Idle)
                && switch.swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                VaultSession(session.upgrade().unwrap())
                    .open_vault(&switched_path, pw("x"))
                    .unwrap();
            }
        }));
        f.add("flush me").unwrap();

        assert_eq!(
            f.session.restore_from_backup(&vault_bytes(&["old"], "pw")),
            Err(SessionError::ChangedOnDisk)
        );
        assert_eq!(
            f.session.vault_path(),
            Some(fs::canonicalize(&other).unwrap())
        );
        assert_eq!(fs::read(&other).unwrap(), original);
        assert_eq!(f.disk(), v(&["first", "flush me"]));
    }

    #[test]
    fn backup_restore_does_not_replace_an_external_write_after_flush() {
        let f = setup();
        let path = f.path.clone();
        let competitor = vault_bytes(&["external"], "pw");
        let expected = competitor.clone();
        let replace = std::sync::atomic::AtomicBool::new(true);
        f.session.add_observer(Arc::new(move |event| {
            if matches!(event, SessionEvent::SaveChanged(save) if save.state == SaveState::Idle)
                && replace.swap(false, std::sync::atomic::Ordering::SeqCst)
            {
                fs::write(&path, &competitor).unwrap();
            }
        }));
        f.add("flush me").unwrap();

        assert_eq!(
            f.session.restore_from_backup(&vault_bytes(&["old"], "pw")),
            Err(SessionError::ChangedOnDisk)
        );
        assert_eq!(fs::read(&f.path).unwrap(), expected);
    }

    #[test]
    fn backup_restore_refuses_edits_while_the_replacement_is_in_flight() {
        let io = Arc::new(GateIo::default());
        let f = setup_with(io.clone(), false);
        io.arm();
        let session = f.session.clone();
        let restore =
            std::thread::spawn(move || session.restore_from_backup(&vault_bytes(&["old"], "pw")));
        io.wait_entered();
        let edit = f.add("edit during restore");
        io.release();
        assert_eq!(edit, Err(SessionError::ChangedOnDisk));
        restore.join().unwrap().unwrap();
        assert_eq!(f.titles(), v(&["old"]));
        assert_eq!(f.disk(), v(&["old"]));
    }

    #[test]
    fn restore_from_backup_with_another_password_touches_nothing() {
        let f = setup();
        f.add("A").unwrap();
        f.clock.advance(AUTOSAVE_DEBOUNCE);
        let file = fs::read(&f.path).unwrap();
        let live = f.session.with_db(Clone::clone).unwrap();
        let backups_before = f.backups();
        assert_eq!(
            f.session.restore_from_backup(&vault_bytes(&["x"], "other")),
            Err(SessionError::InvalidInput(
                "backup does not open with the current master password".into()
            ))
        );
        assert_eq!(fs::read(&f.path).unwrap(), file);
        assert_eq!(f.session.with_db(Clone::clone).unwrap(), live);
        assert_eq!(f.backups(), backups_before);
        assert_eq!(
            f.session.restore_from_backup(b"not a vault"),
            Err(SessionError::Corrupt("not a KDBX file".into())),
        );
    }

    #[test]
    fn restore_from_backup_is_refused_while_locked_and_while_quitting() {
        let f = setup();
        let bytes = vault_bytes(&["x"], "pw");
        f.session.begin_quit();
        assert_eq!(
            f.session.restore_from_backup(&bytes),
            Err(SessionError::Quitting)
        );
        f.session.cancel_quit();
        f.session.lock(LockReason::Manual);
        assert_eq!(
            f.session.restore_from_backup(&bytes),
            Err(SessionError::Locked)
        );
    }
}
