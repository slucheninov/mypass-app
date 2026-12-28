// An in-memory stand-in for the Rust backend, installed with `mockIPC` (see render.ts). Every command
// of bindings.ts has a handler; a wire name it does not know (an unknown command or plugin call)
// throws `NotImplementedInFake(<name>)`, so a test never gets a silent default.
//
// The `handlers` object is typed against the generated `commands` of bindings.ts, so a command
// added on the Rust side and missing here fails `pnpm check`; the key sets are also compared at
// run time (fakeBackend.test.ts). There are no command counts anywhere.
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import type {
  AddressDto,
  PersonDto,
  EntryTypeDto,
  ApiError,
  HistoryReveal,
  DeviceUnlockOffer_Serialize,
  DeviceUnlockStatus_Serialize,
  UpdateStatus_Serialize,
  AttachmentMeta,
  BackupFailure,
  BackupItem,
  BrowserRegistrationDto_Serialize,
  BrowserStatus_Serialize,
  BrowserProposal_Serialize,
  EntryEditModel_Serialize,
  EntryMergeRequest,
  CsvPreview,
  commands,
  DraftVersionDto,
  events,
  FieldRef,
  DisplacedCopies_Serialize,
  FoundVaultFileDto,
  GeneratorHistoryItem,
  GroupNode_Serialize,
  LoginItemStatus,
  OpenWarning,
  PickedFile,
  RecentVaultDto,
  RulesSummary_Serialize,
  SecondaryStatus_Serialize,
  SessionState,
  SessionStatus_Serialize,
  Settings_Serialize,
  ShortcutConflictEvent,
  StorageStatus,
  TotpDto,
} from "../lib/bindings";
import {
  BIN_GROUP_ID,
  blockOf,
  cardDto,
  FIXTURE_MASTER_PASSWORD,
  FIXTURE_PASSKEY_CREDENTIAL_ID,
  PERSONAL_GROUP_ID,
  ROOT_GROUP_ID,
  defaultSettings,
  detailOf,
  changedKeys,
  makeEntry,
  fixtureEntries,
  fixtureGroups,
  fixtureSidebar,
  listEntries,
  sessionStatus,
  type FixtureEntry,
} from "./fixtures";

type Commands = typeof commands;
export type CommandName = keyof Commands;
export type EventName = keyof typeof events;

const ADDRESS_FIELDS: ReadonlySet<string> = new Set<keyof AddressDto>([
  "label", "fullName", "givenName", "familyName", "organization", "addressLine1", "addressLine2",
  "city", "region", "postalCode", "countryCode", "countryName", "phone", "email",
]);

/** The person fields a copy or reveal may name (never the address links). */
const PERSON_FIELDS: ReadonlySet<string> = new Set<keyof PersonDto>([
  "label", "givenName", "familyName", "middleName", "email", "birthDate",
]);

/** Canonical shortcuts the backend refuses on every platform (a subset of its reserved list). */
const RESERVED_SHORTCUTS = new Set(["CommandOrControl+Q", "CommandOrControl+W", "CommandOrControl+Tab"]);

/** The success payload of a generated command (a `Result` is unwrapped; `shortcutConflictsTake` has none). */
export type OkData<K extends CommandName> =
  Awaited<ReturnType<Commands[K]>> extends infer R
    ? R extends { status: "ok"; data: infer D }
      ? D
      : R extends { status: "error" }
        ? never
        : R
    : never;

// Arguments arrive as the named object the generated wrapper sends. Handlers destructure what
// they need; the loose type keeps the table readable and is checked by the tests that use them.
export type Args = Record<string, any>;
export type Handler<K extends CommandName> = (args: Args) => OkData<K> | Promise<OkData<K>>;
export type Handlers = { [K in CommandName]: Handler<K> };

export class NotImplementedInFake extends Error {
  constructor(command: string) {
    super(`NotImplementedInFake(${command})`);
    this.name = "NotImplementedInFake";
  }
}

/** A handler that throws a backend failure: `throw apiError("locked")` inside a handler. */
export function apiError(code: ApiError["code"], message = ""): ApiError {
  return { code, message };
}

export interface FakeBackendOptions {
  os?: string;
  deviceUnlockAvailable?: boolean;
  /** The short layout code `platform_keyboard_layout` reports; `null` means unsupported. */
  keyboardLayout?: string | null;
  /** The session state the fake starts in (default `locked`). */
  session?: SessionState;
  /** Opt-in handlers for plugin calls by wire name, e.g. `"plugin:opener|open_url"`. */
  plugins?: Record<string, (payload: unknown) => unknown>;
}

export interface FakeCall {
  command: CommandName;
  args: Args;
}

/** The mutable in-memory vault behind the implemented handlers. */
export interface FakeState {
  /** What `browser_status` answers; `browser_revoke`, `browser_pairing_cancel` and `browser_reset_pairings` edit it. */
  browser: BrowserStatus_Serialize;
  device: DeviceUnlockStatus_Serialize;
  extensionUnlockRequested: boolean;
  update: UpdateStatus_Serialize;
  /** What `browser_reinstall_host` answers. */
  browserReinstall: BrowserRegistrationDto_Serialize[];
  /** Save proposals by id: `browser_proposal_take` hands one out once, like the Rust store. */
  proposals: Record<string, BrowserProposal_Serialize>;
  session: SessionStatus_Serialize;
  settings: Settings_Serialize;
  entries: FixtureEntry[];
  /** Candidate buckets seeded by tests. The real account/domain matcher runs in Rust. */
  duplicateGroups: { domain: string; memberIds: string[] }[];
  /** The group tree below the root (the recycle bin last); `group_*` commands edit it. */
  groups: GroupNode_Serialize[];
  masterPassword: string;
  /** Vaults a test registers by path: `vault_open` of one loads its own content and password. */
  vaults: Record<string, { entries: FixtureEntry[]; groups: GroupNode_Serialize[]; masterPassword?: string }>;
  /** What `vault_open_warnings` answers for every path (default none). */
  openWarnings: OpenWarning[];
  /** What `vault_storage_status` answers (default a local vault, all clear). */
  storage: StorageStatus;
  /** The recent-vaults list `vault_recent` returns; `vault_forget` and a successful open/create edit it. */
  recents: RecentVaultDto[];
  /** What `vault_find_files` returns (default none). */
  foundFiles: FoundVaultFileDto[];
  /** Paths `vault_create` refuses with `alreadyExists`. */
  existingFiles: string[];
  /** The vault's `RecycleBinEnabled` flag, reported by `sidebar_get`; when false a delete purges. */
  recycleBinEnabled: boolean;
  /** Refuse a merge when the vault cannot retain the pre-merge snapshot. */
  historyCannotRetain: boolean;
  /** What `entry_totp` answers, valid for `secondsRemaining` from the call on (and what `entry_reveal`/`entry_copy` resolve a `totp` field to). */
  totp: { code: string; secondsRemaining: number; period: number };
  /** Makes `attachment_export` answer `false`, like a cancelled save dialog. */
  exportCancelled: boolean;
  /** What the window plugin's `is_minimized` answers (only reachable after `mockWindows`). */
  minimized: boolean;
  /** What the next `attachment_pick` answers, like the files chosen in the native dialog (empty = cancelled). */
  pickResult: PickedFile[];
  /** A failure the next `entry_save` throws (then it is cleared), e.g. `invalidInput`. */
  saveFailure: ApiError["code"] | null;
  /** Saved note versions per entry id, newest last. */
  drafts: Record<string, DraftVersionDto[]>;
  /** Like a draft key that cannot be created: `draft_save` answers `false` and stores nothing. */
  draftsAvailable: boolean;
  /** Site rules by canonical host (lower case, no scheme, path or `www.`); `generator_rules_summary` and `generator_generate` read them. */
  generatorRules: Record<string, RulesSummary_Serialize>;
  /** The generator history, oldest first; a row keeps its password here like the vault's hidden group does. */
  generatorHistory: (GeneratorHistoryItem & { password: string })[];
  /** The backup files `backup_list` shows, newest first. */
  backups: BackupItem[];
  /** The last snapshot failure `backup_list` reports. */
  backupFailure: BackupFailure | null;
  /** A failure the next `backup_restore` throws (then it is cleared), e.g. `invalidInput` for a password mismatch. */
  restoreFailure: ApiError["code"] | null;
  /** What `settings_login_item_status` answers; `settings_update` of `launchAtLogin` flips enabled/disabled. */
  loginItem: LoginItemStatus;
  /** A system message the next `launchAtLogin` update fails with (code `internal`), like a refused registration. */
  loginItemError: string | null;
  /** A failure the next `settings_update` throws (then it is cleared). */
  settingsFailure: ApiError["code"] | null;
  /** What the next `import_csv_preview` shows, like the file chosen in the native dialog (`null` = cancelled). */
  csvPreview: CsvPreview | null;
  /** A failure the next `import_csv_preview` throws (then it is cleared), with the backend's English message. */
  csvFailure: ApiError | null;
  /** What the next `shortcut_conflicts_take` returns (and empties). */
  shortcutConflicts: ShortcutConflictEvent[];
  /** Like `AppCore::new_entry_requests` (without its TTL, which Rust tests pin): the one pending
   *  new-entry request, taken by `appTakeNewEntry`. */
  newEntryRequest: EntryTypeDto | null;
  /** What `sync_status` answers; `sync_now` and `sync_disconnect_secondary` edit it. */
  sync: SecondaryStatus_Serialize;
  /** What `sync_displaced_status` answers; `sync_displaced_delete` removes the copy whose id it names. */
  displaced: DisplacedCopies_Serialize;
}

export interface FakeBackend {
  handlers: Handlers;
  state: FakeState;
  /** Every command the webview invoked, in order. */
  calls: FakeCall[];
  /** Installs this backend as the IPC of the current test (called by `renderWithBackend`). */
  install(): void;
  /** Delivers a backend event to the listeners registered through the generated `events`. */
  emit(event: EventName, payload?: unknown): Promise<void>;
  /** Changes the stored settings outside the webview and broadcasts `SettingsChanged` like the
   *  backend does: with the public part only. */
  changeSettings(patch: Partial<Settings_Serialize>): Promise<void>;
}

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export function createFakeBackend(opts: FakeBackendOptions = {}): FakeBackend {
  const { os = "macos", deviceUnlockAvailable = false, keyboardLayout = null } = opts;
  const state: FakeState = {
    browser: {
      listening: true,
      pairingStoreFailed: false,
      startFailure: null,
      paired: [],
      pairing: null,
      registrations: [],
      hostPath: null,
      endpointStore: "developmentFile",
      canReinstallHost: true,
    },
    device: { available: deviceUnlockAvailable, biometrics: deviceUnlockAvailable, enrolled: false, touchIdEnabled: false, macPasswordEnabled: false, canOfferNow: false, reason: "disabled", deviceFailures: 0, deviceBlocked: false },
    extensionUnlockRequested: false,
    update: { status: { state: "idle" }, banner: null },
    browserReinstall: [],
    proposals: {},
    session: sessionStatus(opts.session ?? "locked"),
    settings: defaultSettings(),
    entries: fixtureEntries(),
    duplicateGroups: [],
    groups: fixtureGroups(),
    masterPassword: FIXTURE_MASTER_PASSWORD,
    vaults: {},
    openWarnings: [],
    storage: { location: "local", fallbackActive: false, cacheAhead: false, downloading: false },
    recents: [],
    foundFiles: [],
    existingFiles: [],
    recycleBinEnabled: true,
    historyCannotRetain: false,
    totp: { code: "123456", secondsRemaining: 12, period: 30 },
    exportCancelled: false,
    minimized: false,
    pickResult: [],
    saveFailure: null,
    drafts: {},
    draftsAvailable: true,
    generatorRules: {},
    generatorHistory: [],
    backups: [],
    backupFailure: null,
    restoreFailure: null,
    loginItem: "disabled",
    loginItemError: null,
    settingsFailure: null,
    csvPreview: null,
    csvFailure: null,
    shortcutConflicts: [],
    newEntryRequest: null,
    sync: { state: "off" },
    displaced: { count: 0, copies: [], unavailable: [] },
  };
  /** Like the Rust grant: set by a successful preview, spent by the next commit. */
  let csvRemembered: CsvPreview | null = null;
  // The real backend emits its events as a side effect of a command; so does the fake.
  const publish = (event: EventName, payload: unknown) => void emit(kebab(event), payload ?? null);
  const currentTotp = (): TotpDto => {
    const { code, secondsRemaining, period } = state.totp;
    return { code, period, expiresAt: Date.now() + secondsRemaining * 1000 };
  };
  const requireUnlocked = () => {
    if (state.session.state !== "unlocked") throw apiError("locked");
  };
  /** Like Rust's `ensure_unlocked`, the gate of every settings read, change and pane action:
   *  `noVault` without a vault, `locked` while locked. */
  const settingsGate = () => {
    if (state.session.state === "noVault") throw apiError("noVault");
    requireUnlocked();
  };
  /** Like Rust's `PublicSettings`: what `settings_get_public` and every `SettingsChanged` carry. */
  const publicSettings = () => ({
    language: state.settings.language,
    theme: state.settings.theme,
    shortcutLock: state.settings.shortcutLock,
    shortcutShow: state.settings.shortcutShow,
    updateCheckEnabled: state.settings.updateCheckEnabled,
  });
  /** Like Rust's `DeviceUnlockService::offer`: the button and the current unlock flow. */
  const deviceOffer = (): DeviceUnlockOffer_Serialize => {
    const d = state.device;
    const canOfferNow = d.available && d.canOfferNow;
    const method = !canOfferNow ? null
      : d.touchIdEnabled && d.macPasswordEnabled ? "touchIdOrMacPassword" as const
        : d.touchIdEnabled ? "touchId" as const : "macPassword" as const;
    const expired = d.reason === "deviceWindowExpired" || d.reason === "accountWindowExpired";
    return {
      canOfferNow,
      label: expired ? "masterPasswordRequired" : method,
      touchIdAvailable: canOfferNow && d.biometrics && d.touchIdEnabled,
      deviceFailures: d.deviceFailures,
      deviceBlocked: d.deviceBlocked,
    };
  };
  const findEntry = (id: string) => {
    const found = state.entries.find((e) => e.summary.id === id);
    if (!found) throw apiError("notFound");
    return found;
  };
  // Group tree helpers (independent of the app's own, so a client bug cannot hide behind them).
  const locate = (id: string, nodes: GroupNode_Serialize[] = state.groups): { node: GroupNode_Serialize; siblings: GroupNode_Serialize[] } | null => {
    for (const node of nodes) {
      if (node.id === id) return { node, siblings: nodes };
      const inside = locate(id, node.children);
      if (inside) return inside;
    }
    return null;
  };
  const subtreeIds = (node: GroupNode_Serialize): string[] => [node.id, ...node.children.flatMap(subtreeIds)];
  /** The list a new child of `parentId` goes into; the top level keeps the recycle bin last. */
  const childrenOf = (parentId: string | null): GroupNode_Serialize[] => {
    if (parentId === null || parentId === ROOT_GROUP_ID) return state.groups;
    const parent = locate(parentId);
    if (!parent) throw apiError("notFound");
    return parent.node.children;
  };
  const place = (list: GroupNode_Serialize[], node: GroupNode_Serialize) => {
    const bin = list.findIndex((g) => g.isRecycleBin);
    list.splice(bin === -1 ? list.length : bin, 0, node);
  };
  /** The group each bin entry was deleted from (`PreviousParentGroup`), by entry id. */
  const origins = new Map<string, string>();
  const sendToBin = (entry: FixtureEntry) => {
    origins.set(entry.summary.id, entry.summary.groupId);
    entry.summary.groupId = BIN_GROUP_ID;
    entry.model.groupId = BIN_GROUP_ID;
    entry.summary.inRecycleBin = true;
  };
  /** Like `Database::delete_entry`: purges when the bin is disabled or the entry is already in it. */
  const deleteLikeBackend = (entry: FixtureEntry) => {
    if (!state.recycleBinEnabled || entry.summary.inRecycleBin) {
      state.entries.splice(state.entries.indexOf(entry), 1);
    } else {
      sendToBin(entry);
    }
  };
  const changed = () => publish("vaultChanged", null);
  /** The value behind a field reference, as the backend would copy or reveal it. */
  const secretOf = (entry: FixtureEntry, field: FieldRef): string => {
    const { model } = entry;
    switch (field.kind) {
      case "password":
        return model.password;
      case "username":
        return model.username;
      case "url":
        return model.urls[0] ?? "";
      case "urlAt": {
        const url = model.urls[field.index];
        if (url === undefined) throw apiError("notFound");
        return url;
      }
      case "notesBody":
        return model.notes;
      case "cardNumber":
        return model.card?.number ?? "";
      case "cardHolder":
        return model.card?.holder ?? "";
      case "cardExpiry":
        return model.card?.expiry ?? "";
      case "block":
        return blockOf(model).join("\n");
      case "cardCvv":
        return model.card?.cvv ?? "";
      case "address":
        if (!ADDRESS_FIELDS.has(field.name)) throw apiError("invalidInput");
        return model.address?.[field.name as keyof AddressDto] ?? "";
      case "person": {
        if (!PERSON_FIELDS.has(field.name)) throw apiError("invalidInput");
        const value = model.person?.[field.name as Exclude<keyof PersonDto, "addressIds">];
        return value ?? "";
      }
      case "totp":
        if (!entry.summary.hasTotp) throw apiError("invalidInput");
        return state.totp.code;
      case "custom": {
        const found = model.customFields.find((f) => f.key === field.key);
        if (!found) throw apiError("notFound");
        return found.value;
      }
    }
  };
  let groupSeq = 0;
  let generatedSeq = 0;
  let historySeq = 0;
  let revisionSeq = 0;
  /** Like `editing::revealable_fields`: the changed fields whose old value the version still holds. */
  const revealableOf = (model: EntryEditModel_Serialize, keys: string[]): HistoryReveal[] => {
    const out: HistoryReveal[] = [];
    for (const key of keys) {
      let field: FieldRef | null = null;
      switch (key) {
        case "UserName":
          field = { kind: "username" };
          break;
        case "Password":
          field = { kind: "password" };
          break;
        case "URL":
          field = model.urls.length > 0 ? { kind: "url" } : null;
          break;
        case "Notes":
        case "MyPass.NotesBody":
          field = { kind: "notesBody" };
          break;
        case "MyPass.CardNumber":
          field = model.card ? { kind: "cardNumber" } : null;
          break;
        case "MyPass.CVV":
          field = model.card ? { kind: "cardCvv" } : null;
          break;
        case "Title":
        case "otp":
        case "Attachments":
          break;
        default:
          if (!key.startsWith("MyPass.") && !key.startsWith("KPEX_") && model.customFields.some((f) => f.key === key)) {
            field = { kind: "custom", key };
          }
      }
      if (field && !out.some((r) => JSON.stringify(r.field) === JSON.stringify(field))) out.push({ key, field });
    }
    return out;
  };
  /** The host a rules lookup keys on: what the user typed or pasted, reduced to its lower-case host. */
  const canonicalHost = (raw: string) =>
    raw.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/^www\./, "");
  const rulesOf = (host: string | null | undefined): RulesSummary_Serialize | null =>
    host ? (state.generatorRules[canonicalHost(host)] ?? null) : null;
  const recordHistory = (value: string, url: string) => {
    const title = canonicalHost(url) || url;
    state.generatorHistory.push({ id: `gen-${++historySeq}`, url, title, created: 1_700_000_000_000 + historySeq * 1000, password: value });
    if (state.generatorHistory.length > 30) state.generatorHistory.shift();
    changed();
  };
  let entrySeq = 0;
  /** Tokens `attachment_pick` handed out; `entry_save` swaps each for its file and spends it. */
  const pickedFiles = new Map<string, PickedFile>();

  let sessionRef = 0;
  const setSession = (next: SessionStatus_Serialize) => {
    if (state.session.state !== next.state || state.session.vaultPath !== next.vaultPath) {
      sessionRef++;
      Object.assign(state.device, { deviceFailures: 0, deviceBlocked: false });
    }
    state.session = next;
    publish("sessionChanged", structuredClone(next));
    return structuredClone(next);
  };

  const fileNameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;
  const rememberRecent = (path: string) => {
    state.recents = [
      { path, fileName: fileNameOf(path), exists: true },
      ...state.recents.filter((r) => r.path !== path),
    ];
  };
  // Opening or creating a vault unlocks it straight away, like the real backend.
  const openVault = (path: string, name: string) => {
    rememberRecent(path);
    return setSession({
      state: "unlocked",
      vaultPath: path,
      vaultName: name,
      lockReason: null,
      fileStatus: { kind: "connected", size: 4096, modified: 1_700_000_000_000 },
      save: { state: "idle", message: null },
    });
  };

  const duplicateGate = () => {
    if (state.session.state === "noVault") throw apiError("noVault");
    requireUnlocked();
  };
  const liveDuplicateEntry = (id: string) =>
    state.entries.find((e) => e.summary.id === id && !e.summary.inRecycleBin);
  const duplicateRevisions = new WeakMap<FixtureEntry, { content: string; revision: string }>();
  const duplicateRevision = (entry: FixtureEntry) => {
    const content = JSON.stringify([entry.modified, entry.model]);
    const current = duplicateRevisions.get(entry);
    if (current?.content === content) return current.revision;
    const revision = `duplicate-${++revisionSeq}`;
    duplicateRevisions.set(entry, { content, revision });
    return revision;
  };
  const staleDuplicate = () => apiError("invalidInput", "Duplicate entries changed. Refresh and try again");

  const handlers = {
    appHomeDir: () => os === "windows" ? "C:\\Users\\someone" : "/Users/someone",
    appInfo: () => ({
      version: "0.0.0-test",
      os,
      deviceUnlockAvailable,
    }),
    // Like Rust: taken at most once, and only while unlocked (locked, the request keeps waiting).
    appTakeNewEntry: () => {
      if (state.session.state !== "unlocked") return null;
      const taken = state.newEntryRequest;
      state.newEntryRequest = null;
      return taken;
    },
    appOpenSettings: () => null,
    // Only the call log matters: the window and the quit flow live in Rust.
    appQuit: () => null,
    // Only the call log matters: the flag is read by the Rust quit flow.
    appSetEditorDirty: () => null,
    appShowMain: () => null,
    appRecordActivity: () => null,
    // Only the call log matters: the file manager opens on the Rust side.
    appRevealBackups: () => {
      settingsGate();
      return null;
    },
    // Like Rust: the save dialog opens there; `false` means the user cancelled it.
    attachmentExport: ({ entryId, name }) => {
      requireUnlocked();
      if (!findEntry(entryId).model.attachments.some((a) => a.name === name)) throw apiError("notFound");
      return !state.exportCancelled;
    },
    // Like Rust: the native dialog opens there; the webview only gets single-use tokens back.
    attachmentPick: () => {
      requireUnlocked();
      const picked = structuredClone(state.pickResult);
      state.pickResult = [];
      for (const file of picked) pickedFiles.set(file.token, file);
      return picked;
    },
    backupList: () => (settingsGate(), {
      items: structuredClone(state.backups),
      lastFailure: structuredClone(state.backupFailure),
      count: state.settings.backupCount,
      interval: state.settings.backupInterval,
    }),
    // Like Rust: the vault is replaced and locked; a wrong-password backup is `invalidInput`.
    // The Browser pane's backend. Only the state and the events are modelled; the window and the file manager live in Rust.
    // Like Rust: only the active code, in every session state (pairing while locked is a feature).
    browserPairingStatus: () => structuredClone(state.browser.pairing),
    browserPairingCancel: () => {
      state.browser.pairing = null;
      publish("pairingChallengeEvent", null);
      return null;
    },
    browserProposalTake: ({ id }) => {
      const model = state.proposals[id];
      if (!model) throw apiError("notFound");
      delete state.proposals[id];
      return structuredClone(model);
    },
    browserUnregisterHost: () => {
      settingsGate();
      state.browser.registrations = state.browser.registrations.map((r) => ({ ...r, state: "missing", detail: null }));
      publish("bridgeChangedEvent", null);
      return structuredClone(state.browser.registrations);
    },
    browserReinstallHost: () => (settingsGate(), structuredClone(state.browserReinstall)),
    browserResetPairings: () => {
      settingsGate();
      state.browser.paired = [];
      state.browser.pairingStoreFailed = false;
      state.browser.listening = true;
      publish("bridgeChangedEvent", null);
      return null;
    },
    browserRevoke: ({ id }) => {
      settingsGate();
      state.browser.paired = state.browser.paired.filter((b) => b.id !== id);
      publish("bridgeChangedEvent", null);
      return null;
    },
    browserShowExtensionFolder: () => (settingsGate(), null),
    browserStatus: () => (settingsGate(), structuredClone(state.browser)),
    backupRestore: ({ id }) => {
      settingsGate();
      if (state.restoreFailure) {
        const code = state.restoreFailure;
        state.restoreFailure = null;
        throw apiError(code);
      }
      if (!state.backups.some((b) => b.id === id)) throw apiError("notFound");
      setSession({ ...sessionStatus("locked"), lockReason: "manual" });
      return null;
    },
    draftClear: ({ entryId }) => {
      requireUnlocked();
      delete state.drafts[entryId];
      return null;
    },
    // `false` is "no draft key": nothing is stored and the editor works without drafts.
    draftSave: ({ entryId, notes }) => {
      requireUnlocked();
      if (!state.draftsAvailable) return false;
      const list = (state.drafts[entryId] ??= []);
      list.push({ id: `draft-${list.length + 1}-${entryId}`, savedAt: Date.now(), notes });
      if (list.length > 10) list.shift();
      return true;
    },
    // Newest first, like the backend.
    draftVersions: ({ entryId }) => {
      requireUnlocked();
      return structuredClone(state.drafts[entryId] ?? []).reverse();
    },
    // The value goes to the (fake) clipboard inside Rust and never reaches the webview.
    // Like `editing::clone_entry`: a copy without passkey, history and favorite, in the same group.
    entryClone: ({ id }) => {
      requireUnlocked();
      const source = findEntry(id);
      if (source.summary.inRecycleBin) throw apiError("invalidInput");
      const copy = structuredClone(source);
      const copyId = `e-copy-${++groupSeq}`;
      const taken = new Set(state.entries.map((e) => e.summary.title));
      let n = 2;
      while (taken.has(`${source.summary.title} (${n})`)) n += 1;
      const title = `${source.summary.title} (${n})`;
      Object.assign(copy.summary, { id: copyId, title, favorite: false, hasPasskey: false });
      Object.assign(copy.model, { id: copyId, title, favorite: false, passkey: null, passkeyRef: null });
      Object.assign(copy, { history: [], passkey: null, usageCount: 0 });
      state.entries.push(copy);
      changed();
      return copyId;
    },
    entryCopy: ({ id, field }) => {
      requireUnlocked();
      secretOf(findEntry(id), field);
      return null;
    },
    entryDelete: ({ id }) => {
      requireUnlocked();
      deleteLikeBackend(findEntry(id));
      changed();
      return null;
    },
    // Like `queries::duplicate_differences`: names, never values, and only for a live pair.
    entryDuplicateDifferences: ({ request }) => {
      duplicateGate();
      const { keeperId: leftId, donorId: rightId } = request;
      const left = liveDuplicateEntry(leftId);
      const right = liveDuplicateEntry(rightId);
      if (!left || !right) throw apiError("notFound");
      if (leftId === rightId || !state.duplicateGroups.some(({ memberIds }) => memberIds.includes(leftId) && memberIds.includes(rightId))) {
        throw apiError("invalidInput", "The entries are not duplicates");
      }
      if (request.sessionRef !== String(sessionRef) || request.keeperRevision !== duplicateRevision(left)
        || request.donorRevision !== duplicateRevision(right)) throw staleDuplicate();
      const [a, b] = [left.model, right.model];
      const differs = (x: unknown, y: unknown) => JSON.stringify(x) !== JSON.stringify(y);
      const valueOf = (model: typeof a, key: string) => model.customFields.find((f) => f.key === key)?.value ?? "";
      return {
        password: a.password !== b.password,
        totp: a.totp !== b.totp,
        passkey: differs(left.passkey ?? null, right.passkey ?? null),
        notes: a.notes !== b.notes,
        attachments: differs(a.attachments, b.attachments),
        customFields: [...new Set([...a.customFields, ...b.customFields].map((f) => f.key))].filter((key) => valueOf(a, key) !== valueOf(b, key)),
      };
    },
    entryDuplicates: () => {
      duplicateGate();
      const groups = state.duplicateGroups.flatMap(({ domain, memberIds }) => {
        const members = [...new Set(memberIds)].flatMap((id) => {
          const entry = liveDuplicateEntry(id);
          if (!entry || entry.model.entryType !== "login") return [];
          return [{
            id, title: entry.model.title, hasPassword: entry.model.password !== "",
            modified: entry.modified, revision: duplicateRevision(entry),
          }];
        });
        members.sort((a, b) =>
          Number(b.hasPassword) - Number(a.hasPassword) || b.modified - a.modified
          || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return members.length > 1 ? [{ domain, members }] : [];
      });
      return { sessionRef: String(sessionRef), groups };
    },
    entryEditModel: ({ id }) => {
      requireUnlocked();
      return structuredClone(findEntry(id).model);
    },
    entryEmptyBin: () => {
      requireUnlocked();
      const before = state.entries.length;
      state.entries = state.entries.filter((e) => !e.summary.inRecycleBin);
      const count = before - state.entries.length;
      if (count > 0) changed();
      return count;
    },
    entryGet: ({ id, expected }) => {
      requireUnlocked();
      const entry = findEntry(id);
      if (expected && (expected.sessionRef !== String(sessionRef)
        || entry.summary.inRecycleBin || expected.revision !== duplicateRevision(entry))) throw staleDuplicate();
      return detailOf(entry, state.entries);
    },
    // Newest first; `changedFields` names what the next newer version (or the entry) changed.
    entryHistory: ({ id }) => {
      requireUnlocked();
      const found = findEntry(id);
      return [...found.history].reverse().map((v, index) => {
        const newer = found.history[found.history.length - index] ?? { model: found.model };
        const changedFields = v.changedFields ?? changedKeys(v.model, newer.model);
        v.revision ??= `rev-${++revisionSeq}`;
        return {
          index,
          revision: v.revision,
          modified: v.modified,
          title: v.model.title,
          changedFields,
          revealable: revealableOf(v.model, changedFields),
        };
      });
    },
    // Like `editing::restore_history`: the current state is snapshotted first (the restore is
    // undoable), then the version's content replaces it; the group and the favourite stay.
    // The version is named by its `revision` (never an index, which shifts): a stale one is `notFound`.
    entryHistoryRestore: ({ id, revision }) => {
      requireUnlocked();
      const found = findEntry(id);
      const old = found.history.find((v) => v.revision === revision);
      if (!old) throw apiError("notFound");
      found.history.push({ modified: found.modified, model: structuredClone(found.model) });
      found.model = {
        ...structuredClone(old.model),
        id: found.model.id,
        groupId: found.model.groupId,
        favorite: found.model.favorite,
      };
      found.summary.title = found.model.title;
      found.summary.subtitle = found.model.username;
      found.summary.hasTotp = found.model.totp !== "";
      found.summary.attachmentCount = found.model.attachments.length;
      found.modified += 1;
      found.summary.modified = found.modified;
      changed();
      return null;
    },
    entryList: ({ query }) => {
      requireUnlocked();
      return listEntries(state.entries, query, state.groups);
    },
    entryMerge: ({ request }) => {
      duplicateGate();
      const { sessionRef: expectedSession, keeperId, keeperRevision, donorId, donorRevision }: EntryMergeRequest = request;
      if (expectedSession !== String(sessionRef) || keeperId === donorId) throw staleDuplicate();
      const keeper = liveDuplicateEntry(keeperId);
      const donor = liveDuplicateEntry(donorId);
      if (!keeper || !donor) throw apiError("notFound");
      if (duplicateRevision(keeper) !== keeperRevision || duplicateRevision(donor) !== donorRevision
        || keeper.model.entryType !== "login" || donor.model.entryType !== "login"
        || !state.duplicateGroups.some(({ memberIds }) => memberIds.includes(keeperId) && memberIds.includes(donorId))) {
        throw staleDuplicate();
      }
      if (!state.recycleBinEnabled) throw apiError("invalidInput", "Enable Deleted before merging entries");
      if (state.historyCannotRetain) throw apiError("invalidInput", "History settings cannot retain a pre-merge snapshot");
      keeper.history.push({ model: structuredClone(keeper.model), modified: keeper.modified });
      keeper.model.password ||= donor.model.password;
      keeper.model.urls = [...new Set([...keeper.model.urls, ...donor.model.urls])];
      keeper.modified = keeper.summary.modified = Math.max(keeper.modified, donor.modified) + 1000;
      sendToBin(donor);
      changed();
      return null;
    },
    entryMove: ({ id, groupId }) => {
      requireUnlocked();
      const found = findEntry(id);
      if (groupId !== ROOT_GROUP_ID && !locate(groupId)) throw apiError("notFound");
      found.summary.groupId = groupId;
      found.model.groupId = groupId;
      found.summary.inRecycleBin = locate(groupId)?.node.isRecycleBin ?? false;
      changed();
      return null;
    },
    entryNewModel: ({ entryType, groupId }) => {
      requireUnlocked();
      const blankAddress = {
        label: "Home",
        fullName: "",
        givenName: "",
        familyName: "",
        organization: "",
        addressLine1: "",
        addressLine2: "",
        city: "",
        region: "",
        postalCode: "",
        countryCode: "",
        countryName: "",
        phone: "",
        email: "",
      };
      return {
        id: null,
        entryType,
        groupId: groupId ?? (locate(PERSONAL_GROUP_ID) ? PERSONAL_GROUP_ID : ROOT_GROUP_ID),
        title: "",
        favorite: false,
        username: "",
        password: "",
        urls: [],
        uriMatchMode: "registrable-domain",
        totp: "",
        notes: "",
        address: entryType === "address" ? blankAddress : null,
        person:
          entryType === "person"
            ? { label: "", givenName: "", familyName: "", middleName: "", email: "", birthDate: "", addressIds: [] }
            : null,
        card: entryType === "card" ? { holder: "", number: "", expiry: "", cvv: "" } : null,
        customFields: [],
        attachments: [],
        attachmentOps: [],
        passkey: null,
        removePasskey: false,
        passkeyRef: null,
        restore: false,
        signInEdit: { op: "unchanged" },
      };
    },
    // Like `queries::passkey_details`: the metadata plus the public credential id, never the key.
    entryPasskeyDetails: ({ id }) => {
      requireUnlocked();
      const found = findEntry(id);
      if (!found.passkey?.usable) return null;
      const { relyingParty, username, created } = found.passkey;
      return { relyingParty, username, created, credentialId: FIXTURE_PASSKEY_CREDENTIAL_ID };
    },
    entryPurge: ({ id }) => {
      requireUnlocked();
      state.entries.splice(state.entries.indexOf(findEntry(id)), 1);
      changed();
      return null;
    },
    // Like `editing::restore_entry`: only a bin entry, into `groupId`, or (null) back into the group
    // it was deleted from while that group is still live, the root otherwise.
    entryRestore: ({ id, groupId }) => {
      requireUnlocked();
      const found = findEntry(id);
      if (!found.summary.inRecycleBin) throw apiError("invalidInput");
      const origin = origins.get(id);
      const live = origin !== undefined && (origin === ROOT_GROUP_ID || locate(origin) !== null);
      const target = groupId ?? (live ? origin : ROOT_GROUP_ID);
      if (target !== ROOT_GROUP_ID && (!locate(target) || locate(target)?.node.isRecycleBin)) {
        throw apiError(locate(target) ? "invalidInput" : "notFound");
      }
      origins.delete(id);
      found.summary.groupId = target;
      found.model.groupId = target;
      found.summary.inRecycleBin = false;
      changed();
      return null;
    },
    // Like `editing::reveal_history`: one value of the version named by `revision` (never an
    // index, which shifts), never a one-time code; `entryHistory` itself carries no values.
    entryHistoryReveal: ({ id, revision, field }) => {
      requireUnlocked();
      const found = findEntry(id);
      const version = found.history.find((v) => v.revision === revision);
      if (!version) throw apiError("notFound");
      if (field.kind === "totp") throw apiError("invalidInput");
      return secretOf({ ...found, model: version.model }, field);
    },
    entryReveal: ({ id, field, expected }) => {
      requireUnlocked();
      const entry = findEntry(id);
      if (expected && (expected.sessionRef !== String(sessionRef)
        || entry.summary.inRecycleBin || expected.revision !== duplicateRevision(entry))) throw staleDuplicate();
      return secretOf(entry, field);
    },
    // Creates (no id) or replaces the entry like `Database::save_entry`: the title is trimmed (an
    // address with none takes its label), attachment ops are applied in order with the real limits
    // (8 files, 5 MB each), and a token is spent when it is swapped for its file.
    entrySave: ({ model }) => {
      requireUnlocked();
      if (state.saveFailure) {
        const code = state.saveFailure;
        state.saveFailure = null;
        throw apiError(code);
      }
      // Like `save_entry`: a group that is gone is `notFound`; the bin or a group below it is
      // `invalidInput`; an entry in the bin is saved only with the explicit `restore`.
      if (model.groupId !== ROOT_GROUP_ID) {
        const target = locate(model.groupId);
        if (!target) throw apiError("notFound");
        const bin = state.groups.find((g) => g.isRecycleBin);
        const deleted = bin !== undefined && (bin.id === model.groupId || locate(model.groupId, bin.children) !== null);
        if (deleted) throw apiError("invalidInput");
      }
      if (model.id && findEntry(model.id).summary.inRecycleBin && !model.restore) throw apiError("invalidInput");
      // Like `apply_attachment_ops`: a new entry starts with none, and removing a file the entry
      // does not hold is `notFound`.
      let attachments: AttachmentMeta[] = model.id === null ? [] : structuredClone(model.attachments);
      for (const op of model.attachmentOps) {
        if (op.kind === "remove") {
          if (!attachments.some((a) => a.name === op.name)) throw apiError("notFound");
          attachments = attachments.filter((a) => a.name !== op.name);
          continue;
        }
        const file = pickedFiles.get(op.path);
        if (!file) throw apiError("invalidInput");
        if ((file.size ?? 0) > 5 * 1024 * 1024) throw apiError("limitExceeded");
        attachments.push({ name: file.name, size: file.size });
      }
      if (attachments.length > 8) throw apiError("limitExceeded");
      for (const op of model.attachmentOps) if (op.kind === "add") pickedFiles.delete(op.path);
      // Like `editing::apply`: an untitled person takes its label, then its full name.
      const personTitle = () => {
        const p = model.person;
        if (!p) return "";
        if (p.label.trim() !== "") return p.label.trim();
        return [p.givenName, p.middleName, p.familyName].map((s) => s.trim()).filter((s) => s !== "").join(" ");
      };
      if (model.person && model.person.birthDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(model.person.birthDate)) {
        throw apiError("invalidInput");
      }
      const title =
        model.title.trim() !== ""
          ? model.title.trim()
          : model.entryType === "address"
            ? (model.address?.label ?? "")
            : model.entryType === "person"
              ? personTitle()
              : "";
      const found = model.id ? findEntry(model.id) : null;
      // Like `editing::apply`: `passkey` is display data and never an input; only `removePasskey`
      // changes the stored passkey, on save, and only while `passkeyRef` still names the stored one.
      const remove =
        found !== null && model.removePasskey && model.passkeyRef !== null && model.passkeyRef === found.model.passkeyRef;
      const passkey = found && !remove ? found.passkey : null;
      const passkeyRef = found && !remove ? found.model.passkeyRef : null;
      // Like `editing::apply`: `signInProvider` is display data; only `signInEdit` changes the
      // stored method, so a stale model never overwrites what the browser recorded meanwhile.
      const edit = model.signInEdit ?? { op: "unchanged" };
      const storedSignIn = found?.summary.signInProvider;
      const signInProvider = edit.op === "set" ? edit.provider : edit.op === "clear" ? undefined : storedSignIn;
      const saved: EntryEditModel_Serialize = {
        ...structuredClone(model),
        title,
        attachments,
        attachmentOps: [],
        passkey,
        removePasskey: false,
        passkeyRef,
        restore: false,
        signInEdit: { op: "unchanged" },
      };
      delete saved.signInProvider;
      if (signInProvider) saved.signInProvider = signInProvider;
      if (found) {
        found.passkey = passkey;
        if (remove) found.summary.hasPasskey = false;
        // Every save of an existing entry snapshots the previous state into its history.
        found.history.push({ modified: found.modified, model: structuredClone(found.model) });
        found.model = saved;
        found.summary.title = title;
        found.summary.favorite = model.favorite;
        found.summary.subtitle = model.username;
        found.summary.groupId = model.groupId;
        // Like `save_entry`: a save into another group moves the entry, out of the bin too.
        found.summary.inRecycleBin = locate(model.groupId)?.node.isRecycleBin ?? false;
        found.summary.attachmentCount = attachments.length;
        found.summary.hasTotp = model.totp !== "";
        if (model.card) found.summary.card = cardDto(model.card);
        else delete found.summary.card;
        // Like `set_sign_in_provider`: another provider drops the recorded last use.
        if ((signInProvider ?? null) !== (storedSignIn ?? null)) found.signInLastUsed = null;
        if (signInProvider) found.summary.signInProvider = signInProvider;
        else delete found.summary.signInProvider;
        found.modified += 1;
        found.summary.modified = found.modified;
        changed();
        return found.summary.id;
      }
      const created = makeEntry({
        id: `e-new-${++entrySeq}`,
        title,
        entryType: model.entryType,
        groupId: model.groupId,
        favorite: model.favorite,
        username: model.username,
        password: model.password,
        hasTotp: model.totp !== "",
        modified: Date.now(),
      });
      created.model = { ...saved, id: created.summary.id };
      created.summary.subtitle = model.username;
      created.summary.attachmentCount = attachments.length;
      if (signInProvider) created.summary.signInProvider = signInProvider;
      state.entries.push(created);
      changed();
      return created.summary.id;
    },
    entrySetFavorite: ({ id, favorite }) => {
      requireUnlocked();
      const found = findEntry(id);
      found.summary.favorite = favorite;
      found.model.favorite = favorite;
      changed();
      return null;
    },
    entryTotp: ({ id }) => {
      requireUnlocked();
      if (!findEntry(id).summary.hasTotp) throw apiError("invalidInput");
      return currentTotp();
    },
    entryTotps: ({ ids }) => {
      requireUnlocked();
      return ids.map((id: string) => {
        const summary = state.entries.find((e) => e.summary.id === id)?.summary;
        return summary?.hasTotp && !summary.inRecycleBin ? currentTotp() : null;
      });
    },
    // The value goes to the (fake) clipboard inside Rust; with a record URL the history is written first.
    generatorCopy: ({ value, recordUrl }) => {
      if (recordUrl !== null && recordUrl !== undefined) {
        requireUnlocked();
        recordHistory(value, recordUrl);
      }
      return null;
    },
    // "Use" fills the form and only records the history (nothing is copied).
    generatorUse: ({ value, recordUrl }) => {
      requireUnlocked();
      recordHistory(value, recordUrl ?? "");
      return null;
    },
    // Mirrors `resolve_options`: the length is clamped to the site bounds, forced classes switch on,
    // excluded ones off; no class is `generatorNoClass`, every class excluded `generatorUnsatisfiable`.
    // The value is deterministic (no RNG): it cycles the enabled classes so each one appears.
    generatorGenerate: ({ req }) => {
      const { options, host, recordUrl } = req as {
        options: { length?: number; lowercase?: boolean; uppercase?: boolean; digits?: boolean; symbols?: boolean };
        host?: string | null;
        recordUrl?: string | null;
      };
      const rules = rulesOf(host);
      const length = options.length ?? 20;
      if (length < 8 || length > 64) throw apiError("invalidInput");
      const pick = (name: "lowercase" | "uppercase" | "digits" | "symbols") => {
        const own = options[name] ?? true;
        return rules ? rules.forcedOn.includes(name) || (own && !rules.excluded.includes(name)) : own;
      };
      const asked = [options.lowercase ?? true, options.uppercase ?? true, options.digits ?? true, options.symbols ?? true];
      if (!asked.some(Boolean) && !(rules && rules.forcedOn.length > 0)) throw apiError("generatorNoClass");
      let effectiveLength = length;
      if (rules?.minLength != null) effectiveLength = Math.max(effectiveLength, rules.minLength);
      if (rules?.maxLength != null) effectiveLength = Math.min(effectiveLength, rules.maxLength);
      const effective = {
        length: effectiveLength,
        lowercase: pick("lowercase"),
        uppercase: pick("uppercase"),
        digits: pick("digits"),
        symbols: pick("symbols"),
      };
      const pools = [
        effective.lowercase ? "abcdefghijkmnopqrstuvwxyz" : "",
        effective.uppercase ? "ABCDEFGHJKLMNPQRSTUVWXYZ" : "",
        effective.digits ? "23456789" : "",
        effective.symbols ? "!#$%&*+=?@" : "",
      ].filter((p) => p !== "");
      if (pools.length === 0) throw apiError("generatorUnsatisfiable");
      if (recordUrl !== null && recordUrl !== undefined) requireUnlocked();
      const seq = ++generatedSeq;
      let value = "";
      for (let i = 0; i < effectiveLength; i++) {
        const pool = pools[i % pools.length]!;
        value += pool[(i * 7 + seq) % pool.length];
      }
      let historyId: string | null = null;
      if (recordUrl !== null && recordUrl !== undefined) {
        recordHistory(value, recordUrl);
        historyId = state.generatorHistory[state.generatorHistory.length - 1]!.id;
      }
      return { value, effective, rules: structuredClone(rules), historyId };
    },
    generatorHistoryCopy: ({ id }) => {
      requireUnlocked();
      if (!state.generatorHistory.some((h) => h.id === id)) throw apiError("notFound");
      return null;
    },
    generatorHistoryDelete: ({ id }) => {
      requireUnlocked();
      const at = state.generatorHistory.findIndex((h) => h.id === id);
      if (at === -1) throw apiError("notFound");
      state.generatorHistory.splice(at, 1);
      changed();
      return null;
    },
    // Newest first, without the password.
    generatorHistoryList: () => {
      requireUnlocked();
      return state.generatorHistory.map(({ password: _password, ...item }) => item).reverse();
    },
    generatorHistoryReveal: ({ id }) => {
      requireUnlocked();
      const found = state.generatorHistory.find((h) => h.id === id);
      if (!found) throw apiError("notFound");
      return found.password;
    },
    generatorRulesSummary: ({ host }) => structuredClone(rulesOf(host)),
    groupCreate: ({ parentId, name, emoji }) => {
      requireUnlocked();
      const id = `group-new-${++groupSeq}`;
      place(childrenOf(parentId), { id, name, emoji, count: 0, isRecycleBin: false, children: [] });
      changed();
      return id;
    },
    groupDelete: ({ id }) => {
      requireUnlocked();
      const found = locate(id);
      if (!found) throw apiError("notFound");
      // Like `delete_group_removed`: the bin itself is not a group that can be deleted.
      if (found.node.isRecycleBin) throw apiError("invalidInput");
      // Like the backend: the group's items are moved to the recycle bin, then the group goes.
      const gone = subtreeIds(found.node);
      for (const e of [...state.entries]) if (gone.includes(e.summary.groupId)) deleteLikeBackend(e);
      found.siblings.splice(found.siblings.indexOf(found.node), 1);
      changed();
      return null;
    },
    groupMove: ({ id, parentId }) => {
      requireUnlocked();
      const found = locate(id);
      if (!found) throw apiError("notFound");
      if (found.node.isRecycleBin) throw apiError("invalidInput");
      // A group cannot go into itself or into its own subtree.
      if (subtreeIds(found.node).includes(parentId)) throw apiError("invalidInput");
      const target = childrenOf(parentId);
      found.siblings.splice(found.siblings.indexOf(found.node), 1);
      place(target, found.node);
      changed();
      return null;
    },
    groupUpdate: ({ id, name, emoji }) => {
      requireUnlocked();
      const found = locate(id);
      if (!found) throw apiError("notFound");
      found.node.name = name;
      found.node.emoji = emoji;
      changed();
      return null;
    },
    // Like Rust: the file is chosen in a native dialog there; a failed preview forgets the earlier file.
    importCsvPreview: () => {
      requireUnlocked();
      csvRemembered = null;
      if (state.csvFailure) {
        const failure = state.csvFailure;
        state.csvFailure = null;
        throw failure;
      }
      if (state.csvPreview === null) return null;
      csvRemembered = structuredClone(state.csvPreview);
      return structuredClone(state.csvPreview);
    },
    // The remembered file is spent by the commit; the fake writes one login per sample title (so a
    // total beyond the five titles imports as many as the titles it knows).
    importCsvCommit: ({ groupId }) => {
      requireUnlocked();
      const preview = csvRemembered;
      csvRemembered = null;
      if (!preview) throw apiError("invalidInput", "no CSV file was previewed");
      if (groupId !== ROOT_GROUP_ID && !locate(groupId)) throw apiError("notFound");
      for (const [index, title] of preview.sampleTitles.entries()) {
        state.entries.push(
          makeEntry({ id: `csv-${++entrySeq}-${index}`, title, groupId, modified: 1_700_000_000_000 + entrySeq }),
        );
      }
      changed();
      return { imported: preview.total, skipped: preview.skipped.length };
    },
    platformKeyboardLayout: () => keyboardLayout,
    settingsGet: () => (settingsGate(), structuredClone(state.settings)),
    // Like Rust: the subset every window renders, in every session state.
    settingsGetPublic: () => publicSettings(),
    settingsLoginItemStatus: () => (settingsGate(), state.loginItem),
    settingsUpdate: ({ patch }) => {
      settingsGate();
      if (state.settingsFailure) {
        const code = state.settingsFailure;
        state.settingsFailure = null;
        throw apiError(code);
      }
      // Like the backend's `canonical_for`: a combination the system owns is refused, whatever the
      // recorder let through (the settings window checks only as a convenience).
      for (const value of [patch.shortcutLock, patch.shortcutShow]) {
        if (typeof value === "string" && RESERVED_SHORTCUTS.has(value)) throw apiError("invalidInput");
      }
      if (typeof patch.launchAtLogin === "boolean") {
        if (state.loginItemError !== null) {
          const message = state.loginItemError;
          state.loginItemError = null;
          throw apiError("internal", message);
        }
        if (state.loginItem === "enabled" || state.loginItem === "disabled") {
          state.loginItem = patch.launchAtLogin ? "enabled" : "disabled";
        }
      }
      const defined = Object.entries(patch as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined);
      const next = { ...state.settings, ...Object.fromEntries(defined) } as Settings_Serialize;
      // Nested objects merge field by field, like the backend's patch.
      if (patch.generator) next.generator = { ...state.settings.generator, ...patch.generator };
      // Like `Settings::normalize`: out-of-range numbers are clamped (the clipboard delay to a multiple of 5).
      next.backupCount = Math.min(50, Math.max(1, next.backupCount));
      next.clipboardClearSeconds = Math.floor((Math.min(120, Math.max(10, next.clipboardClearSeconds)) + 2) / 5) * 5;
      state.settings = next;
      publish("settingsChanged", publicSettings());
      return structuredClone(state.settings);
    },
    // Take-once like the Rust list: what the hotkey layer could not register at startup.
    shortcutConflictsTake: () => state.shortcutConflicts.splice(0),
    // Like Rust: the vault must be unlocked (checked first), `off` without a folder; a
    // successful sync reports `idle` with the fake's fixed clock.
    syncNow: () => {
      settingsGate();
      if (state.settings.secondaryFolder === null) {
        state.sync = { state: "off" };
        return structuredClone(state.sync);
      }
      requireUnlocked();
      state.sync = { state: "idle", lastSync: 1_700_000_000_000 };
      publish("syncStatusChanged", null);
      return structuredClone(state.sync);
    },
    syncConnectSecondary: () => {
      requireUnlocked();
      state.settings.secondaryFolder = "/fake/secondary";
      publish("settingsChanged", publicSettings());
      state.sync = { state: "idle", lastSync: 1_700_000_000_000 };
      publish("syncStatusChanged", null);
      return structuredClone(state.sync);
    },
    deviceUnlockStatus: () => (settingsGate(), structuredClone(state.device)),
    deviceUnlockOffer: () => deviceOffer(),
    deviceUnlockConfigure: ({ password, touchId, macPassword }) => {
      settingsGate();
      if ((touchId || macPassword) && !state.device.enrolled && password !== state.masterPassword) throw apiError("wrongPassword");
      state.device = { ...state.device, enrolled: touchId || macPassword, touchIdEnabled: touchId, macPasswordEnabled: macPassword, canOfferNow: touchId || macPassword, reason: touchId || macPassword ? null : "disabled" };
      state.settings.unlockTouchIdEnabled = touchId;
      state.settings.unlockMacPasswordEnabled = macPassword;
      publish("settingsChanged", publicSettings());
      return structuredClone(state.device);
    },
    deviceUnlockConsumeExtensionRequest: () => { const pending = state.extensionUnlockRequested; state.extensionUnlockRequested = false; return pending; },
    vaultUnlockDevice: () => {
      if (!state.device.canOfferNow) throw apiError("deviceUnlockUnavailable");
      setSession({ ...state.session, state: "unlocked", lockReason: null });
      return structuredClone(state.session);
    },
    trayPanelFit: () => "native",
    trayPanelHide: () => null,
    updateStatus: () => structuredClone(state.update),
    updateCheckNow: () => { settingsGate(); state.update.status = { state: "upToDate", checkedAt: 1_700_000_000_000 }; publish("updateChanged", structuredClone(state.update)); return structuredClone(state.update); },
    updateDismiss: () => { state.update.banner = null; publish("updateChanged", structuredClone(state.update)); return null; },
    updateOpenRelease: () => null,
    syncStatus: () => (settingsGate(), structuredClone(state.sync)),
    syncDisplacedStatus: () => (settingsGate(), structuredClone(state.displaced)),
    syncDisplacedDelete: ({ id }) => {
      if (state.session.state !== "unlocked") throw apiError("locked");
      const copies = state.displaced.copies.filter((copy) => copy.id !== id);
      if (copies.length === state.displaced.copies.length) throw apiError("retainedCopyRefused", "staleId");
      state.displaced = { ...state.displaced, count: copies.length, copies };
      return structuredClone(state.displaced);
    },
    // Like Rust: forgets the folder (the copy in it stays) and reports `off`.
    syncDisconnectSecondary: () => {
      settingsGate();
      state.settings.secondaryFolder = null;
      publish("settingsChanged", publicSettings());
      state.sync = { state: "off" };
      publish("syncStatusChanged", null);
      return null;
    },
    sidebarGet: () => {
      requireUnlocked();
      return fixtureSidebar(state.entries, state.groups, state.recycleBinEnabled);
    },
    vaultCreate: ({ path, password, name }) => {
      if (state.existingFiles.includes(path)) throw apiError("alreadyExists");
      state.masterPassword = password;
      // A new vault is empty: the fixture content belongs to the vault that was open before.
      state.entries = [];
      state.groups = fixtureGroups().filter((g) => g.isRecycleBin);
      return openVault(path, name);
    },
    vaultFindFiles: () => structuredClone(state.foundFiles),
    vaultForget: ({ path }) => {
      state.recents = state.recents.filter((r) => r.path !== path);
      return null;
    },
    vaultLock: () => {
      if (state.session.state === "noVault") return null;
      setSession({ ...state.session, state: "locked", lockReason: "manual" });
      return null;
    },
    // Like Rust, opening loads THAT file: the path already open keeps its state (its own password
    // applies), a registered path brings its own content and password, and any other path is the
    // default fixture vault with the fixture password. The password is always checked against the
    // vault being opened, never the previous one; a refused open changes nothing. Leaving a vault
    // writes its current state back, so reopening it later finds its edits.
    vaultOpen: ({ path, password }) => {
      const name = fileNameOf(path).replace(/\.kdbx$/i, "");
      if (path === state.session.vaultPath) {
        if (password !== state.masterPassword) throw apiError("wrongPassword");
        return openVault(path, name);
      }
      const own = state.vaults[path];
      const expected = own?.masterPassword ?? FIXTURE_MASTER_PASSWORD;
      if (password !== expected) throw apiError("wrongPassword");
      if (state.session.vaultPath) {
        state.vaults[state.session.vaultPath] = {
          entries: structuredClone(state.entries),
          groups: structuredClone(state.groups),
          masterPassword: state.masterPassword,
        };
      }
      state.masterPassword = expected;
      state.entries = own ? structuredClone(own.entries) : fixtureEntries();
      state.groups = own ? structuredClone(own.groups) : fixtureGroups();
      return openVault(path, name);
    },
    vaultOpenWarnings: () => structuredClone(state.openWarnings),
    vaultRecent: () => structuredClone(state.recents),
    vaultStatus: () => structuredClone(state.session),
    vaultStorageStatus: () => structuredClone(state.storage),
    vaultLocationPick: () => { requireUnlocked(); return "fake-folder-token"; },
    vaultLocationProbe: () => {
      requireUnlocked();
      return { probe: { exists: false, modified: null, byteCount: null,
        looksLikeVault: false, insideIcloud: false, sameAsCurrent: false },
        folderToken: "fake-probed-folder-token" };
    },
    vaultLocationChange: () => {
      requireUnlocked();
      return setSession({ ...state.session, vaultPath: "/fake/target/vault.kdbx" });
    },
    vaultUnlock: ({ password }) => {
      if (state.session.state === "noVault") throw apiError("noVault");
      if (password !== state.masterPassword) throw apiError("wrongPassword");
      return setSession({ ...state.session, state: "unlocked", lockReason: null });
    },
  } satisfies Handlers;

  const byWireName = new Map<string, CommandName>(
    (Object.keys(handlers) as CommandName[]).map((name) => [snake(name), name]),
  );
  const calls: FakeCall[] = [];
  const pluginHandlers: Record<string, (payload: unknown) => unknown> = {
    "plugin:window|is_minimized": () => state.minimized,
    ...opts.plugins,
  };

  return {
    handlers,
    state,
    calls,
    install() {
      mockIPC(
        async (cmd, payload) => {
          const name = byWireName.get(cmd);
          if (!name) {
            // Calls of the runtime itself (event plumbing is mocked by `shouldMockEvents`) are the
            // only ones that may pass; everything else names itself so a test never gets a silent
            // `undefined` for a command or plugin the fake does not know.
            if (cmd.startsWith("plugin:")) {
              const plugin = pluginHandlers[cmd];
              if (plugin) return plugin(payload);
              throw new NotImplementedInFake(cmd);
            }
            throw new NotImplementedInFake(`unknown command ${cmd}`);
          }
          const args = (payload ?? {}) as Args;
          calls.push({ command: name, args });
          return (handlers[name] as Handler<CommandName>)(args);
        },
        { shouldMockEvents: true },
      );
    },
    emit(event, payload) {
      return emit(kebab(event), payload ?? null);
    },
    changeSettings(patch) {
      state.settings = { ...state.settings, ...patch };
      return emit("settings-changed", publicSettings());
    },
  };
}
