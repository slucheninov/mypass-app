<script lang="ts">
  // The password generator, in two shapes of one component: a panel under the editor's password
  // field (`onuse` present: the Use button hands the value to the form) and the menu's dialog
  // (`onuse` absent). The result stays on top; it is made at once and again after every committed
  // choice, so nobody sees a value that does not match the switches. The generated value is a display value by contract: it lives in this
  // component's state only, is dropped on lock, when the window hides and when the component is
  // destroyed, and reaches the clipboard only through the backend. Generating never records
  // anything; copying with a website does (the backend writes the history first). The history
  // list is whatever the backend holds: only ids, hosts and dates are kept here, a password only
  // while revealed (one at a time, through the shared reveal group).
  import { onDestroy, onMount, untrack } from "svelte";
  import { api, errorMessage } from "../lib/api";
  import type { GeneratorHistoryItem, RulesSummary_Serialize } from "../lib/bindings";
  import { formatDate } from "../lib/i18n/format";
  import { t } from "../lib/i18n/index.svelte";
  import { lockGuard } from "../lib/lock-guard";
  import { createRevealGroup, onWindowHidden, type Revealed } from "../lib/secret.svelte";
  import { session } from "../lib/stores/session.svelte";
  import { settings } from "../lib/stores/settings.svelte";
  import { toasts } from "../lib/stores/toasts.svelte";
  import Button from "../lib/ui/Button.svelte";
  import Card from "../lib/ui/Card.svelte";
  import FieldPair from "../lib/ui/FieldPair.svelte";
  import FieldRow from "../lib/ui/FieldRow.svelte";
  import IconButton from "../lib/ui/IconButton.svelte";
  import StrengthMeter from "../lib/ui/StrengthMeter.svelte";
  import TextField from "../lib/ui/TextField.svelte";
  import Toggle from "../lib/ui/Toggle.svelte";
  import { passwordStrength } from "../lib/strength";
  import { announceCopied } from "./detail-actions";

  let {
    host = "",
    recordUrl = null,
    onuse,
  }: {
    /** The website the password is for; prefills "For website" and selects the site rules. */
    host?: string;
    /** The full page URL behind `host`; recorded instead of the bare host while the website is unchanged. */
    recordUrl?: string | null;
    onuse?: (value: string) => void;
  } = $props();

  const MIN = 8;
  const MAX = 64;
  type ClassName = "lowercase" | "uppercase" | "digits" | "symbols";
  const CLASSES: ClassName[] = ["lowercase", "uppercase", "digits", "symbols"];
  const PAIRS: [ClassName, ClassName][] = [["lowercase", "uppercase"], ["digits", "symbols"]];
  const MASK = "•".repeat(12);

  const remembered = settings.value?.generator;
  // svelte-ignore state_referenced_locally
  let length = $state(remembered?.length ?? 20);
  // svelte-ignore state_referenced_locally
  let chosen = $state<Record<ClassName, boolean>>({
    lowercase: remembered?.lowercase ?? true,
    uppercase: remembered?.uppercase ?? true,
    digits: remembered?.digits ?? true,
    symbols: remembered?.symbols ?? true,
  });
  // svelte-ignore state_referenced_locally
  let website = $state(host);
  let rules = $state<RulesSummary_Serialize | null>(null);
  let value = $state<string | null>(null);
  let sentLength = $state(0);
  let effectiveLength = $state(0);
  let error = $state<string | null>(null);
  let busy = $state(false);
  /** A Use request is in flight. */
  let using = $state(false);
  /** The website the last request was made for. */
  let madeFor = "";
  /** The number field's text while it is being typed; null shows the clamped length. */
  let draft = $state<string | null>(null);
  let tab = $state<"generate" | "history">("generate");
  let history = $state<GeneratorHistoryItem[] | null>(null);

  let ruleSeq = 0;
  /** Our own settings writes still in flight. */
  let writes = 0;
  let genSeq = 0;
  let clearSeq = 0;
  let useSeq = 0;
  let historySeq = 0;
  const group = createRevealGroup();
  const revealers = new Map<string, Revealed>();

  const site = $derived(website.trim());
  const lowest = $derived(Math.max(MIN, rules?.minLength ?? MIN));
  const highest = $derived(Math.min(MAX, rules?.maxLength ?? MAX));
  // The slider is clamped to what the site allows; the chosen length itself is kept (and sent), so
  // clearing the website restores it. The backend clamps authoritatively.
  const shownLength = $derived(Math.min(highest, Math.max(lowest, length)));
  const forced = (name: ClassName) => rules?.forcedOn.includes(name) ?? false;
  const excluded = (name: ClassName) => rules?.excluded.includes(name) ?? false;
  const isOn = (name: ClassName) => forced(name) || (chosen[name] && !excluded(name));
  const locked = (name: ClassName) => forced(name) || excluded(name);
  const anyOn = $derived(CLASSES.some(isOn));

  const classLabel = (name: ClassName) =>
    name === "lowercase" ? t("Lowercase") : name === "uppercase" ? t("Uppercase") : name === "digits" ? t("Digits") : t("Symbols");

  const requirements = $derived.by(() => {
    if (!rules) return "";
    const parts: string[] = [];
    const { minLength, maxLength, maxConsecutive } = rules;
    if (minLength != null && maxLength != null) parts.push(t("%lld to %lld characters", [minLength, maxLength]));
    else if (minLength != null) parts.push(t("At least %lld characters", minLength));
    else if (maxLength != null) parts.push(t("At most %lld characters", maxLength));
    if (maxConsecutive != null) parts.push(t("At most %lld identical characters in a row", maxConsecutive));
    for (const name of rules.forcedOn) if (CLASSES.includes(name as ClassName)) parts.push(classLabel(name as ClassName));
    return parts.join(", ");
  });

  /** Runs of one character class, so digits and symbols can be coloured (decorative only). */
  const segments = $derived.by(() => {
    const out: { cls: "letter" | "digit" | "symbol"; text: string }[] = [];
    for (const ch of Array.from(value ?? "")) {
      const cls = /\p{L}/u.test(ch) ? "letter" : /\p{Nd}/u.test(ch) ? "digit" : "symbol";
      const last = out[out.length - 1];
      if (last && last.cls === cls) last.text += ch;
      else out.push({ cls, text: ch });
    }
    return out;
  });

  // Site rules follow the website field; a slower answer for an older text is dropped.
  $effect(() => {
    const text = site;
    const mine = ++ruleSeq;
    const secrets = clearSeq;
    if (text === "") {
      untrack(() => applyRules(null, text, secrets));
      return;
    }
    api
      .generatorRulesSummary(text)
      .then((found) => {
        if (mine !== ruleSeq) return;
        applyRules(found, text, secrets);
      })
      .catch(() => {
        if (mine === ruleSeq) applyRules(null, text, secrets);
      });
  });

  function applyRules(next: RulesSummary_Serialize | null, text: string, secrets: number) {
    const constrained = rules !== null || next !== null;
    rules = next;
    // Both adding and removing site rules changes which passwords the controls describe.
    if (secrets === clearSeq && constrained && madeFor !== text) refresh();
  }

  // The remembered defaults may load or change (another window) after mount.
  // Only the settings value is tracked. Nothing is adopted while the user is mid-edit (a half-typed
  // length) or while one of our own writes is in flight (its echo may carry an older toggle), and
  // an unchanged generator section is not re-applied.
  $effect(() => {
    const g = settings.value?.generator;
    if (!g) return;
    untrack(() => {
      if (draft !== null || writes > 0) return;
      const same =
        length === g.length &&
        chosen.lowercase === g.lowercase &&
        chosen.uppercase === g.uppercase &&
        chosen.digits === g.digits &&
        chosen.symbols === g.symbols;
      if (same) return;
      length = g.length;
      chosen = { lowercase: g.lowercase, uppercase: g.uppercase, digits: g.digits, symbols: g.symbols };
      if (value !== null || busy) refresh();
    });
  });

  function clearSecrets() {
    clearSeq++;
    genSeq++;
    busy = false;
    useSeq++;
    using = false;
    value = null;
    error = null;
    group.hideAll();
  }

  onMount(() => {
    refresh();
    const offLock = session.onLocked(() => {
      clearSecrets();
      history = null;
      historySeq++;
      tab = "generate";
    });
    const offWindow = onWindowHidden(clearSecrets);
    return () => {
      offLock();
      offWindow();
    };
  });

  onDestroy(() => {
    genSeq++;
    historySeq++;
    ruleSeq++;
    value = null;
    history = null;
    group.destroy();
    revealers.clear();
  });

  function persist() {
    writes++;
    void settings
      .update({ generator: { length, lowercase: chosen.lowercase, uppercase: chosen.uppercase, digits: chosen.digits, symbols: chosen.symbols } })
      .catch((e) => toasts.reportError(e))
      .finally(() => writes--);
  }

  function setLength(next: number) {
    if (!Number.isFinite(next)) return;
    length = Math.min(MAX, Math.max(MIN, Math.round(next)));
  }

  function commitDraft() {
    if (draft !== null) {
      const parsed = Number.parseInt(draft, 10);
      setLength(Number.isFinite(parsed) ? parsed : length);
      draft = null;
    }
    persist();
    refresh();
  }

  function typeDraft(text: string) {
    draft = text;
    const parsed = Number.parseInt(text, 10);
    if (Number.isFinite(parsed) && parsed >= lowest && parsed <= highest) length = parsed;
  }

  function toggle(name: ClassName, on: boolean) {
    chosen[name] = on;
    persist();
    refresh();
  }

  /** The choices changed: a value made for the old ones is replaced, or dropped when no character
   *  type is left. An answer still under way is superseded. */
  function refresh() {
    if (anyOn) {
      void generate();
      return;
    }
    genSeq++;
    busy = false;
    value = null;
    error = null;
  }

  async function generate() {
    if (session.status.state !== "unlocked" || document.visibilityState === "hidden") return;
    const mine = ++genSeq;
    const unchanged = lockGuard();
    error = null;
    busy = true;
    const asked = length;
    madeFor = site;
    try {
      const made = await api.generatorGenerate({
        options: { length: asked, lowercase: chosen.lowercase, uppercase: chosen.uppercase, digits: chosen.digits, symbols: chosen.symbols },
        host: site === "" ? null : site,
        recordUrl: null,
      });
      if (mine !== genSeq || !unchanged()) return;
      value = made.value;
      sentLength = asked;
      effectiveLength = made.effective.length;
    } catch (e) {
      if (mine !== genSeq || !unchanged()) return;
      value = null;
      error = errorMessage(e);
    } finally {
      if (mine === genSeq) busy = false;
    }
  }

  /** What copying records: the typed website (the page URL while it is still the form's host). */
  const recordTarget = $derived(site === "" ? null : site === host && recordUrl !== null ? recordUrl : site);

  async function copy() {
    if (value === null || busy) return;
    const current = value;
    await toasts.guard(async () => {
      await api.generatorCopy(current, recordTarget);
      announceCopied();
    });
  }

  /** Use records the value in the history first (like Copy, with a blank website when there is
   *  none, so the password can always be recovered), then hands it to the form; a failed record
   *  keeps the value out of the form. One request at a time, and an answer that arrives after the
   *  value was replaced or cleared, the window hid, the session locked or the generator closed is
   *  dropped: the form never receives a stale password. */
  async function use() {
    if (value === null || !onuse || using || busy) return;
    const current = value;
    const target = recordTarget;
    const mine = genSeq;
    const request = ++useSeq;
    const unchanged = lockGuard();
    using = true;
    try {
      await toasts.guard(async () => {
        await api.generatorUse(current, target);
        if (mine !== genSeq || value !== current || !unchanged()) return;
        onuse(current);
      });
    } finally {
      if (request === useSeq) using = false;
    }
  }

  async function loadHistory() {
    const mine = ++historySeq;
    const unchanged = lockGuard();
    try {
      const items = await api.generatorHistoryList();
      if (mine !== historySeq || !unchanged()) return;
      for (const item of items) if (!revealers.has(item.id)) revealers.set(item.id, group.create());
      history = items;
    } catch (e) {
      if (mine !== historySeq || !unchanged()) return;
      toasts.reportError(e);
    }
  }

  const TABS = ["generate", "history"] as const;
  const uid = $props.id();
  const tabId = (name: string) => `generator-tab-${uid}-${name}`;

  function onTabKey(event: KeyboardEvent, index: number) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(index + step + TABS.length) % TABS.length]!;
    selectTab(next);
    document.getElementById(tabId(next))?.focus();
  }

  function selectTab(next: "generate" | "history") {
    if (next === tab) return;
    tab = next;
    group.hideAll();
    if (next === "history") void loadHistory();
  }

  async function toggleReveal(id: string) {
    const r = revealers.get(id);
    if (!r) return;
    if (r.value !== null) {
      r.hide();
      return;
    }
    await toasts.guard(() => r.reveal(() => api.generatorHistoryReveal(id)));
  }

  async function copyHistory(id: string) {
    await toasts.guard(async () => {
      await api.generatorHistoryCopy(id);
      announceCopied();
    });
  }

  async function removeHistory(id: string) {
    revealers.get(id)?.hide();
    await toasts.guard(async () => {
      await api.generatorHistoryDelete(id);
      await loadHistory();
    });
  }

  const when = (item: GeneratorHistoryItem) => (item.created === null ? t("Unknown date") : formatDate(item.created, "datetime"));
</script>

<div class="generator" class:dialog={!onuse}>
  <div class="tabs" role="tablist" aria-label={t("Password Generator")}>
    {#each TABS as name, i (name)}
      <button
        type="button"
        role="tab"
        id={tabId(name)}
        aria-selected={tab === name}
        aria-controls={`${tabId(name)}-panel`}
        tabindex={tab === name ? 0 : -1}
        onclick={() => selectTab(name)}
        onkeydown={(e) => onTabKey(e, i)}
      >
        {name === "generate" ? t("Generate") : t("Recently generated")}
      </button>
    {/each}
  </div>

  {#if tab === "generate"}
    <div role="tabpanel" id={`${tabId("generate")}-panel`} aria-labelledby={tabId("generate")}>
      <Card label={t("Password")}>
        <div class="result">
          <div class="output">
            {#if error !== null}
              <p class="error" role="alert">{error}</p>
            {:else if value !== null}
              <code class="value" data-testid="generated-value" translate="no">{#each segments as seg, i (i)}<span data-class={seg.cls} class={seg.cls}>{seg.text}</span>{/each}</code>
              <div class="under">
                <StrengthMeter strength={passwordStrength(value)} />
                {#if effectiveLength < sentLength}
                  <span class="hint" role="status">{t("Limited to %lld characters by this website", effectiveLength)}</span>
                {/if}
              </div>
            {:else}
              <span class="mask" aria-hidden="true">{MASK}</span>
            {/if}
          </div>
          <!-- Not disabled while a request runs: a disabled button would drop the keyboard focus. -->
          <IconButton icon="refresh" label={t("Generate")} disabled={!anyOn} onclick={() => busy || void generate()} />
        </div>
      </Card>

      <div class="buttons">
        {#if onuse}
          <Button disabled={value === null || busy} onclick={() => void copy()}>{t("Copy")}</Button>
          <Button variant="primary" disabled={value === null || using || busy} onclick={() => void use()}>{t("Use password")}</Button>
        {:else}
          <Button variant="primary" disabled={value === null || busy} onclick={() => void copy()}>{t("Copy")}</Button>
        {/if}
      </div>

      <Card label={t("Options")}>
        <FieldRow label={t("Length")} layout="inline">
          <span class="length">
            <input
              type="range"
              aria-label={t("Length")}
              min={lowest}
              max={highest}
              value={shownLength}
              oninput={(e) => {
                draft = null;
                setLength(e.currentTarget.valueAsNumber);
              }}
              onchange={(e) => {
                setLength(e.currentTarget.valueAsNumber);
                persist();
                refresh();
              }}
            />
            <input
              type="number"
              class="number"
              aria-label={t("Length")}
              min={lowest}
              max={highest}
              value={draft ?? shownLength}
              oninput={(e) => typeDraft(e.currentTarget.value)}
              onchange={commitDraft}
              onblur={() => draft !== null && commitDraft()}
              onkeydown={(e) => e.key === "Enter" && commitDraft()}
            />
          </span>
        </FieldRow>
        {#each PAIRS as pair (pair[0])}
          <FieldPair>
            {#each pair as name (name)}
              <FieldRow label={classLabel(name)} layout="inline">
                <Toggle checked={isOn(name)} label={classLabel(name)} disabled={locked(name)} onchange={(on) => toggle(name, on)} />
              </FieldRow>
            {/each}
          </FieldPair>
        {/each}
        <TextField bare label={t("For website")} bind:value={website} placeholder={"example.com"} autocomplete="off">
          {#snippet below()}
            {#if requirements !== ""}<p class="hint">{t("This website requires: %@", [requirements])}</p>{/if}
          {/snippet}
        </TextField>
      </Card>
    </div>
  {:else}
    <div role="tabpanel" id={`${tabId("history")}-panel`} aria-labelledby={tabId("history")}>
      {#if history !== null && history.length === 0}
        <p class="empty">{t("No generated passwords yet")}</p>
      {:else if history !== null}
        <Card label={t("Recently generated")}>
          <ul aria-label={t("Generated passwords")}>
            {#each history as item (item.id)}
              {@const r = revealers.get(item.id)}
              <li>
                <div class="info">
                  <span class="line">
                    {#if item.title !== "" || item.url !== ""}
                      <span class="title">{item.title === "" ? item.url : item.title}</span>
                    {:else}
                      <span class="title muted">{t("No website")}</span>
                    {/if}
                    <span class="date">{when(item)}</span>
                  </span>
                  {#if r && r.value !== null}
                    <code class="secret" translate="no">{r.value}</code>
                  {:else}
                    <span class="mask" aria-hidden="true">{MASK}</span>
                  {/if}
                </div>
                <div class="row-actions">
                  <IconButton
                    icon={r && r.value !== null ? "eye-off" : "eye"}
                    label={r && r.value !== null ? t("Hide") : t("Reveal")}
                    onclick={() => void toggleReveal(item.id)}
                  />
                  <IconButton icon="copy" label={t("Copy")} onclick={() => void copyHistory(item.id)} />
                  <IconButton icon="trash" label={t("Delete")} onclick={() => void removeHistory(item.id)} />
                </div>
              </li>
            {/each}
          </ul>
        </Card>
      {/if}
    </div>
  {/if}
</div>

<style>
  .generator {
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
  }
  .dialog {
    width: min(400px, calc(100vw - 72px));
  }
  .generator :global(.group:last-child) {
    margin-bottom: 0;
  }
  .tabs {
    display: flex;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: var(--selected);
  }
  .tabs button {
    flex: 1;
    min-height: 24px;
    padding: 1px 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    transition: background-color var(--motion-fast);
  }
  .tabs button:hover:not([aria-selected="true"]) {
    background: var(--hover);
  }
  .tabs button[aria-selected="true"] {
    background: var(--segment);
    box-shadow: 0 0 0 1px var(--separator), 0 1px 2px rgba(0, 0, 0, 0.14);
    font-weight: 500;
  }
  .result {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: 12px 8px 12px 14px;
  }
  /* Room for two lines, so a longer password does not move the controls under it. */
  .output {
    display: flex;
    flex: 1;
    flex-direction: column;
    justify-content: center;
    gap: var(--space-3);
    min-width: 0;
    min-height: 66px;
  }
  .under {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-5);
  }
  .value,
  .secret {
    display: block;
    overflow-wrap: anywhere;
    font-family: var(--mono);
    font-size: var(--font-size-lg);
    line-height: 22px;
    user-select: all;
    -webkit-user-select: all;
  }
  .secret {
    font-size: var(--font-size-md);
    line-height: 20px;
  }
  .digit {
    color: var(--digit);
  }
  .symbol {
    color: var(--symbol);
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-4);
    margin: 0 0 14px;
  }
  .length {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    min-width: 0;
  }
  .length input[type="range"] {
    flex: 1;
    width: min(200px, 28vw);
    min-width: 0;
    accent-color: var(--accent);
  }
  .number {
    flex: none;
    width: 52px;
    min-height: 26px;
    padding: 2px 6px;
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--control-bg);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    text-align: center;
    appearance: textfield;
    -moz-appearance: textfield;
  }
  .number::-webkit-inner-spin-button {
    display: none;
  }
  .hint {
    margin: 2px 0 0;
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .error {
    margin: 0;
    color: var(--danger);
  }
  .empty {
    margin: 0;
    padding: var(--space-8) 0;
    color: var(--text-2);
    text-align: center;
  }
  li {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 52px;
    padding: 6px 8px 6px 14px;
  }
  .info {
    flex: 1;
    min-width: 0;
  }
  .line {
    display: flex;
    align-items: baseline;
    gap: var(--space-4);
  }
  .title {
    min-width: 0;
    overflow: hidden;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .muted,
  .date,
  .mask {
    color: var(--text-2);
  }
  .date {
    flex: none;
    font-size: var(--font-size-sm);
  }
  .mask {
    letter-spacing: 1px;
    line-height: 20px;
  }
  .row-actions {
    display: flex;
    flex: none;
  }
</style>
