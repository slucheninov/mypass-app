//! Auto-lock: the idle timer and the system events (sleep, wake, screen lock) that lock the vault.
//!
//! The idle timer runs on the [`Scheduler`]'s monotonic timeline, which on macOS does not advance
//! while the machine sleeps. Last activity is therefore recorded on BOTH clocks, and the idle
//! time is the larger of the two measures:
//!
//! - the wall-clock measure (`wall_now - last_activity`) is the only one that covers a sleep,
//!   so `Wake` locks when the sleep used up the timeout;
//! - the monotonic measure ([`Scheduler::monotonic_now`]) covers a wall clock that was set back
//!   (by the user or a time sync): the wall measure then fails or shrinks, and without the
//!   monotonic one every tick would re-arm the full timeout and the vault would never lock.
//!
//! The vault locks when EITHER measure reaches the timeout. A wall clock set FORWARD can only
//! lock early, which is the safe direction.
//!
//! Rules:
//! - Unlocking (any `StateChanged` to `Unlocked`) counts as activity and arms the timer; locking
//!   cancels it. A timer job that runs although it was cancelled (a cancelled job may still run
//!   once) re-checks the session state and the idle time before locking.
//! - [`AutoLock::record_activity`] is for deliberate user activity only and is a no-op while
//!   locked (it never arms a timer then).
//! - `Sleep` locks when `lockOnDeviceSleep`, `ScreenLocked` locks when `lockOnScreenLock` (the
//!   old app's screen-lock bug fix), `Wake` locks with reason `Idle` when the idle time has run
//!   out during the sleep, `ScreenUnlocked` does nothing (it never unlocks the vault and is not
//!   activity). The `Never` timeout doesn't arm an idle timer.
//!
//! - An automatic lock the session refuses (unsaved edits that cannot be encoded for recovery) is
//!   retried every 30 s with its own reason until the vault locks. `Wake` retries it at once and
//!   a settings change keeps its deadline. Deliberate activity, locking or switching vaults
//!   ends the retry, including while its save is in flight.
//!
//! Threading: platform event sinks run on the main thread and must never block, but
//! `VaultSession::lock` waits for an in-flight save. [`AutoLock::event_sink`] marks an enabled
//! sleep or screen lock immediately so in-flight authentication cannot install the database.
//! The actual lock still runs on the scheduler. The auto-lock's own mutex is never held while
//! calling the session.

use crate::scheduler::{lock, Scheduler, TaskHandle};
use crate::session::{LockReason, SessionEvent, SessionState, SystemLock, VaultSession};
use crate::settings::SettingsStore;
use mypass_platform::{PlatformResult, Subscription, SystemEvent, SystemEvents};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime};

/// How long after a refused automatic lock the next attempt runs.
const LOCK_RETRY: Duration = Duration::from_secs(30);

/// The moment of the last activity on both clocks (see the module docs).
#[derive(Clone, Copy, PartialEq, Eq)]
struct Activity {
    wall: SystemTime,
    monotonic: Duration,
    revision: u64,
}

struct Inner {
    session: VaultSession,
    settings: SettingsStore,
    scheduler: Arc<dyn Scheduler>,
    timing: Mutex<Timing>,
}

struct Timing {
    activity: Activity,
    tick: Option<TaskHandle>,
    refused: Option<Retry>,
}

#[derive(Clone, Copy)]
struct Retry {
    reason: LockReason,
    incarnation: u64,
    due: Duration,
}

impl Timing {
    fn cancel_tick(&mut self) {
        if let Some(tick) = self.tick.take() {
            tick.cancel();
        }
    }
}

impl Activity {
    fn now(scheduler: &dyn Scheduler, revision: u64) -> Self {
        Self {
            wall: scheduler.wall_now(),
            monotonic: scheduler.monotonic_now(),
            revision,
        }
    }
}

/// The auto-lock service (cheap to clone; every clone is the same service).
#[derive(Clone)]
pub struct AutoLock(Arc<Inner>);

impl std::fmt::Debug for AutoLock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AutoLock")
            .field("armed", &lock(&self.0.timing).tick.is_some())
            .finish_non_exhaustive()
    }
}

impl AutoLock {
    /// Registers a session observer (`Unlocked` arms the timer, `Locked`/`NoVault` cancels it)
    /// and arms the timer at once when the session is already unlocked.
    pub fn new(
        session: VaultSession,
        settings: SettingsStore,
        scheduler: Arc<dyn Scheduler>,
    ) -> Self {
        let activity = Activity::now(scheduler.as_ref(), 0);
        let me = Self(Arc::new(Inner {
            session,
            settings,
            scheduler,
            timing: Mutex::new(Timing {
                activity,
                tick: None,
                refused: None,
            }),
        }));
        let weak = Arc::downgrade(&me.0);
        me.0.session.add_observer(Arc::new(move |e: &SessionEvent| {
            if let Some(inner) = weak.upgrade() {
                AutoLock(inner).on_session_event(e);
            }
        }));
        if me.0.session.is_unlocked() {
            me.arm();
        }
        me
    }

    fn weak(&self) -> Weak<Inner> {
        Arc::downgrade(&self.0)
    }

    fn on_session_event(&self, e: &SessionEvent) {
        if let SessionEvent::StateChanged(s) = e {
            if s.state == SessionState::Unlocked {
                self.restart_idle();
            } else {
                let mut timing = lock(&self.0.timing);
                timing.activity.revision = timing.activity.revision.wrapping_add(1);
                timing.refused = None;
                timing.cancel_tick();
            }
        }
    }

    fn timeout(&self) -> Option<Duration> {
        self.0
            .settings
            .get()
            .auto_lock_idle_timeout
            .seconds()
            .map(Duration::from_secs)
    }

    /// The idle time so far: the larger of the wall-clock and the monotonic measure. A wall
    /// clock that went backwards gives a wall measure of zero, so the monotonic one decides.
    fn idle_for(&self, last: Activity) -> Duration {
        let scheduler = &self.0.scheduler;
        let wall = scheduler
            .wall_now()
            .duration_since(last.wall)
            .unwrap_or(Duration::ZERO);
        let monotonic = scheduler.monotonic_now().saturating_sub(last.monotonic);
        wall.max(monotonic)
    }

    /// (Re)arms the timer: for the retry of a refused lock, otherwise for the idle time left
    /// until the timeout.
    fn arm(&self) {
        let timeout = self.timeout();
        let mut timing = lock(&self.0.timing);
        timing.cancel_tick();
        let delay = match (timing.refused, timeout) {
            (Some(retry), _) => retry.due.saturating_sub(self.0.scheduler.monotonic_now()),
            (None, Some(timeout)) => timeout.saturating_sub(self.idle_for(timing.activity)),
            (None, None) => return,
        };
        let weak = self.weak();
        let job = Box::new(move || {
            if let Some(inner) = weak.upgrade() {
                AutoLock(inner).on_tick(false);
            }
        });
        timing.tick = Some(self.0.scheduler.schedule(delay, job));
    }

    /// Locks, and tries again later when the session refuses because it would lose edits.
    fn lock_or_retry(&self, reason: LockReason, expected: Option<u64>, activity: Activity) {
        let still_due = |current| current == expected && lock(&self.0.timing).activity == activity;
        if self.0.session.try_lock_if(reason, still_due).is_ok() {
            return;
        }
        self.retry_later(reason, expected, activity);
    }

    fn retry_later(&self, reason: LockReason, expected: Option<u64>, activity: Activity) {
        let Some(incarnation) = expected.filter(|_| self.0.session.open_incarnation() == expected)
        else {
            return;
        };
        let mut timing = lock(&self.0.timing);
        if timing.activity != activity {
            return;
        }
        timing.refused = Some(Retry {
            reason,
            incarnation,
            due: self.0.scheduler.monotonic_now().saturating_add(LOCK_RETRY),
        });
        drop(timing);
        self.arm();
    }

    /// Locks when a refused lock is due again or the idle time has run out, otherwise re-arms.
    fn on_tick(&self, waking: bool) {
        let Some(incarnation) = self.0.session.open_incarnation() else {
            return;
        };
        let (activity, refused) = {
            let timing = lock(&self.0.timing);
            (timing.activity, timing.refused)
        };
        if let Some(retry) = refused {
            if retry.incarnation == incarnation
                && (waking || self.0.scheduler.monotonic_now() >= retry.due)
            {
                self.lock_or_retry(retry.reason, Some(incarnation), activity);
            }
            return;
        }
        match self.timeout() {
            Some(t) if self.idle_for(activity) >= t => {
                self.lock_or_retry(LockReason::Idle, Some(incarnation), activity)
            }
            Some(_) => self.arm(),
            None => {}
        }
    }

    fn restart_idle(&self) {
        let mut timing = lock(&self.0.timing);
        timing.refused = None;
        timing.activity = Activity::now(
            self.0.scheduler.as_ref(),
            timing.activity.revision.wrapping_add(1),
        );
        drop(timing);
        self.arm();
    }

    /// Deliberate user activity: resets the idle time and re-arms the timer. No-op while locked.
    pub fn record_activity(&self) {
        if self.0.session.is_unlocked() {
            self.restart_idle();
        }
    }

    /// Re-arms the timer with the current `autoLockIdleTimeout` (the idle time so far counts).
    pub fn settings_changed(&self) {
        if self.0.session.is_unlocked() {
            self.arm();
        } else {
            lock(&self.0.timing).cancel_tick();
        }
    }

    /// Applies a system event synchronously. May block for an in-flight save (through
    /// `VaultSession::lock`): never call it from a platform sink, use [`AutoLock::event_sink`].
    pub fn on_system_event(&self, ev: SystemEvent) {
        if ev == SystemEvent::Wake {
            // The monotonic timer paused during the sleep: lock now or re-arm for the time left.
            self.on_tick(true);
        } else if let Some(event) = self.note_system_event(ev) {
            self.lock_for_system_event(event);
        }
    }

    fn note_system_event(&self, ev: SystemEvent) -> Option<SystemLock> {
        let (sleep, screen_lock) = self.0.settings.system_lock_settings();
        let reason = match ev {
            SystemEvent::Sleep if sleep => LockReason::Sleep,
            SystemEvent::ScreenLocked if screen_lock => LockReason::ScreenLock,
            _ => return None,
        };
        Some(self.0.session.note_system_lock(reason))
    }

    fn lock_for_system_event(&self, event: SystemLock) {
        let activity = lock(&self.0.timing).activity;
        // The machine is asleep or its screen is locked: neither a browser request nor a restore
        // that finishes during the save may keep the vault open.
        if self.0.session.try_system_lock(event).is_err() {
            let expected = self.0.session.open_incarnation();
            self.retry_later(event.reason(), expected, activity);
        }
    }

    /// A sink for `SystemEvents::subscribe`: marks authorization revocation without taking the
    /// session lock, then schedules the lock as a zero-delay job.
    pub fn event_sink(&self) -> Arc<dyn Fn(SystemEvent) + Send + Sync> {
        let weak = self.weak();
        let scheduler = self.0.scheduler.clone();
        Arc::new(move |ev: SystemEvent| {
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let event = AutoLock(inner).note_system_event(ev);
            if event.is_none() && ev != SystemEvent::Wake {
                return;
            }
            let weak = weak.clone();
            scheduler.schedule(
                Duration::ZERO,
                Box::new(move || {
                    if let Some(inner) = weak.upgrade() {
                        let auto = AutoLock(inner);
                        if let Some(event) = event {
                            auto.lock_for_system_event(event);
                        } else {
                            auto.on_tick(true);
                        }
                    }
                }),
            );
        })
    }

    /// Subscribes [`AutoLock::event_sink`] to `events`; keep the subscription alive.
    pub fn subscribe(&self, events: &dyn SystemEvents) -> PlatformResult<Subscription> {
        events.subscribe(self.event_sink())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::ManualScheduler;
    use crate::session::{SessionDeps, SessionError};
    use crate::settings::{IdleTimeout, SettingsPatch};
    use crate::testing::{fast_database, VaultReadHook};
    use mypass_kdbx::{PlainFileIo, VaultFile};
    use mypass_platform::testing::FakeSystemEvents;
    use secrecy::SecretString;
    use std::time::UNIX_EPOCH;
    use tempfile::TempDir;

    const MIN: u64 = 60;

    struct Fx {
        _dir: TempDir,
        session: VaultSession,
        settings: SettingsStore,
        clock: Arc<ManualScheduler>,
        auto: AutoLock,
    }

    fn pw() -> SecretString {
        SecretString::from("pw".to_owned())
    }

    fn fx() -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let settings = SettingsStore::in_memory();
        let clock = ManualScheduler::new(UNIX_EPOCH + Duration::from_secs(1_700_000_000));
        let session = VaultSession::new(SessionDeps {
            settings: settings.clone(),
            scheduler: clock.clone(),
            backups_root: dir.path().join("backups"),
            file_io: Arc::new(PlainFileIo),
        });
        let auto = AutoLock::new(session.clone(), settings.clone(), clock.clone());
        session
            .create_vault_with(&dir.path().join("v.kdbx"), pw(), fast_database("v"))
            .unwrap();
        Fx {
            _dir: dir,
            session,
            settings,
            clock,
            auto,
        }
    }

    impl Fx {
        fn advance(&self, secs: u64) {
            self.clock.advance(Duration::from_secs(secs));
        }
        fn locked_for(&self) -> Option<LockReason> {
            let s = self.session.status();
            (s.state == SessionState::Locked)
                .then_some(s.lock_reason)
                .flatten()
        }
        fn set(&self, patch: SettingsPatch) {
            self.settings.update(patch).unwrap();
            self.auto.settings_changed();
        }
        fn timeout(&self, t: IdleTimeout) {
            self.set(SettingsPatch {
                auto_lock_idle_timeout: Some(t),
                ..SettingsPatch::default()
            });
        }

        fn queue_event_during_password_attempt(&self, event: SystemEvent) {
            let sink = self.auto.event_sink();
            self.session
                .set_file_io(Arc::new(VaultReadHook::new(false, move || sink(event))));
        }
    }

    #[test]
    fn password_unlock_is_cancelled_at_install_by_sleep_or_screen_lock() {
        for event in [SystemEvent::Sleep, SystemEvent::ScreenLocked] {
            let f = fx();
            f.session.lock(LockReason::Manual);
            f.queue_event_during_password_attempt(event);
            assert_eq!(f.session.unlock(pw()), Err(SessionError::Locked));
            assert_eq!(f.session.status().state, SessionState::Locked);
            assert_eq!(f.session.device_unlock_attempts().failures, 0);
            f.advance(0);
            assert_eq!(f.session.unlock(pw()), Ok(()));
        }
    }

    #[test]
    fn password_open_is_cancelled_by_sleep_before_install() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        let current = f.session.vault_path().unwrap();
        let other = f._dir.path().join("other.kdbx");
        std::fs::copy(&current, &other).unwrap();
        f.queue_event_during_password_attempt(SystemEvent::Sleep);
        assert_eq!(
            f.session.open_vault(&other, pw()),
            Err(SessionError::Locked)
        );
        assert_eq!(f.session.vault_path(), Some(current));
        assert_eq!(f.session.status().state, SessionState::Locked);
    }

    #[test]
    fn password_create_cancelled_by_screen_lock_selects_the_written_vault_locked() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        let new = f._dir.path().join("new.kdbx");
        let observed = Arc::new(Mutex::new(Vec::new()));
        let states = observed.clone();
        f.session.add_observer(Arc::new(move |event| {
            if let SessionEvent::StateChanged(status) = event {
                lock(&states).push(status.state);
            }
        }));
        f.queue_event_during_password_attempt(SystemEvent::ScreenLocked);
        assert_eq!(
            f.session
                .create_vault_with(&new, pw(), fast_database("New")),
            Err(SessionError::Locked)
        );
        assert_eq!(f.session.vault_path(), Some(new.canonicalize().unwrap()));
        assert_eq!(f.locked_for(), Some(LockReason::ScreenLock));
        assert_eq!(*lock(&observed), [SessionState::Locked]);
        assert!(VaultFile::open(&new, &pw()).is_ok());
        f.advance(0);
        assert_eq!(f.session.unlock(pw()), Ok(()));
    }

    #[test]
    fn password_switch_cancelled_by_sleep_locks_the_original_vault() {
        let f = fx();
        let current = f.session.vault_path().unwrap();
        let other = f._dir.path().join("other.kdbx");
        std::fs::copy(&current, &other).unwrap();
        f.queue_event_during_password_attempt(SystemEvent::Sleep);
        assert_eq!(
            f.session.open_vault(&other, pw()),
            Err(SessionError::Locked)
        );
        f.advance(0);
        assert_eq!(f.session.vault_path(), Some(current));
        assert_eq!(f.locked_for(), Some(LockReason::Sleep));
    }

    fn add_entry(session: &VaultSession, title: &str) {
        session
            .mutate(|db, now| {
                let mut entry = mypass_kdbx::Entry::new(now);
                entry.set_field("Title", title, false);
                let root = db.root_id();
                db.add_entry(root, entry, now)?;
                Ok(())
            })
            .unwrap();
    }

    fn entry_count(session: &VaultSession) -> usize {
        session.with_db(|db| db.root.entries.len()).unwrap()
    }

    #[test]
    fn cancelled_unlock_keeps_the_unsaved_edits_of_the_last_lock() {
        let f = fx();
        add_entry(&f.session, "kept");
        let failing = Arc::new(mypass_kdbx::test_util::FailingFileIo::new(Arc::new(
            PlainFileIo,
        )));
        failing.fail_write_atomic(std::io::ErrorKind::PermissionDenied);
        f.session.set_file_io(failing);
        f.session.lock(LockReason::Manual);
        f.queue_event_during_password_attempt(SystemEvent::Sleep);
        assert_eq!(f.session.unlock(pw()), Err(SessionError::Locked));
        f.advance(0);
        assert_eq!(f.session.unlock(pw()), Ok(()));
        assert_eq!(entry_count(&f.session), 1);
    }

    #[test]
    fn cancelled_create_keeps_a_vault_edited_meanwhile_and_the_written_file() {
        let f = fx();
        let current = f.session.vault_path().unwrap();
        let new = f._dir.path().join("new.kdbx");
        let (session, sink) = (f.session.clone(), f.auto.event_sink());
        f.session
            .set_file_io(Arc::new(VaultReadHook::new(true, move || {
                add_entry(&session, "late");
                sink(SystemEvent::Sleep);
            })));
        assert_eq!(
            f.session
                .create_vault_with(&new, pw(), fast_database("New")),
            Err(SessionError::Locked)
        );
        f.advance(0);
        assert_eq!(f.session.vault_path(), Some(current));
        assert_eq!(f.locked_for(), Some(LockReason::Sleep));
        assert!(VaultFile::open(&new, &pw()).is_ok());
        assert_eq!(f.session.unlock(pw()), Ok(()));
        assert_eq!(entry_count(&f.session), 1);
    }

    #[test]
    fn event_sink_never_waits_for_the_session_or_the_settings() {
        let f = fx();
        let sink = f.auto.event_sink();
        let (done, delivered) = std::sync::mpsc::channel();
        f.session
            .with_db(|_| {
                let _settings = f.settings.current();
                std::thread::spawn(move || {
                    sink(SystemEvent::Sleep);
                    sink(SystemEvent::ScreenLocked);
                    let _ = done.send(());
                });
                assert_eq!(delivered.recv_timeout(Duration::from_secs(5)), Ok(()));
            })
            .unwrap();
    }

    #[test]
    fn password_unlock_ignores_events_when_the_matching_setting_is_off() {
        for (event, sleep, screen) in [
            (SystemEvent::Sleep, false, true),
            (SystemEvent::ScreenLocked, true, false),
        ] {
            let f = fx();
            f.session.lock(LockReason::Manual);
            f.set(SettingsPatch {
                lock_on_device_sleep: Some(sleep),
                lock_on_screen_lock: Some(screen),
                ..SettingsPatch::default()
            });
            f.queue_event_during_password_attempt(event);
            assert_eq!(f.session.unlock(pw()), Ok(()));
            f.advance(0);
            assert!(f.session.is_unlocked());
        }
    }

    #[test]
    fn password_unlock_started_after_an_event_survives_its_queued_lock() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        f.auto.event_sink()(SystemEvent::Sleep);
        assert_eq!(f.session.unlock(pw()), Ok(()));
        f.advance(0);
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn idle_timeout_locks_after_configured_time() {
        let f = fx();
        f.advance(30 * MIN - 1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    /// A lock is refused while the unsaved edits cannot be encoded; the edits stay live, so the
    /// vault must be locked as soon as that ends, without any further activity or event.
    #[test]
    fn a_refused_automatic_lock_is_retried_until_the_vault_locks() {
        type Trigger = fn(&Fx);
        let triggers: [(Trigger, LockReason); 3] = [
            (|f| f.advance(30 * MIN), LockReason::Idle),
            (
                |f| f.auto.on_system_event(SystemEvent::Sleep),
                LockReason::Sleep,
            ),
            (
                |f| f.auto.on_system_event(SystemEvent::ScreenLocked),
                LockReason::ScreenLock,
            ),
        ];
        for (trigger, reason) in triggers {
            let f = fx();
            f.set(SettingsPatch {
                lock_on_device_sleep: Some(true),
                lock_on_screen_lock: Some(true),
                ..SettingsPatch::default()
            });
            f.session
                .mutate(|db, _| {
                    db.root.created = mypass_kdbx::Timestamp(i64::MAX);
                    Ok(())
                })
                .unwrap();
            trigger(&f);
            assert!(f.session.is_unlocked(), "{reason:?}: edits are kept");
            f.session
                .touch(|db, _| db.root.created = mypass_kdbx::Timestamp(0))
                .unwrap();
            f.advance(MIN);
            assert_eq!(f.locked_for(), Some(reason));
        }
    }

    fn set_encodable(f: &Fx, encodable: bool) {
        let created = mypass_kdbx::Timestamp(if encodable { 0 } else { i64::MAX });
        f.session.touch(|db, _| db.root.created = created).unwrap();
    }

    fn refused_sleep(f: &Fx) {
        f.set(SettingsPatch {
            lock_on_device_sleep: Some(true),
            ..SettingsPatch::default()
        });
        f.session.mutate(|_, _| Ok(())).unwrap();
        f.session
            .mutate(|db, _| {
                db.root.name = "edited".into();
                Ok(())
            })
            .unwrap();
        set_encodable(f, false);
        f.auto.on_system_event(SystemEvent::Sleep);
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn waking_and_settings_changes_keep_a_refused_lock_pending() {
        type Step = fn(&Fx);
        let steps: [Step; 3] = [
            |f| f.auto.on_system_event(SystemEvent::Wake),
            |f| f.auto.settings_changed(),
            |f| {
                f.set(SettingsPatch {
                    auto_lock_idle_timeout: Some(IdleTimeout::Never),
                    ..SettingsPatch::default()
                });
                f.auto.settings_changed();
            },
        ];
        for (i, step) in steps.into_iter().enumerate() {
            let f = fx();
            refused_sleep(&f);
            step(&f);
            assert!(f.session.is_unlocked(), "step {i}");
            set_encodable(&f, true);
            f.advance(30);
            assert_eq!(f.locked_for(), Some(LockReason::Sleep), "step {i}");
        }
    }

    #[test]
    fn a_settings_change_keeps_the_retry_deadline() {
        let f = fx();
        refused_sleep(&f);
        f.advance(20);
        f.timeout(IdleTimeout::Never);
        set_encodable(&f, true);
        f.advance(10);
        assert_eq!(f.locked_for(), Some(LockReason::Sleep));
    }

    #[test]
    fn activity_after_or_during_a_refused_lock_starts_a_new_idle_period() {
        for during in [false, true] {
            let f = fx();
            f.advance(1);
            if during {
                f.auto.record_activity();
                // The refused save is reported while `try_lock` is still running.
                let auto = f.auto.clone();
                let once = std::sync::atomic::AtomicBool::new(false);
                f.session.add_observer(Arc::new(move |e: &SessionEvent| {
                    let failed = matches!(e, SessionEvent::SaveChanged(s)
                        if s.state == crate::session::SaveState::Failed);
                    if failed && !once.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        auto.record_activity();
                    }
                }));
            }
            refused_sleep(&f);
            if !during {
                f.advance(1);
                f.auto.record_activity();
            }
            set_encodable(&f, true);
            f.advance(MIN);
            assert!(f.session.is_unlocked(), "during {during}");
            f.advance(30 * MIN);
            assert_eq!(f.locked_for(), Some(LockReason::Idle), "during {during}");
        }
    }

    #[test]
    fn activity_during_a_retry_save_prevents_the_lock() {
        let f = fx();
        refused_sleep(&f);
        set_encodable(&f, true);
        let auto = f.auto.clone();
        f.session.add_observer(Arc::new(move |event| {
            if matches!(event, SessionEvent::SaveChanged(s) if s.state == crate::session::SaveState::Saving) {
                auto.record_activity();
            }
        }));
        f.auto.on_system_event(SystemEvent::Wake);
        assert!(f.session.is_unlocked());
    }

    /// A browser request counts as activity and can arrive while the lock waits for the save.
    #[test]
    fn activity_during_the_save_does_not_cancel_a_sleep_or_screen_lock() {
        for (event, reason) in [
            (SystemEvent::Sleep, LockReason::Sleep),
            (SystemEvent::ScreenLocked, LockReason::ScreenLock),
        ] {
            let f = fx();
            f.set(SettingsPatch {
                lock_on_device_sleep: Some(true),
                lock_on_screen_lock: Some(true),
                ..SettingsPatch::default()
            });
            f.session
                .mutate(|db, _| {
                    db.root.name = "edited".into();
                    Ok(())
                })
                .unwrap();
            let auto = f.auto.clone();
            f.session.add_observer(Arc::new(move |event| {
                if matches!(event, SessionEvent::SaveChanged(s) if s.state == crate::session::SaveState::Saving) {
                    auto.record_activity();
                }
            }));
            f.auto.on_system_event(event);
            assert_eq!(f.locked_for(), Some(reason));
        }
    }

    /// The quit flow asks about a failed final save with the session still open, and nobody may
    /// be there to answer.
    #[test]
    fn a_quit_waiting_for_an_answer_does_not_stop_the_automatic_locks() {
        let f = fx();
        f.session.begin_quit();
        f.advance(30 * MIN);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));

        let f = fx();
        refused_sleep(&f);
        f.session.begin_quit();
        f.advance(30);
        assert!(f.session.is_unlocked(), "still not encodable");
        f.session.cancel_quit();
        set_encodable(&f, true);
        f.advance(30);
        assert_eq!(f.locked_for(), Some(LockReason::Sleep));
    }

    #[test]
    fn a_retry_that_was_flushing_does_not_lock_a_replacement_vault() {
        let f = fx();
        refused_sleep(&f);
        set_encodable(&f, true);
        let replacement = f._dir.path().join("replacement.kdbx");
        let path = replacement.clone();
        let session = f.session.clone();
        let once = std::sync::atomic::AtomicBool::new(false);
        f.session.add_observer(Arc::new(move |event| {
            if matches!(event, SessionEvent::SaveChanged(s) if s.state == crate::session::SaveState::Idle)
                && !once.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                session.create_vault_with(&path, pw(), fast_database("replacement")).unwrap();
            }
        }));
        f.auto.on_system_event(SystemEvent::Wake);
        assert_eq!(
            f.session.vault_path(),
            Some(replacement.canonicalize().unwrap())
        );
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn wall_clock_set_back_still_locks_at_the_monotonic_deadline() {
        let f = fx();
        f.advance(5 * MIN);
        let now = f.clock.wall_now();
        f.clock
            .set_wall_clock(now - Duration::from_secs(2 * 60 * MIN));
        f.advance(25 * MIN - 1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn activity_resets_the_timer() {
        let f = fx();
        f.advance(20 * MIN);
        f.auto.record_activity();
        f.advance(20 * MIN);
        assert!(
            f.session.is_unlocked(),
            "40 min after unlock, 20 after activity"
        );
        f.advance(10 * MIN);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn immediately_option_locks_after_two_seconds() {
        let f = fx();
        f.timeout(IdleTimeout::Immediately);
        f.advance(1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn never_option_never_locks() {
        let f = fx();
        f.timeout(IdleTimeout::Never);
        assert_eq!(f.clock.pending(), 0);
        f.advance(30 * 24 * 60 * MIN);
        assert!(f.session.is_unlocked());
        f.auto.on_system_event(SystemEvent::Wake);
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn settings_changed_rearms_with_new_timeout() {
        let f = fx();
        f.advance(2 * MIN);
        f.timeout(IdleTimeout::FiveMinutes);
        f.advance(3 * MIN - 1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn longer_timeout_after_change_extends_the_timer() {
        let f = fx();
        f.timeout(IdleTimeout::OneHour);
        f.advance(59 * MIN);
        assert!(f.session.is_unlocked());
        f.advance(MIN);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn sleep_locks_when_enabled() {
        let f = fx();
        f.auto.on_system_event(SystemEvent::Sleep);
        assert_eq!(f.locked_for(), Some(LockReason::Sleep));
    }

    #[test]
    fn sleep_does_nothing_when_disabled() {
        let f = fx();
        f.set(SettingsPatch {
            lock_on_device_sleep: Some(false),
            ..SettingsPatch::default()
        });
        f.auto.on_system_event(SystemEvent::Sleep);
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn screen_lock_locks_when_enabled() {
        let f = fx();
        f.auto.on_system_event(SystemEvent::ScreenLocked);
        assert_eq!(f.locked_for(), Some(LockReason::ScreenLock));
    }

    #[test]
    fn screen_lock_ignored_when_disabled() {
        let f = fx();
        f.set(SettingsPatch {
            lock_on_screen_lock: Some(false),
            ..SettingsPatch::default()
        });
        f.auto.on_system_event(SystemEvent::ScreenLocked);
        assert!(f.session.is_unlocked());
    }

    #[test]
    fn screen_unlock_event_does_not_unlock_or_count_as_activity() {
        let f = fx();
        f.advance(20 * MIN);
        f.auto.on_system_event(SystemEvent::ScreenUnlocked);
        f.advance(10 * MIN);
        assert_eq!(f.locked_for(), Some(LockReason::Idle), "not activity");
        f.auto.on_system_event(SystemEvent::ScreenUnlocked);
        assert_eq!(f.locked_for(), Some(LockReason::Idle), "never unlocks");
    }

    #[test]
    fn wake_after_long_sleep_locks_when_idle_exceeded() {
        let f = fx();
        f.clock.jump_wall_clock(Duration::from_secs(45 * MIN));
        assert!(f.session.is_unlocked(), "no job ran during the sleep");
        f.auto.on_system_event(SystemEvent::Wake);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn wake_after_short_sleep_keeps_unlocked() {
        let f = fx();
        f.clock.jump_wall_clock(Duration::from_secs(5 * MIN));
        f.auto.on_system_event(SystemEvent::Wake);
        assert!(f.session.is_unlocked());
        // The timer is re-armed for the time left (25 min of monotonic time).
        f.advance(25 * MIN - 1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn activity_while_locked_does_not_arm_a_timer() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        assert_eq!(f.clock.pending(), 0);
        f.auto.record_activity();
        f.auto.settings_changed();
        assert_eq!(f.clock.pending(), 0);
    }

    #[test]
    fn lock_cancels_pending_tick() {
        let f = fx();
        assert_eq!(f.clock.pending(), 1);
        f.session.lock(LockReason::Manual);
        assert_eq!(f.clock.pending(), 0);
    }

    #[test]
    fn unlock_arms_timer_again() {
        let f = fx();
        f.session.lock(LockReason::Manual);
        f.advance(60 * MIN);
        f.session.unlock(pw()).unwrap();
        assert_eq!(f.clock.pending(), 1);
        f.advance(30 * MIN - 1);
        assert!(f.session.is_unlocked());
        f.advance(1);
        assert_eq!(f.locked_for(), Some(LockReason::Idle));
    }

    #[test]
    fn cancelled_tick_that_still_runs_rechecks_idle_time() {
        let f = fx();
        f.advance(10 * MIN);
        f.auto.record_activity();
        // Simulate the stale tick running anyway: it must not lock (only 0 s idle).
        f.auto.on_tick(false);
        assert!(f.session.is_unlocked());
        assert_eq!(f.clock.pending(), 1);
    }

    #[test]
    fn event_sink_hands_events_to_the_scheduler() {
        let f = fx();
        let events = FakeSystemEvents::new();
        let sub = f.auto.subscribe(events.as_ref()).unwrap();
        events.emit(SystemEvent::ScreenLocked);
        assert!(f.session.is_unlocked(), "the sink itself never locks");
        f.clock.advance(Duration::ZERO);
        assert_eq!(f.locked_for(), Some(LockReason::ScreenLock));
        drop(sub);
        assert_eq!(events.subscriber_count(), 0);
    }

    #[test]
    fn dropped_auto_lock_stops_acting() {
        let Fx {
            _dir,
            session,
            clock,
            auto,
            ..
        } = fx();
        let sink = auto.event_sink();
        drop(auto);
        sink(SystemEvent::ScreenLocked);
        clock.advance(Duration::from_secs(31 * MIN));
        assert!(session.is_unlocked());
    }
}
