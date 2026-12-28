// The possible duplicates of the open vault and the merge of one pair. The Security view owns one
// instance per unlocked stretch, so the chosen pair outlives a look at an entry; the comparison
// (`PossibleDuplicates.svelte`) draws it.
import { tick } from "svelte";
import { api } from "../lib/api";
import type { DuplicateGroupDto, DuplicateMemberDto, EntryMergeRequest } from "../lib/bindings";
import { formatDate } from "../lib/i18n/format";
import { t } from "../lib/i18n/index.svelte";
import { lockGuard } from "../lib/lock-guard";
import { entries } from "../lib/stores/entries.svelte";
import { navigation } from "../lib/stores/navigation.svelte";
import { session } from "../lib/stores/session.svelte";

export type DuplicateGroup = DuplicateGroupDto & { key: string; keeperId: string; donorId: string };
export type MemberOption = { value: string; label: string };
type Review = { request: EntryMergeRequest; keeperTitle: string; donorTitle: string };

export const requestKey = (request: EntryMergeRequest) =>
  [request.sessionRef, request.keeperId, request.keeperRevision, request.donorId, request.donorRevision].join(":");

/** The members of a group under labels that tell every one of them apart. */
export function memberOptions(group: DuplicateGroup): MemberOption[] {
  const titles = new Map<string, number>();
  const dates = new Map<number | null, string>();
  const repeatedLabels = new Map<string, MemberOption[]>();
  for (const { title } of group.members) titles.set(title, (titles.get(title) ?? 0) + 1);
  const options = group.members.map(({ id, title, modified }) => {
    if (titles.get(title) === 1) return { value: id, label: title };
    let date = dates.get(modified);
    if (date === undefined) {
      date = modified === null ? t("Unknown date") : formatDate(modified, "datetime");
      dates.set(modified, date);
    }
    const option = { value: id, label: `${title} · ${date}` };
    const same = repeatedLabels.get(option.label);
    if (same) same.push(option);
    else repeatedLabels.set(option.label, [option]);
    return option;
  });
  for (const same of repeatedLabels.values()) {
    if (same.length > 1) same.forEach((option, index) => { option.label += ` #${index + 1}`; });
  }

  // Modified labels end in distinct position suffixes. Each round with a collision
  // changes at least one original label, and the first such round changes at least two.
  for (let round = 1; round < options.length; round += 1) {
    const counts = new Map<string, number>();
    for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
    if (counts.size === options.length) break;
    options.forEach((option, index) => {
      if ((counts.get(option.label) ?? 0) > 1) option.label += ` (${index + 1})`;
    });
  }
  return options;
}

export class Duplicates {
  groups = $state<DuplicateGroup[] | null>(null);
  /** The position of the pair on show. */
  index = $state(0);
  review = $state<Review | null>(null);
  merging = $state(false);
  refreshing = $state(false);
  loadFailed = $state(false);
  mergeFailed = $state(false);

  readonly group = $derived(this.groups?.[this.index] ?? null);
  /** The logins that have a possible duplicate, each counted once. */
  readonly memberIds = $derived(this.groups === null ? null : new Set(this.groups.flatMap((g) => g.members.map((m) => m.id))));

  #mounted = true;
  #generation = 0;
  #sessionRef = $state("");
  #vaultPath = session.status.vaultPath;
  #sameUnlock = lockGuard();

  // Check the stores as well as mount lifetime: the scope or session can change before
  // Svelte has removed the old view and its confirmation.
  #current(): boolean {
    return (
      this.#mounted &&
      this.#sameUnlock() &&
      session.status.state === "unlocked" &&
      session.status.vaultPath === this.#vaultPath &&
      navigation.inSecurity
    );
  }

  destroy(): void {
    this.#mounted = false;
  }

  show(index: number): void {
    const count = this.groups?.length ?? 0;
    if (!this.merging && index >= 0 && index < count && index !== this.index) {
      this.review = null;
      this.index = index;
    }
  }

  chooseKeeper(group: DuplicateGroup, id: string): void {
    if (this.merging || group !== this.group || !group.members.some((member) => member.id === id)) return;
    if (id !== group.keeperId) this.review = null;
    group.keeperId = id;
    if (group.donorId === id) {
      const donor = group.members.find((member) => member.id !== id);
      if (donor) group.donorId = donor.id;
    }
  }

  chooseDonor(group: DuplicateGroup, id: string): void {
    if (this.merging || group !== this.group || id === group.keeperId || !group.members.some((member) => member.id === id)) return;
    if (id !== group.donorId) this.review = null;
    group.donorId = id;
  }

  requestFor(keeper: DuplicateMemberDto, donor: DuplicateMemberDto): EntryMergeRequest {
    return {
      sessionRef: this.#sessionRef,
      keeperId: keeper.id,
      keeperRevision: keeper.revision,
      donorId: donor.id,
      donorRevision: donor.revision,
    };
  }

  #shows(request: EntryMergeRequest): boolean {
    const group = this.group;
    if (!group || group.keeperId !== request.keeperId || group.donorId !== request.donorId) return false;
    const keeper = group.members.find((member) => member.id === group.keeperId);
    const donor = group.members.find((member) => member.id === group.donorId);
    return !!keeper && !!donor && requestKey(this.requestFor(keeper, donor)) === requestKey(request);
  }

  #canReview(): boolean {
    return this.#current() && navigation.securityFilter === "duplicates" && navigation.selectedId === null
      && navigation.editModel === null && !this.merging && !this.refreshing && !this.loadFailed;
  }

  async refresh(): Promise<void> {
    if (!this.#current()) return;
    const request = ++this.#generation;
    this.refreshing = true;
    try {
      const next = await api.entryDuplicates();
      if (!this.#current() || request !== this.#generation) return;

      const shown = this.group;
      let shownAt = -1;
      // Within a domain, an entry belongs to at most one account group.
      const previous = new Map<string, DuplicateGroup>();
      for (const group of this.groups ?? []) {
        for (const member of group.members) previous.set(`${group.domain}:${member.id}`, group);
      }
      const groups: DuplicateGroup[] = [];
      for (const group of next.groups) {
        const [first, second] = group.members;
        if (!first || !second) continue;
        const overlap = new Map<DuplicateGroup, number>();
        let old: DuplicateGroup | undefined;
        let mostShared = 0;
        for (const member of group.members) {
          const candidate = previous.get(`${group.domain}:${member.id}`);
          if (!candidate) continue;
          const shared = (overlap.get(candidate) ?? 0) + 1;
          overlap.set(candidate, shared);
          if (shared > mostShared) {
            old = candidate;
            mostShared = shared;
          }
        }
        const keeper = group.members.find((member) => member.id === old?.keeperId);
        const donor = group.members.find((member) => member.id === old?.donorId);
        const keeperId = keeper?.id ?? (donor?.id === first.id ? second.id : first.id);
        const donorId = donor?.id ?? (keeperId === first.id ? second.id : first.id);
        if (shownAt < 0 && old !== undefined && old === shown) shownAt = groups.length;
        groups.push({ ...group, key: `${group.domain}:${first.id}`, keeperId, donorId });
      }
      this.groups = groups;
      // The same pair stays on show; when it is gone, the one that took its place.
      this.index = shownAt >= 0 ? shownAt : Math.max(0, Math.min(this.index, groups.length - 1));
      this.#sessionRef = next.sessionRef;
      if (this.review && !this.#shows(this.review.request)) this.review = null;
      this.loadFailed = false;
      entries.duplicateIds = this.memberIds;
    } catch {
      if (!this.#current() || request !== this.#generation) return;
      this.loadFailed = true;
    } finally {
      if (request === this.#generation && this.#current()) this.refreshing = false;
    }
  }

  openReview(request: EntryMergeRequest, titles: { keeper: string; donor: string }): void {
    if (!this.#canReview() || this.review || !this.#shows(request)) return;
    this.mergeFailed = false;
    this.review = { keeperTitle: titles.keeper, donorTitle: titles.donor, request };
  }

  cancelReview(): void {
    if (!this.merging) this.review = null;
  }

  /** `focusFallback` runs when the button that opened the review is gone or disabled. */
  async confirmMerge(focusFallback: () => void): Promise<void> {
    const editorOpen = () => navigation.editModel !== null;
    if (!this.review || !this.#canReview() || !this.#shows(this.review.request)) return;
    this.merging = true;
    try {
      await api.entryMerge(this.review.request);
    } catch {
      if (this.#current()) this.mergeFailed = true;
    }

    if (!this.#current()) return;
    void this.refresh();
    this.review = null;
    // The opener is disabled while the list reloads and may disappear with the donor's group.
    await tick();
    if (this.#current() && !editorOpen() && document.activeElement === document.body) focusFallback();
    if (this.#current()) this.merging = false;
  }
}
