import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it } from "vitest";
import { createFakeBackend } from "./fakeBackend";
import { BIN_GROUP_ID, FIXTURE_MASTER_PASSWORD, ROOT_GROUP_ID, WORK_GROUP_ID, makeEntry } from "./fixtures";
import { renderWithBackend } from "./render";
import MainApp from "../windows/MainApp.svelte";
import { api } from "../lib/api";
import { commands, events } from "../lib/bindings";

describe("fake backend", () => {
  it("fake_backend_covers_every_binding_command", () => {
    // Parse the generated file instead of importing it, so a command the fake forgot cannot hide
    // behind the same object the fake was built from.
    const text = readFileSync(resolve(process.cwd(), "src/lib/bindings.ts"), "utf8");
    const block = /export const commands = \{([\s\S]*?)\n\};/.exec(text)?.[1] ?? "";
    const names = [...block.matchAll(/^\t([a-zA-Z0-9]+): /gm)].map((m) => m[1]).sort();
    expect(names.length).toBeGreaterThan(0);
    expect(Object.keys(createFakeBackend().handlers).sort()).toEqual(names);
    expect(Object.keys(commands).sort()).toEqual(names);
    // The fake derives the wire name with `snake()`; it must equal the string the binding invokes.
    const wire = new Map(
      block
        .split(/^\t(?=[a-zA-Z0-9]+: )/m)
        .map((chunk) => /^([a-zA-Z0-9]+): [\s\S]*?__TAURI_INVOKE(?:<.*?>)?\("([a-z0-9_]+)"/.exec(chunk))
        .filter((m) => m !== null)
        .map((m) => [m[1], m[2]] as const),
    );
    expect(wire.size).toBe(names.length);
    const snake = (n: string) => n.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    for (const [name, wireName] of wire) expect(snake(name ?? ""), name).toBe(wireName);
  });

  it("no_handler_throws_not_implemented_in_fake", () => {
    // Every command has a real, stateful handler: `NotImplementedInFake` is only the dispatcher's
    // answer for a wire name that is not a command at all.
    const text = readFileSync(resolve(process.cwd(), "src/test/fakeBackend.ts"), "utf8");
    const table = /const handlers = \{([\s\S]*?)\} satisfies Handlers;/.exec(text)?.[1] ?? "";
    expect(table.length).toBeGreaterThan(1000);
    expect(table).not.toContain("NotImplementedInFake");
    expect(text).toContain("} satisfies Handlers;");
    expect(text).toMatch(/export type Handlers = \{ \[K in CommandName\]: Handler<K> \};/);
  });

  it("fake_backend_emits_only_events_that_bindings_define", () => {
    const text = readFileSync(resolve(process.cwd(), "src/test/fakeBackend.ts"), "utf8");
    const published = [...text.matchAll(/publish\("([a-zA-Z]+)"/g)].map((m) => m[1] as string);
    expect(published.length).toBeGreaterThan(0);
    for (const name of new Set(published)) expect(Object.keys(events), name).toContain(name);
  });

  it("vault_open_loads_the_state_of_the_path_it_opens", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    fake.state.vaults["/vaults/B.kdbx"] = { entries: [], groups: [], masterPassword: "b-secret" };
    renderWithBackend(MainApp, {}, fake);
    const wrong = await commands.vaultOpen("/vaults/B.kdbx", "correct horse battery");
    expect(wrong).toMatchObject({ status: "error", error: { code: "wrongPassword" } });
    expect(fake.state.entries.length).toBeGreaterThan(0);
    expect(await commands.vaultOpen("/vaults/B.kdbx", "b-secret")).toMatchObject({ status: "ok" });
    expect(fake.state.entries).toEqual([]);
    // An unregistered path is the default fixture vault again, with the fixture password; the
    // previously open vault's password (b-secret) is not accepted for it.
    const refused = await commands.vaultOpen("/vaults/other.kdbx", "b-secret");
    expect(refused).toMatchObject({ status: "error", error: { code: "wrongPassword" } });
    expect(fake.state.entries).toEqual([]);
    expect(await commands.vaultOpen("/vaults/other.kdbx", FIXTURE_MASTER_PASSWORD)).toMatchObject({ status: "ok" });
    expect(fake.state.entries.length).toBeGreaterThan(0);
  });

  it("vault_open_writes_the_old_vault_back_and_keeps_the_open_one", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    fake.state.vaults["/vaults/B.kdbx"] = { entries: [], groups: [], masterPassword: "b-secret" };
    renderWithBackend(MainApp, {}, fake);
    const a = fake.state.session.vaultPath as string;
    fake.state.entries = fake.state.entries.slice(0, 1);
    await commands.vaultOpen("/vaults/B.kdbx", "b-secret");
    expect(fake.state.vaults[a]?.entries).toHaveLength(1);
    // Back to A: its edited state returns, and its own password applies.
    await commands.vaultOpen(a, FIXTURE_MASTER_PASSWORD);
    expect(fake.state.entries).toHaveLength(1);
    // Reopening the path that is already open (even if registered) keeps the live state.
    fake.state.entries = [];
    await commands.vaultOpen(a, FIXTURE_MASTER_PASSWORD);
    expect(fake.state.entries).toEqual([]);
  });

  it("fake_app_info_reports_device_unlock_flag_and_os", async () => {
    const fake = createFakeBackend({ os: "windows", deviceUnlockAvailable: true });
    renderWithBackend(MainApp, {}, fake);
    expect(await commands.appInfo()).toEqual({
      status: "ok",
      data: { version: expect.any(String), os: "windows", deviceUnlockAvailable: true },
    });
    expect(await commands.appHomeDir()).toEqual({ status: "ok", data: "C:\\Users\\someone" });
    // The main window's event bridge takes the startup hotkey conflicts and the pending new-entry
    // request when it mounts (the order of the two depends on listener registration).
    expect(fake.calls.map((c) => c.command).sort()).toEqual(
      ["appHomeDir", "appInfo", "appTakeNewEntry", "browserPairingStatus", "shortcutConflictsTake"],
    );
  });

  it("platform_keyboard_layout_is_null_unless_configured", async () => {
    renderWithBackend(MainApp, {}, createFakeBackend());
    expect(await commands.platformKeyboardLayout()).toEqual({ status: "ok", data: null });
    renderWithBackend(MainApp, {}, createFakeBackend({ keyboardLayout: "UK" }));
    expect(await commands.platformKeyboardLayout()).toEqual({ status: "ok", data: "UK" });
  });

  it("an unimplemented command fails loudly", async () => {
    renderWithBackend(MainApp, {}, createFakeBackend());
    await expect(invoke("plugin:never|called")).rejects.toThrow("NotImplementedInFake(plugin:never|called)");
  });

  it("the settings window commands: backups, login item status and clamped settings", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    renderWithBackend(MainApp, {}, fake);
    fake.state.backups = [{ id: "backup-1.kdbx", created: 1000, size: 10 }];
    expect(await commands.backupList()).toEqual({
      status: "ok",
      data: { items: fake.state.backups, lastFailure: null, count: 10, interval: "everySave" },
    });
    expect(await commands.settingsLoginItemStatus()).toEqual({ status: "ok", data: "disabled" });
    await commands.settingsUpdate({ launchAtLogin: true });
    expect(await commands.settingsLoginItemStatus()).toEqual({ status: "ok", data: "enabled" });
    const updated = await commands.settingsUpdate({ backupCount: 99, clipboardClearSeconds: 33 });
    expect(updated).toMatchObject({ status: "ok", data: { backupCount: 50, clipboardClearSeconds: 35 } });
    // A reserved combination is refused by the backend even when the recorder never sent it.
    expect(await commands.settingsUpdate({ shortcutShow: "CommandOrControl+Q" })).toMatchObject({
      status: "error",
      error: { code: "invalidInput" },
    });
    expect(await commands.appRevealBackups()).toEqual({ status: "ok", data: null });
  });

  it("fake_sync_commands_match_the_backend", async () => {
    const fake = createFakeBackend({ session: "locked" });
    renderWithBackend(MainApp, {}, fake);
    // Like Rust: the settings gate comes first, folder or not.
    expect(await commands.syncStatus()).toMatchObject({ status: "error", error: { code: "locked" } });
    expect(await commands.syncNow()).toMatchObject({ status: "error", error: { code: "locked" } });
    fake.state.session.state = "unlocked";
    // No folder: `off`.
    expect(await commands.syncStatus()).toEqual({ status: "ok", data: { state: "off" } });
    expect(await commands.syncNow()).toEqual({ status: "ok", data: { state: "off" } });
    fake.state.settings.secondaryFolder = "/Volumes/Backup";
    expect(await commands.syncNow()).toEqual({ status: "ok", data: { state: "idle", lastSync: 1_700_000_000_000 } });
    expect(await commands.syncDisconnectSecondary()).toEqual({ status: "ok", data: null });
    expect(fake.state.settings.secondaryFolder).toBeNull();
    expect(await commands.syncStatus()).toEqual({ status: "ok", data: { state: "off" } });
  });

  it("an unknown command or an unhandled plugin call throws and names itself", async () => {
    renderWithBackend(MainApp, {}, createFakeBackend());
    await expect(invoke("no_such_command")).rejects.toThrow("NotImplementedInFake(unknown command no_such_command)");
    await expect(invoke("plugin:opener|open_url")).rejects.toThrow(
      "NotImplementedInFake(plugin:opener|open_url)",
    );
  });

  it("a plugin call works when the test opts in", async () => {
    const seen: unknown[] = [];
    const fake = createFakeBackend({
      plugins: { "plugin:opener|open_url": (p) => (seen.push(p), null) },
    });
    renderWithBackend(MainApp, {}, fake);
    await invoke("plugin:opener|open_url", { url: "u" });
    expect(seen).toEqual([{ url: "u" }]);
  });

  it("emit reaches listeners registered through the generated events", async () => {
    const fake = createFakeBackend();
    renderWithBackend(MainApp, {}, fake);
    const { events } = await import("../lib/bindings");
    const seen: unknown[] = [];
    const un = await events.vaultChanged.listen((e) => seen.push(e.payload));
    await fake.emit("vaultChanged", null);
    un();
    expect(seen).toEqual([null]);
  });

  it("fake_entry_delete_and_group_delete_match_the_backend", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    renderWithBackend(MainApp, {}, fake);
    const inBin = (id: string) => fake.state.entries.find((e) => e.summary.id === id)?.summary.inRecycleBin;
    // A live entry goes to the bin, an entry already there is purged.
    expect(await commands.entryDelete("e-github")).toEqual({ status: "ok", data: null });
    expect(inBin("e-github")).toBe(true);
    await commands.entryDelete("e-github");
    expect(inBin("e-github")).toBeUndefined();
    // With the bin disabled a delete purges at once.
    fake.state.recycleBinEnabled = false;
    await commands.entryDelete("e-gitlab");
    expect(inBin("e-gitlab")).toBeUndefined();
    expect(fake.state.entries.some((e) => e.summary.id === "e-gitlab")).toBe(false);
    // The recycle bin is not a group that can be deleted or moved: invalid input, like Rust.
    const bin = fake.state.groups.find((g) => g.isRecycleBin)?.id ?? "";
    expect(await commands.groupDelete(bin)).toMatchObject({ status: "error", error: { code: "invalidInput" } });
    expect(await commands.groupMove(bin, "")).toMatchObject({ status: "error", error: { code: "invalidInput" } });
  });

  it("merges a selected duplicate through the typed API and can restore the donor", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    const keeper = makeEntry({
      id: "keeper", title: "Mail", modified: 1000, username: "private-account",
    });
    const donor = makeEntry({
      id: "donor", title: "Imported Mail", modified: 2000, username: "private-account",
      password: "private-password", groupId: WORK_GROUP_ID,
    });
    fake.state.entries.push(keeper, donor);
    fake.state.duplicateGroups.push({ domain: "example.com", memberIds: ["keeper", "donor"] });
    renderWithBackend(MainApp, {}, fake);
    const list = await api.entryDuplicates();
    const members = list.groups[0]!.members;
    expect(members.map((m) => m.id)).toEqual(["donor", "keeper"]);
    expect(JSON.stringify(list)).not.toMatch(/private-account|private-password/);
    const request = {
      sessionRef: list.sessionRef, keeperId: "keeper", donorId: "donor",
      keeperRevision: members[1]!.revision, donorRevision: members[0]!.revision,
    };
    const seen: unknown[] = [];
    const stop = await events.vaultChanged.listen((e) => seen.push(e.payload));
    try {
      fake.state.recycleBinEnabled = false;
      await expect(api.entryMerge(request)).rejects.toMatchObject({ code: "invalidInput" });
      fake.state.recycleBinEnabled = true;
      keeper.model.notes = "changed in the same millisecond";
      await expect(api.entryMerge(request)).rejects.toMatchObject({ code: "invalidInput" });
      const refreshed = await api.entryDuplicates();
      expect(seen).toEqual([]);
      const current = { ...request, keeperRevision: refreshed.groups[0]!.members[1]!.revision };
      await expect(api.entryMerge(current)).resolves.toBeNull();
      expect(seen).toEqual([null]);
      expect((await api.entryDuplicates()).groups).toEqual([]);
      expect((await api.entryHistory("keeper"))).toHaveLength(1);
      expect((await api.entryEditModel("keeper")).password).toBe("private-password");
      await expect(api.entryMerge(current)).rejects.toMatchObject({ code: "notFound" });
      await api.entryRestore("donor", null);
      expect((await api.entryEditModel("donor"))).toMatchObject({
        groupId: WORK_GROUP_ID, password: "private-password",
      });
      await api.vaultLock();
      await expect(api.entryDuplicates()).rejects.toMatchObject({ code: "locked" });
    } finally {
      stop();
    }
  });

  it("fake_detail_commands_reveal_copy_totp_export_and_save_like_the_backend", async () => {
    const fake = createFakeBackend({ session: "unlocked" });
    renderWithBackend(MainApp, {}, fake);
    const ok = (r: { status: string }) => r.status === "ok";
    // Reveal and copy resolve every field kind; an unknown custom key is notFound.
    expect(await commands.entryReveal("e-visa", { kind: "cardCvv" }, null)).toEqual({ status: "ok", data: "737" });
    expect(await commands.entryReveal("e-visa", { kind: "cardNumber" }, null)).toEqual({ status: "ok", data: "4111111111111111" });
    expect(await commands.entryReveal("e-github", { kind: "totp" }, null)).toEqual({ status: "ok", data: "123456" });
    expect(await commands.entryReveal("e-gitlab", { kind: "totp" }, null)).toMatchObject({ status: "error", error: { code: "invalidInput" } });
    expect(await commands.entryCopy("e-github", { kind: "custom", key: "nope" })).toMatchObject({ status: "error", error: { code: "notFound" } });
    expect(ok(await commands.entryTotp("e-github"))).toBe(true);
    // The detail never carries a protected value, a card number or a CVV.
    const detail = await commands.entryGet("e-visa", null);
    expect(JSON.stringify(detail)).not.toContain("4111111111111111");
    expect(JSON.stringify(detail)).not.toContain("737");
    // Save replaces the editable content; restore takes an entry out of the bin.
    const model = fake.state.entries.find((e) => e.summary.id === "e-github")!.model;
    expect(await commands.entrySave({ ...structuredClone(model), urls: ["https://b.test"] })).toEqual({ status: "ok", data: "e-github" });
    expect(fake.state.entries.find((e) => e.summary.id === "e-github")!.model.urls).toEqual(["https://b.test"]);
    // Like `save_entry`: saving an entry with another group moves it, out of the bin too.
    const old = fake.state.entries.find((e) => e.summary.id === "e-old")!;
    expect(old.summary.inRecycleBin).toBe(true);
    // Like the backend, a save of a deleted entry needs the explicit `restore`.
    expect(await commands.entrySave({ ...structuredClone(old.model), groupId: WORK_GROUP_ID })).toMatchObject({
      status: "error",
      error: { code: "invalidInput" },
    });
    expect(old.summary.inRecycleBin).toBe(true);
    expect(await commands.entrySave({ ...structuredClone(old.model), groupId: WORK_GROUP_ID, restore: true })).toEqual({ status: "ok", data: "e-old" });
    expect(old.summary.inRecycleBin).toBe(false);
    old.summary.inRecycleBin = true;
    old.summary.groupId = BIN_GROUP_ID;
    old.model.groupId = BIN_GROUP_ID;
    expect(ok(await commands.entryRestore("e-old", null))).toBe(true);
    expect(fake.state.entries.find((e) => e.summary.id === "e-old")!.summary.inRecycleBin).toBe(false);
    // Like the backend's `PreviousParentGroup`: a deleted entry goes back to the group it left, and
    // to the root when it never recorded one or that group is gone.
    expect(old.summary.groupId).toBe(ROOT_GROUP_ID);
    expect(ok(await commands.entrySave({ ...structuredClone(old.model), groupId: WORK_GROUP_ID }))).toBe(true);
    expect(ok(await commands.entryDelete("e-old"))).toBe(true);
    expect(old.summary.groupId).toBe(BIN_GROUP_ID);
    expect(ok(await commands.entryRestore("e-old", null))).toBe(true);
    expect(old.summary.groupId).toBe(WORK_GROUP_ID);
    // Export answers false when the (Rust-side) save dialog is cancelled.
    fake.state.entries[0]!.model.attachments = [{ name: "a.txt", size: 1 }];
    expect(await commands.attachmentExport("e-github", "a.txt")).toEqual({ status: "ok", data: true });
    fake.state.exportCancelled = true;
    expect(await commands.attachmentExport("e-github", "a.txt")).toEqual({ status: "ok", data: false });
    expect(await commands.attachmentExport("e-github", "b.txt")).toMatchObject({ status: "error", error: { code: "notFound" } });
  });
});
