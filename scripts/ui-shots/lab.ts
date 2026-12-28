// The dev-only entry of the screenshot lab: the real roots, stores and stylesheet of src/main.ts on
// the fake backend of the unit tests, filled with seed.ts. The scenario comes from the query string:
//   ?window=main|settings|tray-panel  &session=locked|unlocked|noVault  &theme=light|dark
//   &vault=empty|clean  &recents=none  &device=touchId|failed  &trouble=1  &update=1  &lang=en|uk|ru|de  &os=macos|windows
// The page is driven from outside through `window.lab` (capture.mjs).
import { mockWindows } from "@tauri-apps/api/mocks";
import type { EntryEditModel_Serialize, Language, SessionState } from "../../src/lib/bindings";
import { createFakeBackend, type FakeBackend } from "../../src/test/fakeBackend";
import { groupNames, NOW, seedEntries, seedGroups } from "./seed";

const query = new URLSearchParams(location.search);
const label = query.get("window") ?? "main";
const theme = query.get("theme") === "dark" ? "dark" : "light";
const state = (query.get("session") ?? "unlocked") as SessionState;
const os = query.get("os") === "windows" ? "windows" : "macos";
const DAY = 86_400_000;
const HOME = "/Users/nora";
const VAULT = `${HOME}/Documents/Nora.kdbx`;

mockWindows(label);
const fake: FakeBackend = createFakeBackend({
  session: state,
  os,
  deviceUnlockAvailable: true,
  keyboardLayout: "EN",
  plugins: {
    "plugin:window|theme": () => theme,
    "plugin:window|is_focused": () => true,
    "plugin:window|is_maximized": () => false,
    "plugin:window|is_minimized": () => false,
    "plugin:window|is_visible": () => true,
    "plugin:path|resolve_directory": () => HOME,
    "plugin:dialog|open": () => `${HOME}/Documents/Archive 2024.kdbx`,
    "plugin:dialog|save": () => `${HOME}/Documents/New vault.kdbx`,
    "plugin:opener|open_url": () => null,
  },
});

const s = fake.state;
s.settings = { ...s.settings, language: (query.get("lang") ?? "en") as Language, theme, launchAtLogin: true, shortcutShow: "CommandOrControl+Shift+P", secondaryFolder: `${HOME}/Dropbox/MyPass`, unlockTouchIdEnabled: true };
s.loginItem = "enabled";
s.entries = query.get("vault") === "empty" ? [] : seedEntries();
// The documentation example secret: the editor shows a stored code source, the detail the frozen code below.
for (const entry of s.entries) if (entry.summary.hasTotp) entry.model.totp = "JBSWY3DPEHPK3PXP";
s.groups = query.get("vault") === "empty" ? seedGroups().filter((g) => g.isRecycleBin) : seedGroups();
if (state !== "noVault") {
  s.session = { ...s.session, vaultName: "Nora", vaultPath: VAULT, fileStatus: { kind: "connected", size: 1_482_000, modified: NOW - 3 * 60_000 } };
}
s.duplicateGroups = [
  { domain: "oakpine.example", memberIds: ["l-shop1", "l-shop2"] },
  { domain: "nordpost.example", memberIds: ["l-post1", "l-post2"] },
];
if (query.get("vault") === "clean") {
  s.duplicateGroups = [];
  for (const entry of s.entries) entry.summary.flags = [];
}
s.recents = [
  { path: VAULT, fileName: "Nora.kdbx", exists: true },
  { path: `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Studio Maple shared.kdbx`, fileName: "Studio Maple shared.kdbx", exists: true },
  { path: "/Volumes/Backup/Archive 2021.kdbx", fileName: "Archive 2021.kdbx", exists: false },
];
s.foundFiles = [
  { path: VAULT, modified: NOW - DAY, size: 1_482_000 },
  { path: `${HOME}/Documents/Archive 2024.kdbx`, modified: NOW - 320 * DAY, size: 902_000 },
  { path: `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Studio Maple shared.kdbx`, modified: NOW - 4 * DAY, size: 233_000 },
  { path: `${HOME}/Downloads/a very long exported vault name from the previous laptop (copy 2).kdbx`, modified: NOW - 700 * DAY, size: 61_000 },
];
if (query.has("openWarning")) s.openWarnings = [{ kind: "oldAppRunning", executable: "MyPass-Swift" }];
s.totp = { code: "492817", secondsRemaining: 21, period: 30 };
s.generatorHistory = [
  { id: "g1", url: "https://github.com", title: "GitHub", created: NOW - 12 * DAY, password: "vK7#mQ2x!tRw9ZpLd4Yc" },
  { id: "g2", url: "https://shop.oakpine.example", title: "", created: NOW - 33 * DAY, password: "tq8!LmZ2#dKf0" },
  { id: "g3", url: "", title: "", created: NOW - 90 * DAY, password: "Harbor-Violet-93-Kite" },
];
s.backups = [0, 1, 3, 8, 20].map((days, i) => ({ id: `backup-${i}`, created: NOW - days * DAY - 3_600_000, size: 1_482_000 - i * 9_000 }));
s.csvPreview = {
  total: 126,
  skipped: [{ line: 14, reason: "unterminatedQuote" }, { line: 97, reason: "fieldCountMismatch" }],
  sampleTitles: ["Airline miles", "Council tax", "Garden centre", "Home insurance", "Kindergarten portal"],
};
s.browser = {
  ...s.browser,
  hostPath: "/Applications/MyPass.app/Contents/MacOS/mypass-native-host",
  endpointStore: "keychain",
  paired: [{ id: "b1", label: "Google Chrome", createdAt: NOW - 100 * DAY, diagnostics: null }, { id: "b2", label: "Microsoft Edge", createdAt: NOW - 9 * DAY, diagnostics: null }],
  registrations: [
    { id: "chrome", display: "Google Chrome", state: "ok", manifestPath: null, detail: null },
    { id: "edge", display: "Microsoft Edge", state: "ok", manifestPath: null, detail: null },
    { id: "brave", display: "Brave", state: "missing", manifestPath: null, detail: null },
  ],
};
s.sync = { state: "idle", lastSync: NOW - 5 * 60_000 };
if (query.has("syncTooLarge")) s.sync = { state: "error", code: "tooLarge" };
if (query.get("update")) s.update = { status: { state: "available", version: "0.8.0", url: "https://example.test" }, banner: { version: "0.8.0", url: "https://example.test" } };

// Everything a settings pane can complain about at once.
if (query.get("trouble")) {
  s.browser.paired = [{ id: "b1", label: "Google Chrome", createdAt: NOW - 100 * DAY, diagnostics: { proxyState: "attachment-error", permissionState: "granted", passwordSavingEnabled: true, extensionScanState: "complete", enabledManagers: ["Bitwarden"], receivedAt: NOW - DAY } }];
  s.browser.registrations = [{ id: "edge", display: "Microsoft Edge", state: "stale", manifestPath: null, detail: null }];
  s.browser.startFailure = "listenerUnavailable";
  s.browser.listening = false;
  s.storage = { ...s.storage, fallbackActive: true };
  s.sync = { state: "unavailable", reason: "folderMissing" } as typeof s.sync;
  s.backupFailure = { at: NOW - DAY } as typeof s.backupFailure;
  s.loginItem = "requiresApproval";
  s.displaced = {
    count: 2,
    copies: [
      { location: "primary", name: ".Nora.kdbx.1.2.3.displaced", kind: "displaced", bytes: 1_300_000, id: "d1" },
      { location: "secondary", name: ".Nora.kdbx.4.5.6.aside", kind: "exchange", bytes: 1_200_000, id: null },
    ],
    unavailable: [],
  } as typeof s.displaced;
}
if (query.get("recents") === "none") s.recents = [];
const device = query.get("device");
s.device = { ...s.device, enrolled: true, touchIdEnabled: device !== "off", canOfferNow: device !== null, reason: device === null ? "disabled" : null };
// The card prompts by itself when shown: keep that prompt open so the offer can be photographed.
fake.handlers.vaultUnlockDevice = () => (device === "failed" ? Promise.reject({ code: "deviceUnlockUnavailable", detail: null }) : new Promise<never>(() => {}));
fake.handlers.appHomeDir = () => HOME;
// Native vibrancy cannot be rendered in a browser; the solid material is the documented fallback.
fake.handlers.trayPanelFit = () => "solid";
// `detailOf` knows only two group names.
const entryGet = fake.handlers.entryGet;
fake.handlers.entryGet = async (args) => {
  const detail = await entryGet(args);
  return { ...detail, groupName: groupNames[detail.groupId] ?? detail.groupName };
};
fake.install();

/** Puts a registration proposal on the fake and announces it like the browser bridge does. */
async function propose(): Promise<void> {
  const blank = (await fake.handlers.entryNewModel({ entryType: "login", groupId: null } as never)) as EntryEditModel_Serialize;
  const address = (await fake.handlers.entryNewModel({ entryType: "address", groupId: null } as never)) as EntryEditModel_Serialize;
  address.title = "Nora Lindqvist";
  s.proposals["p1"] = {
    model: { ...blank, title: "Oak & Pine Store", username: "nora@lindqvist.example", password: "Generated-Example-1", urls: ["https://shop.oakpine.example"] },
    extraFields: [
      { kind: "givenName", label: "First name", value: "Nora" },
      { kind: "phone", label: "Mobile", value: "+46 8 555 010 22" },
      { kind: "other", label: "Loyalty number", value: "OP-20931" },
      { kind: "city", label: "Town", value: "Stockholm" },
    ],
    address,
  };
  await fake.emit("proposalEvent", { id: "p1", kind: "login", url: "https://shop.oakpine.example", username: "nora@lindqvist.example", entryId: null });
}

async function pair(): Promise<void> {
  s.browser.pairing = { code: "483021", browser: "Google Chrome", expiresAt: Date.now() + 95_000 };
  await fake.emit("pairingChallengeEvent");
}

/** Deletes an entry behind the window's back, like another device or window does. */
async function deleteSelected(title: string): Promise<void> {
  const entry = s.entries.find((e) => e.summary.title === title);
  if (entry) await fake.handlers.entryDelete({ id: entry.summary.id });
}

Object.assign(window, { lab: { fake, propose, pair, deleteSelected } });
// The native traffic lights, drawn where `trafficLightPosition` puts them, so a collision shows.
if (os === "macos" && label === "main") {
  const lights = document.createElement("div");
  lights.style.cssText = "position:fixed;z-index:9;top:20px;left:18px;display:flex;gap:8px;pointer-events:none";
  for (const color of ["#ff5f57", "#febc2e", "#28c840"]) {
    const light = document.createElement("i");
    light.style.cssText = `width:12px;height:12px;border-radius:50%;background:${color}`;
    lights.append(light);
  }
  document.body.append(lights);
}

// The mocks above must be in place before the entry of the app runs.
await import("../../src/main");
