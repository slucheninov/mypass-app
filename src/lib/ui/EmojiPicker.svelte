<script lang="ts">
  import { t } from "../i18n/index.svelte";
  import Button from "./Button.svelte";

  let {
    value,
    onchange,
  }: {
    /** The chosen emoji, or `null` for none (the default folder icon). */
    value: string | null;
    onchange: (value: string | null) => void;
  } = $props();

  /** A curated set for vault groups: 48, six rows of eight. */
  const EMOJI = [
    "💼", "🏠", "🏦", "💳", "🛒", "✈️", "🚗", "🎓",
    "🏥", "⚕️", "📱", "💻", "🖥️", "🌐", "📧", "☁️",
    "🔑", "🔒", "🛡️", "⭐", "❤️", "🎮", "🎬", "🎵",
    "📚", "📷", "🧾", "📦", "🛠️", "⚙️", "🧪", "🏢",
    "👪", "👤", "🐱", "🐶", "🌱", "🔥", "💡", "🎁",
    "🍔", "☕", "⚽", "🚲", "🏖️", "🌍", "📅", "📌",
  ];

  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  /** The first user-perceived character: a flag, a family or a skin-tone emoji stays whole. */
  function firstGrapheme(text: string): string {
    for (const part of segmenter.segment(text)) return part.segment;
    return "";
  }

  function typed(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget;
    const one = firstGrapheme(input.value);
    // The state may not change (typing a second character), so the DOM is corrected by hand.
    input.value = one;
    onchange(one === "" ? null : one);
  }
</script>

<div class="picker">
  <div class="grid" role="group" aria-label={t("Emoji")}>
    {#each EMOJI as emoji (emoji)}
      <button type="button" class="cell" aria-pressed={value === emoji} onclick={() => onchange(emoji)}>{emoji}</button>
    {/each}
  </div>
  <div class="free">
    <input class="text" type="text" aria-label={t("Icon")} autocomplete="off" value={value ?? ""} oninput={typed} />
    <Button variant="plain" disabled={value === null} onclick={() => onchange(null)}>{t("Remove icon")}</Button>
  </div>
</div>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(8, 1fr);
    gap: 2px;
  }
  .cell {
    padding: 4px 0;
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    color: var(--text);
    font-size: 18px;
    line-height: 1.3;
  }
  .cell:hover {
    background: var(--hover);
  }
  .cell[aria-pressed="true"] {
    background: var(--selected-tint);
    box-shadow: inset 0 0 0 1.5px var(--accent);
  }
  .free {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .text {
    box-sizing: border-box;
    width: 56px;
    min-height: var(--field-height);
    padding: 0 8px;
    border: 0;
    border-radius: var(--radius);
    background: var(--control-bg);
    box-shadow: 0 0 0 1px var(--control-border);
    color: var(--text);
    text-align: center;
    font-size: var(--font-size-lg);
  }
</style>
