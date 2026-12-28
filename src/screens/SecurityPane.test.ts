import { act, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { entries } from "../lib/stores/entries.svelte";
import { navigation } from "../lib/stores/navigation.svelte";
import { expectNoAxeViolations } from "../test/axe";
import { apiError, createFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { makeEntry, sessionStatus, type EntrySpec } from "../test/fixtures";
import { calls, renderMainApp } from "../test/mainApp";

const login = (id: string, title: string, flags: EntrySpec["flags"] = []): EntrySpec => ({ id, title, flags, password: "x", modified: 1 });

function backend(specs: EntrySpec[]): FakeBackend {
  const fake = createFakeBackend({ session: "unlocked" });
  fake.state.entries = specs.map(makeEntry);
  return fake;
}

const troubled = () => {
  const fake = backend([
    login("a", "Alder", ["reused", "weak"]),
    login("b", "Birch", ["reused"]),
    login("c", "Cedar", ["insecureUrl"]),
    login("d", "Dogwood"),
    login("e", "Elm"),
  ]);
  fake.state.duplicateGroups = [{ domain: "example.com", memberIds: ["b", "d"] }];
  return fake;
};

async function openSecurity(fake: FakeBackend) {
  await renderMainApp(fake);
  const user = userEvent.setup();
  await user.click(screen.getByRole("treeitem", { name: /^Security\b/ }));
  return user;
}

const tile = (name: RegExp) => screen.findByRole("button", { name });
const titles = () => entries.items.map((entry) => entry.title);
const subtitle = (name: RegExp) =>
  within(screen.getByRole("listbox")).getByRole("option", { name }).querySelector("[data-part='subtitle']")?.textContent;

describe("security dashboard", () => {
  it("has_one_tile_per_problem_found_and_lists_the_clean_kinds", async () => {
    await openSecurity(troubled());
    const dashboard = await screen.findByTestId("security-dashboard");
    // The same number as the sidebar badge: logins, not warnings.
    expect(within(dashboard).getByRole("heading", { level: 2 }).textContent?.trim()).toBe("3 logins need attention");
    expect(screen.getByRole("treeitem", { name: /^Security\b/ }).textContent).toContain("3 logins need attention");
    expect(within(dashboard).getAllByRole("button").map((b) => b.dataset.problem)).toEqual(["reused", "weak", "insecureUrl", "duplicates"]);
    expect(await tile(/^Reused passwords 2$/)).toBeTruthy();
    expect(await tile(/^Possible duplicates 2$/)).toBeTruthy();
    expect(screen.getByTestId("security-clean-kinds").textContent).toContain("No password");
    expect(screen.queryByTestId("detail-empty")).toBeNull();
    await expectNoAxeViolations(dashboard);
  });

  it.each([
    [/^Reused passwords/, ["Alder", "Birch"]],
    [/^Weak passwords/, ["Alder"]],
    [/^Insecure websites/, ["Cedar"]],
    [/^Possible duplicates/, ["Birch", "Dogwood"]],
  ])("a_tile_narrows_the_list_to_as_many_logins_as_it_counts (%s)", async (name, expected) => {
    const user = await openSecurity(troubled());
    const button = await tile(name);
    const count = Number(button.querySelector(".count")?.textContent);
    await user.click(button);
    await waitFor(() => expect(titles()).toEqual(expected));
    expect(count).toBe(expected.length);
    expect(screen.getByRole("button", { name: /^Clear filter/ })).toBeTruthy();
  });

  it("counts unique live members across overlapping groups and searches the duplicate list", async () => {
    const fake = troubled();
    fake.state.entries.push(makeEntry({ ...login("bin", "Deleted Birch", ["weak", "reused"]), inRecycleBin: true }));
    fake.state.duplicateGroups = [
      { domain: "example.com", memberIds: ["a", "b", "d", "bin"] },
      { domain: "example.org", memberIds: ["b", "d", "e"] },
    ];
    const user = await openSecurity(fake);
    expect(await screen.findByRole("heading", { name: "3 logins need attention" })).toBeTruthy();
    expect(screen.getByRole("treeitem", { name: /^Security\b/ }).textContent).toContain("3 logins need attention");
    const duplicates = await tile(/^Possible duplicates 4$/);
    await user.click(duplicates);
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch", "Dogwood", "Elm"]));
    await user.type(screen.getByRole("searchbox"), "Birch");
    expect(await screen.findByRole("listbox", { name: "1 matching item" })).toBeTruthy();
    expect(titles()).toEqual(["Birch"]);
    expect(screen.getByRole("treeitem", { name: /^Security\b/ }).textContent).toContain("3 logins need attention");
  });

  it("moves_the_focus_into_the_list_and_a_second_press_clears_the_filter", async () => {
    const user = await openSecurity(troubled());
    const button = await tile(/^Weak passwords/);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    await user.click(button);
    expect(document.activeElement).toBe(screen.getByRole("listbox"));
    expect(button.getAttribute("aria-pressed")).toBe("true");
    await user.click(button);
    expect(titles()).toEqual(["Alder", "Birch", "Cedar"]);
    expect(document.activeElement).toBe(button);
    expect(screen.queryByTestId("security-bar")).toBeNull();
  });

  it("clearing_the_filter_from_the_list_keeps_the_open_entry_and_the_focus", async () => {
    const user = await openSecurity(troubled());
    await user.click(await tile(/^Weak passwords/));
    await user.click(screen.getByRole("option", { name: /^Alder/ }));
    await screen.findByRole("heading", { name: "Alder" });
    expect(screen.queryByTestId("security-dashboard")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filter: Weak passwords" }));
    expect(titles()).toEqual(["Alder", "Birch", "Cedar"]);
    expect(navigation.selectedId).toBe("a");
    expect(document.activeElement).toBe(screen.getByRole("listbox"));

    await user.click(screen.getByRole("button", { name: "Overview" }));
    expect(await screen.findByTestId("security-dashboard")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Details" }));
  });

  it("comes_back_from_the_comparison_to_the_tile_that_opened_it", async () => {
    const user = await openSecurity(troubled());
    await user.click(await tile(/^Possible duplicates/));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Possible duplicates" }));
    await user.click(screen.getByRole("button", { name: "Overview" }));
    expect(document.activeElement).toBe(await tile(/^Possible duplicates/));
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch", "Cedar"]));
  });

  it("a_search_narrows_the_list_but_never_the_counts_and_a_tile_drops_it", async () => {
    const user = await openSecurity(troubled());
    await tile(/^Reused passwords 2$/);
    await user.type(screen.getByRole("searchbox"), "Cedar");
    await waitFor(() => expect(titles()).toEqual(["Cedar"]));
    await user.click(await tile(/^Reused passwords 2$/));
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch"]));
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  });

  it("another_view_forgets_the_filter", async () => {
    const user = await openSecurity(troubled());
    await user.click(await tile(/^Possible duplicates/));
    await user.click(screen.getByRole("treeitem", { name: /^All\b/ }));
    await waitFor(() => expect(titles()).toHaveLength(5));
    await user.click(screen.getByRole("treeitem", { name: /^Security\b/ }));
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch", "Cedar"]));
    expect(await screen.findByTestId("security-dashboard")).toBeTruthy();
  });

  it("clearing duplicates cancels a pending login list even when the overview rows are still loaded", async () => {
    const fake = troubled();
    const original = fake.handlers.entryList;
    let finish!: () => void;
    let pending = false;
    fake.handlers.entryList = (args) => {
      if (args.query.scope.kind !== "category" || args.query.scope.category !== "logins") return original(args);
      pending = true;
      return new Promise((resolve) => {
        finish = () => resolve(original(args));
      });
    };
    const user = await openSecurity(fake);
    await user.click(await tile(/^Possible duplicates/));
    await waitFor(() => expect(pending).toBe(true));
    await user.click(screen.getByRole("button", { name: "Overview" }));
    await act(() => finish());
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch", "Cedar"]));
    expect(await screen.findByRole("listbox", { name: "3 items" })).toBeTruthy();
  });

  it("rows_name_the_problem_the_list_is_about_first", async () => {
    const user = await openSecurity(troubled());
    await tile(/^Reused passwords/);
    expect(subtitle(/^Alder/)).toBe("Reused password, Weak password");
    expect(subtitle(/^Birch/)).toBe("Reused password, Possible duplicate");
    await user.click(await tile(/^Weak passwords/));
    expect(subtitle(/^Alder/)).toBe("Weak password, Reused password");
    await user.click(await tile(/^Possible duplicates/));
    await waitFor(() => expect(subtitle(/^Birch/)).toBe("Possible duplicate, Reused password"));
    expect(subtitle(/^Dogwood/)).toBe("Possible duplicate");
  });

  it("follows_the_vault_and_says_when_the_filtered_problem_is_solved", async () => {
    const fake = troubled();
    const user = await openSecurity(fake);
    await user.click(await tile(/^Insecure websites/));
    fake.state.entries.find((e) => e.summary.id === "c")!.summary.flags = [];
    await fake.emit("vaultChanged", null);
    const empty = await screen.findByTestId("empty-state");
    expect(empty.textContent).toContain("No logins with this problem");
    expect(await screen.findByRole("heading", { name: "2 logins need attention" })).toBeTruthy();
    await user.click(within(empty).getByRole("button", { name: "Show all problems" }));
    await waitFor(() => expect(titles()).toEqual(["Alder", "Birch"]));
  });

  it("is_calm_when_nothing_is_wrong", async () => {
    await openSecurity(backend([login("d", "Dogwood")]));
    const clean = await screen.findByTestId("security-clean");
    expect(clean.textContent).toContain("No security issues found");
    expect(within(clean).queryByRole("button")).toBeNull();
    expect((await screen.findByTestId("empty-state")).textContent).toContain("No logins need attention");
    await expectNoAxeViolations(clean);
  });

  it("does_not_call_a_vault_clean_when_a_check_failed", async () => {
    const fake = backend([login("d", "Dogwood")]);
    const original = fake.handlers.entryDuplicates;
    fake.handlers.entryDuplicates = () => {
      throw apiError("internal");
    };
    const user = await openSecurity(fake);
    expect((await screen.findByRole("alert")).textContent).toContain("Something went wrong");
    expect(screen.queryByTestId("security-clean")).toBeNull();
    expect(screen.getByTestId("security-clean-kinds").textContent).not.toContain("Possible duplicates");
    fake.handlers.entryDuplicates = original;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("security-clean")).toBeTruthy();
  });

  it("a_lock_drops_the_dashboard_and_the_filter", async () => {
    const fake = troubled();
    const user = await openSecurity(fake);
    await user.click(await tile(/^Possible duplicates/));
    await fake.emit("sessionChanged", sessionStatus("locked"));
    await screen.findByTestId("unlock-screen");
    expect(navigation.securityFilter).toBeNull();
    expect(entries.duplicateIds).toBeNull();
    expect(titles()).toEqual([]);
    const before = calls(fake, "entryDuplicates").length;
    await fake.emit("vaultChanged", null);
    expect(calls(fake, "entryDuplicates")).toHaveLength(before);
  });
});
