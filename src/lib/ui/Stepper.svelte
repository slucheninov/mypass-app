<script lang="ts">
  import { t } from "../i18n/index.svelte";

  let {
    value,
    min,
    max,
    step,
    label,
    unit,
    onchange,
  }: {
    value: number;
    min: number;
    max: number;
    step: number;
    label: string;
    unit?: string;
    onchange: (value: number) => void;
  } = $props();

  let input: HTMLInputElement | undefined = $state();

  /** Rounds to `min + k * step` and keeps the result inside `[min, max]` on that grid. */
  function normalise(v: number): number {
    const lastStep = Math.floor((max - min) / step);
    const k = Math.min(lastStep, Math.max(0, Math.round((v - min) / step)));
    return k * step + min;
  }

  function send(next: number) {
    if (input) input.value = String(next);
    if (next !== value) onchange(next);
  }

  function commit() {
    const parsed = Number((input?.value ?? "").trim());
    if (!Number.isFinite(parsed) || (input?.value ?? "").trim() === "") {
      if (input) input.value = String(value);
      return;
    }
    send(normalise(parsed));
  }

  function bump(delta: number) {
    send(normalise(value + delta));
  }

  function onkeydown(event: KeyboardEvent) {
    switch (event.key) {
      case "ArrowUp":
        bump(step);
        break;
      case "ArrowDown":
        bump(-step);
        break;
      case "PageUp":
        bump(step * 5);
        break;
      case "PageDown":
        bump(-step * 5);
        break;
      case "Home":
        send(normalise(min));
        break;
      case "End":
        send(normalise(max));
        break;
      case "Enter":
        commit();
        break;
      default:
        return;
    }
    event.preventDefault();
  }
</script>

<div class="stepper">
  <button type="button" aria-label={t("Decrease")} disabled={value <= min} onclick={() => bump(-step)}>{"\u2212"}</button>
  <input
    bind:this={input}
    role="spinbutton"
    type="text"
    inputmode="numeric"
    aria-label={label}
    aria-valuemin={min}
    aria-valuemax={max}
    aria-valuenow={value}
    value={String(value)}
    aria-valuetext={unit ? `${value} ${unit}` : undefined}
    onchange={commit}
    {onkeydown}
  />
  {#if unit}<span class="unit">{unit}</span>{/if}
  <button type="button" aria-label={t("Increase")} disabled={value >= max} onclick={() => bump(step)}>+</button>
</div>

<style>
  .stepper {
    display: inline-flex;
    align-items: center;
    min-height: 28px;
    border-radius: var(--radius);
    background: var(--control-bg);
    box-shadow: 0 0 0 1px var(--control-border);
  }
  input {
    width: 34px;
    min-height: 24px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }
  button {
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    font-size: var(--font-size-lg);
    transition: background-color var(--motion-fast);
  }
  button:hover:not(:disabled) {
    background-color: var(--hover);
  }
  button:active:not(:disabled) {
    background-color: var(--selected);
  }
  button:disabled {
    opacity: 0.4;
  }
  .unit {
    margin: 0 var(--space-3) 0 calc(-1 * var(--space-1));
    color: var(--text-2);
  }
</style>
