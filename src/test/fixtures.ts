// In-memory vault content for the fake backend and for store tests. The fixture login carries a
// password (`FIXTURE_LOGIN_PASSWORD`) so tests can prove it never reaches a store.
import type {
  AddressDto,
  PersonDto,
  AttachmentMeta,
  CardDto_Serialize,
  CardEdit,
  Category,
  CategoryCount,
  CustomFieldEdit,
  EntryDetailDto_Serialize,
  EntryEditModel_Serialize,
  EntryQuery,
  EntrySummary_Serialize,
  GroupNode_Serialize,
  PasskeyMeta_Serialize,
  Scope,
  SecurityFlag,
  SessionStatus_Serialize,
  Settings_Serialize,
  SignInDto_Serialize,
  Sidebar_Serialize,
} from "../lib/bindings";

export const FIXTURE_MASTER_PASSWORD = "correct horse battery";
export const FIXTURE_LOGIN_PASSWORD = "hunter2";
export const FIXTURE_CARD_NUMBER = "4111111111111111";
export const FIXTURE_CARD_CVV = "737";
export const FIXTURE_VAULT_PATH = "/vaults/test.kdbx";

/** The credential id `entry_passkey_details` reports for every fixture passkey (base64url). */
export const FIXTURE_PASSKEY_CREDENTIAL_ID = "AQIDBAUGBwg";

export const ROOT_GROUP_ID = "group-root";
export const PERSONAL_GROUP_ID = "group-personal";
export const WORK_GROUP_ID = "group-work";
export const BIN_GROUP_ID = "group-bin";
export const BANKING_GROUP_ID = "group-banking";

export interface FixtureEntry {
  summary: EntrySummary_Serialize;
  model: EntryEditModel_Serialize;
  modified: number;
  /** KDBX `CreationTime`, `LastAccessTime` and `UsageCount` (the sort keys); default to `modified`, `modified` and 0. */
  created?: number;
  accessed?: number;
  usageCount?: number;
  /** What `entry_get` reports besides the edit model. */
  passkey: PasskeyMeta_Serialize | null;
  /** The recorded last use of the sign-in method (`model.signInProvider`), Unix milliseconds. */
  signInLastUsed?: number | null;
  /** Earlier versions, oldest first (the order of the KDBX `History` element). */
  history: HistoryVersion[];
}

/** One earlier version: what the entry looked like, and optionally the field names it differs by. */
export interface HistoryVersion {
  modified: number;
  model: EntryEditModel_Serialize;
  /** Overrides the computed difference to the next newer version (KDBX field keys). */
  changedFields?: string[];
  /** The opaque stable name of this version, given by the fake backend on first listing. */
  revision?: string;
}

/** An earlier version of a fixture entry: the entry with these values, saved at `modified`. */
export interface HistorySpec {
  modified: number;
  title?: string;
  username?: string;
  password?: string;
  urls?: string[];
  notes?: string;
  changedFields?: string[];
}

/** KDBX field keys whose value differs, like `editing::changed_fields` (names only, never values). */
export function changedKeys(older: EntryEditModel_Serialize, newer: EntryEditModel_Serialize): string[] {
  const out: string[] = [];
  const diff = (key: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push(key);
  };
  diff("Title", older.title, newer.title);
  diff("UserName", older.username, newer.username);
  diff("Password", older.password, newer.password);
  diff("URL", older.urls, newer.urls);
  diff("otp", older.totp, newer.totp);
  diff("Notes", older.notes, newer.notes);
  const keys = new Set([...older.customFields, ...newer.customFields].map((f) => f.key));
  for (const key of keys) {
    diff(
      key,
      older.customFields.find((f) => f.key === key),
      newer.customFields.find((f) => f.key === key),
    );
  }
  diff("Attachments", older.attachments, newer.attachments);
  return out;
}

export interface EntrySpec {
  id: string;
  title: string;
  subtitle?: string;
  entryType?: EntrySummary_Serialize["entryType"];
  groupId?: string;
  favorite?: boolean;
  hasTotp?: boolean;
  inRecycleBin?: boolean;
  flags?: SecurityFlag[];
  password?: string;
  urls?: string[];
  username?: string;
  notes?: string;
  address?: AddressDto;
  person?: PersonDto;
  attachments?: AttachmentMeta[];
  hasPasskey?: boolean;
  card?: CardEdit;
  customFields?: CustomFieldEdit[];
  passkey?: PasskeyMeta_Serialize;
  historyCount?: number;
  /** Explicit earlier versions (oldest first); wins over `historyCount`. */
  history?: HistorySpec[];
  modified: number;
  created?: number;
  accessed?: number;
  usageCount?: number;
  /** The social sign-in method and its recorded last use. */
  signIn?: SignInDto_Serialize;
}

/** The card facts a row and the detail show (`queries::card_of`): last four digits, never the number or the CVV. */
export function cardDto(card: CardEdit): CardDto_Serialize {
  const digits = /^[\d -]+$/.test(card.number) ? card.number.replace(/\D/g, "") : "";
  const brand = /^4/.test(digits) ? "Visa" : /^5[1-5]/.test(digits) ? "Mastercard" : /^3[47]/.test(digits) ? "American Express" : null;
  const expiry = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/.exec(card.expiry.trim());
  return {
    holder: card.holder,
    numberLast4: digits.length > 4 ? digits.slice(-4) : "",
    brand,
    hasExpiry: card.expiry !== "",
    expires: expiry ? { month: Number(expiry[1]), year: Number(expiry[2]) + (expiry[2]!.length === 2 ? 2000 : 0) } : null,
    hasNumber: card.number !== "",
    hasCvv: card.cvv !== "",
  };
}

/** The formatted lines of an address or a person (`queries::text_block`). */
export function blockOf({ entryType, address: a, person: p }: EntryEditModel_Serialize): string[] {
  const join = (parts: string[], separator: string) => parts.filter((part) => part.trim() !== "").join(separator);
  let lines: string[] = [];
  if (entryType === "address" && a) {
    const locality = ["US", "CA", "AU"].includes(a.countryCode.toUpperCase())
      ? [join([a.city, join([a.region, a.postalCode], " ")], ", ")]
      : [join([a.postalCode, a.city], " "), a.region];
    const name = a.fullName || join([a.givenName, a.familyName], " ");
    lines = [name, a.organization, a.addressLine1, a.addressLine2, ...locality, a.countryName || a.countryCode];
  } else if (entryType === "person" && p) {
    lines = [join([p.givenName, p.familyName], " "), p.email, p.birthDate];
  }
  return lines.filter((line) => line.trim() !== "");
}

/** One entry of the fake vault; the summary and the edit model are kept consistent. */
export function makeEntry(spec: EntrySpec): FixtureEntry {
  const entryType = spec.entryType ?? "login";
  const groupId = spec.groupId ?? PERSONAL_GROUP_ID;
  const favorite = spec.favorite ?? false;
  const username = spec.username ?? spec.subtitle ?? "";
  const password = spec.password ?? "";
  const entry: FixtureEntry = {
    modified: spec.modified,
    created: spec.created ?? spec.modified,
    accessed: spec.accessed ?? spec.modified,
    usageCount: spec.usageCount ?? 0,
    passkey: spec.passkey ?? null,
    signInLastUsed: spec.signIn?.lastUsed ?? null,
    history: [],
    summary: {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle ?? "",
      entryType,
      favorite,
      hasTotp: spec.hasTotp ?? false,
      // Like the one predicate: a damaged passkey (`usable: false`) carries no badge.
      hasPasskey: (spec.hasPasskey ?? false) || spec.passkey?.usable === true,
      attachmentCount: spec.attachments?.length ?? 0,
      created: spec.created ?? spec.modified,
      modified: spec.modified,
      accessed: spec.accessed ?? spec.modified,
      groupId,
      inRecycleBin: spec.inRecycleBin ?? false,
      flags: spec.flags ?? [],
      ...(spec.signIn ? { signInProvider: spec.signIn.provider } : {}),
      ...(spec.card ? { card: cardDto(spec.card) } : {}),
    },
    model: {
      id: spec.id,
      entryType,
      groupId,
      title: spec.title,
      favorite,
      username,
      password,
      urls: spec.urls ?? [],
      uriMatchMode: "registrable-domain",
      totp: "",
      notes: spec.notes ?? "",
      address: spec.address ?? null,
      person: spec.person ?? null,
      card: spec.card ?? null,
      customFields: spec.customFields ?? [],
      attachments: spec.attachments ?? [],
      attachmentOps: [],
      passkey: spec.passkey ?? null,
      removePasskey: false,
      passkeyRef: spec.passkey ? `passkey-ref-${spec.id}` : null,
      restore: false,
      ...(spec.signIn ? { signInProvider: spec.signIn.provider } : {}),
      signInEdit: { op: "unchanged" },
    },
  };
  const versions: HistorySpec[] =
    spec.history ??
    Array.from({ length: spec.historyCount ?? 0 }, (_, i) => ({
      modified: spec.modified - ((spec.historyCount ?? 0) - i) * 1000,
    }));
  entry.history = versions.map((v) => ({
    modified: v.modified,
    changedFields: v.changedFields,
    model: {
      ...structuredClone(entry.model),
      title: v.title ?? entry.model.title,
      username: v.username ?? entry.model.username,
      password: v.password ?? entry.model.password,
      urls: v.urls ?? entry.model.urls,
      notes: v.notes ?? entry.model.notes,
    },
  }));
  return entry;
}

export function fixtureEntries(): FixtureEntry[] {
  return [
    makeEntry({
      id: "e-github",
      title: "GitHub",
      subtitle: "octo",
      favorite: true,
      hasTotp: true,
      password: FIXTURE_LOGIN_PASSWORD,
      urls: ["https://github.com"],
      modified: 1_700_000_300_000,
    }),
    makeEntry({
      id: "e-gitlab",
      title: "GitLab",
      subtitle: "octo-lab",
      groupId: WORK_GROUP_ID,
      password: "gitlab-secret",
      urls: ["https://gitlab.com"],
      flags: ["weak"],
      modified: 1_700_000_200_000,
    }),
    makeEntry({
      id: "e-visa",
      title: "Visa",
      entryType: "card",
      card: { holder: "Ann Visa", number: FIXTURE_CARD_NUMBER, expiry: "12/30", cvv: FIXTURE_CARD_CVV },
      modified: 1_700_000_100_000,
    }),
    makeEntry({ id: "e-notes", title: "Server notes", entryType: "notes", modified: 1_700_000_000_000 }),
    makeEntry({
      id: "e-old",
      title: "Old forum",
      subtitle: "legacy",
      groupId: BIN_GROUP_ID,
      inRecycleBin: true,
      modified: 1_600_000_000_000,
    }),
  ];
}

const TYPE_OF: Partial<Record<Category, EntrySummary_Serialize["entryType"]>> = {
  logins: "login",
  addresses: "address",
  people: "person",
  cards: "card",
  notes: "notes",
  files: "files",
};

function inScope(e: EntrySummary_Serialize, scope: Scope): boolean {
  if (scope.kind === "group") return e.groupId === scope.groupId;
  switch (scope.category) {
    case "deleted":
      return e.inRecycleBin;
    case "favorites":
      return !e.inRecycleBin && e.favorite;
    case "codes":
      return !e.inRecycleBin && e.hasTotp;
    case "passkeys":
      return !e.inRecycleBin && e.hasPasskey;
    case "signIn":
      return !e.inRecycleBin && e.entryType === "login" && e.signInProvider !== undefined;
    case "security":
      return !e.inRecycleBin && e.flags.length > 0;
    case "all":
      return !e.inRecycleBin;
    default:
      return !e.inRecycleBin && e.entryType === TYPE_OF[scope.category];
  }
}

function groupById(nodes: GroupNode_Serialize[], id: string): GroupNode_Serialize | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    const inside = groupById(node.children, id);
    if (inside) return inside;
  }
  return null;
}

function subtreeOf(node: GroupNode_Serialize): string[] {
  return [node.id, ...node.children.flatMap(subtreeOf)];
}

/**
 * The one search predicate of the backend (`queries::entry_matches`, in-app flavour): a
 * case-insensitive substring over title, username, every URL, notes (the note body is the same
 * field here), the group name, the 14 address fields of ADDRESS entries only, and attachment
 * names. Never passwords, TOTP, card data or custom values.
 */
export function entryMatches(e: FixtureEntry, groupName: string, search: string): boolean {
  const needle = search.toLowerCase();
  if (needle === "") return true;
  const hit = (text: string) => text.toLowerCase().includes(needle);
  const { model } = e;
  if (hit(model.title) || hit(model.username) || hit(model.notes) || hit(groupName)) return true;
  if (model.urls.some(hit)) return true;
  if (e.summary.entryType === "address" && model.address && Object.values(model.address).some((v) => hit(v))) {
    return true;
  }
  if (e.summary.entryType === "person" && model.person) {
    const { addressIds: _links, ...fields } = model.person;
    if (Object.values(fields).some((v) => hit(v))) return true;
  }
  return model.attachments.some((a) => hit(a.name));
}

/**
 * The list the backend would return for a query (`queries::list_entries`): a category scope
 * searches inside the category; a group scope covers the group's subtree, but with a search it
 * covers the whole vault (never the bin unless the group is in the bin); sorted by the query's key
 * and order, ties by lower-cased title and then id.
 */
export function listEntries(
  entries: FixtureEntry[],
  query: EntryQuery,
  groups: GroupNode_Serialize[] = fixtureGroups(),
): EntrySummary_Serialize[] {
  const searching = query.search !== "";
  const nameOf = (id: string) => groupById(groups, id)?.name ?? "";
  let scoped: FixtureEntry[];
  if (query.scope.kind === "group") {
    const target = groupById(groups, query.scope.groupId);
    if (!target) return [];
    const bin = groups.find((g) => g.isRecycleBin);
    const inBin = bin ? subtreeOf(bin).includes(target.id) : false;
    const subtree = subtreeOf(target);
    scoped = entries.filter(
      (e) => (inBin || !e.summary.inRecycleBin) && (searching || subtree.includes(e.summary.groupId)),
    );
  } else {
    scoped = entries.filter((e) => inScope(e.summary, query.scope));
  }
  const rows = scoped.filter((e) => entryMatches(e, nameOf(e.summary.groupId), query.search));
  const title = (e: FixtureEntry) => e.summary.title.toLowerCase();
  const cmp = <T extends string | number>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);
  const primary = (e: FixtureEntry): string | number => {
    switch (query.sort) {
      case "title":
        return title(e);
      case "created":
        return e.created ?? e.modified;
      case "modified":
        return e.modified;
      case "accessed":
        return e.accessed ?? e.modified;
      case "usageCount":
        return e.usageCount ?? 0;
    }
  };
  const direction = query.order === "descending" ? -1 : 1;
  rows.sort(
    (a, b) =>
      direction * cmp(primary(a), primary(b)) || cmp(title(a), title(b)) || cmp(a.summary.id, b.summary.id),
  );
  return rows.map((e) => structuredClone(e.summary));
}

const CATEGORIES: Category[] = [
  "all",
  "favorites",
  "codes",
  "passkeys",
  "security",
  "logins",
  "cards",
  "people",
  "addresses",
  "notes",
  "files",
  "signIn",
  "deleted",
];

/** The group tree below the root: Personal (with a nested Banking), Work, and the recycle bin last. Counts are filled by `fixtureSidebar`. */
export function fixtureGroups(): GroupNode_Serialize[] {
  const group = (
    id: string,
    name: string,
    emoji: string | null,
    children: GroupNode_Serialize[] = [],
    isRecycleBin = false,
  ): GroupNode_Serialize => ({ id, name, emoji, count: 0, isRecycleBin, children });
  return [
    group(PERSONAL_GROUP_ID, "Personal", null, [group(BANKING_GROUP_ID, "Banking", "\u{1F3E6}")]),
    group(WORK_GROUP_ID, "Work", "\u{1F4BC}"),
    group(BIN_GROUP_ID, "Bin", null, [], true),
  ];
}

/** A copy of the tree with every `count` set to the entries in that group's whole subtree. */
function counted(nodes: GroupNode_Serialize[], summaries: EntrySummary_Serialize[]): { nodes: GroupNode_Serialize[]; total: number } {
  let total = 0;
  const out = nodes.map((node) => {
    const inner = counted(node.children, summaries);
    const own = summaries.filter((e) => e.groupId === node.id).length;
    total += own + inner.total;
    return { ...node, count: own + inner.total, children: inner.nodes };
  });
  return { nodes: out, total };
}

export function fixtureSidebar(
  entries: FixtureEntry[],
  groups: GroupNode_Serialize[] = fixtureGroups(),
  recycleBinEnabled = true,
): Sidebar_Serialize {
  const summaries = entries.map((e) => e.summary);
  const categories: CategoryCount[] = CATEGORIES.map((category) => ({
    category,
    count: summaries.filter((e) => inScope(e, { kind: "category", category })).length,
  }));
  return { categories, rootGroupId: ROOT_GROUP_ID, groups: counted(groups, summaries).nodes, recycleBinEnabled };
}

/** Like `queries::linked_addresses`: the live Address entries a person links to, in order. */
function linkedAddresses(e: FixtureEntry, all: FixtureEntry[]) {
  return (e.model.person?.addressIds ?? []).flatMap((id) => {
    const a = all.find((x) => x.summary.id === id && x.summary.entryType === "address" && !x.summary.inRecycleBin);
    return a ? [{ id: a.summary.id, title: a.summary.title, subtitle: a.summary.subtitle }] : [];
  });
}

export function detailOf(e: FixtureEntry, all: FixtureEntry[] = []): EntryDetailDto_Serialize {
  const { summary, model } = e;
  return {
    id: summary.id,
    title: summary.title,
    entryType: summary.entryType,
    groupId: summary.groupId,
    groupName: summary.groupId === WORK_GROUP_ID ? "Work" : "Personal",
    favorite: summary.favorite,
    created: e.modified,
    modified: e.modified,
    username: model.username,
    url: model.urls[0] ?? null,
    urls: [...model.urls],
    uriMatchMode: model.uriMatchMode,
    hasPassword: model.password !== "",
    totpPeriod: summary.hasTotp ? 30 : null,
    totpDigits: summary.hasTotp ? 6 : null,
    passkey: e.passkey,
    address: model.address,
    person: summary.entryType === "person" ? model.person : null,
    personAddresses: summary.entryType === "person" ? linkedAddresses(e, all) : [],
    block: blockOf(model),
    card: model.card ? cardDto(model.card) : null,
    hasNotes: model.notes !== "",
    // A protected field's value never travels in the detail.
    customFields: model.customFields.map((f) => ({ key: f.key, protected: f.protected, value: f.protected ? null : f.value })),
    attachments: structuredClone(model.attachments),
    historyCount: e.history.length,
    inRecycleBin: summary.inRecycleBin,
    flags: summary.inRecycleBin ? [] : [...summary.flags],
    reusedWith: summary.flags.includes("reused")
      ? all
          .filter((x) => x !== e && !x.summary.inRecycleBin && x.model.password === model.password)
          .map((x) => x.summary.title)
          .sort()
      : [],
    ...(model.signInProvider
      ? {
          signIn: {
            provider: model.signInProvider,
            ...(e.signInLastUsed != null ? { lastUsed: e.signInLastUsed } : {}),
          },
        }
      : {}),
  };
}

export function defaultSettings(): Settings_Serialize {
  return {
    language: "system",
    theme: "system",
    appIcon: "system",
    autoLockIdleTimeout: "thirtyMinutes",
    lockOnDeviceSleep: true,
    lockOnScreenLock: true,
    clipboardClearSeconds: 30,
    backupCount: 10,
    backupInterval: "everySave",
    launchAtLogin: false,
    showMenuBarExtra: true,
    shortcutLock: "CommandOrControl+Shift+L",
    shortcutShow: "",
    generator: { length: 20, lowercase: true, uppercase: true, digits: true, symbols: true },
    passkeyProxyEnabled: true,
    rememberSocialSignIn: true,
    offerAutofillSignIn: true,
    unlockTouchIdEnabled: false,
    unlockMacPasswordEnabled: false,
    unlockWithDeviceWindow: "eightHours",
    requireAccountPasswordWindow: "thirtyDays",
    secondaryFolder: null,
    updateCheckEnabled: true,
    vaultPath: null,
    recentVaults: [],
  };
}

export function sessionStatus(state: SessionStatus_Serialize["state"]): SessionStatus_Serialize {
  const hasVault = state !== "noVault";
  return {
    state,
    vaultPath: hasVault ? FIXTURE_VAULT_PATH : null,
    vaultName: hasVault ? "Test vault" : null,
    lockReason: null,
    fileStatus: hasVault ? { kind: "connected", size: 4096, modified: 1_700_000_000_000 } : { kind: "noVault" },
    save: { state: "idle", message: null },
  };
}
