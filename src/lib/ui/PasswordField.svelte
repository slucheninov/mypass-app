<script lang="ts">
  // An uncontrolled password input: the value lives only in the DOM element and is read once, on
  // submit, through `take()` (which also empties the field). Nothing here is `$state`, so a secret
  // never reaches a store or a reactive expression; the parent hears only the length and, when it
  // asks, a strength score.
  import type { Snippet } from "svelte";
  import { t } from "../i18n/index.svelte";
  import { passwordStrength, type Strength } from "../strength";
  import Icon from "./Icon.svelte";
  import IconButton from "./IconButton.svelte";

  let {
    label,
    autocomplete = "current-password",
    toggle = false,
    focusOnMount = false,
    large = false,
    submit,
    adornment,
    invalid = false,
    describedby,
    onstrength,
    oninput,
  }: {
    /** Visible label, already translated. */
    label: string;
    autocomplete?: "current-password" | "new-password";
    /** Adds the Show / Hide password button. */
    toggle?: boolean;
    focusOnMount?: boolean;
    /** A taller field, for a sheet whose one job is this password. */
    large?: boolean;
    /** Draws the submit button of the form inside the field; the label moves into the empty field. */
    submit?: { label: string; disabled: boolean; busy?: boolean };
    /** Something small before the buttons (the keyboard layout). */
    adornment?: Snippet;
    /** The last attempt was refused; `describedby` names the message. */
    invalid?: boolean;
    describedby?: string;
    /** Called with a score of the typed password after every edit. */
    onstrength?: (strength: Strength) => void;
    /** Called with the current length (never the value) after every edit. */
    oninput?: (length: number) => void;
  } = $props();

  const id = $props.id();
  let input: HTMLInputElement | undefined = $state();
  let shown = $state(false);

  $effect(() => {
    if (focusOnMount) input?.focus();
  });

  export function focus(): void {
    input?.focus();
  }
  function changed(): void {
    oninput?.(input?.value.length ?? 0);
    onstrength?.(passwordStrength(peek()));
  }
  /** The current value, left in place (used for validation before anything is sent). */
  export function peek(): string {
    return input?.value ?? "";
  }
  /** Empties the field. */
  export function clear(): void {
    if (input) input.value = "";
    changed();
  }
  /** The current value; the field is emptied at once. */
  export function take(): string {
    const value = peek();
    clear();
    // A reveal never survives an attempt: the next one is typed hidden again.
    shown = false;
    return value;
  }
</script>

<div class="field">
  <label for={id} class:sr-only={submit !== undefined}>{label}</label>
  <!-- The bordered box holds the input and, inside it on the right, the reveal button. -->
  <div class="control" class:large class:with-toggle={toggle} class:inline={submit !== undefined} class:invalid>
    <input
      {id}
      bind:this={input}
      type={shown ? "text" : "password"}
      {autocomplete}
      autocapitalize="off"
      spellcheck="false"
      placeholder={submit ? label : undefined}
      aria-invalid={invalid ? "true" : undefined}
      aria-describedby={describedby}
      oninput={changed}
    />
    {@render adornment?.()}
    {#if toggle}
      <IconButton
        icon={shown ? "eye-off" : "eye"}
        label={shown ? t("Hide password") : t("Show password")}
        onclick={() => (shown = !shown)}
      />
    {/if}
    {#if submit}
      <button type="submit" class="submit" aria-label={submit.label} title={submit.label} disabled={submit.disabled}>
        {#if submit.busy}<span class="spinner" aria-hidden="true"></span>{:else}<Icon name="arrow-right" size={14} stroke={1.8} />{/if}
      </button>
    {/if}
  </div>
</div>

<style>
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  label {
    color: var(--text-2);
    font-size: var(--font-size-sm);
  }
  .control {
    display: flex;
    align-items: center;
    min-height: var(--field-height);
    border: 1px solid var(--control-border);
    border-radius: var(--radius);
    background: var(--control-bg);
  }
  .control.inline {
    min-height: 38px;
    padding-right: 5px;
    border-radius: 10px;
    background: var(--card);
  }
  .control.invalid {
    border-color: var(--danger);
  }
  input::placeholder {
    color: var(--text-2);
    opacity: 1;
  }
  .submit {
    display: grid;
    flex: none;
    place-items: center;
    width: 28px;
    height: 28px;
    margin-left: var(--space-2);
    padding: 0;
    border: 0;
    border-radius: var(--radius);
    background: var(--accent);
    color: var(--accent-text);
    transition: background-color var(--motion-fast), color var(--motion-fast);
  }
  .submit:disabled {
    background: var(--selected);
    color: var(--text-2);
  }
  .submit:hover:not(:disabled) {
    background-image: linear-gradient(var(--hover), var(--hover));
  }
  .spinner {
    width: 12px;
    height: 12px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .control.large {
    min-height: 36px;
  }
  .control.with-toggle {
    padding-right: 3px;
  }
  .control:has(input:focus) {
    border-color: transparent;
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
  input {
    flex: 1;
    align-self: stretch;
    min-width: 0;
    padding: var(--space-3) var(--space-5);
    border: 0;
    border-radius: var(--radius);
    background: transparent;
  }
  input:focus {
    outline: none;
  }
</style>
