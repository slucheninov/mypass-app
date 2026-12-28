<script lang="ts">
  import { t } from "../i18n/index.svelte";
  import type { Toast } from "../stores/toasts.svelte";
  import Button from "./Button.svelte";
  import Icon from "./Icon.svelte";

  let {
    toast,
    ondismiss,
    onpause,
    onresume,
  }: { toast: Toast; ondismiss: (id: number) => void; onpause?: (id: number) => void; onresume?: (id: number) => void } =
    $props();
</script>

<div
  class="toast {toast.kind}"
  role={toast.kind === "error" ? "alert" : "status"}
  onpointerenter={() => onpause?.(toast.id)}
  onpointerleave={() => onresume?.(toast.id)}
  onfocusin={() => onpause?.(toast.id)}
  onfocusout={() => onresume?.(toast.id)}
>
  {#if toast.kind !== "info"}<span class="glyph"><Icon name={toast.kind === "error" ? "warning" : "check"} /></span>{/if}
  <div class="body">
    <span class="text">{toast.text}</span>
    {#if toast.detail}
      <details>
        <summary>{t("Details")}</summary>
        <p class="detail">{toast.detail}</p>
      </details>
    {/if}
  </div>
  <Button variant="plain" onclick={() => ondismiss(toast.id)}>{t("Close")}</Button>
</div>

<style>
  .toast {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    max-width: 380px;
    padding: 7px 7px 7px 13px;
    border-radius: var(--radius-card);
    background: var(--popover);
    color: var(--text);
    box-shadow: var(--shadow);
    animation: appear var(--motion);
  }
  @keyframes appear {
    from {
      opacity: 0;
    }
  }
  .glyph {
    display: inline-flex;
    padding-top: 6px;
    color: var(--accent);
  }
  .error .glyph {
    color: var(--danger);
  }
  .body {
    flex: 1;
    min-width: 0;
    padding-top: 5px;
  }
  .detail {
    margin: 4px 0 0;
    color: var(--text-2);
    overflow-wrap: anywhere;
    user-select: text;
  }
  summary {
    color: var(--text-2);
  }
</style>
