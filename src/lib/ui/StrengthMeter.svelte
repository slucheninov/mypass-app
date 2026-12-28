<script lang="ts">
  import { t } from "../i18n/index.svelte";
  import type { Strength } from "../strength";

  // Four segments and a word. The word carries the meaning, the colour only repeats it.
  let { strength }: { strength: Strength } = $props();

  const word = $derived(
    strength <= 1 ? t("Weak") : strength === 2 ? t("Fair") : strength === 3 ? t("Good") : t("Strong"),
  );
</script>

{#if strength > 0}
  <div class="meter s{strength}" data-testid="strength" data-strength={strength}>
    <span class="bars" aria-hidden="true">
      {#each [1, 2, 3, 4] as step (step)}<i class:on={step <= strength}></i>{/each}
    </span>
    <span class="word"><span class="sr-only">{t("Password strength")}</span> {word}</span>
  </div>
{/if}

<style>
  .meter {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    min-height: 16px;
    color: var(--text-2);
    font-size: var(--font-size-xs);
    --tone: var(--accent);
  }
  .s1 {
    --tone: var(--danger);
  }
  .s2 {
    --tone: var(--warning);
  }
  .bars {
    display: flex;
    flex: none;
    gap: 3px;
  }
  i {
    width: 26px;
    height: 4px;
    border-radius: 2px;
    background: var(--separator);
    transition: background-color var(--motion);
  }
  i.on {
    background: var(--tone);
  }
</style>
