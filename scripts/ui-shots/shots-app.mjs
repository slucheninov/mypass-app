// The app's screenshots: every entry is one scenario, taken in light and dark. `at` is the query
// of lab.ts, `run` drives the page the way a user would, `size` defaults to the main window.
export const MAIN = { width: 1200, height: 760 };
const SMALL = { width: 900, height: 600 };
const MIN = { width: 820, height: 520 };
const SETTINGS = { width: 640, height: 520 };
const TRAY = { width: 300, height: 360 };

// By the exact title: an option's accessible name also holds the subtitle, so "Nora Lindqvist" would match her cards.
const row = (page, title) => page.getByRole("option").filter({ has: page.locator(".title").getByText(title, { exact: true }) }).first();
const open = (title) => async (page) => { await row(page, title).click(); await page.locator("article.detail").waitFor(); };
const category = async (page, id) => page.locator(`[data-key="cat:${id}"]`).click();
const security = (problem, already = false) => async (page) => {
  if (!already) await category(page, "security");
  await page.locator(problem ? `[data-problem="${problem}"]` : '[data-testid^="security-"]').first().waitFor();
  if (problem) await page.locator(`[data-problem="${problem}"]`).click();
  if (problem === "duplicates") await page.getByTestId("difference-count").waitFor();
};
// Below 900 px the sidebar is hidden until it is asked for.
const toggleSidebar = (page) => page.locator(".sidebar-toggle button").click();
const narrow = (problem) => async (page) => { await toggleSidebar(page); await security()(page); await toggleSidebar(page); if (problem) await security(problem, true)(page); };
const showBoth = async (page, field) => { for (const eye of await page.locator(`[data-field="${field}"] button`).all()) await eye.click(); await page.locator(`[data-field="${field}"] .secret`).nth(1).waitFor(); };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const edit = (title) => async (page) => { await open(title)(page); await button(page, "Edit").click(); await page.locator("form.editor").waitFor(); };
const more = async (page, item) => { await button(page, "More actions").click(); await page.getByRole("menuitem", { name: item }).click(); };
const plus = (item) => async (page) => { await button(page, "New Entry").click(); await page.getByRole("menuitem", { name: item }).click(); };
const bottom = (selector) => (page) => page.locator(selector).first().evaluate((el) => {
  for (let n = el; n; n = n.parentElement) if (n.scrollHeight > n.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(n).overflowY)) { n.scrollTop = n.scrollHeight; return; }
});
const then = (...steps) => async (page) => { for (const step of steps) await step(page); };

const generatorOptionsFit = async (page) => {
  await page.getByRole("slider", { name: "Length" }).scrollIntoViewIfNeeded();
  const fits = await page.getByRole("spinbutton", { name: "Length" }).evaluate((input) => {
    const row = input.closest(".field-row").getBoundingClientRect();
    return input.getBoundingClientRect().right <= row.right - 12;
  });
  if (!fits) throw new Error("Generator options overflow their card");
};

const detail = [
  ["login-totp-passkey", "GitHub"], ["login-flagged", "Amazon"], ["login-long-title", /Municipal Library/], ["login-empty-fields", "Thermostat"],
  ["login-cyrillic", /\u{0414}\u{0456}\u{044F}/u], ["card", "Nordbank Visa"], ["card-expired", "Amex Travel"], ["person", "Nora Lindqvist"], ["address", "Home"], ["notes", "Home network"], ["files", "Passport scans"],
];
const editors = [["login", "GitHub"], ["card", "Nordbank Visa"], ["person", "Nora Lindqvist"], ["address", "Home"], ["notes", "Home network"], ["files", "Passport scans"]];

/** The entry is deleted elsewhere while its editor is open: Save turns into "Restore and save". */
const deletedUnderEditor = async (page) => {
  await open("GitHub")(page);
  await page.locator("article.detail .btn.secondary").first().click();
  await page.locator("form.editor").waitFor();
  const before = await page.locator("form.editor .btn.primary").first().textContent();
  await page.evaluate(() => window.lab.deleteSelected("GitHub"));
  await page.waitForFunction((text) => document.querySelector("form.editor .btn.primary")?.textContent !== text, before);
};
/** Fails the shot when a button of the editor's bar is under a caption button or outside the pane. */
const barIsFree = async (page) => {
  const hits = await page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const pane = box(document.querySelector("form.editor"));
    const captions = [...document.querySelectorAll(".controls button")].map(box);
    return [...document.querySelectorAll("form.editor .commit button")].filter((button) => {
      const b = box(button);
      const covered = captions.some((c) => b.left < c.right && b.right > c.left && b.top < c.bottom && b.bottom > c.top);
      return covered || b.left < pane.left + 8 || b.right > pane.right - 8 || button.scrollWidth > button.clientWidth;
    }).map((button) => button.textContent.trim());
  });
  if (hits.length > 0) throw new Error(`covered or cut: ${hits.join(", ")}`);
};

export const appShots = [
  // Before a vault is open.
  { name: "unlock-password", at: "session=locked" },
  { name: "unlock-touch-id", at: "session=locked&device=touchId" },
  { name: "unlock-error", at: "session=locked", run: async (page) => { await page.locator('input[type="password"]').first().fill("wrong password"); await page.keyboard.press("Enter"); await page.getByRole("alert").first().waitFor(); } },
  { name: "unlock-error-reduced-motion", at: "session=locked", size: { width: 820, height: 520 }, run: async (page) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByLabel("Master password").fill("wrong password");
    await page.keyboard.press("Enter");
    await page.getByRole("alert").waitFor();
    const form = page.getByLabel("Master password").locator("xpath=ancestor::form");
    if (await form.evaluate((node) => getComputedStyle(node).animationName) !== "none") throw new Error("Unlock error animates with reduced motion");
  } },
  { name: "unlock-touch-id-failed", at: "session=locked&device=failed", run: (page) => page.getByRole("alert").first().waitFor() },
  { name: "unlock-typed", at: "session=locked", run: (page) => page.locator('input[type="password"]').first().fill("correct horse") },
  { name: "unlock-820x520", at: "session=locked", size: { width: 820, height: 520 } },
  ...["uk", "ru", "de"].map((lang) => ({ name: `lang-${lang}-unlock`, at: `session=locked&device=touchId&lang=${lang}`, size: SMALL })),
  { name: "unlock-first-run", at: "session=noVault&recents=none" },
  { name: "vault-create-filled", at: "session=noVault&recents=none", run: async (page) => { await button(page, "Create vault").click(); await page.getByLabel("Vault name").fill("Family"); await page.getByLabel("Master password").fill("harbor-violet-93"); await page.getByLabel("Confirm password").fill("harbor-violet"); await page.getByRole("dialog").getByRole("button", { name: "Create vault" }).click(); await page.getByRole("alert").waitFor(); } },
  { name: "unlock-no-vault", at: "session=noVault" },
  { name: "vault-create", at: "session=noVault", run: async (page) => { await page.getByRole("button", { name: /Create/ }).first().click(); await page.getByRole("dialog").waitFor(); } },
  { name: "vault-find", at: "session=noVault", run: async (page) => { await page.getByRole("button", { name: /Find/ }).first().click(); await page.getByRole("dialog").locator("li").first().waitFor(); } },
  { name: "vault-open", at: "session=noVault", run: async (page) => { await button(page, "Open existing vault").click(); await page.getByRole("dialog").waitFor(); } },
  { name: "vault-open-error", at: "session=noVault", run: async (page) => {
    await button(page, "Open existing vault").click();
    const dialog = page.getByRole("dialog", { name: "Open vault" });
    await dialog.getByLabel("Master password").fill("wrong password");
    await dialog.getByRole("button", { name: "Open" }).click();
    await dialog.getByRole("alert").waitFor();
  } },
  { name: "vault-open-warning", at: "session=noVault&openWarning=1", run: async (page) => {
    await button(page, "Open existing vault").click();
    await page.getByRole("dialog", { name: "Another copy of MyPass is running" }).waitFor();
  } },

  // The shell.
  { name: "shell-no-selection" },
  { name: "shell-no-selection-900", size: SMALL },
  { name: "shell-detail-900", size: SMALL, run: open("GitHub") },
  ...detail.map(([name, title]) => ({ name: `detail-${name}`, run: open(title) })),
  { name: "detail-notes-revealed", run: then(open("Home network"), (page) => button(page, "Reveal notes").click()) },
  { name: "detail-login-hover", run: async (page) => { await open("GitHub")(page); await page.locator("article.detail .field-row").nth(1).hover(); } },
  { name: "detail-login-revealed", run: async (page) => { await open("GitHub")(page); await page.getByRole("button", { name: /^(Show|Reveal)/ }).first().click(); } },
  { name: "empty-vault", at: "vault=empty" },
  { name: "empty-search", run: async (page) => { await page.getByRole("searchbox").fill("zzzz"); } },
  { name: "search-active", run: async (page) => { await page.getByRole("searchbox").fill("nora@"); } },
  { name: "sidebar-group-selected", run: async (page) => { await page.locator('[data-key="grp:group-work"]').click(); } },
  { name: "sidebar-group-context-menu", run: async (page) => { await page.locator('[data-key="grp:group-family"]').click({ button: "right" }); } },
  { name: "list-context-menu", run: async (page) => { await row(page, "Google").click({ button: "right" }); } },
  { name: "list-sort-menu", run: async (page) => { await page.getByRole("button", { name: /sorted by|Sort/ }).first().click(); } },
  { name: "toolbar-new-menu", run: async (page) => { await button(page, "New Entry").click(); } },
  { name: "keyboard-focus", run: async (page) => { await row(page, "GitHub").click(); await page.keyboard.press("Tab"); await page.keyboard.press("Tab"); } },
  { name: "category-codes", run: async (page) => { await category(page, "codes"); await open("GitHub")(page); } },
  { name: "category-passkeys", run: (page) => category(page, "passkeys") },
  { name: "security-dashboard", run: security() },
  { name: "security-filtered", run: security("weak") },
  { name: "security-entry", run: then(security("weak"), open("Amazon")) },
  { name: "security-clean", at: "vault=clean", run: security() },
  { name: "security-900", size: SMALL, run: security() },
  { name: "security-820x520", size: MIN, run: narrow() },
  { name: "security-820x520-entry", size: MIN, run: then(narrow("reused"), open("Dropbox")) },
  { name: "security-focus", run: async (page) => { await security()(page); await page.locator('[data-problem="reused"]').focus(); await page.keyboard.press("Tab"); } },
  { name: "duplicates", run: security("duplicates") },
  { name: "duplicates-revealed", run: async (page) => { await security("duplicates")(page); await showBoth(page, "password"); } },
  { name: "duplicates-900", size: SMALL, run: security("duplicates") },
  { name: "duplicates-820x520", size: MIN, run: narrow("duplicates") },
  { name: "duplicates-stacked", size: { width: 900, height: 1200 }, run: async (page) => { await security("duplicates")(page); await showBoth(page, "password"); } },
  { name: "duplicates-merge-confirm", run: async (page) => { await security("duplicates")(page); await button(page, "Merge duplicate logins").click(); await page.getByRole("dialog").waitFor(); } },
  { name: "windows-duplicates-900", at: "os=windows", size: SMALL, run: security("duplicates") },
  { name: "bin-list", run: (page) => category(page, "deleted") },
  { name: "bin-detail", run: async (page) => { await category(page, "deleted"); await open("Gym membership")(page); } },
  { name: "history", run: async (page) => { await open("GitHub")(page); await more(page, /^History/); await page.getByRole("dialog").waitFor(); } },
  // Delete asks nothing: the entry goes to Deleted and the next one is selected.
  { name: "after-delete", run: async (page) => { await open("GitHub")(page); await more(page, "Delete"); } },
  { name: "update-banner", at: "update=1", run: open("GitHub") },
  { name: "detail-more-menu", run: async (page) => { await open("GitHub")(page); await button(page, "More actions").click(); } },
  { name: "detail-copied", run: async (page) => { await open("GitHub")(page); await page.locator("article.detail .field-row").first().click(); await page.getByTestId("copied-pill").waitFor(); } },
  { name: "shell-820x520", size: { width: 820, height: 520 }, run: open("GitHub") },
  { name: "shell-narrow-sidebar-open", size: { width: 820, height: 520 }, run: async (page) => { await open("GitHub")(page); await button(page, "Show sidebar").click(); } },
  { name: "sidebar-hidden", run: async (page) => { await open("GitHub")(page); await button(page, "Hide sidebar").click(); } },
  { name: "list-sorted-by-date", run: async (page) => { await button(page, "Sort by").click(); await page.getByRole("menuitemradio", { name: "Modified" }).click(); } },
  { name: "category-cards", run: async (page) => { await category(page, "cards"); await open("Nordbank Visa")(page); } },
  { name: "category-files", run: (page) => category(page, "files") },
  // The other operating system and the longest languages.
  { name: "windows-shell", at: "os=windows", run: open("GitHub") },
  { name: "windows-900", at: "os=windows", size: SMALL, run: open("GitHub") },
  ...["uk", "de"].flatMap((lang) => [
    { name: `lang-${lang}-detail`, at: `lang=${lang}`, run: open("Amazon") },
    { name: `lang-${lang}-900`, at: `lang=${lang}`, size: SMALL, run: open("Nordbank Visa") },
  ]),
  ...["uk", "ru", "de"].flatMap((lang) => [
    { name: `lang-${lang}-security`, at: `lang=${lang}`, run: security("reused") },
    { name: `lang-${lang}-security-820x520`, at: `lang=${lang}`, size: MIN, run: narrow("insecureUrl") },
    { name: `lang-${lang}-duplicates`, at: `lang=${lang}`, size: SMALL, run: security("duplicates") },
    { name: `lang-${lang}-duplicates-merge-confirm`, at: `lang=${lang}`, run: async (page) => { await security("duplicates")(page); await page.locator(".finish .btn").click(); await page.getByRole("dialog").waitFor(); } },
  ]),

  // Editors.
  ...editors.map(([name, title]) => ({ name: `editor-${name}`, run: edit(title) })),
  { name: "editor-login-scrolled", run: then(edit("GitHub"), bottom("form.editor")) },
  { name: "editor-login-new", run: plus("New Login") },
  { name: "editor-login-generator", run: then(edit("GitHub"), async (page) => { await button(page, "Generate").first().click(); await page.getByTestId("generated-value").waitFor(); }) },
  { name: "editor-820x520-generator", size: { width: 820, height: 520 }, run: then(edit("GitHub"), async (page) => {
    await button(page, "Generate").first().click();
    await generatorOptionsFit(page);
  }) },
  { name: "editor-login-dirty", run: then(edit("Amazon"), async (page) => { await page.getByLabel("Username").fill("someone.else@example.com"); await button(page, "Add Website").click(); await button(page, "Add field").click(); }) },
  { name: "editor-title-missing", run: then(plus("New Login"), (page) => button(page, "Save").click()) },
  { name: "editor-discard", run: then(edit("GitHub"), async (page) => { await page.getByRole("textbox", { name: "Title" }).fill("GitHub work"); await button(page, "Cancel").click(); await page.getByRole("dialog").waitFor(); }) },
  { name: "editor-group-picker", run: then(edit("GitHub"), async (page) => { await page.locator("form.editor button.group").click(); await page.getByRole("dialog").waitFor(); }) },
  { name: "editor-820x520", size: { width: 820, height: 520 }, run: edit("GitHub") },
  { name: "editor-820x520-scrolled", size: { width: 820, height: 520 }, run: then(edit("Nora Lindqvist"), bottom("form.editor")) },
  { name: "editor-card-revealed", run: then(edit("Nordbank Visa"), (page) => button(page, "Reveal").first().click()) },
  ...["uk", "ru", "de"].map((lang) => ({ name: `lang-${lang}-editor`, at: `lang=${lang}`, size: SMALL, run: then(open("GitHub"), async (page) => { await page.locator("article.detail .btn.secondary").first().click(); await page.locator("form.editor").waitFor(); }) })),
  ...["en", "uk", "ru", "de"].flatMap((lang) => [820, 900, 1040, 1200, 1500].map((width) => (
    { name: `windows-editor-restore-${lang}-${width}`, at: `os=windows&lang=${lang}`, size: { width, height: 600 }, run: then(deletedUnderEditor, barIsFree) }
  ))),
  { name: "websites-sheet", run: then(open("GitHub"), async (page) => { await button(page, "Change…").click(); await page.getByRole("dialog").waitFor(); }) },
  { name: "history-value", run: async (page) => { await open("GitHub")(page); await more(page, /^History/); await page.getByRole("dialog").getByRole("button", { name: /^Show/ }).first().click(); } },
  { name: "history-restore", run: async (page) => { await open("GitHub")(page); await more(page, /^History/); await button(page, "Restore this version").click(); } },
  { name: "detail-passkey-open", run: async (page) => { await open("GitHub")(page); await page.locator("article.detail").getByRole("button", { name: /passkey|^Show/i }).first().click(); await page.getByRole("region", { name: "Passkey" }).waitFor(); } },
  { name: "editor-keyboard-focus", run: then(edit("GitHub"), async (page) => { for (let i = 0; i < 4; i++) await page.keyboard.press("Tab"); }) },
  ...["uk", "de"].flatMap((lang) => [
    { name: `lang-${lang}-pairing`, at: `lang=${lang}`, size: SMALL, run: async (page) => { await page.evaluate(() => window.lab.pair()); await page.getByRole("dialog").waitFor(); } },
    { name: `lang-${lang}-proposal`, at: `lang=${lang}`, size: SMALL, run: async (page) => { await page.evaluate(() => window.lab.propose()); await page.getByRole("dialog").waitFor(); } },
    { name: `lang-${lang}-create`, at: `lang=${lang}&session=noVault&recents=none`, size: SMALL, run: async (page) => { await page.locator(".btn.primary").first().click(); await page.getByRole("dialog").waitFor(); } },
  ]),
  { name: "group-editor", run: plus("New Group") },

  // Tools and dialogs.
  { name: "generator", run: async (page) => { await plus(/Password Generator/)(page); await page.getByTestId("generated-value").waitFor(); await generatorOptionsFit(page); } },
  { name: "generator-history", run: async (page) => { await plus(/Password Generator/)(page); await page.getByRole("tab", { name: "Recently generated" }).click(); } },
  { name: "import-csv", run: async (page) => { await plus(/CSV/)(page); await page.getByText("126 items found").waitFor(); } },
  { name: "pairing-code", run: async (page) => { await page.evaluate(() => window.lab.pair()); await page.getByRole("dialog").waitFor(); } },
  { name: "proposal-review", run: async (page) => { await page.evaluate(() => window.lab.propose()); await page.getByRole("dialog").waitFor(); } },
  { name: "proposal-editor", run: async (page) => { await page.evaluate(() => window.lab.propose()); await button(page, "Continue").click(); await page.getByTestId("proposal-banner").waitFor(); } },

  // The settings window: the pane name goes in the hash.
  ...["general", "vault", "security", "browser", "appearance", "about"].flatMap((pane) => [
    { name: `settings-${pane}`, at: "window=settings", hash: `#/settings/${pane}`, size: SETTINGS },
    ...(["vault", "security", "browser"].includes(pane) ? [{ name: `settings-${pane}-tall`, at: "window=settings", hash: `#/settings/${pane}`, size: { width: 640, height: 1500 } }] : []),
  ]),
  ...["uk", "ru", "de"].flatMap((lang) => ["general", "vault", "security", "browser", "about"].map((pane) => (
    { name: `settings-${pane}-${lang}`, at: `window=settings&lang=${lang}`, hash: `#/settings/${pane}`, size: { width: 640, height: 900 } }
  ))),
  ...["general", "vault", "browser"].map((pane) => ({ name: `settings-${pane}-trouble`, at: "window=settings&trouble=1", hash: `#/settings/${pane}`, size: { width: 640, height: 1100 } })),
  { name: "settings-browser-windows", at: "window=settings&os=windows", hash: "#/settings/browser", size: { width: 640, height: 1200 }, run: (page) => page.locator("details.diagnostics summary").click() },
  { name: "settings-browser-help", at: "window=settings", hash: "#/settings/browser", size: SETTINGS, run: (page) => button(page, "Connect a browser").click() },
  { name: "settings-restore-backup", at: "window=settings", hash: "#/settings/vault", size: SETTINGS, run: (page) => button(page, "Restore…").first().click() },
  { name: "settings-revoke-browser", at: "window=settings", hash: "#/settings/browser", size: SETTINGS, run: (page) => page.getByRole("button", { name: /^Revoke: Google/ }).click() },
  { name: "settings-move-vault", at: "window=settings", hash: "#/settings/vault", size: SETTINGS, run: async (page) => { await button(page, "Choose folder…").click(); await page.getByRole("dialog").waitFor(); } },
  { name: "settings-touch-id-confirm", at: "window=settings&device=off", hash: "#/settings/security", size: SETTINGS, run: async (page) => { await page.getByRole("switch", { name: "Unlock using Touch ID" }).click(); await page.getByRole("dialog").waitFor(); } },
  { name: "settings-locked", at: "window=settings&session=locked", size: SETTINGS },
  { name: "settings-vault-too-large-de", at: "window=settings&lang=de&syncTooLarge=1", hash: "#/settings/vault", size: SETTINGS },

  // The tray panel. It has no search: locked and unlocked are its only states.
  { name: "tray-unlocked", at: "window=tray-panel", size: TRAY },
  { name: "tray-unlocked-windows", at: "window=tray-panel&os=windows", size: TRAY },
  ...["uk", "ru", "de"].map((lang) => ({ name: `tray-locked-${lang}`, at: `window=tray-panel&session=locked&device=touchId&lang=${lang}`, size: TRAY })),
  { name: "tray-locked", at: "window=tray-panel&session=locked", size: TRAY },
  { name: "tray-locked-touch-id", at: "window=tray-panel&session=locked&device=touchId", size: TRAY },
];
