// Payment-card rules shared by checkout detection and the service worker.
var mypassPaymentCard = (() => {
  const PENDING_TTL_MS = 600000;
  const SHEET_LIFETIME_MS = 60000;
  const NEVER_SITES_LIMIT = 500;
  const PENDING_TAB_LIMIT = 20;

  function cardDigits(raw) {
    if (typeof raw !== 'string' || /[^0-9 -]/.test(raw)) return null;
    return raw.replace(/[ -]/g, '') || null;
  }

  function luhnValid(digits) {
    if (typeof digits !== 'string' || !digits || /[^0-9]/.test(digits)) return false;
    let sum = 0;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
      let digit = Number(digits[i]);
      if ((digits.length - i) % 2 === 0) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      sum += digit;
    }
    return sum % 10 === 0;
  }

  function isPlausibleCardNumber(raw) {
    const digits = cardDigits(raw);
    return digits !== null && digits.length >= 12 && digits.length <= 19 && luhnValid(digits);
  }

  // Match Rust's trim (Unicode White_Space), then discard only ASCII spaces inside the text.
  function parseExpiry(text) {
    if (typeof text !== 'string') return null;
    const compact = text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').replace(/ /g, '');
    const yearFirst = /^(\d{4})[-/](\d{1,2})$/.exec(compact);
    // Compact MMYY and MMYYYY, as the filler writes them.
    const monthFirst = /^(\d{1,2})[./-](\d{2}|\d{4})$/.exec(compact) || /^(\d{2})(\d{2}|\d{4})$/.exec(compact);
    if (!yearFirst && !monthFirst) return null;
    const month = Number(yearFirst ? yearFirst[2] : monthFirst[1]);
    const yearText = yearFirst ? yearFirst[1] : monthFirst[2];
    const year = Number(yearText) + (yearText.length === 2 ? 2000 : 0);
    return month >= 1 && month <= 12 && year >= 2000 && year <= 2099 ? { month, year } : null;
  }

  function formatExpiry({ month, year }) {
    return String(month).padStart(2, '0') + '/' + String(year).slice(-2);
  }

  // The digits of each box of a split number, or null when they do not end in the last box.
  function splitDigits(digits, lengths) {
    if (!digits) return null;
    const pieces = [];
    let start = 0;
    for (const length of lengths) {
      pieces.push(digits.slice(start, start + length));
      start += length;
    }
    return digits.length <= start && pieces.every(Boolean) ? pieces : null;
  }

  function lastFour(digits) {
    return digits.slice(-4);
  }

  function httpsPage(raw) {
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url : null;
    } catch {
      return null;
    }
  }

  function pagePath(url) {
    return url.origin + url.pathname;
  }

  function pathKey(raw) {
    const url = httpsPage(raw);
    return url ? pagePath(url) : null;
  }

  function mayShareSite(hostA, hostB) {
    if (typeof hostA !== 'string' || typeof hostB !== 'string') return false;
    const a = hostA.toLowerCase().replace(/\.$/, '');
    const b = hostB.toLowerCase().replace(/\.$/, '');
    if (!a || !b) return false;
    if (a === b) return true;
    const isIp = (host) => host.includes(':') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    if (isIp(a) || isIp(b)) return false;
    // The Rust bridge checks the actual Public Suffix List before a save can be offered.
    return a.split('.').slice(-2).join('.') === b.split('.').slice(-2).join('.');
  }

  function isNeverSite(sites, host) {
    return sites.some((site) => host === site || host.endsWith('.' + site));
  }

  function addNeverSite(sites, site) {
    return [...sites.filter((previous) => previous !== site), site].slice(-NEVER_SITES_LIMIT);
  }

  function landingVerdict(pending, pageUrl, now) {
    if (now - pending.capturedAt >= PENDING_TTL_MS) return 'drop';
    const checkout = pathKey(pending.checkoutUrl);
    const page = httpsPage(pageUrl);
    if (!checkout || !page || pagePath(page) === checkout || !mayShareSite(pending.checkoutHost, page.hostname)) {
      return 'wait';
    }
    return 'candidate';
  }

  return {
    PENDING_TTL_MS, SHEET_LIFETIME_MS, NEVER_SITES_LIMIT, PENDING_TAB_LIMIT,
    cardDigits, luhnValid, isPlausibleCardNumber, parseExpiry, formatExpiry, splitDigits, lastFour,
    pathKey, mayShareSite, isNeverSite, addNeverSite, landingVerdict,
  };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassPaymentCard;
}
