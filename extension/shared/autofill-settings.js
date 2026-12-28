// What the extension offers on a page. Stored in chrome.storage.local.
// The passkey switch is not here: the MyPass app owns that setting.
//
// One var bag. A top-level const or function here would share the classic-script
// scope with the other extension scripts and can throw at load.

var mypassAutofillSettings = (function () {
  var AUTOFILL_SETTINGS_KEY = 'mypassAutofillSettings';

  function defaultAutofillSettings() {
    return {
      offerSaveLogin: true,
      offerSaveTotp: true,
      showFieldIcon: true,
      showLogins: true,
      showCards: true,
      showAddresses: true,
      // The one-time code of the step after a login the user filled (shared/automatic-code.js).
      fillOneTimeCodes: true,
      // Clicking Sign in is new. Leave it off so a fill still only writes fields.
      autoSubmit: false
    };
  }

  function normalizeAutofillSettings(value) {
    var defaults = defaultAutofillSettings();
    if (!value || typeof value !== 'object') return defaults;
    function flag(name) {
      return typeof value[name] === 'boolean' ? value[name] : defaults[name];
    }
    return {
      offerSaveLogin: flag('offerSaveLogin'),
      offerSaveTotp: flag('offerSaveTotp'),
      showFieldIcon: flag('showFieldIcon'),
      showLogins: flag('showLogins'),
      showCards: flag('showCards'),
      showAddresses: flag('showAddresses'),
      fillOneTimeCodes: flag('fillOneTimeCodes'),
      autoSubmit: flag('autoSubmit')
    };
  }

  // Treat untyped credential summaries as logins. Popup site summaries can include entryType.
  // Notes are never a field suggestion.
  function suggestionKind(entry) {
    var type = entry && entry.entryType;
    if (type === 'Card') return 'card';
    if (type === 'Address') return 'address';
    if (type === 'Notes') return 'notes';
    return 'login';
  }

  function filterSuggestionEntries(entries, settings) {
    var prefs = normalizeAutofillSettings(settings);
    var list = Array.isArray(entries) ? entries : [];
    var allowed = {
      login: prefs.showLogins,
      card: prefs.showCards,
      address: prefs.showAddresses,
      notes: false
    };
    var filtered = [];
    for (var i = 0; i < list.length; i++) {
      if (allowed[suggestionKind(list[i])]) filtered.push(list[i]);
    }
    return filtered;
  }

  function shouldAutoSubmitLogin(settings, wrotePassword, fillTarget) {
    var prefs = normalizeAutofillSettings(settings);
    if (!prefs.autoSubmit || wrotePassword !== true) return false;
    if (fillTarget === 'newPassword') return false;
    return true;
  }

  function controlType(control) {
    if (!control) return '';
    if (typeof control.type === 'string' && control.type) return control.type.toLowerCase();
    if (typeof control.getAttribute === 'function') {
      var attr = control.getAttribute('type');
      if (typeof attr === 'string' && attr) return attr.toLowerCase();
    }
    return '';
  }

  function isNativeSubmitControl(control) {
    var tag = String(control?.tagName || '').toLowerCase();
    var type = controlType(control);
    return (tag === 'input' && (type === 'submit' || type === 'image'))
      || (tag === 'button' && (type === '' || type === 'submit'));
  }

  function offerSubmitDestination(form, submit, pageUrl) {
    // HTMLFormElement has named getters. A field named "getAttribute" must not
    // change the attributes used to authorize submission.
    const doc = submit.ownerDocument;
    const element = doc.defaultView.Element;
    const attr = (node, name) => element
      ? element.prototype.getAttribute.call(node, name) : node.getAttribute(name);
    const baseTarget = doc.querySelector('base[target]')?.getAttribute('target');
    const target = (attr(submit, 'formtarget') ?? attr(form, 'target')) || baseTarget || '';
    const rawMethod = (attr(submit, 'formmethod') ?? attr(form, 'method') ?? '').toLowerCase();
    const method = rawMethod === 'post' || rawMethod === 'dialog' ? rawMethod : 'get';
    const rawAction = attr(submit, 'formaction') ?? attr(form, 'action');
    let action;
    try {
      action = new URL(rawAction || pageUrl, doc.baseURI || pageUrl);
    } catch (_) {
      return null;
    }
    return {
      action: action.href,
      target: target.toLowerCase(),
      method,
      allowed: action.protocol === 'https:' && action.origin === new URL(pageUrl).origin
        && (!target || target.toLowerCase() === '_self') && method === 'post'
    };
  }

  // The first real submit control inside the filled form. A button with no type
  // is a submit button. Disabled controls and type=button are skipped. Nothing
  // outside the form is considered, and a missing control means do not submit.
  function loginSubmitControl(form) {
    if (!form || typeof form.querySelectorAll !== 'function') return null;
    var controls = form.querySelectorAll('input, button');
    if (!controls || typeof controls.length !== 'number') return null;
    for (var i = 0; i < controls.length; i++) {
      var control = controls[i];
      if (!control || control.disabled) continue;
      if (isNativeSubmitControl(control)) return control;
    }
    return null;
  }

  function maybeSubmitFilledLogin(passwordInput, settings, wrotePassword, fillTarget, offer) {
    if (!passwordInput?.form) return false;
    let control;
    if (offer) {
      const { form, submit, pageUrl } = offer;
      if (wrotePassword !== true || passwordInput.form !== form || submit.form !== form
        || !submit.isConnected || submit.disabled || submit.matches(':disabled') || !isNativeSubmitControl(submit)
        || !offerSubmitDestination(form, submit, pageUrl)?.allowed) return false;
      control = submit;
    } else {
      if (!shouldAutoSubmitLogin(settings, wrotePassword, fillTarget)) return false;
      control = loginSubmitControl(passwordInput.form);
    }
    if (!control || typeof control.click !== 'function') return false;
    control.click();
    return true;
  }

  return {
    AUTOFILL_SETTINGS_KEY: AUTOFILL_SETTINGS_KEY,
    defaultAutofillSettings: defaultAutofillSettings,
    normalizeAutofillSettings: normalizeAutofillSettings,
    filterSuggestionEntries: filterSuggestionEntries,
    shouldAutoSubmitLogin: shouldAutoSubmitLogin,
    isNativeSubmitControl: isNativeSubmitControl,
    offerSubmitDestination: offerSubmitDestination,
    loginSubmitControl: loginSubmitControl,
    maybeSubmitFilledLogin: maybeSubmitFilledLogin
  };
})();

if (typeof module !== 'undefined') {
  module.exports = mypassAutofillSettings;
}
