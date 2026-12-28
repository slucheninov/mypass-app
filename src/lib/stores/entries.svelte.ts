import { ApiFailure, api } from "../api";
import { events, type EntryQuery, type EntrySummary_Serialize, type SortKey, type SortOrder, type Sidebar_Serialize } from "../bindings";
import { navigation, type SecurityFilter } from "./navigation.svelte";
import { session } from "./session.svelte";
import { toasts } from "./toasts.svelte";

/** Quiet time after the last keystroke before the list is asked again. */
export const SEARCH_DEBOUNCE_MS = 150;

/** The direction a sort key starts in: titles A to Z, dates newest first, usage most used first. */
export function defaultOrder(sort: SortKey): SortOrder {
  return sort === "title" ? "ascending" : "descending";
}

const isSecurity = (scope: EntryQuery["scope"] | null) => scope?.kind === "category" && scope.category === "security";

class EntriesStore {
  /** The rows of the last answer. */
  #rows = $state.raw<EntrySummary_Serialize[]>([]);
  /** Whether `#rows` are all logins, asked for so the possible duplicates can be picked from them. */
  #rowsForDuplicates = $state(false);
  #requestedDuplicates = false;
  /** The ids of the logins that have a possible duplicate, published by the Security view; `null`
   *  while unknown. The backend's Security list holds flagged logins only, and a duplicate need not
   *  be one. */
  duplicateIds = $state.raw<ReadonlySet<string> | null>(null);

  /** The rows on show: the last answer, narrowed to the chosen problem in the Security view. */
  items = $derived.by((): EntrySummary_Serialize[] => {
    if (!isSecurity(this.itemsScope)) return this.#rows;
    const filter = navigation.securityFilter;
    if (!this.#answersFilter) return [];
    if (filter === null) return this.#rows;
    if (filter === "duplicates") return this.#rows.filter((row) => this.duplicateIds?.has(row.id));
    return this.#rows.filter((row) => row.flags.includes(filter));
  });
  /** The scope `items` were returned for. It trails `query.scope` while the next list is on its way. */
  itemsScope = $state<EntryQuery["scope"] | null>(null);
  sidebar = $state<Sidebar_Serialize | null>(null);
  loading = $state(false);
  /** True once a list answer has been applied since the last `clear()`; an empty list before that is "not yet known". */
  #loaded = $state(false);
  /** What the search box shows right now; `query.search` is the debounced value in use. */
  searchText = $state("");
  #search = $state("");
  #sort = $state<SortKey>("title");
  #order = $state<SortOrder>("ascending");

  #generation = 0;
  #sidebarGeneration = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #unlisten: (() => void)[] = [];
  #offHooks: (() => void)[] = [];

  /** False while the rows of the other kind of Security list are still on their way. */
  get #answersFilter(): boolean {
    return !isSecurity(this.itemsScope) || this.#rowsForDuplicates === (navigation.securityFilter === "duplicates");
  }

  get loaded(): boolean {
    if (!this.#loaded || !this.#answersFilter) return false;
    return !this.#rowsForDuplicates || this.duplicateIds !== null;
  }

  /** The query in force: the navigation scope plus the committed search, sort and order. */
  get query(): EntryQuery {
    return { scope: $state.snapshot(navigation.scope), search: this.#search, sort: this.#sort, order: this.#order };
  }

  /** Wires the store to the session and to `VaultChanged`. Call once per window, before `session.start`. */
  async start(): Promise<void> {
    if (this.#offHooks.length > 0) return;
    this.#offHooks.push(
      session.onChange((next, prev) => {
        if (next === "unlocked") void this.refresh();
        else if (prev === "unlocked") this.clear();
      }),
      navigation.onScopeChange(() => void this.refreshList()),
    );
    this.#unlisten.push(
      await events.vaultChanged.listen(() => {
        if (session.status.state === "unlocked") void this.refresh();
      }),
    );
  }

  stop(): void {
    for (const off of this.#unlisten.splice(0)) off();
    for (const off of this.#offHooks.splice(0)) off();
    this.clear();
    this.#sort = "title";
    this.#order = "ascending";
  }

  /** Debounced: the list is fetched once, 150 ms after the last call. */
  setSearch(text: string): void {
    this.searchText = text;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#search = text;
      void this.refreshList();
    }, SEARCH_DEBOUNCE_MS);
  }

  /** Narrows the Security list to one problem, or widens it again. The search goes with it: the
   *  list must hold as many logins as the chosen tile says. */
  setSecurityFilter(filter: SecurityFilter | null): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    const searched = this.#search !== "";
    this.searchText = "";
    this.#search = "";
    navigation.securityFilter = filter;
    if (searched || !this.#answersFilter || (this.loading && this.#requestedDuplicates !== (filter === "duplicates"))) {
      void this.refreshList();
    }
  }

  /** A new key starts in its own default direction unless `order` is given. */
  setSort(sort: SortKey, order: SortOrder = defaultOrder(sort)): Promise<void> {
    this.#sort = sort;
    this.#order = order;
    return this.refreshList();
  }

  setOrder(order: SortOrder): Promise<void> {
    this.#order = order;
    return this.refreshList();
  }

  /** The list and the sidebar counts. */
  async refresh(): Promise<void> {
    await Promise.all([this.refreshList(), this.#refreshSidebar()]);
  }

  /** Only the list; a response that is no longer the newest request is dropped. */
  async refreshList(): Promise<void> {
    const generation = ++this.#generation;
    this.loading = true;
    try {
      const query = this.query;
      const forDuplicates = isSecurity(query.scope) && navigation.securityFilter === "duplicates";
      this.#requestedDuplicates = forDuplicates;
      const rows = await api.entryList(forDuplicates ? { ...query, scope: { kind: "category", category: "logins" } } : query);
      if (generation === this.#generation) {
        this.#rows = rows;
        this.#rowsForDuplicates = forDuplicates;
        this.itemsScope = query.scope;
        this.#loaded = true;
      }
    } catch (e) {
      this.#fail(e);
    } finally {
      if (generation === this.#generation) this.loading = false;
    }
  }

  async #refreshSidebar(): Promise<void> {
    const generation = ++this.#sidebarGeneration;
    try {
      const sidebar = await api.sidebarGet();
      if (generation === this.#sidebarGeneration) this.sidebar = sidebar;
    } catch (e) {
      this.#fail(e);
    }
  }

  /** A `locked` answer is the lock racing the request: nothing to show. */
  #fail(e: unknown): void {
    if (e instanceof ApiFailure && (e.code === "locked" || e.code === "noVault")) return;
    toasts.reportError(e);
  }

  /** Forgets everything of the vault: list, sidebar, search, selection and any edit model. */
  clear(): void {
    this.#generation++;
    this.#sidebarGeneration++;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#rows = [];
    this.#rowsForDuplicates = false;
    this.duplicateIds = null;
    this.itemsScope = null;
    this.sidebar = null;
    this.loading = false;
    this.#loaded = false;
    this.searchText = "";
    this.#search = "";
    navigation.select(null);
    navigation.closeEditor();
  }
}

export const entries = new EntriesStore();
