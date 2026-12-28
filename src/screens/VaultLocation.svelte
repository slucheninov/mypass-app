<script lang="ts">
  import { platform } from "../lib/platform.svelte";
  import { shortVaultLocation } from "../lib/vault-location";

  /** The short location of the vault at `path`; the full path is the tooltip and the screen reader
   *  text, followed by `details` (size and date) when there are any. */
  let { path, details = [] }: { path: string; details?: string[] } = $props();
</script>

<span class="location" title={[path, ...details].join("\n")}><span aria-hidden="true">{shortVaultLocation(path, platform.homeDir)}</span><span class="sr-only">{path}</span>{#if details.length > 0}<span class="sr-only">{details.join(", ")}</span>{/if}</span>

<style>
  .location {
    position: relative;
  }
</style>
