import { emit } from "@tauri-apps/api/event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { setLanguage, t } from "../lib/i18n/index.svelte";
import { navigation } from "../lib/stores/navigation.svelte";
import { toasts } from "../lib/stores/toasts.svelte";
import { expectNoAxeViolations } from "../test/axe";
import { backendWith, openEdit, openNew, user } from "../test/editorHelpers";
import { PERSONAL_GROUP_ID, ROOT_GROUP_ID, WORK_GROUP_ID, makeEntry, sessionStatus } from "../test/fixtures";
import { calls, renderMainApp } from "../test/mainApp";
import LoginFormHarness from "../test/LoginFormHarness.svelte";
import { renderWithBackend } from "../test/render";
import { createFakeBackend, type FakeCall } from "../test/fakeBackend";

afterEach(() => {
  vi.useRealTimers();
  setLanguage("en");
});

const field = (label: string) => screen.getByRole("textbox", { name: label }) as HTMLInputElement;
const savedModel = (fake: { calls: { command: string; args: Record<string, any> }[] }) =>
  fake.calls.filter((c) => c.command === "entrySave")[0]?.args.model;

describe("login form", () => {
  it("new_login_form_defaults_group_from_scope", async () => {
    const fake = backendWith();
    await renderMainApp(fake);
    await screen.findByRole("listbox");
    navigation.setScope({ kind: "group", groupId: WORK_GROUP_ID });
    await user().click(await screen.findByRole("button", { name: "New Entry" }));
    await user().click(await screen.findByRole("menuitem", { name: "New Login" }));
    expect(await screen.findByRole("heading", { name: "New Login" })).toBeTruthy();
    expect(calls(fake, "entryNewModel")[0]?.args.groupId).toBe(WORK_GROUP_ID);
    expect(screen.getByRole("button", { name: "Work" })).toBeTruthy();
  });

  it("save_calls_entry_save_with_trimmed_title_and_nonempty_urls", async () => {
    const fake = backendWith([{ id: "e-bank", title: "Old", urls: ["https://a.test", ""], username: "me", modified: 1 }]);
    await openEdit(fake, "e-bank");
    const title = field("Title");
    await user().clear(title);
    await user().type(title, "  Bank ");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    const model = savedModel(fake);
    expect(model.title).toBe("Bank");
    expect(model.urls).toEqual(["https://a.test"]);
  });

  it("login_without_title_blocks_save", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(calls(fake, "entrySave")).toHaveLength(0);
    expect(navigation.editModel).not.toBeNull();
  });

  it("address_without_title_saves_and_the_backend_applies_the_label_fallback", async () => {
    const fake = backendWith();
    await openNew(fake, "address");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(calls(fake, "entrySave")).toHaveLength(1);
    expect(fake.state.entries.at(-1)?.summary.title).toBe("Home");
  });

  it("shows the backend fallback for an unlabeled address without dirtying the editor", async () => {
    const fake = backendWith();
    const newModel = fake.handlers.entryNewModel;
    fake.handlers.entryNewModel = async (args) => {
      const model = await newModel(args);
      if (model.address) model.address.label = "";
      return model;
    };
    await openNew(fake, "address");
    const label = screen.getByRole("combobox", { name: "Label" }) as HTMLSelectElement;
    expect(label.selectedOptions[0]?.textContent).toBe("Other");
    expect(calls(fake, "appSetEditorDirty")).toHaveLength(0);
  });

  it("password_field_accepts_value_from_generator_callback", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    const model = await (async () => {
      fake.install();
      return api.entryNewModel("login", null);
    })();
    renderWithBackend(LoginFormHarness, { model }, fake);
    await user().click(screen.getByRole("button", { name: "Generate" }));
    await user().click(screen.getByRole("button", { name: "Use abc" }));
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("abc");
  });

  it("totp_and_other_invalid_input_show_one_inline_form_error_without_a_toast", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().type(screen.getByLabelText("One-time password"), "not-a-secret");
    fake.state.saveFailure = "invalidInput";
    await user().click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t("Invalid input"));
    expect(toasts.items).toHaveLength(0);
    expect(navigation.editModel).not.toBeNull();
  });

  it("custom_fields_add_remove_and_protected_toggle", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().click(screen.getByRole("button", { name: "Add field" }));
    await user().type(screen.getByRole("textbox", { name: "Field name" }), "PIN");
    await user().type(screen.getByLabelText("Field value"), "1234");
    expect(screen.getByLabelText("Field value").getAttribute("type")).toBe("text");
    await user().click(screen.getByRole("switch", { name: "Protected" }));
    expect(screen.getByLabelText("Field value").getAttribute("type")).toBe("password");
    await user().click(screen.getByRole("button", { name: "Add field" }));
    expect(screen.getAllByRole("textbox", { name: "Field name" })).toHaveLength(2);
    await user().click(screen.getAllByRole("button", { name: "Remove" })[1]!);
    expect(screen.getAllByRole("textbox", { name: "Field name" })).toHaveLength(1);
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake).customFields).toEqual([{ key: "PIN", value: "1234", protected: true }]);
  });

  it("favorite_toggle_and_group_picker_change_the_saved_model", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().click(screen.getByRole("switch", { name: "Favorite" }));
    await user().click(screen.getByRole("button", { name: "Personal" }));
    const picker = await screen.findByRole("dialog", { name: "Group" });
    await user().click(picker.querySelector(`[role="treeitem"][data-id="${WORK_GROUP_ID}"]`)!);
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({ favorite: true, groupId: WORK_GROUP_ID });
  });
});

describe("other entry types", () => {
  it("address_label_options_home_work_other", async () => {
    const fake = backendWith();
    await openNew(fake, "address");
    const select = screen.getByRole("combobox", { name: "Label" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["Home", "Work", "Other"]);
    expect(screen.getAllByRole("textbox").length).toBeGreaterThanOrEqual(13);
  });

  it("address_form_has_fourteen_fields_that_map_to_the_model", async () => {
    const fake = backendWith();
    await openNew(fake, "address");
    const labels = ["Full Name", "Given Name", "Family Name", "Organization", "Address Line 1", "Address Line 2", "City", "Region", "Postal Code", "Country Code", "Country", "Phone", "Email"];
    for (const label of labels) await user().type(field(label), `v-${label}`);
    await user().selectOptions(screen.getByRole("combobox", { name: "Label" }), "Work");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    const address = savedModel(fake).address;
    expect(Object.keys(address)).toHaveLength(14);
    expect(address).toMatchObject({ label: "Work", fullName: "v-Full Name", countryCode: "v-Country Code", countryName: "v-Country", email: "v-Email" });
  });

  it("card_form_fields_map_to_card_edit", async () => {
    const fake = backendWith();
    await openNew(fake, "card");
    await user().type(field("Title"), "Visa");
    await user().type(field("Cardholder name"), "A B");
    await user().type(screen.getByLabelText("Number"), "4111");
    await user().type(field("Expiry"), "12/30");
    await user().type(screen.getByLabelText("Security code"), "123");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake).card).toEqual({ holder: "A B", number: "4111", expiry: "12/30", cvv: "123" });
  });
});

describe("show password", () => {
  it("show_password_turns_off_when_the_window_hides_or_minimises", async () => {
    mockWindows("main");
    const fake = backendWith([{ id: "e-bank", title: "Bank", password: "hunter2-secret", modified: 1 }]);
    await openEdit(fake, "e-bank");
    const password = () => screen.getByLabelText("Password") as HTMLInputElement;
    await user().click(screen.getByRole("button", { name: "Show password" }));
    expect(password().type).toBe("text");

    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(password().type).toBe("password"));
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

    await user().click(screen.getByRole("button", { name: "Show password" }));
    expect(password().type).toBe("text");
    fake.state.minimized = true;
    await emit("tauri://resize", { width: 1, height: 1 });
    await waitFor(() => expect(password().type).toBe("password"));
    expect(screen.getByRole("button", { name: "Show password" })).toBeTruthy();
  });
});

describe("replacing an open editor", () => {
  async function chooseNew(item: string) {
    await user().click(screen.getByRole("button", { name: "New Entry" }));
    await user().click(await screen.findByRole("menuitem", { name: item }));
  }

  it("new_editor_over_dirty_editor_asks_discard_confirmation", async () => {
    await openNew(backendWith(), "login");
    await user().type(field("Title"), "unsaved");
    await chooseNew("New Address");
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    expect(navigation.editModel?.title).toBe("unsaved");
    expect(navigation.editModel?.entryType).toBe("login");
    await user().click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(navigation.editModel?.entryType).toBe("address"));
    expect(screen.getByRole("heading", { name: "New Address" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keep_editing_leaves_the_dirty_editor_and_drops_the_request", async () => {
    await openNew(backendWith(), "login");
    await user().type(field("Title"), "unsaved");
    await chooseNew("New Address");
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user().click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(navigation.editModel?.entryType).toBe("login");
    expect(navigation.pendingModel).toBeNull();
    expect(field("Title").value).toBe("unsaved");
    // A later plain cancel must not open the dropped request.
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    await user().click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }));
    expect(navigation.editModel).toBeNull();
  });

  it("a_clean_editor_is_replaced_at_once", async () => {
    await openNew(backendWith(), "login");
    await chooseNew("New Address");
    await waitFor(() => expect(navigation.editModel?.entryType).toBe("address"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("edit_over_a_dirty_editor_goes_through_the_same_request", async () => {
    await openNew(backendWith(), "login");
    await user().type(field("Title"), "unsaved");
    const other = await api.entryNewModel("card", null);
    navigation.requestOpenEditor(other);
    expect(await screen.findByRole("dialog", { name: "Discard changes?" })).toBeTruthy();
    expect(navigation.editModel?.entryType).toBe("login");
  });
});

describe("editor dirty report", () => {
  const reported = (fake: { calls: FakeCall[] }) =>
    calls(fake, "appSetEditorDirty").map((c) => c.args.dirty);

  it("reports_true_once_when_the_editor_becomes_dirty_and_false_when_it_is_clean_again", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    expect(reported(fake)).toEqual([]);
    await user().type(field("Title"), "ab");
    await waitFor(() => expect(reported(fake)).toEqual([true]));
    await user().clear(field("Title"));
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
  });

  it("reports_false_after_save", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await waitFor(() => expect(reported(fake)).toEqual([true]));
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
  });

  it.each(["Meta", "Control"])("saves with %s+S and resets the dirty report", async (modifier) => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().keyboard(`{${modifier}>}s{/${modifier}}`);
    await waitFor(() => expect(savedModel(fake)?.title).toBe("Bank"));
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
  });

  it("reports_false_after_a_discarded_cancel", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "x");
    await waitFor(() => expect(reported(fake)).toEqual([true]));
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    await user().click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
  });

  it("reports_false_on_lock", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "x");
    await waitFor(() => expect(reported(fake)).toEqual([true]));
    await fake.emit("sessionChanged", sessionStatus("locked"));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
  });

  it("reports_false_when_discard_replaces_the_dirty_editor_with_a_clean_one", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "unsaved");
    await waitFor(() => expect(reported(fake)).toEqual([true]));
    navigation.requestOpenEditor(await api.entryNewModel("card", null));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user().click(within(dialog).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(navigation.editModel?.entryType).toBe("card"));
    await waitFor(() => expect(reported(fake)).toEqual([true, false]));
    // The replacement editor is clean, so nothing more goes out.
    expect(reported(fake)).toEqual([true, false]);
  });

  it("a_clean_editor_reports_nothing_when_closed", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(navigation.editModel).toBeNull();
    expect(reported(fake)).toEqual([]);
  });
});

describe("editor lifecycle", () => {
  it("edit_model_cleared_on_cancel_save_and_lock", async () => {
    // Cancel (clean)
    let fake = backendWith();
    await openNew(fake, "login");
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(navigation.editModel).toBeNull();
    expect(navigation.presentation).toBe("browse");
    // Save
    navigation.openEditor(await api.entryNewModel("login", null));
    await user().type(await screen.findByRole("textbox", { name: "Title" }), "Bank");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    // Lock
    navigation.openEditor(await api.entryNewModel("login", null));
    await screen.findByRole("textbox", { name: "Title" });
    await fake.emit("sessionChanged", sessionStatus("locked"));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fake = backendWith();
  });

  it("the_password_is_gone_from_the_store_and_dom_after_close", async () => {
    const fake = backendWith([{ id: "e-bank", title: "Bank", password: "hunter2-secret", modified: 1 }]);
    await openEdit(fake, "e-bank");
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("hunter2-secret");
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(navigation.editModel).toBeNull();
    expect(JSON.stringify(navigation)).not.toContain("hunter2-secret");
    expect(document.body.innerHTML).not.toContain("hunter2-secret");
  });

  it("dirty_cancel_asks_confirmation_and_clean_cancel_does_not", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(navigation.editModel).toBeNull();

    navigation.openEditor(await api.entryNewModel("login", null));
    await user().type(await screen.findByRole("textbox", { name: "Title" }), "x");
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user().click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(navigation.editModel).not.toBeNull();
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    await user().click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }));
    expect(navigation.editModel).toBeNull();
    expect(calls(fake, "entrySave")).toHaveLength(0);
  });

  it("typing_and_deleting_back_to_the_original_is_not_dirty", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "x");
    await user().clear(field("Title"));
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(navigation.editModel).toBeNull();
  });

  it("mod_enter_saves_and_escape_cancels", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await fireEvent.keyDown(field("Title"), { key: "Escape" });
    expect(navigation.editModel).toBeNull();

    navigation.openEditor(await api.entryNewModel("login", null));
    const title = await screen.findByRole("textbox", { name: "Title" });
    await user().type(title, "Bank");
    await fireEvent.keyDown(title, { key: "Enter", metaKey: true });
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    await waitFor(() => expect(navigation.editModel).toBeNull());
  });

  it("saving_disables_buttons_and_prevents_double_submit", async () => {
    const fake = backendWith();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const original = fake.handlers.entrySave;
    fake.handlers.entrySave = async (args) => {
      await gate;
      return original(args);
    };
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(field("Title"), { key: "Enter", ctrlKey: true });
    release();
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(calls(fake, "entrySave")).toHaveLength(1);
  });

  it("successful_save_selects_saved_id_and_returns_to_browse", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(navigation.presentation).toBe("browse"));
    const created = fake.state.entries.at(-1)!;
    expect(navigation.selectedId).toBe(created.summary.id);
    expect(await screen.findByRole("heading", { name: "Bank" })).toBeTruthy();
  });

  it("an_inline_save_error_receives_focus", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    fake.state.saveFailure = "invalidInput";
    await user().click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });

  it("other_save_failures_go_to_a_toast_and_keep_the_editor", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    fake.state.saveFailure = "io";
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toasts.items.length).toBe(1));
    expect(navigation.editModel).not.toBeNull();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("selecting_another_row_keeps_the_editor_open", async () => {
    const fake = backendWith();
    await openNew(fake, "login");
    await user().type(field("Title"), "Bank");
    navigation.select("e-github");
    expect(navigation.editModel).not.toBeNull();
    expect((field("Title")).value).toBe("Bank");
  });

  it("editor_passes_axe", async () => {
    const fake = backendWith();
    fake.state.drafts["e-github"] = [{ id: "d1", savedAt: 1_700_000_000_000, notes: "draft" }];
    const { container } = await openNew(fake, "login");
    await expectNoAxeViolations(container);
    for (const type of ["address", "card", "notes", "files"] as const) {
      navigation.closeEditor();
      navigation.openEditor(await api.entryNewModel(type, null));
      await screen.findByRole("textbox", { name: "Title" });
      await expectNoAxeViolations(container);
    }
  });

  it("editor_with_a_draft_banner_passes_axe", async () => {
    const fake = backendWith([{ id: "e-note", title: "Memo", entryType: "notes", notes: "x", modified: 1 }]);
    fake.state.drafts["e-note"] = [{ id: "d1", savedAt: 1_700_000_000_000, notes: "draft" }];
    const { container } = await openEdit(fake, "e-note");
    await screen.findByRole("region", { name: "Draft found" });
    await expectNoAxeViolations(container);
  });
});

describe("list actions on the entry open in the editor", () => {
  async function editing(): Promise<ReturnType<typeof backendWith>> {
    const fake = backendWith([{ id: "e-bank", title: "Bank", password: "pw", modified: 1 }]);
    await openEdit(fake, "e-bank");
    return fake;
  }
  const row = () => within(screen.getByRole("listbox")).getByRole("option", { name: /Bank/ });

  it("move_restore_and_delete_are_disabled_in_the_menu_for_the_edited_entry", async () => {
    const fake = await editing();
    await fireEvent.contextMenu(row());
    for (const name of ["Move to…", "Delete"]) {
      expect(screen.getByRole("menuitem", { name }).getAttribute("aria-disabled"), name).toBe("true");
    }
    // Another entry's menu is unaffected.
    await fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await fireEvent.contextMenu(within(screen.getByRole("listbox")).getByRole("option", { name: /GitHub/ }));
    expect(screen.getByRole("menuitem", { name: "Delete" }).getAttribute("aria-disabled")).toBeNull();
    expect(calls(fake, "entryDelete")).toHaveLength(0);
  });

  it("the_delete_key_and_dragging_do_nothing_for_the_edited_entry", async () => {
    const fake = await editing();
    const bank = row();
    expect(bank.getAttribute("draggable")).toBe("false");
    (screen.getByRole("listbox") as HTMLElement).focus();
    await user().click(bank);
    await user().keyboard("{Delete}");
    expect(calls(fake, "entryDelete")).toHaveLength(0);
    expect(screen.queryByRole("dialog", { name: /Delete/ })).toBeNull();
    expect(navigation.editModel?.id).toBe("e-bank");
  });

  it("after_the_editor_closes_the_entry_can_be_deleted_again", async () => {
    const fake = await editing();
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    await fireEvent.contextMenu(row());
    await user().click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(calls(fake, "entryDelete")).toHaveLength(1));
  });
});

// What the editor does when the vault changes under it: unsaved edits are never lost to a change in
// the vault, and a deleted entry is saved back only by an explicit "Restore and save".
describe("the vault changing under the editor", () => {
  async function editing(groupId = WORK_GROUP_ID, dirty = true) {
    const fake = backendWith([{ id: "e-bank", title: "Bank", groupId, modified: 1 }]);
    await openEdit(fake, "e-bank");
    if (dirty) await user().type(field("Title"), " draft");
    return fake;
  }
  const alertText = () => screen.queryByRole("alert")?.textContent ?? null;
  const notice = () => screen.queryByTestId("editor-notice")?.textContent ?? null;
  const GROUP_GONE = "The group of this item was deleted. Choose another group to save it.";
  const ITEM_DELETED = "This item is in Deleted. Saving restores it to the selected group.";
  const ITEM_PURGED = "This item was permanently deleted. Saving creates a new item with your changes; its attachments and passkey are not carried over.";
  const entryOf = (fake: { state: { entries: { summary: { id: string } }[] } }, id: string) =>
    fake.state.entries.find((e) => e.summary.id === id);

  it("a_clean_editor_of_a_purged_entry_closes_with_a_notice", async () => {
    const fake = await editing(WORK_GROUP_ID, false);
    await fake.handlers.entryDelete({ id: "e-bank" });
    await fake.handlers.entryEmptyBin({});
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(toasts.items.map((x) => x.text)).toContain("This item was deleted, so its editor was closed.");
    expect(calls(fake, "entrySave")).toHaveLength(0);
  });

  it("a_dirty_editor_of_a_purged_entry_keeps_the_draft_until_it_is_saved_as_a_new_item_or_discarded", async () => {
    const fake = await editing();
    await fake.handlers.entryDelete({ id: "e-bank" });
    await fake.handlers.entryEmptyBin({});
    await waitFor(() => expect(notice()).toBe(ITEM_PURGED));
    expect(navigation.editModel).not.toBeNull();
    expect(field("Title").value).toBe("Bank draft");
    expect(toasts.items.map((x) => x.text)).not.toContain("This item was deleted, so its editor was closed.");
    // Cancel asks before the draft is lost.
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("dialog", { name: "Discard changes?" })).toBeTruthy();
    await user().click(screen.getByRole("button", { name: "Keep editing" }));
    expect(navigation.editModel).not.toBeNull();
    // Save creates a new item from the draft in the group the editor shows.
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({ id: null, title: "Bank draft", groupId: WORK_GROUP_ID, restore: false });
    expect(fake.state.entries.map((e) => e.model.title)).toContain("Bank draft");
    await waitFor(() => expect(navigation.editModel).toBeNull());
  });

  it("a_purged_entry_draft_with_a_queued_attachment_removal_saves_as_a_new_item_without_the_old_files", async () => {
    const fake = backendWith([
      {
        id: "e-bank",
        title: "Bank",
        groupId: WORK_GROUP_ID,
        modified: 1,
        attachments: [{ name: "a.txt", size: 1 }],
        passkey: { relyingParty: "bank.test", username: "ann", created: 1, usable: true },
      },
    ]);
    await openEdit(fake, "e-bank");
    // The user queues the removal of the existing file and edits the title.
    await user().click(screen.getByRole("button", { name: "Remove" }));
    await user().type(field("Title"), " draft");
    await fake.handlers.entryDelete({ id: "e-bank" });
    await fake.handlers.entryEmptyBin({});
    await waitFor(() => expect(notice()).toBe(ITEM_PURGED));
    expect(ITEM_PURGED).toContain("attachments and passkey are not carried over");
    // The form no longer offers what no longer exists.
    expect(screen.queryByText("a.txt")).toBeNull();
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({
      id: null,
      title: "Bank draft",
      attachments: [],
      attachmentOps: [],
      passkey: null,
      removePasskey: false,
      passkeyRef: null,
    });
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(fake.state.entries.map((e) => e.model.title)).toContain("Bank draft");
    expect(toasts.items.map((x) => x.text)).toEqual([]);
  });

  it("discarding_the_draft_of_a_purged_entry_is_an_explicit_choice", async () => {
    const fake = await editing();
    await fake.handlers.entryDelete({ id: "e-bank" });
    await fake.handlers.entryEmptyBin({});
    await waitFor(() => expect(notice()).toBe(ITEM_PURGED));
    await user().click(screen.getByRole("button", { name: "Cancel" }));
    await user().click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(navigation.editModel).toBeNull());
    expect(calls(fake, "entrySave")).toHaveLength(0);
  });

  it("a_deleted_group_keeps_the_draft_and_refuses_to_save_until_another_group_is_chosen", async () => {
    const fake = await editing();
    await fake.handlers.groupDelete({ id: WORK_GROUP_ID });
    await waitFor(() => expect(alertText()).toBe(GROUP_GONE));
    expect(field("Title").value).toBe("Bank draft");
    expect(navigation.editModel).not.toBeNull();
    await user().click(screen.getByRole("button", { name: "Restore and save" }));
    expect(calls(fake, "entrySave")).toHaveLength(0);
    expect(navigation.editModel?.title).toBe("Bank draft");
    // Choosing a live group lifts the refusal; "Restore and save" brings the entry out of the bin.
    await user().click(screen.getByRole("button", { name: "Deleted" }));
    const picker = await screen.findByRole("dialog", { name: "Group" });
    await user().click(picker.querySelector(`[role="treeitem"][data-id="${PERSONAL_GROUP_ID}"]`)!);
    await waitFor(() => expect(alertText()).toBeNull());
    await user().click(screen.getByRole("button", { name: "Restore and save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({ title: "Bank draft", groupId: PERSONAL_GROUP_ID, restore: true });
    expect(entryOf(fake, "e-bank")).toMatchObject({ summary: { inRecycleBin: false } });
  });

  it("an_entry_deleted_under_the_editor_is_saved_back_only_by_the_explicit_restore_and_save", async () => {
    const fake = await editing();
    await fake.handlers.entryDelete({ id: "e-bank" });
    await waitFor(() => expect(notice()).toBe(ITEM_DELETED));
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(field("Title").value).toBe("Bank draft");
    await user().click(screen.getByRole("button", { name: "Restore and save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    // The destination is the group the editor shows (the original one), chosen explicitly.
    expect(savedModel(fake)).toMatchObject({ id: "e-bank", groupId: WORK_GROUP_ID, restore: true });
    expect(entryOf(fake, "e-bank")).toMatchObject({ summary: { inRecycleBin: false, groupId: WORK_GROUP_ID } });
  });

  it("a_recycled_root_entry_can_be_restored_to_its_root_without_any_other_group", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    fake.state.groups = fake.state.groups.filter((g) => g.isRecycleBin);
    fake.state.entries.push(makeEntry({ id: "e-root", title: "Root item", groupId: ROOT_GROUP_ID, modified: 1 }));
    await openEdit(fake, "e-root");
    await user().type(field("Title"), " draft");
    await fake.handlers.entryDelete({ id: "e-root" });
    await waitFor(() => expect(notice()).toBe(ITEM_DELETED));
    expect(alertText()).toBeNull();
    await user().click(screen.getByRole("button", { name: "Restore and save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({ id: "e-root", groupId: ROOT_GROUP_ID, restore: true });
    expect(entryOf(fake, "e-root")).toMatchObject({ summary: { inRecycleBin: false, groupId: ROOT_GROUP_ID } });
  });

  it("a_save_that_loses_the_race_with_a_delete_is_refused_and_the_editor_catches_up", async () => {
    const fake = await editing();
    // The entry is recycled without the editor hearing about it (the event is still in flight).
    const entry = entryOf(fake, "e-bank") as unknown as { summary: { inRecycleBin: boolean; groupId: string } };
    entry.summary.inRecycleBin = true;
    await user().click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls(fake, "entrySave")).toHaveLength(1));
    expect(savedModel(fake)).toMatchObject({ restore: false });
    // Refused by the backend: nothing was restored, the draft stays and the editor now says why.
    expect(entry.summary.inRecycleBin).toBe(true);
    await waitFor(() => expect(notice()).toBe(ITEM_DELETED));
    expect(navigation.editModel?.title).toBe("Bank draft");
    expect(screen.getByRole("button", { name: "Restore and save" })).toBeTruthy();
  });

  it("the_backend_refuses_a_save_into_a_removed_group_as_well", async () => {
    const fake = await editing();
    await fake.handlers.groupDelete({ id: WORK_GROUP_ID });
    const model = { ...structuredClone(fake.state.entries[0]!.model), groupId: WORK_GROUP_ID, restore: true };
    await expect(Promise.resolve().then(() => fake.handlers.entrySave({ model }))).rejects.toMatchObject({ code: "notFound" });
  });

  it("a_new_entry_aimed_at_a_deleted_group_is_refused_too", async () => {
    const fake = backendWith();
    await openNew(fake, "login", WORK_GROUP_ID);
    await user().type(field("Title"), "Fresh");
    await fake.handlers.groupDelete({ id: WORK_GROUP_ID });
    await waitFor(() => expect(alertText()).toBe(GROUP_GONE));
    await user().click(screen.getByRole("button", { name: "Save" }));
    expect(calls(fake, "entrySave")).toHaveLength(0);
    expect(field("Title").value).toBe("Fresh");
  });
});
