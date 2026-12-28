import { act, fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { api } from "../lib/api";
import type { DuplicateListDto } from "../lib/bindings";
import { formatDate } from "../lib/i18n/format";
import { navigation } from "../lib/stores/navigation.svelte";
import { expectNoAxeViolations } from "../test/axe";
import { apiError, createFakeBackend, type FakeBackend } from "../test/fakeBackend";
import { makeEntry, sessionStatus } from "../test/fixtures";
import { calls, renderMainApp } from "../test/mainApp";

function backend() {
  const fake = createFakeBackend({ session: "unlocked" });
  fake.state.entries.push(
    makeEntry({ id: "z-primary", title: "Primary login", password: "primary-password", modified: 1_700_000_300_000 }),
    makeEntry({ id: "a-secondary", title: "Secondary login", password: "secondary-password", modified: 1_700_000_200_000 }),
    makeEntry({ id: "m-imported", title: "Imported login", password: "", modified: 1_700_000_400_000 }),
  );
  fake.state.duplicateGroups = [
    { domain: "example.com", memberIds: ["m-imported", "a-secondary", "z-primary"] },
  ];
  return fake;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const chooseSecurity = () => userEvent.setup().click(screen.getByRole("treeitem", { name: /^Security\b/ }));
const chooseDuplicates = async () =>
  userEvent.setup().click(await screen.findByRole("button", { name: /^Possible duplicates/ }));
const reviewButton = () => screen.getByRole("button", { name: "Merge duplicate logins" });

async function openSecurity(fake: FakeBackend) {
  await renderMainApp(fake);
  await chooseSecurity();
  await chooseDuplicates();
}

async function openReview() {
  await waitFor(() => expect(reviewButton()).toHaveProperty("disabled", false));
  await userEvent.setup().click(reviewButton());
  return screen.getByRole("dialog", { name: "Merge duplicate logins" });
}

it("security_shows_duplicates_and_merges_the_user_chosen_pair", async () => {
  const fake = backend();
  const reviewed: DuplicateListDto = await fake.handlers.entryDuplicates({});
  const original = fake.handlers.entryMerge;
  const pending = deferred<null>();
  fake.handlers.entryMerge = async (args) => {
    await pending.promise;
    return original(args);
  };

  await openSecurity(fake);
  const keepControl = await screen.findByRole("combobox", { name: "Keep entry" });
  const donorControl = screen.getByRole("combobox", { name: "Move entry to Deleted" });
  const region = screen.getByRole("region", { name: "Possible duplicates" });
  expect(screen.getByRole("heading", { name: "Possible duplicates" })).toBeTruthy();
  expect(within(region).getByText("example.com")).toBeTruthy();
  const [first, second] = reviewed.groups[0]!.members;
  expect(first!.id).toBe("z-primary");
  expect(second!.id).toBe("a-secondary");
  expect((keepControl as HTMLSelectElement).value).toBe(first!.id);
  expect((donorControl as HTMLSelectElement).value).toBe(second!.id);
  expect(screen.getByRole("listbox").contains(region)).toBe(false);
  await expectNoAxeViolations(region);

  const user = userEvent.setup();
  await user.selectOptions(keepControl, "a-secondary");
  expect((donorControl as HTMLSelectElement).value).toBe("z-primary");
  expect(within(donorControl).queryByRole("option", { name: "Secondary login" })).toBeNull();
  await user.selectOptions(donorControl, "m-imported");
  let dialog = await openReview();
  expect(within(dialog).getByText("Keep “Secondary login” and move “Imported login” to Deleted?")).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(reviewButton());
  expect(calls(fake, "entryMerge")).toHaveLength(0);

  dialog = await openReview();
  const merge = within(dialog).getByRole("button", { name: "Merge" });
  await fireEvent.click(merge);
  await fireEvent.click(merge);
  expect(calls(fake, "entryMerge").map(({ args }) => args)).toEqual([{
    request: {
      sessionRef: reviewed.sessionRef,
      keeperId: "a-secondary",
      keeperRevision: reviewed.groups[0]!.members[1]!.revision,
      donorId: "m-imported",
      donorRevision: reviewed.groups[0]!.members[2]!.revision,
    },
  }]);

  await act(() => pending.resolve(null));
  await waitFor(() => expect(within(region).queryAllByRole("option", { name: "Imported login" })).toHaveLength(0));
  expect(screen.queryByRole("dialog")).toBeNull();
  // The list holds the same logins as the comparison; clearing the filter brings the flagged ones back.
  expect(within(screen.getByRole("listbox")).queryByRole("option", { name: /Imported login/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Clear filter: Possible duplicates" }));
  expect(await within(screen.getByRole("listbox")).findByText("Weak password")).toBeTruthy();

  await user.click(screen.getByRole("button", { name: /^Deleted\b/ }));
  const deleted = within(screen.getByRole("listbox"));
  expect(await deleted.findByRole("option", { name: /^Imported login/ })).toBeTruthy();
  expect(deleted.queryByRole("option", { name: /^Secondary login/ })).toBeNull();
});

it.each(["lock", "vault switch", "scope change"] as const)(
  "lock_or_vault_switch_discards_late_duplicate_results (%s)",
  async (change) => {
    const fake = backend();
    const stale: DuplicateListDto = await fake.handlers.entryDuplicates({});
    await openSecurity(fake);
    await openReview();

    const pending = deferred<DuplicateListDto>();
    const original = fake.handlers.entryDuplicates;
    fake.handlers.entryDuplicates = () => pending.promise;
    const beforeRefresh = calls(fake, "entryDuplicates").length;
    await fake.emit("vaultChanged", null);
    await waitFor(() => expect(calls(fake, "entryDuplicates")).toHaveLength(beforeRefresh + 1));

    if (change === "scope change") {
      await userEvent.setup().click(screen.getByRole("treeitem", { name: /^All\b/ }));
    } else {
      await fake.emit("sessionChanged", change === "lock"
        ? sessionStatus("locked")
        : { ...sessionStatus("unlocked"), vaultPath: "/vaults/another.kdbx" });
    }
    await waitFor(() => expect(screen.queryByRole("region", { name: "Possible duplicates" })).toBeNull());

    if (change === "lock") await fake.emit("sessionChanged", sessionStatus("unlocked"));
    fake.handlers.entryDuplicates = original;
    fake.state.duplicateGroups = [];
    await chooseSecurity();
    const clean = await screen.findByTestId("security-clean-kinds");
    expect(clean.textContent).toContain("Possible duplicates");
    await act(() => pending.resolve(stale));
    expect(screen.getByTestId("security-clean-kinds").textContent).toContain("Possible duplicates");
    expect(screen.queryByRole("button", { name: /^Possible duplicates/ })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls(fake, "entryMerge")).toHaveLength(0);
  },
);

it("opening_an_editor_closes_review_and_keeps_the_chosen_pair", async () => {
  const fake = backend();
  await openSecurity(fake);
  await userEvent.setup().selectOptions(await screen.findByRole("combobox", { name: "Keep entry" }), "m-imported");
  await openReview();

  const model = await fake.handlers.entryEditModel({ id: "e-gitlab" });
  await act(() => navigation.requestOpenEditor(model));
  expect(screen.queryByRole("dialog")).toBeNull();
  // The editor has the pane: there is nothing to merge with until it closes.
  expect(screen.queryByRole("button", { name: "Merge duplicate logins" })).toBeNull();
  expect(calls(fake, "entryMerge")).toHaveLength(0);

  await act(() => navigation.closeEditor());
  // The edited entry stays selected; the comparison is one step back.
  await userEvent.setup().click(await screen.findByRole("button", { name: "Compare" }));
  await waitFor(() => expect(reviewButton()).toHaveProperty("disabled", false));
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Keep entry" }).value).toBe("m-imported");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("a_stale_merge_reports_the_problem_and_reloads_with_the_current_revisions", async () => {
  const fake = backend();
  await openSecurity(fake);
  const dialog = await openReview();
  const reviewed: DuplicateListDto = await fake.handlers.entryDuplicates({});
  const preferred = fake.state.entries.find(({ model }) => model.id === "z-primary")!;
  preferred.model.title = "Renamed primary login";
  preferred.modified += 1;
  const current: DuplicateListDto = await fake.handlers.entryDuplicates({});
  expect(within(dialog).getByText("Keep “Primary login” and move “Secondary login” to Deleted?")).toBeTruthy();

  const beforeRefresh = calls(fake, "entryDuplicates").length;
  await userEvent.setup().click(within(dialog).getByRole("button", { name: "Merge" }));
  expect((await screen.findByRole("alert")).textContent?.trim()).toBe(
    "Could not merge entries. Refresh the list and check the vault’s Deleted and history settings.",
  );
  await waitFor(() => expect(calls(fake, "entryDuplicates")).toHaveLength(beforeRefresh + 1));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(calls(fake, "entryMerge")[0]?.args.request).toMatchObject({
    keeperRevision: reviewed.groups[0]!.members[0]!.revision,
  });

  await userEvent.setup().click(within(await openReview()).getByRole("button", { name: "Merge" }));
  expect(calls(fake, "entryMerge")[1]?.args.request).toMatchObject({
    keeperRevision: current.groups[0]!.members[0]!.revision,
  });
});

it("closes confirmation when a vault refresh replaces a reviewed revision", async () => {
  const fake = backend();
  await openSecurity(fake);
  await openReview();
  const keeper = fake.state.entries.find(({ model }) => model.id === "z-primary")!;
  keeper.model.title = "Renamed primary login";
  keeper.modified++;
  await fake.emit("vaultChanged", null);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls(fake, "entryMerge")).toHaveLength(0);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Possible duplicates" }));
  expect(within(await openReview()).getByText("Keep “Renamed primary login” and move “Secondary login” to Deleted?")).toBeTruthy();
});
it.each(["success", "error"] as const)(
  "a merge %s after lock does not reopen review or refresh the new view",
  async (result) => {
    const fake = backend();
    const pending = deferred<null>();
    fake.handlers.entryMerge = () => pending.promise;
    await openSecurity(fake);
    await userEvent.setup().click(within(await openReview()).getByRole("button", { name: "Merge" }));
    expect(calls(fake, "entryMerge")).toHaveLength(1);

    await fake.emit("sessionChanged", sessionStatus("locked"));
    await screen.findByTestId("unlock-screen");
    await fake.emit("sessionChanged", sessionStatus("unlocked"));
    await chooseSecurity();
    await chooseDuplicates();
    await screen.findByRole("combobox", { name: "Keep entry" });
    const beforeError = calls(fake, "entryDuplicates").length;
    await act(() => {
      if (result === "success") pending.resolve(null);
      else pending.reject(apiError("changedOnDisk"));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls(fake, "entryDuplicates")).toHaveLength(beforeError);
  },
);

it("uses_only_the_latest_refresh_when_duplicate_responses_arrive_out_of_order", async () => {
  const fake = backend();
  await openSecurity(fake);
  await screen.findByRole("combobox", { name: "Keep entry" });
  const stale: DuplicateListDto = await fake.handlers.entryDuplicates({});
  const pending = deferred<DuplicateListDto>();
  fake.handlers.entryDuplicates = () => pending.promise;
  const beforeRefresh = calls(fake, "entryDuplicates").length;
  await fake.emit("vaultChanged", null);
  await waitFor(() => expect(calls(fake, "entryDuplicates")).toHaveLength(beforeRefresh + 1));

  fake.handlers.entryDuplicates = () => ({ ...stale, groups: [] });
  await fake.emit("vaultChanged", null);
  await screen.findByText("No possible duplicates found");
  await act(() => pending.resolve(stale));
  expect(screen.getByText("No possible duplicates found")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Keep entry" })).toBeNull();
});

it("retries_a_failed_duplicate_load", async () => {
  const fake = backend();
  await openSecurity(fake);
  await screen.findByRole("combobox", { name: "Keep entry" });
  const original = fake.handlers.entryDuplicates;
  fake.handlers.entryDuplicates = () => { throw apiError("locked"); };
  await fake.emit("vaultChanged", null);
  const region = screen.getByRole("region", { name: "Possible duplicates" });
  expect((await within(region).findByRole("alert")).textContent).toContain("Something went wrong");

  fake.handlers.entryDuplicates = original;
  const beforeRetry = calls(fake, "entryDuplicates").length;
  await userEvent.setup().click(within(region).getByRole("button", { name: "Retry" }));

  expect(await within(region).findByRole("combobox", { name: "Keep entry" })).toBeTruthy();
  expect(within(region).queryByRole("alert")).toBeNull();
  expect(calls(fake, "entryDuplicates")).toHaveLength(beforeRetry + 1);
});

it("retains_the_pair_when_a_refresh_changes_the_first_member", async () => {
  const fake = backend();
  await openSecurity(fake);
  const user = userEvent.setup();
  const keep = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Keep entry" });
  await user.selectOptions(keep, "m-imported");
  await user.selectOptions(screen.getByRole("combobox", { name: "Move entry to Deleted" }), "z-primary");

  const secondary = fake.state.entries.find(({ model }) => model.id === "a-secondary")!;
  secondary.modified += 200_000;
  secondary.model.title = "Updated secondary login";
  await fake.emit("vaultChanged", null);
  await waitFor(() => expect(within(screen.getByRole("combobox", { name: "Keep entry" }))
    .getByRole("option", { name: "Updated secondary login" })).toBeTruthy());

  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Keep entry" }).value).toBe("m-imported");
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Move entry to Deleted" }).value).toBe("z-primary");
});

it("keeps_merge_disabled_until_the_latest_refresh_finishes", async () => {
  const fake = backend();
  await openSecurity(fake);
  const dialog = await openReview();
  const snapshot = await fake.handlers.entryDuplicates({});
  const list = vi.spyOn(api, "entryDuplicates");
  onTestFinished(() => { list.mockRestore(); });
  const superseded = deferred<DuplicateListDto>();
  fake.handlers.entryDuplicates = () => superseded.promise;
  fake.handlers.entryMerge = () => { throw apiError("invalidInput"); };
  await userEvent.setup().click(within(dialog).getByRole("button", { name: "Merge" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect((reviewButton() as HTMLButtonElement).disabled).toBe(true);

  const latest = deferred<DuplicateListDto>();
  fake.handlers.entryDuplicates = () => latest.promise;
  const beforeRefresh = calls(fake, "entryDuplicates").length;
  await fake.emit("vaultChanged", null);
  await waitFor(() => expect(calls(fake, "entryDuplicates")).toHaveLength(beforeRefresh + 1));

  const [supersededRequest, latestRequest] = list.mock.results;
  await act(async () => {
    superseded.resolve(snapshot);
    await supersededRequest!.value;
  });
  expect((reviewButton() as HTMLButtonElement).disabled).toBe(true);

  await act(async () => {
    latest.resolve(snapshot);
    await latestRequest!.value;
  });
  await waitFor(() => expect(reviewButton()).toHaveProperty("disabled", false));
});

it("labels_same_title_entries_with_their_localized_modified_dates", async () => {
  const fake = backend();
  const keeper = fake.state.entries.find(({ model }) => model.id === "z-primary")!;
  const donor = fake.state.entries.find(({ model }) => model.id === "a-secondary")!;
  donor.model.title = keeper.model.title;
  const label = (modified: number) => `Primary login · ${formatDate(modified, "datetime")}`;
  await openSecurity(fake);
  const keep = await screen.findByRole("combobox", { name: "Keep entry" });
  expect(within(keep).getByRole("option", { name: label(keeper.modified) })).toBeTruthy();
  expect(within(keep).getByRole("option", { name: label(donor.modified) })).toBeTruthy();
  const dialog = await openReview();
  expect(within(dialog).getByText(
    `Keep “${label(keeper.modified)}” and move “${label(donor.modified)}” to Deleted?`,
  )).toBeTruthy();
});

it.each(["same minute", "unknown date"])("distinguishes matching title and date labels (%s)", async (collision) => {
  const fake = backend();
  const keeper = fake.state.entries.find(({ model }) => model.id === "z-primary")!;
  const donor = fake.state.entries.find(({ model }) => model.id === "a-secondary")!;
  donor.model.title = keeper.model.title;
  donor.modified = keeper.modified - 1_000;
  const unknown = collision === "unknown date";
  if (unknown) {
    const readDuplicates = api.entryDuplicates;
    const list = vi.spyOn(api, "entryDuplicates").mockImplementation(async () => {
      const { groups, sessionRef } = await readDuplicates();
      return {
        sessionRef,
        groups: groups.map((group) => ({
          ...group,
          members: group.members.map((member) =>
            member.title === keeper.model.title ? { ...member, modified: null } : member),
        })),
      };
    });
    onTestFinished(() => list.mockRestore());
  }
  const label = `Primary login · ${unknown ? "Unknown date" : formatDate(keeper.modified, "datetime")}`;
  await openSecurity(fake);
  const keep = await screen.findByRole("combobox", { name: "Keep entry" });
  const move = screen.getByRole("combobox", { name: "Move entry to Deleted" });
  expect(within(keep).getByRole("option", { name: `${label} #1` })).toHaveProperty("value", keeper.model.id);
  expect(within(keep).getByRole("option", { name: `${label} #2` })).toHaveProperty("value", donor.model.id);
  expect(within(move).getByRole("option", { name: `${label} #2` })).toHaveProperty("value", donor.model.id);
  const dialog = await openReview();
  expect(within(dialog).getByText(`Keep “${label} #1” and move “${label} #2” to Deleted?`)).toBeTruthy();
});

it("distinguishes a literal title from a generated duplicate label", async () => {
  const fake = backend();
  const literalTitle = "Primary login · Unknown date #1";
  fake.state.entries.find(({ model }) => model.id === "a-secondary")!.model.title = "Primary login";
  fake.state.entries.find(({ model }) => model.id === "m-imported")!.model.title = literalTitle;
  const { sessionRef, groups } = await fake.handlers.entryDuplicates({});
  const list = vi.spyOn(api, "entryDuplicates").mockResolvedValue({
    sessionRef,
    groups: groups.map((group) => ({
      ...group,
      members: group.members.map((member) =>
        member.title === "Primary login" ? { ...member, modified: null } : member),
    })),
  });
  onTestFinished(() => list.mockRestore());

  await openSecurity(fake);
  const keep = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Keep entry" });
  const move = screen.getByRole<HTMLSelectElement>("combobox", { name: "Move entry to Deleted" });
  const labels = Array.from(keep.options, (option) => option.label);
  expect(labels).toHaveLength(3);
  expect(new Set(labels).size).toBe(labels.length);

  await userEvent.setup().selectOptions(move, "m-imported");
  const keeperLabel = keep.selectedOptions[0]!.label;
  const donorLabel = move.selectedOptions[0]!.label;
  expect(within(keep).getByRole("option", { name: donorLabel })).toHaveProperty("value", "m-imported");
  const dialog = await openReview();
  expect(within(dialog).getByText(`Keep “${keeperLabel}” and move “${donorLabel}” to Deleted?`)).toBeTruthy();
});

it("reports_history_retention_failure_without_moving_the_donor", async () => {
  const fake = backend();
  fake.state.historyCannotRetain = true;
  await openSecurity(fake);
  const dialog = await openReview();
  await userEvent.setup().click(within(dialog).getByRole("button", { name: "Merge" }));

  expect((await screen.findByRole("alert")).textContent).toContain("Could not merge entries.");
  const donor = fake.state.entries.find(({ model }) => model.id === "a-secondary")!;
  expect(donor.summary.inRecycleBin).toBe(false);
});

describe("comparison", () => {
  const field = (name: string) => screen.getByRole("group", { name });
  const side = (name: string, which: "keeper" | "donor") => field(name).querySelector<HTMLElement>(`[data-side="${which}"]`)!;

  function pairBackend() {
    const fake = createFakeBackend({ session: "unlocked" });
    fake.state.entries.push(
      makeEntry({
        id: "k", title: "Shop", username: "ann@example.com", password: "Keeper-pass-1", urls: ["https://shop.example.com"],
        notes: "keeper note", modified: 1_700_000_300_000,
      }),
      makeEntry({
        id: "d", title: "Shop old", username: "ann@example.com", password: "Donor-pass-2", urls: ["https://shop.example.com"],
        modified: 1_700_000_200_000,
      }),
    );
    fake.state.duplicateGroups = [{ domain: "example.com", memberIds: ["k", "d"] }];
    return fake;
  }

  it("marks_only_the_fields_that_differ_and_says_so_in_words", async () => {
    await openSecurity(pairBackend());
    expect((await screen.findByTestId("difference-count")).textContent).toContain("2 fields differ");
    expect(within(field("Password")).getByText("Different")).toBeTruthy();
    expect(within(field("Notes")).getByText("Different")).toBeTruthy();
    expect(within(side("Notes", "donor")).getByText("None")).toBeTruthy();
    expect(within(field("Username")).queryByText("Different")).toBeNull();
    expect(within(field("Websites")).queryByText("Different")).toBeNull();
    await expectNoAxeViolations(screen.getByRole("region", { name: "Possible duplicates" }));
  });

  it("marks a different primary website even when both logins list the same addresses", async () => {
    const fake = pairBackend();
    const first = "https://shop.example.com";
    const other = "https://example.com";
    fake.state.entries.find(({ model }) => model.id === "k")!.model.urls = [first, other];
    fake.state.entries.find(({ model }) => model.id === "d")!.model.urls = [other, first];
    await openSecurity(fake);
    await screen.findByTestId("difference-count");
    expect(within(field("Websites")).getByText("Different")).toBeTruthy();
  });

  it("shows_both_passwords_only_after_a_click_each_and_no_secret_before", async () => {
    const fake = pairBackend();
    await openSecurity(fake);
    await screen.findByTestId("comparison");
    await screen.findByTestId("difference-count");
    expect(calls(fake, "entryReveal")).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/Keeper-pass-1|Donor-pass-2|keeper note/);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show Password, Shop" }));
    expect((await screen.findByRole("button", { name: "Hide Password, Shop" }))).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show Password, Shop old" }));
    await waitFor(() => expect(side("Password", "donor").textContent).toContain("Donor-pass-2"));
    expect(side("Password", "keeper").textContent).toContain("Keeper-pass-1");
    await user.click(screen.getByRole("button", { name: "Hide Password, Shop" }));
    expect(document.body.textContent).not.toContain("Keeper-pass-1");
  });

  it.each(["entry", "overview", "scope", "lock", "edit elsewhere", "swap"] as const)("forgets_a_revealed_value (%s)", async (leave) => {
    const fake = pairBackend();
    await openSecurity(fake);
    await screen.findByTestId("difference-count");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show Password, Shop" }));
    await waitFor(() => expect(document.body.textContent).toContain("Keeper-pass-1"));

    if (leave === "entry") await user.click(within(screen.getByRole("listbox")).getByRole("option", { name: /^Shop old/ }));
    else if (leave === "overview") await user.click(screen.getByRole("button", { name: "Overview" }));
    else if (leave === "scope") await user.click(screen.getByRole("treeitem", { name: /^All\b/ }));
    else if (leave === "lock") await fake.emit("sessionChanged", sessionStatus("locked"));
    else if (leave === "swap") await user.selectOptions(screen.getByRole("combobox", { name: "Keep entry" }), "d");
    else {
      fake.state.entries.find(({ model }) => model.id === "k")!.modified += 1000;
      await fake.emit("vaultChanged", null);
    }
    await waitFor(() => expect(document.body.textContent).not.toContain("Keeper-pass-1"));
    if (leave === "entry") {
      await user.click(screen.getByRole("button", { name: "Compare" }));
      expect(await screen.findByRole("button", { name: "Show Password, Shop" })).toBeTruthy();
    }
  });

  it("steps_through_the_pairs_and_stays_on_the_one_shown_when_the_list_reloads", async () => {
    const fake = pairBackend();
    fake.state.duplicateGroups.push({ domain: "example.org", memberIds: ["e-github", "e-gitlab"] });
    await openSecurity(fake);
    const region = await screen.findByRole("region", { name: "Possible duplicates" });
    expect(await within(region).findByText("1 of 2")).toBeTruthy();
    await userEvent.setup().click(within(region).getByRole("button", { name: "Next pair" }));
    expect(within(region).getByText("example.org")).toBeTruthy();
    // The arrow is spent, so the focus goes to the heading instead of nowhere.
    expect(document.activeElement).toBe(within(region).getByRole("heading", { name: "Possible duplicates" }));

    fake.state.duplicateGroups.reverse();
    await fake.emit("vaultChanged", null);
    expect(await within(region).findByText("1 of 2")).toBeTruthy();
    expect(within(region).getByText("example.org")).toBeTruthy();
  });

  it("offers_a_retry_when_the_fields_cannot_be_read", async () => {
    const fake = pairBackend();
    const original = fake.handlers.entryDuplicateDifferences;
    fake.handlers.entryDuplicateDifferences = () => { throw apiError("internal"); };
    await openSecurity(fake);
    expect(await screen.findByText("Could not load the comparison.")).toBeTruthy();
    expect(reviewButton()).toHaveProperty("disabled", true);
    fake.handlers.entryDuplicateDifferences = original;
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("difference-count")).toBeTruthy();
  });

  it("a second click conceals a pending reveal and discards the reply", async () => {
    const fake = pairBackend();
    const pending = deferred<string>();
    fake.handlers.entryReveal = () => pending.promise;
    await openSecurity(fake);
    await screen.findByTestId("difference-count");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show Password, Shop" }));
    await user.click(screen.getByRole("button", { name: "Hide Password, Shop" }));
    await act(() => pending.resolve("Keeper-pass-1"));
    expect(calls(fake, "entryReveal")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Keeper-pass-1");
  });

  it.each(["overview", "pager", "selection", "vault change", "lock", "hidden", "blur timeout"] as const)(
    "discards a late reveal after %s",
    async (leave) => {
      const fake = pairBackend();
      fake.state.duplicateGroups.push({ domain: "example.org", memberIds: ["e-github", "e-gitlab"] });
      const pending = deferred<string>();
      fake.handlers.entryReveal = () => pending.promise;
      await openSecurity(fake);
      await screen.findByTestId("difference-count");
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Show Password, Shop" }));
      if (leave === "overview") await user.click(screen.getByRole("button", { name: "Overview" }));
      else if (leave === "pager") await user.click(screen.getByRole("button", { name: "Next pair" }));
      else if (leave === "selection") await user.selectOptions(screen.getByRole("combobox", { name: "Keep entry" }), "d");
      else if (leave === "vault change") await fake.emit("vaultChanged", null);
      else if (leave === "lock") await fake.emit("sessionChanged", sessionStatus("locked"));
      else if (leave === "hidden") {
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        await fireEvent(document, new Event("visibilitychange"));
        visibility.mockRestore();
      } else {
        vi.useFakeTimers();
        try {
          await fireEvent(window, new Event("blur"));
          await act(() => vi.advanceTimersByTimeAsync(60_000));
        } finally {
          vi.useRealTimers();
        }
      }
      await act(() => pending.resolve("Keeper-pass-1"));
      expect(document.body.textContent).not.toContain("Keeper-pass-1");
    },
  );
});
