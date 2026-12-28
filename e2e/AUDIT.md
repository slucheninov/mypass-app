# Browser filling audit

The baseline used the pinned Chromium 145 build in a Linux arm64 Docker container. MyPass
results come from the lab. Competitor behavior comes from official documentation. The audit
does not establish how 1Password or Safari handles each synthetic HTML fixture.

## Result by scenario

The case IDs also identify screenshots and rows in `results.json`. The login rows include the
follow-up implementation and its regressions. Fail means an observed gap held as an expected
failure in the suite.

| Scenario | Result | Observed evidence |
| --- | --- | --- |
| `login-plain-inline` | Pass | One password-field selection filled both controls. |
| `login-inline-full-form` | Pass | One inline selection filled the username and password of the same form. |
| `login-popup` | Pass | The real toolbar popup filled username and password from one selection. |
| `login-shortcut` | Pass | Ctrl+Shift+Y opened the toolbar popup and its selection filled both controls. |
| `login-context-menu` | Not testable | The manifest has no contextMenus permission and the extension has no contextMenus registration. |
| `login-subdomain` | Pass | A Login stored for example.test filled the password on auth.example.test. |
| `login-http-refused` | Pass | Inline icon rendered. The popup and inline menu offered no matching Login and fields stayed empty. |
| `login-lookalike-refused` | Pass | Both HTTPS hosts offered no saved login and both fields stayed empty. |
| `login-token` | Pass | Username and current-password tokens were recognized and filled through their inline controls. |
| `login-steps-inline` | Pass | Username and password filled on their respective steps after the DOM switched. |
| `login-steps-pages` | Pass | The first document accepted username fill and the second accepted password fill after another selection. |
| `login-continuation-order` | Pass | A username-step choice was first on a PSL-matched sibling host. The password stayed empty until the click. |
| `login-continuation-wrong-host` | Pass | An unrelated host with the same matching entries kept its default order. |
| `login-edited-fields` | Pass | Two separate forms filled independently and edited companion values survived. |
| `login-revalidate-companion` | Pass | Replacing the next target with a new-password field during an input event prevented that write. |
| `login-late` | Pass | Both controls acquired working icons after the page inserted the form. |
| `login-controlled` | Pass | Both values survived re-render and both controls received input and change. |
| `login-loose` | Pass | One selection filled the two credentials in a formless group. |
| `login-shadow` | Pass | Both fields filled in the open root and in a nested root attached after load. |
| `login-frame` | Pass | MyPass filled both login fields in the same-origin frame. |
| `login-multiple` | Pass | Selecting Bob filled both of his credentials. |
| `login-change` | Pass | Username and current password filled. New and confirmation inputs stayed empty. |
| `login-generated` | Pass | Generated 20 characters and filled both password controls. |
| `login-save` | Pass | Real Save button produced a bridge Login proposal for MyPass review. |
| `login-update` | Pass | Changed password offered Update password, and confirmation reached desktop review. |
| `login-update-post` | Pass | The update was available after a same-origin form POST. |
| `login-update-new-password` | Pass | The bridge compared the new password even though the submitted current password matched. |
| `login-update-unchanged` | Pass | The known password produced no prompt. |
| `login-update-rejected` | Pass | A visible rejection suppressed the update. |
| `login-update-repeated` | Pass | Script-driven repeated submits from a click outside the form produced no prompt. |
| `login-update-locked` | Pass | The locked bridge produced no prompt. |
| `login-save-unknown-username` | Pass | An unknown username on a site with saved credentials offered Save. |
| `login-never-save` | Pass | Never suppressed the next prompt for the host. The popup Clear exceptions action restored it. |
| `login-never-offer` | Pass | The site offer stayed suppressed on reload and explicit inline fill still worked. |
| `login-popup-unlock` | Pass | Password unlock restored the popup Login list and the inline menu filled the password. |
| `login-page-unlock` | Pass | Inline Unlock opened the toolbar password prompt. The lab unlocked the vault there. |
| `otp-single` | Pass | Inline fill wrote the expected code to the field recognized by its name and label. |
| `otp-token` | Pass | Inline fill wrote the expected code to the one-time-code field. |
| `otp-split` | Fail | The first box received the entire six-digit code. The other five stayed empty. |
| `otp-followup` | Pass | A second explicit action filled the expected code on the next document. |
| `otp-automatic` | Fail | The OTP field and clipboard stayed empty after successful password fill and navigation. |
| `otp-manual-copy` | Pass | Clipboard contained the independent fixture code. |
| `otp-negative` | Pass | The OTP target filled. CVC, postcode and login fields stayed empty. |
| `card-basic` | Pass | Verified pan, holder, expiry, cvc. |
| `card-select-01-35` | Pass | Selected month 01 and two-digit year 35. |
| `card-select-1-2035` | Pass | Selected month 1 and four-digit year 2035. |
| `card-select-jan-2035` | Pass | Selected January by label and year 2035. |
| `card-split` | Fail | No inline icon appeared on the first of four four-digit PAN inputs. |
| `card-mask` | Pass | The page reformatted the number and expiry after fill. The masked values survived. |
| `card-save` | Pass | Saved card reappeared and filled its details. CVC stayed empty on the captured card. |
| `card-cross-origin-frame` | Fail | No card icon or fill appeared in the embedded processor form. |
| `identity-basic` | Pass | Filled given, family and full names, organization, both address lines, city, state select, postcode, ISO country select, whole phone, email and birthday. |
| `identity-multiline` | Pass | One textarea received both street lines. The country select matched United States. |
| `identity-phone-split` | Fail | Dial-code select stayed blank. The national field received the full international number. |
| `identity-sections` | Fail | Selecting Shipping filled both Shipping and Billing. |
| `identity-labels-uk` | Pass | Filled given name, family name, city and phone from Ukrainian labels without tokens. |
| `identity-labels-ru` | Pass | Filled given name, family name, city and phone from Russian labels without tokens. |
| `identity-labels-de` | Pass | Filled given name, family name, city and phone from German labels without tokens. |
| `passkey-create` | Pass | Chromium returned a credential ID, matching challenge and origin, and the UP flag. |
| `passkey-get` | Pass | Assertion matched credential ID, challenge, origin and RP ID hash. ES256 signature verified. |
| `passkey-multiple` | Pass | Selecting Bob returned his credential ID and a signature verified with his registered key. |
| `passkey-cancel` | Pass | Relying party received NotAllowedError after a trusted Cancel click. |
| `passkey-uv` | Pass | Required-UV creation succeeded and authenticator flags included UV using fake presence. |
| `passkey-locked` | Pass | WebAuthn reported MyPass is locked. |
| `passkey-conditional` | Fail | Chromium reported conditional mediation unavailable while the MyPass proxy was attached. |

## Baseline gap ranking

The login follow-up closed baseline gaps 2, 6, 7, 10 and 11. The ranking preserves the
original observations and sizing. Competitor docs establish supported workflows. They do
not establish exact support for split controls, frame origins, shadow roots or address sections.

| Rank | User effect and MyPass source | Competitor behavior | Suggested change | Size |
| --- | --- | --- | --- | --- |
| 1 | Shipping fill also writes into Billing in a shared form. Inline discovery groups by native form owner. [registration-form.js:350](../extension/shared/registration-form.js#L350) [registration-form.js:697](../extension/shared/registration-form.js#L697) | 1Password offers explicitly selected Identity fills. Safari can fill a contact card. Neither source details this fixture. [1Password cards and addresses][one-address] [Safari AutoFill settings][apple-contact] | Keep the clicked section and purpose from autocomplete or fieldset grouping through snapshot and revalidation. | M |
| 2 | A changed password for an existing Login produces no update prompt in the ordinary sign-in flow. The submit listener requires zero matching credentials. [content.js:2994](../extension/content.js#L2994) | 1Password documents updating an existing Login from the browser prompt. [1Password multi-page login][one-multipage] | Offer a review action for a changed password, identify the account or prompt for a selection, and commit only after confirmation. | L |
| 3 | TOTP can require a second selection after password fill, and a split entry receives the full code in its first box. [form-detection.js:188](../extension/shared/form-detection.js#L188) [content.js:3233](../extension/content.js#L3233) | 1Password documents automatic OTP fill and optional clipboard copy. Apple Passwords documents suggestions and manual copy. Split-box behavior is undocumented in those sources. [1Password TOTP][one-otp] [Apple Passwords verification codes][apple-otp] | Recognize tightly grouped single-digit OTP controls. Carry the chosen account through a short same-site continuation and gate writes on a recognized OTP target. | L |
| 4 | Conditional passkey suggestions are unavailable while the request proxy is attached. Explicit create/get ceremonies work. [background.js:736](../extension/background.js#L736) | Apple provides native passkey AutoFill. 1Password documents an explicit passkey prompt and a way to hand off to the built-in manager or a security key. Chromium explicitly disables conditional mediation under its proxy. [Apple Passwords][apple-passkeys] [1Password passkeys][one-passkeys] [Chromium proxy implementation][chromium-conditional] | Document the explicit-mode limitation. Evaluate browser-supported provider integration and a user-controlled native-provider handoff. | L |
| 5 | No card picker appears inside a cross-origin processor frame. This follows the documented top-frame policy. [content.js:108](../extension/content.js#L108) [background.js:1668](../extension/background.js#L1668) | 1Password and Safari document card filling. Their documentation does not establish support for this frame layout. [1Password cards and addresses][one-address] [Safari AutoFill settings][apple-contact] | Design a user-approved frame fill that shows the recipient origin and scopes the write to the selected frame and document. | L |
| 6 | Open shadow-root login inputs get no inline icon. Discovery searches the document and does not traverse its shadow roots. [form-detection.js:311](../extension/shared/form-detection.js#L311) | 1Password and Safari document form fill. Their public guides do not specify shadow-root behavior. [1Password login fill][one-login] [Safari password AutoFill][apple-login] | Traverse open roots and keep field targeting, mutation observation and placement scoped to the discovered root. | M |
| 7 | One inline Login selection fills only the clicked field. Bulk toolbar fill works. [content.js:169](../extension/content.js#L169) | 1Password documents signing in after one selection, including across username-first pages. [1Password login fill][one-login] [1Password multi-page login][one-multipage] | Consider an explicit whole-form action beside the existing field action, with revalidation of the selected form before any writes. | M |
| 8 | Split PAN controls yield no picker when a payment form has four number controls. [card-form.js:203](../extension/shared/card-form.js#L203) | 1Password and Safari document card fill. Their public guides do not detail split PAN handling. [1Password cards and addresses][one-address] [Safari AutoFill settings][apple-contact] | Recognize a single contiguous split-number group and distribute validated digits across its controls. | M |
| 9 | When a phone dial-code select starts blank, the selector stays blank and the national field gets the international number. [registration-form.js:65](../extension/shared/registration-form.js#L65) [registration-form.js:728](../extension/shared/registration-form.js#L728) | 1Password Identity and Safari Contacts support phone fill generally. These guides do not describe empty dialing-code selects. [1Password cards and addresses][one-address] [Safari AutoFill settings][apple-contact] | Support `tel-country-code` when a unique prefix option matches, then write the national part to its paired field. | M |
| 10 | Inline Unlock asks the desktop app to focus. The browser password form is available from the toolbar, and the lab did not exercise the native window. [content.js:2943](../extension/content.js#L2943) [session_ops.rs:298](../crates/mypass-bridge/src/handlers/session_ops.rs#L298) | 1Password documents unlock in its browser extension, with platform authentication available for paired desktop installs. [1Password browser unlock][one-browser] | Open the authenticated toolbar unlock from the inline control when available and retain the desktop focus route as a fallback. | M |
| 11 | The save-password prompt has Save and Not now plus a global toggle. It lacks per-site Never. The proactive sign-in sheet has a working site exception. [prompt-card.js:204](../extension/shared/prompt-card.js#L204) | 1Password documents hiding prompts on specific pages via its context menu. [1Password browser controls][one-browser] | Add a per-host save exception and a way to clear it using the existing browser settings surfaces. | S |
| 12 | MyPass has no context-menu entry point. This is a source finding. [manifest.json:15](../extension/manifest.json#L15) | 1Password documents context-menu Save Login and Hide on this page. Its cited guides do not establish a right-click fill action. [1Password multi-page login][one-multipage] [1Password browser controls][one-browser] | If needed, add an origin-scoped context menu that opens the existing picker or save UI. | S |

[one-address]: https://support.1password.com/credit-card-address-filling/
[one-browser]: https://support.1password.com/getting-started-browser/
[one-login]: https://support.1password.com/browser-extension/
[one-multipage]: https://support.1password.com/create-multi-page-login/
[one-otp]: https://support.1password.com/one-time-passwords/
[one-passkeys]: https://support.1password.com/save-use-passkeys/
[apple-contact]: https://support.apple.com/en-lamr/guide/safari/ibrwa005/mac
[apple-login]: https://support.apple.com/en-tm/guide/safari/-ibrwf71ba236/mac
[apple-otp]: https://support.apple.com/en-gb/guide/passwords/mchl873a6e72/mac
[apple-passkeys]: https://support.apple.com/en-gb/120758
[chromium-conditional]: https://chromium.googlesource.com/chromium/src.git/+/lkgr/content/browser/webauth/authenticator_common_impl.cc
