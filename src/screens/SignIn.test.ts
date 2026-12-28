// The social sign-in method in the app: the detail row with its last use, the editor select, the
// list badge of a sign-in-only login and the "Remember how I sign in" setting.
import { screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import { formatDate } from "../lib/i18n/format";
import { setLanguage, t } from "../lib/i18n/index.svelte";
import { navigation } from "../lib/stores/navigation.svelte";
import { backendWith, openEdit, user } from "../test/editorHelpers";
import { BIN_GROUP_ID, makeEntry, type EntrySpec } from "../test/fixtures";
import { calls, renderMainApp } from "../test/mainApp";
import { renderSettingsApp } from "../test/settingsApp";

afterEach(() => setLanguage("en"));

const LAST_USED = Date.UTC(2026, 10, 20, 9, 30);

const SIGN_IN_ONLY: EntrySpec = {
  id: "e-shop",
  title: "shop.example",
  urls: ["https://shop.example"],
  subtitle: "",
  username: "",
  modified: 1_700_000_400_000,
  signIn: { provider: "google", lastUsed: LAST_USED },
};

async function openDetail(spec: EntrySpec) {
  const fake = backendWith([spec]);
  await renderMainApp(fake);
  await screen.findByRole("listbox");
  navigation.select(spec.id);
  await screen.findByRole("heading", { name: spec.title });
  return fake;
}

const pane = () => screen.getByRole("region", { name: t("Details") });

describe("Sign-in methods category", () => {
  it("lists_and_counts_only_live_logins_with_a_recognised_provider", async () => {
    const manual = makeEntry({ id: "e-manual", title: "Manual login", modified: 2, signIn: { provider: "github" } });
    const plain = makeEntry({ id: "e-plain", title: "Plain login", modified: 3 });
    // Bin and generator-history exclusion is covered by the Rust test category_sign_in_counts_only_live_logins_with_recognised_methods; entry revisions never reach the list.
    const fake = backendWith();
    fake.state.entries = [
      makeEntry({ ...SIGN_IN_ONLY, title: "Alias login", signIn: { provider: "x", lastUsed: LAST_USED } }),
      manual,
      plain,
      makeEntry({ id: "e-card", title: "Card", modified: 4, entryType: "card", signIn: { provider: "apple" } }),
      makeEntry({ id: "e-deleted", title: "Deleted login", modified: 5, groupId: BIN_GROUP_ID, inRecycleBin: true, signIn: { provider: "facebook" } }),
    ];
    await renderMainApp(fake);
    await user().click(await screen.findByRole("treeitem", { name: "Sign-in methods 2" }));
    expect(navigation.scope).toEqual({ kind: "category", category: "signIn" });
    await waitFor(() => {
      const list = within(screen.getByRole("listbox"));
      const titles = list.getAllByRole("option").map((row) => row.querySelector('[data-part="title"]')?.textContent);
      expect(titles.sort()).toEqual(["Alias login", "Manual login"]);
    });
  });

  it("shows_the_category_empty_state_when_no_logins_have_a_method", async () => {
    const fake = backendWith();
    fake.state.entries = [];
    await renderMainApp(fake);
    await user().click(await screen.findByRole("treeitem", { name: "Sign-in methods 0" }));
    expect(await screen.findByText("No sign-in methods")).toBeTruthy();
    expect(within(screen.getByTestId("detail-empty")).getByText("Sign-in methods")).toBeTruthy();
  });
});

describe("sign-in method", () => {
  it("x_renders_in_the_sign_in_badge_detail_and_editor", async () => {
    const fake = backendWith([
      { ...SIGN_IN_ONLY, signIn: { provider: "x" } },
      { id: "e-other", title: "Other login", username: "me", modified: 1 },
    ]);
    await renderMainApp(fake);
    const list = within(await screen.findByRole("listbox"));
    const xLogin = await list.findByRole("option", { name: /shop\.example/ });
    expect(within(xLogin).getByRole("img", { name: "Sign in with X" })).toBeTruthy();

    const actions = user();
    await actions.click(xLogin);
    const row = await within(pane()).findByRole("group", { name: "Sign-in method" });
    expect(within(row).getByText("X", { ignore: '[aria-hidden="true"]' })).toBeTruthy();

    await actions.click(list.getByRole("option", { name: /Other login/ }));
    await within(pane()).findByRole("heading", { name: "Other login" });
    await actions.click(within(pane()).getByRole("button", { name: "Edit" }));
    const select = await screen.findByRole("combobox", { name: "Sign-in method" });
    await actions.selectOptions(select, within(select).getByRole("option", { name: "X" }));
    await actions.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(calls(fake, "entrySave")[0]!.args.model.signInEdit).toEqual({ op: "set", provider: "x" });
  });

  it.each([
    { provider: "passkey", label: "Passkey", badge: "Sign in with a passkey" },
    { provider: "password", label: "Password", badge: "Sign in with a password" },
  ] as const)("shows $provider in the list, detail and editor", async ({ provider, label, badge }) => {
    const fake = await openDetail({ ...SIGN_IN_ONLY, signIn: { provider } });
    expect(within(screen.getByRole("listbox")).getByTestId("sign-in-badge").getAttribute("aria-label")).toBe(badge);
    const row = within(pane()).getByRole("group", { name: "Sign-in method" });
    expect(within(row).getByText(label, { ignore: '[aria-hidden="true"]' })).toBeTruthy();
    const actions = user();
    await actions.click(within(pane()).getByRole("button", { name: "Edit" }));
    const select = screen.getByRole("combobox", { name: "Sign-in method" }) as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe(label);
    expect(select.value).toBe(provider);
    const other = provider === "passkey" ? "password" : "passkey";
    await actions.selectOptions(select, other);
    await actions.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")[0]?.args.model.signInEdit).toEqual({ op: "set", provider: other }));
  });

  it("detail_shows_the_provider_and_the_last_use", async () => {
    await openDetail(SIGN_IN_ONLY);
    const row = within(pane()).getByRole("group", { name: "Sign-in method" });
    expect(row.textContent).toContain("Google");
    expect(row.textContent).toContain(`Last used ${formatDate(LAST_USED)}`);
    // A sign-in-only login has no password row.
    expect(within(pane()).queryByRole("group", { name: t("Password") })).toBeNull();
  });

  it("detail_without_a_recorded_use_shows_only_the_provider", async () => {
    await openDetail({ ...SIGN_IN_ONLY, signIn: { provider: "github" } });
    const row = within(pane()).getByRole("group", { name: "Sign-in method" });
    expect(row.textContent).toContain("GitHub");
    expect(row.textContent).not.toContain("Last used");
  });

  it("detail_of_a_login_without_a_method_has_no_sign_in_row", async () => {
    await openDetail({ id: "e-plain", title: "Plain", username: "me", password: "pw", modified: 1 });
    expect(within(pane()).queryByRole("group", { name: "Sign-in method" })).toBeNull();
  });

  it("detail_is_localized", async () => {
    await openDetail(SIGN_IN_ONLY);
    setLanguage("de");
    const row = await within(pane()).findByRole("group", { name: "Anmeldemethode" });
    expect(row.textContent).toContain("Google");
    expect(row.textContent).toContain("Zuletzt verwendet");
  });

  it("sign_in_only_login_shows_a_provider_badge_in_the_list", async () => {
    const fake = backendWith([SIGN_IN_ONLY]);
    await renderMainApp(fake);
    const list = await screen.findByRole("listbox");
    const badge = await within(list).findByTestId("sign-in-badge");
    expect(badge.getAttribute("aria-label")).toBe("Sign in with Google");
    // With nothing better to show, the method is the subtitle too.
    expect(badge.closest("[role=option]")?.querySelector("[data-part='subtitle']")?.textContent).toContain("Sign in with Google");
  });

  it("login_with_a_user_name_keeps_the_subtitle_and_adds_an_icon_badge", async () => {
    const fake = backendWith([{ ...SIGN_IN_ONLY, subtitle: "me@shop.example", username: "me@shop.example" }]);
    await renderMainApp(fake);
    const list = await screen.findByRole("listbox");
    await within(list).findByText("me@shop.example");
    expect(within(list).getByRole("img", { name: "Sign in with Google" })).toBeTruthy();
  });

  it("editor_select_shows_the_stored_method_and_saves_a_change", async () => {
    const fake = backendWith([SIGN_IN_ONLY]);
    await openEdit(fake, SIGN_IN_ONLY.id);
    const select = screen.getByRole("combobox", { name: "Sign-in method" }) as HTMLSelectElement;
    expect(select.value).toBe("google");
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      "None",
      "Google",
      "Facebook",
      "Apple",
      "Microsoft",
      "GitHub",
      "X",
      "Passkey",
      "Password",
    ]);
    await user().selectOptions(select, "x");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(calls(fake, "entrySave")[0]!.args.model.signInEdit).toEqual({ op: "set", provider: "x" });
  });

  it("editor_none_clears_the_method", async () => {
    const fake = backendWith([SIGN_IN_ONLY]);
    await openEdit(fake, SIGN_IN_ONLY.id);
    await user().selectOptions(screen.getByRole("combobox", { name: "Sign-in method" }), "");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(calls(fake, "entrySave")[0]!.args.model.signInEdit).toEqual({ op: "clear" });
  });

  it("editor_save_without_a_pick_leaves_the_method_unchanged", async () => {
    const fake = backendWith([SIGN_IN_ONLY]);
    await openEdit(fake, SIGN_IN_ONLY.id);
    // The browser records another method while the editor is open.
    fake.state.entries.find((e) => e.summary.id === SIGN_IN_ONLY.id)!.summary.signInProvider = "github";
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(calls(fake, "entrySave")[0]!.args.model.signInEdit).toEqual({ op: "unchanged" });
    expect(fake.state.entries.find((e) => e.summary.id === SIGN_IN_ONLY.id)!.summary.signInProvider).toBe("github");
  });
});

describe("Remember how I sign in setting", () => {
  const toggle = () => screen.getByRole("switch", { name: "Remember how I sign in" });

  it("browser_pane_toggle_sends_the_patch_and_follows_the_setting", async () => {
    const { fake } = await renderSettingsApp({}, { pane: "Browser" });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/whether you last signed in with a passkey, a password/)).toBeTruthy();
    await user().click(toggle());
    expect(calls(fake, "settingsUpdate").map((c) => c.args.patch)).toEqual([{ rememberSocialSignIn: false }]);
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
    await fake.changeSettings({ rememberSocialSignIn: true });
    await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  });
});
