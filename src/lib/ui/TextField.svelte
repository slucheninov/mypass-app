<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import type { FullAutoFill } from "svelte/elements";
  import { t } from "../i18n/index.svelte";
  import { onWindowHidden } from "../secret.svelte";
  import IconButton from "./IconButton.svelte";

  // A labelled single-line input for the editors. The label wraps the input, so the accessible
  // name is the label; `error` is announced under the field and wired through aria-describedby.
  let {
    label,
    value = $bindable(),
    type = "text",
    placeholder,
    autocomplete = "off",
    inputmode,
    error = null,
    bare = false,
    secret = false,
    revealLabel,
    hideLabel,
    input = $bindable(),
    actions,
    below,
    onenter,
  }: {
    label: string;
    value: string;
    type?: "text" | "password" | "date";
    placeholder?: string;
    autocomplete?: FullAutoFill;
    inputmode?: "numeric" | "text" | "tel" | "email" | "url";
    error?: string | null;
    /** A row of a `Card`: the label sits above an input without a box, and the row shows the focus. */
    bare?: boolean;
    /** Drawn as dots with a reveal button; the reveal ends when the window hides or minimises. */
    secret?: boolean;
    revealLabel?: string;
    hideLabel?: string;
    input?: HTMLInputElement | undefined;
    /** Buttons at the right end of a bare row. */
    actions?: Snippet;
    /** One more line under the value of a bare row (a strength meter). */
    below?: Snippet;
    /** Enter in the field (a list of rows adds the next one). */
    onenter?: () => void;
  } = $props();

  const uid = $props.id();
  let shown = $state(false);

  onMount(() => (secret ? onWindowHidden(() => (shown = false)) : undefined));

  function onkeydown(event: KeyboardEvent) {
    if (!onenter || event.key !== "Enter" || event.metaKey || event.ctrlKey || event.isComposing) return;
    event.preventDefault();
    onenter();
  }
</script>

<div class="text-field" class:bare class:invalid={!!error}>
  <div class="line">
    <label>
      <span class="label">{label}</span>
      <input
        bind:this={input}
        bind:value
        type={secret ? (shown ? "text" : "password") : type}
        class:mono={secret && shown}
        {placeholder}
        {autocomplete}
        {inputmode}
        {onkeydown}
        spellcheck="false"
        aria-invalid={error ? "true" : undefined}
        aria-describedby={error ? `${uid}-error` : undefined}
      />
    </label>
    {#if (secret && value !== "") || actions}
      <div class="actions">
        {#if secret && value !== ""}
          <IconButton
            icon={shown ? "eye-off" : "eye"}
            label={shown ? (hideLabel ?? t("Hide")) : (revealLabel ?? t("Reveal"))}
            onclick={() => (shown = !shown)}
          />
        {/if}
        {@render actions?.()}
      </div>
    {/if}
  </div>
  {@render below?.()}
  {#if error}<p class="error" id="{uid}-error" role="alert">{error}</p>{/if}
</div>

<style>
  .text-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .line {
    display: flex;
    align-items: flex-end;
    gap: var(--space-4);
  }
  label {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .label {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  input {
    width: 100%;
    min-height: var(--field-height);
    padding: var(--space-2) 10px;
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--control-bg);
    color: var(--text);
    font: inherit;
  }
  input::placeholder {
    color: var(--text-2);
    opacity: 1;
  }
  input[aria-invalid="true"] {
    border-color: var(--danger);
  }
  .mono {
    font-family: var(--mono);
  }
  .bare {
    position: relative;
    gap: 0;
    min-height: 52px;
    justify-content: center;
    padding: 8px 14px;
    border-radius: inherit;
    cursor: text;
  }
  .bare .line {
    align-items: center;
  }
  .bare label {
    gap: 0;
  }
  .bare .label {
    font-size: var(--font-size-xs);
    line-height: 1.35;
  }
  .bare input {
    min-height: 20px;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    font-size: var(--font-size-value);
    line-height: 20px;
  }
  .bare input.mono {
    font-family: var(--mono);
    font-size: var(--font-size-md);
  }
  /* WebKit gives a date input the metrics of its own inner fields: keep the height of a text row. */
  .bare input[type="date"] {
    height: 20px;
  }
  .bare:has(input:focus)::after {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    box-shadow: inset 0 0 0 2px var(--accent);
    content: "";
    pointer-events: none;
  }
  .bare.invalid:has(input:focus)::after,
  .bare.invalid::after {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    box-shadow: inset 0 0 0 2px var(--danger);
    content: "";
    pointer-events: none;
  }
  .actions {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    margin-right: -6px;
  }
  .error {
    margin: 0;
    color: var(--danger);
    font-size: var(--font-size-sm);
  }
  .bare .error {
    margin-top: 2px;
  }
</style>
