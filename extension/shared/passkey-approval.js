// Shared by extension-owned approval surfaces. Classic scripts expose one name.
var mypassPasskeyApproval = (function () {
  const i18n = typeof require === 'function' ? require('./i18n.js') : mypassI18n;

  function preferredMatch(pending) {
    if (pending?.kind !== 'create' || !pending.preferredEntryId) return null;
    return (pending.matches || []).find((match) => match.id === pending.preferredEntryId) || null;
  }

  function choosePasskeyPanel(pending) {
    if (!pending || pending.phase === 'checking' || pending.phase === 'completing') return null;
    const matches = pending.matches || [];
    if (pending.kind === 'get') {
      if (matches.length > 1) return 'passkey-picker';
      return matches.length === 1 ? 'passkey-use' : null;
    }
    if (pending.kind !== 'create') return null;
    const preferred = preferredMatch(pending);
    if (!preferred && matches.length > 1) return 'passkey-picker';
    const target = preferred || matches[0];
    return target?.hasPasskey ? 'passkey-replace' : 'passkey-save';
  }

  // Keep both the relying party and the actual origin visible on approval surfaces.
  function passkeyCeremonySummary(pending) {
    if (!pending) return '';
    const origin = pending.originUrl || i18n.t('passkeyUnknownOriginLower');
    return `${pending.rpId} — ${origin}`;
  }

  // An explicit match overrides the suggestion. Null selects a new entry.
  function passkeyTargetSummary(pending, overrideMatch) {
    const detail = passkeyCeremonySummary(pending);
    if (!pending) return { headline: '', detail };
    const matches = pending.matches || [];
    const match = overrideMatch === undefined
      ? preferredMatch(pending) || (matches.length === 1 ? matches[0] : null)
      : overrideMatch;
    if (!match) return { headline: i18n.t('passkeyNewEntryFor', pending.rpId), detail };
    const who = match.username ? `"${match.title}" (${match.username})` : `"${match.title}"`;
    const headline = pending.kind === 'get'
      ? i18n.t('passkeySignInAs', who)
      : (match.hasPasskey ? i18n.t('passkeyReplaceIn', who) : i18n.t('passkeySaveTo', who));
    return { headline, detail };
  }

  function createConfirmMessage(requestId, entryId, replace) {
    const target = entryId ?? null;
    return { type: 'passkeyCreateConfirm', requestId, entryId: target, replace: target !== null && !!replace };
  }

  return { choosePasskeyPanel, preferredMatch, passkeyCeremonySummary, passkeyTargetSummary, createConfirmMessage };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassPasskeyApproval;
}
