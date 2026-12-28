<script lang="ts">
  import type { FullAutoFill } from "svelte/elements";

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
    input = $bindable(),
  }: {
    label: string;
    value: string;
    type?: "text" | "password" | "date";
    placeholder?: string;
    autocomplete?: FullAutoFill;
    inputmode?: "numeric" | "text" | "tel" | "email";
    error?: string | null;
    /** A row of a `Card`: the label sits above an input without a box, and the row shows the focus. */
    bare?: boolean;
    input?: HTMLInputElement | undefined;
  } = $props();

  const uid = $props.id();
</script>

<div class="text-field" class:bare>
  <label>
    <span class="label">{label}</span>
    <input
      bind:this={input}
      bind:value
      {type}
      {placeholder}
      {autocomplete}
      {inputmode}
      spellcheck="false"
      aria-invalid={error ? "true" : undefined}
      aria-describedby={error ? `${uid}-error` : undefined}
    />
  </label>
  {#if error}<p class="error" id="{uid}-error" role="alert">{error}</p>{/if}
</div>

<style>
  .text-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  label {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .label {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  input {
    min-height: var(--field-height);
    padding: var(--space-3) var(--space-5);
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--control-bg);
    color: var(--text);
    font: inherit;
  }
  input[aria-invalid="true"] {
    border-color: var(--danger);
  }
  .bare {
    position: relative;
    gap: 0;
    padding: 8px 14px;
  }
  .bare label {
    gap: 0;
  }
  .bare .label {
    font-size: var(--font-size-xs);
    line-height: 1.35;
  }
  .bare input {
    min-height: 22px;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    font-size: var(--font-size-value);
  }
  .bare:focus-within {
    border-radius: var(--radius-card);
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .error {
    margin: 0;
    color: var(--danger);
    font-size: var(--font-size-sm);
  }
</style>
