<script lang="ts">
  import Banner from "../../lib/ui/Banner.svelte";
  let { message }: { message: string | null } = $props();
</script>

{#if message}<Banner role="alert">{message}</Banner>{/if}
