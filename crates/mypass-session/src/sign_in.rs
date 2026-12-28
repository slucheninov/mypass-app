//! The last sign-in method remembered on a login entry, from a social provider confirmation,
//! a passkey approval or a password fill. The app can show and edit it.
//!
//! Unprotected custom fields hold it:
//! - `MyPass.SignIn.provider`: one of `google`, `facebook`, `apple`, `microsoft`, `github`, `x`,
//!   `passkey`, `password`;
//!   `twitter` is accepted as a legacy spelling of `x`;
//! - `MyPass.SignIn.lastUsed`: when the method was last used, RFC 3339 UTC, absent when the
//!   user picked the method in the editor;
//! - `MyPass.SignIn.host`: the lowercase host of the page where the method was used, absent when the
//!   user picked the method in the editor. The extension draws its ring only on exactly this
//!   host, so a sibling site under the same registrable domain never learns the method.
//! - `MyPass.SignIn.edited`: the editor's revision, including when it cleared the method.
//!
//! All keys are reserved (they have their own UI, never a custom-field row). A provider value
//! this build does not know reads as no sign-in method, and the editor leaves such a value alone
//! unless the user picks a method.

use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use mypass_core::entry_ext::sign_in_time;
use mypass_kdbx::{Entry, Timestamp};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub use mypass_core::entry_ext::{
    SIGN_IN_EDITED, SIGN_IN_HOST, SIGN_IN_LAST_USED, SIGN_IN_PROVIDER,
};

/// Minimum time between refreshes of an unchanged sign-in method and host.
const REFRESH_AFTER_SECS: i64 = 24 * 60 * 60;

/// A sign-in method MyPass recognises.
#[derive(Serialize, Deserialize, specta::Type, Clone, Copy, PartialEq, Eq, Debug, Hash)]
#[serde(rename_all = "lowercase")]
pub enum SignInProvider {
    Google,
    Facebook,
    Apple,
    Microsoft,
    Github,
    X,
    Passkey,
    Password,
}

impl SignInProvider {
    pub const ALL: [Self; 8] = [
        Self::Google,
        Self::Facebook,
        Self::Apple,
        Self::Microsoft,
        Self::Github,
        Self::X,
        Self::Passkey,
        Self::Password,
    ];

    /// The stored and wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Facebook => "facebook",
            Self::Apple => "apple",
            Self::Microsoft => "microsoft",
            Self::Github => "github",
            Self::X => "x",
            Self::Passkey => "passkey",
            Self::Password => "password",
        }
    }

    /// Whether this method can be reported by the social button flows.
    #[must_use]
    pub fn is_social(self) -> bool {
        matches!(
            self,
            Self::Google | Self::Facebook | Self::Apple | Self::Microsoft | Self::Github | Self::X
        )
    }

    /// Parses canonical stored spellings and the legacy `twitter` alias exactly as written.
    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        if s == "twitter" {
            Some(Self::X)
        } else {
            Self::ALL.into_iter().find(|p| p.as_str() == s)
        }
    }
}

/// The sign-in method stored on an entry.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct SignIn {
    pub provider: SignInProvider,
    /// The use time in whole seconds, or `None` when missing or invalid.
    pub last_used: Option<Timestamp>,
}

impl SignIn {
    #[must_use]
    pub fn refresh_due(&self, now: Timestamp) -> bool {
        self.last_used
            .is_none_or(|when| now.0.saturating_sub(when.0) >= REFRESH_AFTER_SECS)
    }
}

/// The entry's sign-in method, `None` when it has none (or an unknown provider value).
#[must_use]
pub fn sign_in_of(entry: &Entry) -> Option<SignIn> {
    let provider = SignInProvider::parse(entry.field(SIGN_IN_PROVIDER)?)?;
    Some(SignIn {
        provider,
        last_used: sign_in_time(entry, SIGN_IN_LAST_USED).map(|when| Timestamp(when.timestamp())),
    })
}

/// The use time for the browser, preserving subsecond precision.
pub fn sign_in_last_used_iso(entry: &Entry) -> Option<String> {
    sign_in_time(entry, SIGN_IN_LAST_USED).map(format_sign_in_time)
}

fn format_sign_in_time(when: DateTime<Utc>) -> String {
    when.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

fn sign_in_wall_time(now: SystemTime) -> Option<DateTime<Utc>> {
    let millis = match now.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).ok()?,
        Err(error) => -i64::try_from(error.duration().as_millis()).ok()?,
    };
    let time = DateTime::from_timestamp_millis(millis)?;
    // Keep the wire and vault timestamps within the four-digit RFC 3339 year range.
    Timestamp(time.timestamp()).to_iso8601()?;
    Some(time)
}

/// The host the entry's sign-in method was recorded on (lowercase), `None` when it has no
/// method, the method was picked in the editor, or the stored value is empty.
#[must_use]
pub fn sign_in_host(entry: &Entry) -> Option<&str> {
    sign_in_of(entry)?;
    entry.field(SIGN_IN_HOST).filter(|h| !h.is_empty())
}

/// Records a use of `provider` on the page host `host` at `now`: all three fields, unprotected.
/// The host is stored lowercase.
pub fn record_sign_in(entry: &mut Entry, provider: SignInProvider, host: &str, now: Timestamp) {
    write_sign_in(entry, provider, host, now.to_iso8601());
}

fn write_sign_in(entry: &mut Entry, provider: SignInProvider, host: &str, when: Option<String>) {
    entry.set_field(SIGN_IN_PROVIDER, provider.as_str(), false);
    entry.remove_field(SIGN_IN_EDITED);
    match when {
        Some(when) => entry.set_field(SIGN_IN_LAST_USED, &when, false),
        None => entry.remove_field(SIGN_IN_LAST_USED),
    }
    let host = host.trim().to_ascii_lowercase();
    if host.is_empty() {
        entry.remove_field(SIGN_IN_HOST);
    } else {
        entry.set_field(SIGN_IN_HOST, &host, false);
    }
}

/// Remembers a confirmed social method. An unchanged method and host follow the
/// daily refresh interval. A changed method or host ranks above the latest use on that host,
/// even if the wall clock went back.
pub fn remember_sign_in(
    entry: &mut Entry,
    provider: SignInProvider,
    host: &str,
    now: SystemTime,
    latest_for_host: Option<DateTime<Utc>>,
) -> bool {
    let host = host.trim().to_ascii_lowercase();
    if entry.field(SIGN_IN_PROVIDER) == Some(provider.as_str())
        && sign_in_host(entry) == Some(host.as_str()).filter(|host| !host.is_empty())
    {
        return refresh_sign_in_last_used(entry, now);
    }
    let when =
        sign_in_wall_time(now).max(latest_for_host.map(|last| last + TimeDelta::milliseconds(1)));
    write_sign_in(entry, provider, &host, when.map(format_sign_in_time));
    true
}

/// Direct credential responses use an unthrottled timestamp so the browser can compare
/// them with the millisecond timestamps of unconfirmed social observations.
pub(crate) fn remember_credential_sign_in(
    entry: &mut Entry,
    provider: SignInProvider,
    host: &str,
    now: SystemTime,
) -> bool {
    let Some(when) = sign_in_wall_time(now) else {
        return false;
    };
    if entry.field(SIGN_IN_PROVIDER) == Some(provider.as_str())
        && sign_in_host(entry) == Some(host)
        && sign_in_time(entry, SIGN_IN_LAST_USED).is_some_and(|last| last >= when)
    {
        return false;
    }
    write_sign_in(entry, provider, host, Some(format_sign_in_time(when)));
    true
}

/// Refreshes an existing method when due, preserving its stored spelling and host.
pub fn refresh_sign_in_last_used(entry: &mut Entry, now: SystemTime) -> bool {
    let Some(when) = sign_in_wall_time(now) else {
        return false;
    };
    // Keep the existing whole-second cooldown calculation for persisted timestamps.
    if !sign_in_of(entry).is_some_and(|method| method.refresh_due(Timestamp(when.timestamp()))) {
        return false;
    }
    entry.remove_field(SIGN_IN_EDITED);
    entry.set_field(SIGN_IN_LAST_USED, &format_sign_in_time(when), false);
    true
}

/// Writes the canonical spelling of the method chosen in the editor. The same provider as stored
/// keeps its last use and host; another one drops them. `None` clears a known method. The caller
/// compares the whole entry to see whether anything changed.
pub fn set_sign_in_provider(entry: &mut Entry, provider: Option<SignInProvider>, now: SystemTime) {
    let stored = entry.field(SIGN_IN_PROVIDER);
    let known = stored.and_then(SignInProvider::parse);
    let changed = match provider {
        Some(provider) => known != Some(provider),
        // A build that cannot show an unknown method cannot intentionally clear it.
        None => {
            known.is_some()
                || (stored.is_none()
                    && (entry.field(SIGN_IN_LAST_USED).is_some()
                        || entry.field(SIGN_IN_HOST).is_some()))
        }
    };
    if changed {
        if let Some(when) = sign_in_wall_time(now) {
            let revision = sign_in_time(entry, SIGN_IN_LAST_USED)
                .max(
                    sign_in_time(entry, SIGN_IN_EDITED)
                        .map(|last| last + TimeDelta::milliseconds(1)),
                )
                .unwrap_or(when)
                .max(when);
            entry.set_field(SIGN_IN_EDITED, &format_sign_in_time(revision), false);
        }
        entry.remove_field(SIGN_IN_LAST_USED);
        entry.remove_field(SIGN_IN_HOST);
    }
    match provider {
        Some(provider) => entry.set_field(SIGN_IN_PROVIDER, provider.as_str(), false),
        None if changed => entry.remove_field(SIGN_IN_PROVIDER),
        None => {}
    }
}

/// Makes the record of a copied entry its own: the copy was never signed in with, so the last use,
/// the page host and the editor revision go, and only the method stays as a hint.
pub(crate) fn forget_sign_in_use(entry: &mut Entry) {
    for key in [SIGN_IN_LAST_USED, SIGN_IN_HOST, SIGN_IN_EDITED] {
        entry.remove_field(key);
    }
}

/// The "most recently used" rank of a login entry: the latest of its last sign-in, its last
/// access and its last modification.
#[must_use]
pub fn last_used_rank(entry: &Entry) -> Timestamp {
    let sign_in = sign_in_of(entry).and_then(|s| s.last_used);
    [Some(entry.accessed), Some(entry.modified), sign_in]
        .into_iter()
        .flatten()
        .max_by_key(|t| t.0)
        .unwrap_or(entry.modified)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)] // test-only
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn provider_spellings_round_trip_and_are_strict() {
        for p in SignInProvider::ALL {
            assert_eq!(SignInProvider::parse(p.as_str()), Some(p));
            assert_eq!(
                serde_json::to_value(p).unwrap(),
                serde_json::json!(p.as_str())
            );
        }
        for bad in ["Google", " google", "", "git hub"] {
            assert_eq!(SignInProvider::parse(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn stored_credential_methods_are_read_and_editable() {
        for method in ["passkey", "password"] {
            let mut entry = Entry::new(Timestamp(0));
            entry.set_field(SIGN_IN_PROVIDER, method, false);
            entry.set_field(SIGN_IN_HOST, "login.example.com", false);
            entry.set_field(SIGN_IN_LAST_USED, "2023-11-14T22:13:20Z", false);
            let sign_in = sign_in_of(&entry).unwrap();
            assert_eq!(sign_in.provider.as_str(), method);
            assert_eq!(sign_in.last_used, Some(Timestamp(1_700_000_000)));
            set_sign_in_provider(&mut entry, None, UNIX_EPOCH);
            assert_eq!(entry.field(SIGN_IN_PROVIDER), None);
        }
    }

    #[test]
    fn sign_in_x_alias_parses_to_a_distinct_canonical_id() {
        use std::collections::HashSet;

        assert_eq!(
            SignInProvider::parse("twitter").map(SignInProvider::as_str),
            Some("x")
        );
        assert_eq!(SignInProvider::parse("Twitter"), None);
        assert_eq!(SignInProvider::parse(" x"), None);
        assert_eq!(serde_json::to_value(SignInProvider::X).unwrap(), "x");
        let ids: HashSet<_> = SignInProvider::ALL
            .into_iter()
            .map(SignInProvider::as_str)
            .collect();
        assert_eq!(ids.len(), 8);
        assert!(ids.contains("x"));
    }

    #[test]
    fn record_writes_both_fields_unprotected_and_reads_back() {
        let mut e = Entry::new(Timestamp(0));
        record_sign_in(
            &mut e,
            SignInProvider::Github,
            "Login.Example.COM",
            Timestamp(1_700_000_000),
        );
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("github"));
        assert_eq!(e.field(SIGN_IN_LAST_USED), Some("2023-11-14T22:13:20Z"));
        assert_eq!(e.field(SIGN_IN_HOST), Some("login.example.com"));
        assert_eq!(sign_in_host(&e), Some("login.example.com"));
        assert!(e.fields.iter().all(|f| !f.protected));
        assert_eq!(
            sign_in_of(&e),
            Some(SignIn {
                provider: SignInProvider::Github,
                last_used: Some(Timestamp(1_700_000_000)),
            })
        );
    }

    #[test]
    fn unknown_provider_and_bad_date_read_leniently() {
        let mut e = Entry::new(Timestamp(0));
        e.set_field(SIGN_IN_PROVIDER, "mastodon", false);
        assert_eq!(sign_in_of(&e), None);
        e.set_field(SIGN_IN_PROVIDER, "apple", false);
        e.set_field(SIGN_IN_LAST_USED, "yesterday", false);
        assert_eq!(
            sign_in_of(&e),
            Some(SignIn {
                provider: SignInProvider::Apple,
                last_used: None,
            })
        );
    }

    #[test]
    fn mixed_case_host_obeys_the_daily_refresh_limit() {
        let mut entry = Entry::new(Timestamp(0));
        let provider = SignInProvider::Password;
        let first = UNIX_EPOCH + Duration::from_millis(1_000_750);
        assert!(remember_sign_in(
            &mut entry,
            provider,
            " Login.Example.COM ",
            first,
            None,
        ));
        assert_eq!(sign_in_host(&entry), Some("login.example.com"));
        assert!(!remember_sign_in(
            &mut entry,
            provider,
            " Login.Example.COM ",
            UNIX_EPOCH + Duration::from_millis(87_399_500),
            None,
        ));
        assert_eq!(
            sign_in_of(&entry).unwrap().last_used,
            Some(Timestamp(1_000))
        );
        assert!(remember_sign_in(
            &mut entry,
            provider,
            " Login.Example.COM ",
            UNIX_EPOCH + Duration::from_millis(87_400_500),
            None,
        ));
        assert_eq!(
            sign_in_of(&entry).unwrap().last_used,
            Some(Timestamp(87_400))
        );
        assert_eq!(
            entry.field(SIGN_IN_LAST_USED),
            Some("1970-01-02T00:16:40.500Z")
        );
    }

    #[test]
    fn editor_change_keeps_or_drops_the_date() {
        let mut e = Entry::new(Timestamp(0));
        record_sign_in(
            &mut e,
            SignInProvider::Google,
            "a.example",
            Timestamp(1_700_000_000),
        );
        set_sign_in_provider(&mut e, Some(SignInProvider::Google), UNIX_EPOCH);
        assert!(e.field(SIGN_IN_LAST_USED).is_some());
        assert_eq!(sign_in_host(&e), Some("a.example"));
        set_sign_in_provider(&mut e, Some(SignInProvider::Apple), UNIX_EPOCH);
        assert_eq!(e.field(SIGN_IN_EDITED), Some("2023-11-14T22:13:20Z"));
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("apple"));
        assert_eq!(e.field(SIGN_IN_LAST_USED), None);
        assert_eq!(e.field(SIGN_IN_HOST), None);
        assert_eq!(sign_in_host(&e), None);
        let revision = sign_in_time(&e, SIGN_IN_EDITED);
        set_sign_in_provider(&mut e, Some(SignInProvider::Apple), UNIX_EPOCH);
        assert_eq!(sign_in_time(&e, SIGN_IN_EDITED), revision);
        set_sign_in_provider(&mut e, None, UNIX_EPOCH + Duration::from_secs(1));
        assert_eq!(e.field(SIGN_IN_PROVIDER), None);
        assert!(sign_in_time(&e, SIGN_IN_EDITED) > revision);
        // An unknown stored value survives a save that did not pick a method.
        e.set_field(SIGN_IN_PROVIDER, "mastodon", false);
        set_sign_in_provider(&mut e, None, UNIX_EPOCH);
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("mastodon"));
        set_sign_in_provider(&mut e, Some(SignInProvider::Microsoft), UNIX_EPOCH);
        assert_eq!(e.field(SIGN_IN_PROVIDER), Some("microsoft"));
    }

    #[test]
    fn rank_is_the_latest_of_sign_in_access_and_modification() {
        let mut e = Entry::new(Timestamp(100));
        e.accessed = Timestamp(300);
        assert_eq!(last_used_rank(&e), Timestamp(300));
        record_sign_in(&mut e, SignInProvider::Google, "a.example", Timestamp(500));
        assert_eq!(last_used_rank(&e), Timestamp(500));
        e.modified = Timestamp(900);
        assert_eq!(last_used_rank(&e), Timestamp(900));
    }
}
