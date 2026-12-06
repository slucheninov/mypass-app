// Observe user input before the document-idle form scan. Track native form identity
// so clearing or removing the edited control cannot make that form eligible again.
var mypassAutofillOfferEdits = (function () {
  function watchAutofillOfferEdits(document) {
    const forms = new WeakSet();
    function onInput(event) {
      if (event.isTrusted !== true) return;
      const control = event.target;
      if (!control?.form) return;
      // At document_start the rest of the form may not exist yet. Treat edits to
      // any text-like native field in its owner as potentially credential-related.
      if (control.tagName === 'TEXTAREA'
        || (control.tagName === 'INPUT' && /^(text|password|email|tel|number|search|url)$/.test(control.type))) {
        forms.add(control.form);
      }
    }
    document.addEventListener('input', onInput, true);
    return {
      has: (form) => forms.has(form),
      stop: () => document.removeEventListener('input', onInput, true)
    };
  }

  if (typeof module !== 'undefined') module.exports = { watchAutofillOfferEdits };
  return typeof document === 'undefined' ? null : watchAutofillOfferEdits(document);
})();
