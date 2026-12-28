<script lang="ts">
  // The drawn card at the top of a payment card. It carries the entry's heading; everything else on
  // it repeats the rows below, so assistive technology skips it (the expired state is spoken).
  import type { CardDto } from "../lib/bindings";
  import { cardExpired, cardExpiryText } from "../lib/card-text";
  import { t } from "../lib/i18n/index.svelte";

  let { card, title, titleId }: { card: CardDto; title: string; titleId: string } = $props();

  const expired = $derived(cardExpired(card.expires));
</script>

<div class="visual" class:expired data-testid="card-visual">
  <div class="top">
    <h2 id={titleId}>{title}</h2>
    {#if expired}<span class="state">{t("Expired")}</span>{/if}
  </div>
  <div class="number" aria-hidden="true">
    {#if card.numberLast4 !== ""}<span class="dots">•••• •••• ••••</span> {card.numberLast4}{/if}
  </div>
  <div class="bottom" aria-hidden="true">
    <span class="holder">{card.holder}</span>
    <span>{cardExpiryText(card.expires)}</span>
    {#if card.brand}<span class="brand" data-part="brand">{card.brand}</span>{/if}
  </div>
</div>

<style>
  .visual {
    display: flex;
    flex-direction: column;
    box-sizing: border-box;
    width: 312px;
    max-width: 100%;
    height: 196px;
    margin-bottom: 10px;
    padding: 20px;
    border-radius: 16px;
    background: linear-gradient(135deg, #23372f, #1a7a55);
    box-shadow: 0 6px 18px rgb(0 0 0 / 0.18);
    color: #ffffff;
  }
  .expired {
    background: linear-gradient(135deg, #3a3d42, #62666d);
  }
  .top,
  .bottom {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  h2 {
    display: -webkit-box;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    font-size: var(--font-size-lg);
    font-weight: 600;
    line-height: 1.3;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .state {
    flex: none;
    padding: 1px 8px;
    border-radius: 999px;
    background: rgb(0 0 0 / 0.35);
    font-size: var(--font-size-xs);
    font-weight: 600;
  }
  .number {
    margin: auto 0 14px;
    font-family: var(--mono);
    font-size: 18px;
    letter-spacing: 2px;
    white-space: nowrap;
  }
  .bottom {
    font-size: var(--font-size-sm);
  }
  .holder {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .brand {
    flex: none;
    font-weight: 700;
  }
</style>
