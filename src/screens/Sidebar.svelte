<script lang="ts">
  import type { Snippet } from "svelte";
  import { api } from "../lib/api";
  import { SMART_CATEGORIES, TYPE_CATEGORIES, categoryLabel } from "../lib/categories";
  import type { Category, GroupNode_Serialize, Scope } from "../lib/bindings";
  import { dragKind, readDrag, startDrag } from "../lib/dnd";
  import { isSelfOrDescendant, visibleGroups } from "../lib/group-tree";
  import { t } from "../lib/i18n/index.svelte";
  import { entries } from "../lib/stores/entries.svelte";
  import { navigation } from "../lib/stores/navigation.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import ContextMenu from "../lib/ui/ContextMenu.svelte";
  import Icon from "../lib/ui/Icon.svelte";
  import type { IconName } from "../lib/ui/icons";
  import Modal from "../lib/ui/Modal.svelte";
  import { treeNav } from "../lib/ui/tree-nav";

  let {
    onnewgroup,
    oneditgroup,
    footer,
  }: {
    /** Opens the group editor for a new group under `parentId` (`null` is the top level). */
    onnewgroup: (parentId: string | null) => void;
    /** Opens the group editor for an existing group. */
    oneditgroup: (group: { id: string; name: string; emoji: string | null }) => void;
    /** The bar at the bottom (Deleted, Lock, Settings). */
    footer?: Snippet;
  } = $props();

  const sidebar = $derived(entries.sidebar);
  let collapsed = $state<Record<string, boolean>>({});
  const rows = $derived(visibleGroups(sidebar?.groups ?? [], collapsed));
  // A flat list of groups lines up with the rows above; the chevron column appears with the first subgroup.
  const nested = $derived(rows.some((r) => r.expandable || r.level > 1));
  const scope = $derived(navigation.scope);

  const countOf = (category: Category): number | null =>
    sidebar?.categories.find((c) => c.category === category)?.count ?? null;

  const isCategory = (s: Scope, category: Category) => s.kind === "category" && s.category === category;
  const keyOf = (s: Scope) => (s.kind === "category" ? `cat:${s.category}` : `grp:${s.groupId}`);

  // Roving tabindex: the focused row, else the selected one, else the first.
  let focusKey = $state<string | null>(null);
  // A key only counts while its row exists (a refresh or a delete can remove the focused row);
  // otherwise the selected row, else the first row, is the tab stop.
  const keys = $derived(new Set([...SMART_CATEGORIES, ...TYPE_CATEGORIES].map((c) => `cat:${c.category}`).concat(rows.map((r) => `grp:${r.node.id}`))));
  const tabKey = $derived.by(() => {
    if (focusKey !== null && keys.has(focusKey)) return focusKey;
    const selected = keyOf(scope);
    return keys.has(selected) ? selected : "cat:all";
  });

  function choose(next: Scope) {
    navigation.setScope(next);
  }

  function toggle(id: string, open: boolean) {
    collapsed = { ...collapsed, [id]: !open };
  }

  // ---- context menu and delete ----------------------------------------------------------------

  let menu = $state<{ x: number; y: number; group: GroupNode_Serialize; opener: HTMLElement } | null>(null);
  // The menu closes before `onselect` runs, so the group it was opened for is kept apart from `menu`.
  let menuGroup: GroupNode_Serialize | null = null;
  let confirming = $state<GroupNode_Serialize | null>(null);

  function openMenu(event: MouseEvent, group: GroupNode_Serialize) {
    event.preventDefault();
    const row = event.currentTarget as HTMLElement;
    row.focus();
    menuGroup = group;
    menu = { x: event.clientX, y: event.clientY, group, opener: row };
  }

  function menuFromKeyboard(event: KeyboardEvent, group: GroupNode_Serialize) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    const row = event.currentTarget as HTMLElement;
    const box = row.getBoundingClientRect();
    menuGroup = group;
    menu = { x: box.left + 24, y: box.bottom, group, opener: row };
  }

  function onmenu(id: string) {
    const group = menuGroup;
    if (!group) return;
    if (id === "subgroup") onnewgroup(group.id);
    else if (id === "edit") oneditgroup({ id: group.id, name: group.name, emoji: group.emoji });
    else confirming = group;
  }

  async function deleteGroup() {
    const group = confirming;
    confirming = null;
    if (!group) return;
    // Worked out before the call: once the vault changes the refreshed tree no longer has the group.
    const s = navigation.scope;
    const selectedInside = s.kind === "group" && sidebar !== null && isSelfOrDescendant(sidebar.groups, group.id, s.groupId);
    try {
      await api.groupDelete(group.id);
      // The group is gone: leave a scope that points into it.
      if (selectedInside) choose({ kind: "category", category: "all" });
    } catch (e) {
      toasts.reportError(e);
    }
  }

  // ---- drag and drop --------------------------------------------------------------------------

  let dropKey = $state<string | null>(null);
  // The group being dragged: `dragover` hides the data, so it is remembered from `dragstart` to
  // refuse (no highlight, no drop cursor) itself and its own descendants.
  let draggingGroup: string | null = null;
  const blocked = (targetId: string) =>
    draggingGroup !== null && sidebar !== null && isSelfOrDescendant(sidebar.groups, draggingGroup, targetId);

  const run = (action: () => Promise<unknown>) => toasts.guard(action);

  function over(event: DragEvent, key: string, accepts: (kind: "entry" | "group") => boolean) {
    const kind = dragKind(event);
    if (!kind || !accepts(kind)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    dropKey = key;
  }

  /** Entries and groups can land on a group (or on the top level, `rootGroupId`). */
  async function dropOnGroup(event: DragEvent, targetId: string) {
    event.preventDefault();
    dropKey = null;
    draggingGroup = null;
    const dragged = readDrag(event);
    if (!dragged) return;
    if (dragged.kind === "entry") {
      await run(() => api.entryMove(dragged.id, targetId));
      return;
    }
    // A group cannot move into itself or into one of its own descendants.
    if (sidebar && isSelfOrDescendant(sidebar.groups, dragged.id, targetId)) return;
    await run(() => api.groupMove(dragged.id, targetId));
  }

  const leave = (key: string) => {
    if (dropKey === key) dropKey = null;
  };
</script>

{#snippet categoryRow(category: Category, icon: IconName)}
  {@const count = countOf(category)}
  {@const key = `cat:${category}`}
  <!-- Keys are handled once for the whole tree (treeNav). -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="row"
    class:selected={isCategory(scope, category)}
    role="treeitem"
    aria-level="1"
    aria-selected={isCategory(scope, category)}
    data-key={key}
    tabindex={tabKey === key ? 0 : -1}
    onclick={() => choose({ kind: "category", category })}
  >
    <span class="icon"><Icon name={icon} /></span>
    <span class="name">{categoryLabel(category)}</span>
    {#if category === "security"}
      <!-- A badge that is there only when something needs attention. -->
      {#if count}
        <span class="badge" aria-hidden="true">{count}</span><span class="sr-only">{t("%lld logins need attention", count)}</span>
      {/if}
    {:else if count !== null}<span class="count">{count}</span>{/if}
  </div>
{/snippet}

<div class="sidebar">
  <div class="strip" data-tauri-drag-region></div>
  <!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role -->
  <div
    class="tree"
    role="tree"
    aria-label={t("Sidebar")}
    tabindex="-1"
    use:treeNav={{ toggle }}
    onfocusin={(e) => (focusKey = (e.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key ?? null)}
    onfocusout={(e) => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) focusKey = null;
    }}
  >
    <div role="group" aria-label={t("Categories")}>
      {#each SMART_CATEGORIES as { category, icon } (category)}{@render categoryRow(category, icon)}{/each}
    </div>

    <div role="group" aria-label={t("Types")}>
      <div class="heading" aria-hidden="true">{t("Types")}</div>
      {#each TYPE_CATEGORIES as { category, icon } (category)}{@render categoryRow(category, icon)}{/each}
    </div>

    <div role="group" aria-label={t("Groups")}>
      {#if sidebar}
        <!-- The heading is also the top-level drop target: a group dropped here leaves its parent. -->
        <div
          class="heading"
          class:drop={dropKey === "root"}
          aria-hidden="true"
          ondragover={(e) => over(e, "root", () => true)}
          ondragleave={() => leave("root")}
          ondrop={(e) => void dropOnGroup(e, sidebar.rootGroupId)}
        >
          {t("Groups")}
        </div>
      {/if}
      {#each rows as { node, level, expandable, expanded } (node.id)}
        {@const key = `grp:${node.id}`}
        <div
          class="row"
          class:selected={scope.kind === "group" && scope.groupId === node.id}
          class:drop={dropKey === key}
          role="treeitem"
          aria-level={level}
          aria-selected={scope.kind === "group" && scope.groupId === node.id}
          aria-expanded={expandable ? expanded : undefined}
          data-key={key}
          data-id={node.id}
          style="padding-left: {(expandable || level > 1 || nested ? 0 : 8) + (level - 1) * 14}px"
          tabindex={tabKey === key ? 0 : -1}
          draggable="true"
          onclick={() => choose({ kind: "group", groupId: node.id })}
          oncontextmenu={(e) => openMenu(e, node)}
          onkeydown={(e) => menuFromKeyboard(e, node)}
          ondragstart={(e) => {
            draggingGroup = node.id;
            startDrag(e, "group", node.id);
          }}
          ondragend={() => (draggingGroup = null)}
          ondragover={(e) => over(e, key, (kind) => kind === "entry" || !blocked(node.id))}
          ondragleave={() => leave(key)}
          ondrop={(e) => void dropOnGroup(e, node.id)}
        >
          {#if expandable}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <span
              class="chevron"
              class:open={expanded}
              aria-hidden="true"
              onclick={(e) => {
                e.stopPropagation();
                toggle(node.id, !expanded);
              }}><Icon name="chevron" size={12} /></span
            >
          {:else if nested}
            <span class="chevron"></span>
          {/if}
          <span class="icon">{#if node.emoji}<span aria-hidden="true">{node.emoji}</span>{:else}<Icon name="folder" />{/if}</span>
          <span class="name">{node.name}</span>
          <span class="count">{node.count}</span>
        </div>
      {/each}
    </div>
  </div>
  {@render footer?.()}
</div>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    opener={menu.opener}
    items={[
      { id: "subgroup", label: t("New subgroup") },
      { id: "edit", label: t("Edit group…") },
      { id: "delete", label: t("Delete group"), danger: true },
    ]}
    onselect={onmenu}
    onclose={() => (menu = null)}
  />
{/if}

{#if confirming}
  <Modal open={true} title={t("Delete group")} onclose={() => (confirming = null)}>
    <p class="confirm">
      {sidebar?.recycleBinEnabled === false
        ? t("Delete the group “{0}” and everything in it? This can’t be undone.", [confirming.name])
        : t("Delete this group and move its items to Deleted?")}
    </p>
    {#snippet footer()}
      <Button onclick={() => (confirming = null)}>{t("Cancel")}</Button>
      <Button variant="danger" onclick={() => void deleteGroup()}
        >{sidebar?.recycleBinEnabled === false ? t("Delete permanently") : t("Delete")}</Button
      >
    {/snippet}
  </Modal>
{/if}

<style>
  .sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--sidebar-bg);
  }
  /* The window's title bar over the sidebar: the traffic lights and the toggle sit in it. */
  .strip {
    flex: none;
    height: var(--pane-header);
  }
  .tree {
    flex: 1;
    min-height: 0;
    padding: 0 10px 10px;
    overflow-y: auto;
    outline: none;
  }
  .tree > [role="group"] {
    display: flex;
    flex-direction: column;
  }
  .row {
    display: flex;
    flex: none;
    align-items: center;
    gap: 9px;
    min-height: var(--row-height);
    padding: 0 8px;
    border-radius: var(--radius);
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
  }
  .row:hover {
    background: var(--hover);
  }
  .row.selected {
    background: var(--selected);
    font-weight: 600;
  }
  .row:focus-visible {
    outline-offset: -2px;
  }
  .row.drop {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .icon {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 18px;
    color: var(--accent);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    color: var(--text-2);
    font-size: var(--font-size-xs);
    font-weight: 400;
    font-variant-numeric: tabular-nums;
  }
  .badge {
    padding: 1px 7px;
    border-radius: 9px;
    background: var(--warning-bg);
    color: var(--warning);
    font-size: var(--font-size-xs);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .heading {
    padding: 14px 8px 4px;
    border-radius: var(--radius);
    color: var(--text-2);
    font-size: var(--font-size-xs);
    font-weight: 600;
  }
  .heading.drop {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .chevron {
    display: inline-flex;
    flex: none;
    justify-content: center;
    width: 14px;
    margin-right: -7px;
    color: var(--text-2);
    transition: transform var(--motion-fast);
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  .confirm {
    margin: 0;
  }
</style>
