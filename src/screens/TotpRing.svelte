<script lang="ts">
  // The countdown of a one-time code: an SVG ring plus the seconds in the middle. The circle has
  // `pathLength="1"`, so the dash offset is the plain fraction `remaining / period`.
  import { t } from "../lib/i18n/index.svelte";

  let {
    remaining,
    period,
    size = 28,
    decorative = false,
  }: {
    remaining: number;
    period: number;
    size?: number;
    /** A small ring without the seconds, next to a value that already says what matters. */
    decorative?: boolean;
  } = $props();

  const fraction = $derived(period > 0 ? Math.min(1, Math.max(0, remaining / period)) : 0);
</script>

<svg
  class="ring"
  viewBox="0 0 36 36"
  width={size}
  height={size}
  role={decorative ? undefined : "img"}
  aria-label={decorative ? undefined : t("%lld s left", remaining)}
  aria-hidden={decorative ? "true" : undefined}
>
  <circle class="track" cx="18" cy="18" r="15" fill="none" stroke-width={decorative ? 5 : 3} />
  <circle
    class="progress"
    data-part="progress"
    cx="18"
    cy="18"
    r="15"
    fill="none"
    stroke-width={decorative ? 5 : 3}
    stroke-linecap="round"
    pathLength="1"
    stroke-dasharray="1"
    stroke-dashoffset={fraction}
    transform="rotate(-90 18 18)"
  />
  {#if !decorative}<text x="18" y="22.3" text-anchor="middle" class="seconds">{remaining}</text>{/if}
</svg>

<style>
  .ring {
    flex: none;
  }
  .track {
    stroke: var(--separator);
  }
  .progress {
    stroke: var(--accent);
  }
  .seconds {
    font-size: 12px;
    fill: var(--text);
    font-variant-numeric: tabular-nums;
  }
</style>
