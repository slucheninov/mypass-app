// The vault shell beyond the panes themselves: the footer bar, the automatic hiding of the sidebar
// and the live codes, sections, subtitles and warning glyphs of the list.
import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENTRY_MIME } from "../lib/dnd";
import { navigation } from "../lib/stores/navigation.svelte";
import { expectNoAxeViolations } from "../test/axe";
import { dropPayload } from "../test/dnd";
import { createFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { BIN_GROUP_ID, FIXTURE_CARD_CVV, FIXTURE_CARD_NUMBER, makeEntry, type EntrySpec } from "../test/fixtures";
import { calls, renderMainApp } from "../test/mainApp";

const WIDE = window.innerWidth;

async function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  await fireEvent(window, new Event("resize"));
}

afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  localStorage.clear();
  await setWidth(WIDE);
});

function backend(extra: EntrySpec[] = []): FakeBackend {
  const fake = createFakeBackend({ session: "unlocked" });
  for (const spec of extra) fake.state.entries.push(makeEntry(spec));
  return fake;
}

async function open(fake: FakeBackend = backend()) {
  await renderMainApp(fake);
  await screen.findByRole("listbox");
  // By text: a collapsed sidebar is inert, so it has no roles, but it is still filled.
  await waitFor(() => expect(screen.getByTestId("split-first").textContent).toContain("Personal"));
  return { fake, user: userEvent.setup() };
}

const list = () => screen.getByRole("listbox");
const option = (name: RegExp) => within(list()).getByRole("option", { name });
const subtitle = (name: RegExp) => option(name).querySelector("[data-part='subtitle']")?.textContent?.trim();
const sidebarHidden = () => screen.getByTestId("split-first").inert;
const card = (over: Partial<NonNullable<EntrySpec["card"]>> = {}) => ({
  holder: "Ann Example",
  number: FIXTURE_CARD_NUMBER,
  expiry: "12/40",
  cvv: FIXTURE_CARD_CVV,
  ...over,
});

describe("footer bar", () => {
  it("deleted_opens_the_bin_and_says_it_is_the_current_place", async () => {
    const { user } = await open();
    const deleted = screen.getByRole("button", { name: /^Deleted/ });
    expect(deleted.getAttribute("aria-current")).toBeNull();
    await user.click(deleted);
    expect(navigation.scope).toEqual({ kind: "category", category: "deleted" });
    await waitFor(() => expect(deleted.getAttribute("aria-current")).toBe("page"));
  });

  it("the_bar_moves_under_the_list_while_the_sidebar_is_hidden", async () => {
    const { user, fake } = await open();
    const inList = () => document.querySelector<HTMLElement>('[data-pane="list"] [data-testid="vault-footer"]');
    expect(inList()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Hide sidebar" }));
    const bar = inList();
    expect(bar).not.toBeNull();
    // It keeps doing everything the bar in the sidebar does, the drop included.
    await dropPayload(within(bar!).getByRole("button", { name: /^Deleted/ }), ENTRY_MIME, "e-github");
    await waitFor(() => expect(calls(fake, "entryDelete")[0]?.args).toEqual({ id: "e-github" }));
    await user.click(within(bar!).getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(calls(fake, "appOpenSettings")).toHaveLength(1));
    await user.click(within(bar!).getByRole("button", { name: "Lock" }));
    await waitFor(() => expect(calls(fake, "vaultLock")).toHaveLength(1));
  });
});

describe("narrow window", () => {
  it("hides_the_sidebar_below_900_px_and_brings_it_back_without_touching_the_choice", async () => {
    await open();
    expect(sidebarHidden()).toBe(false);
    await setWidth(899);
    await waitFor(() => expect(sidebarHidden()).toBe(true));
    expect(localStorage.getItem("layout.sidebarCollapsed")).toBeNull();
    await setWidth(900);
    await waitFor(() => expect(sidebarHidden()).toBe(false));
  });

  it("keyboard_focus_leaves_the_sidebar_before_it_hides", async () => {
    await open();
    const sidebar = screen.getByTestId("split-first");
    // Where the focus is when the sidebar turns inert: a browser drops it to the body from inside.
    let inside: boolean | null = null;
    let inert = false;
    Object.defineProperty(sidebar, "inert", {
      get: () => inert,
      set(value: boolean) {
        if (value) inside = sidebar.contains(document.activeElement);
        inert = value;
      },
    });
    within(sidebar).getByRole("button", { name: "Settings" }).focus();
    await setWidth(899);
    await waitFor(() => expect(sidebarHidden()).toBe(true));
    expect(inside).toBe(false);
    expect(document.activeElement).toBe(list());
  });

  it("focus_outside_the_sidebar_stays_where_it_is_when_it_hides", async () => {
    await open();
    screen.getByRole("searchbox").focus();
    await setWidth(899);
    await waitFor(() => expect(sidebarHidden()).toBe(true));
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  });

  it("the_toggle_opens_it_for_the_moment_only", async () => {
    const { user } = await open();
    await setWidth(820);
    await user.click(await screen.findByRole("button", { name: "Show sidebar" }));
    expect(sidebarHidden()).toBe(false);
    expect(localStorage.getItem("layout.sidebarCollapsed")).toBeNull();
    await setWidth(1200);
    await setWidth(820);
    await waitFor(() => expect(sidebarHidden()).toBe(true));
  });

  it("a_sidebar_hidden_by_the_user_stays_hidden_when_the_window_grows", async () => {
    localStorage.setItem("layout.sidebarCollapsed", "true");
    await open();
    await setWidth(820);
    await setWidth(1200);
    expect(sidebarHidden()).toBe(true);
  });
});

describe("codes view", () => {
  const codes = { kind: "category", category: "codes" } as const;
  /** Every request for a live code, whichever command carries it. */
  const asked = (fake: FakeBackend) => fake.calls.filter((c) => c.command.startsWith("entryTotp"));

  it("shows_a_live_code_only_there_and_copies_it_on_click", async () => {
    const { user, fake } = await open();
    expect(screen.queryByTestId("row-code")).toBeNull();
    expect(asked(fake)).toHaveLength(0);
    navigation.setScope(codes);
    const code = await screen.findByTestId("row-code");
    await waitFor(() => expect(code.textContent?.trim()).toBe("123 456"));
    await user.click(code);
    // The copy goes through the backend, which owns the clipboard and its clearing.
    await waitFor(() => expect(calls(fake, "entryCopy")[0]?.args).toEqual({ id: "e-github", field: { kind: "totp" } }));
  });

  it("the_row_menu_copies_the_code_from_the_keyboard", async () => {
    const { user, fake } = await open();
    navigation.setScope(codes);
    await screen.findByTestId("row-code");
    await fireEvent.contextMenu(option(/GitHub/));
    await user.click(await screen.findByRole("menuitem", { name: "Copy code" }));
    await waitFor(() => expect(calls(fake, "entryCopy")[0]?.args).toEqual({ id: "e-github", field: { kind: "totp" } }));
  });

  it("a_code_that_cannot_be_made_leaves_the_row_without_one_and_without_a_toast", async () => {
    const fake = backend();
    fake.handlers.entryTotps = ({ ids }) => ids.map(() => null);
    await open(fake);
    navigation.setScope(codes);
    const code = await screen.findByTestId("row-code");
    await waitFor(() => expect(asked(fake)).toHaveLength(1));
    expect(code.textContent?.trim()).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("codes_leave_the_page_with_the_view_and_with_a_lock", async () => {
    const { fake } = await open();
    navigation.setScope(codes);
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    await fake.emit("sessionChanged", { ...fake.state.session, state: "locked" });
    await waitFor(() => expect(screen.queryByTestId("row-code")).toBeNull());
    expect(document.body.textContent).not.toContain("123 456");
  });

  const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  async function setHidden(hidden: boolean) {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: hidden ? "hidden" : "visible" });
    await fireEvent(document, new Event("visibilitychange"));
  }

  it("a_deleted_row_never_asks_for_its_code_while_the_codes_are_loading", async () => {
    const { fake } = await open(backend([{ id: "e-bin", title: "Old bank", modified: 1, hasTotp: true, groupId: BIN_GROUP_ID, inRecycleBin: true }]));
    navigation.setScope({ kind: "category", category: "deleted" });
    await waitFor(() => expect(option(/Old bank/)).toBeTruthy());
    const answer = fake.handlers.entryList;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.handlers.entryList = async (args) => {
      await gate;
      return answer(args);
    };
    navigation.setScope(codes);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(option(/Old bank/)).toBeTruthy();
    expect(screen.queryByTestId("row-code")).toBeNull();
    expect(asked(fake)).toHaveLength(0);
    release();
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    expect(screen.queryByRole("option", { name: /Old bank/ })).toBeNull();
    expect(JSON.stringify(asked(fake).map((c) => c.args))).not.toContain("e-bin");
  });

  it("hides_a_removed_rows_code_while_refreshing_the_codes_view", async () => {
    const { fake } = await open();
    navigation.setScope(codes);
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    const answer = fake.handlers.entryList;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.handlers.entryList = async (args) => {
      await gate;
      return answer(args);
    };
    const login = fake.state.entries.find((entry) => entry.summary.id === "e-github")!;
    login.summary.inRecycleBin = true;
    login.summary.groupId = BIN_GROUP_ID;
    try {
      await fake.emit("vaultChanged", null);
      expect(document.body.textContent).not.toContain("123 456");
    } finally {
      release();
    }
    await waitFor(() => expect(screen.queryByTestId("row-code")).toBeNull());
  });

  it("codes_stop_and_go_while_the_window_is_hidden_and_come_back_with_it", async () => {
    fakeTime();
    const { fake } = await open();
    navigation.setScope(codes);
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    const before = asked(fake).length;
    await setHidden(true);
    expect(screen.getByTestId("row-code").textContent?.trim()).toBe("");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asked(fake)).toHaveLength(before);
    await setHidden(false);
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    expect(asked(fake)).toHaveLength(before + 1);
  });

  it("an_expired_code_goes_before_its_replacement_arrives", async () => {
    fakeTime();
    const { fake } = await open();
    navigation.setScope(codes);
    await waitFor(() => expect(screen.getByTestId("row-code").textContent).toContain("123 456"));
    const never = new Promise<never>(() => {});
    fake.handlers.entryTotps = () => never;
    await vi.advanceTimersByTimeAsync(12_000);
    await waitFor(() => expect(asked(fake)).toHaveLength(2));
    expect(screen.getByTestId("row-code").textContent?.trim()).toBe("");
  });

  it("passes_axe", async () => {
    await open();
    navigation.setScope(codes);
    await screen.findByTestId("row-code");
    await expectNoAxeViolations(document.body);
  });
});

describe("card rows", () => {
  it("show_the_last_four_and_the_expiry_but_never_the_number_or_the_code", async () => {
    await open(backend([{ id: "e-c1", title: "Blue card", entryType: "card", card: card(), modified: 1 }]));
    expect(subtitle(/Blue card/)).toBe(`•••• ${FIXTURE_CARD_NUMBER.slice(-4)} · 12/40`);
    expect(within(option(/Blue card/)).queryByTestId("row-warning")).toBeNull();
    expect(document.body.innerHTML).not.toContain(FIXTURE_CARD_NUMBER);
    expect(document.body.innerHTML).not.toContain(FIXTURE_CARD_CVV);
  });

  it("an_expired_card_says_so_and_carries_the_warning_glyph", async () => {
    await open(backend([{ id: "e-c2", title: "Old card", entryType: "card", card: card({ expiry: "01/20" }), modified: 1 }]));
    expect(subtitle(/Old card/)).toContain("Expired");
    expect(within(option(/Old card/)).getByTestId("row-warning").getAttribute("aria-label")).toBe("Expired");
  });
});

describe("subtitles", () => {
  it("fall_back_to_the_type_so_every_row_has_two_lines", async () => {
    await open(backend([{ id: "e-n1", title: "Bare note", entryType: "notes", modified: 1 }]));
    expect(subtitle(/Bare note/)).toBe("Note");
  });

  it("say_what_is_wrong_in_the_security_view", async () => {
    await open(backend([{ id: "e-w", title: "Shaky", subtitle: "ann", flags: ["weak", "reused"], modified: 1 }]));
    expect(subtitle(/Shaky/)).toBe("ann");
    navigation.setScope({ kind: "category", category: "security" });
    await waitFor(() => expect(subtitle(/Shaky/)).toBe("Weak password, Reused password"));
  });
});

describe("sections", () => {
  const many: EntrySpec[] = ["Alder", "Birch", "Cedar", "Dogwood", "Elm", "Fir", "Hazel"].map((title, i) => ({
    id: `e-t${i}`,
    title,
    modified: 1,
  }));

  it("a_long_list_gets_letter_headings_and_a_flat_one_does_not", async () => {
    const { user } = await open(backend(many));
    const headings = () => [...list().querySelectorAll("[data-part='section']")].map((h) => h.textContent?.trim());
    await waitFor(() => expect(headings().slice(0, 3)).toEqual(["A", "B", "C"]));
    // Every option is still there for the keyboard, in the same order as without headings.
    expect(within(list()).getAllByRole("option").map((o) => o.querySelector("[data-part='title']")?.textContent).slice(0, 2)).toEqual([
      "Alder",
      "Birch",
    ]);
    await expectNoAxeViolations(list());
    await user.type(screen.getByRole("searchbox"), "Alder");
    await waitFor(() => expect(headings()).toEqual([]));
  });
});

describe("empty states", () => {
  it("offer_the_one_useful_action", async () => {
    const { user, fake } = await open();
    navigation.setScope({ kind: "category", category: "people" });
    const empty = await screen.findByTestId("empty-state");
    await user.click(within(empty).getByRole("button", { name: "New Person" }));
    await waitFor(() => expect(calls(fake, "entryNewModel")[0]?.args).toMatchObject({ entryType: "person" }));
  });

  it("a_search_without_results_can_be_cleared", async () => {
    const { user } = await open();
    await user.type(screen.getByRole("searchbox"), "zzz");
    const empty = await screen.findByTestId("empty-state");
    await user.click(within(empty).getByRole("button", { name: "Clear search" }));
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    await screen.findByRole("option", { name: /GitHub/ });
  });
});

describe("messages at the bottom edge", () => {
  it("banners_come_after_the_panes_so_none_covers_the_window_controls", async () => {
    await open();
    const bars = document.querySelector(".bars");
    expect(bars).not.toBeNull();
    const shell = screen.getByTestId("vault-shell");
    expect(shell.compareDocumentPosition(bars!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
