<script lang="ts">
  import { avatarColor, avatarLetter } from "./avatar";
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons";

  // The tile of an entry: its first letter, or the icon of its type (cards, notes, files) in the
  // same muted colour. Decorative: the title next to it carries the name.
  let { text, size = 32, icon }: { text: string; size?: number; icon?: IconName } = $props();
</script>

<span
  class="avatar"
  aria-hidden="true"
  style="width: {size}px; height: {size}px; border-radius: {Math.round(size * 0.24)}px; font-size: {Math.round(size * 0.45)}px; background: {avatarColor(text)}"
>{#if icon}<Icon name={icon} size={Math.round(size * 0.52)} />{:else}{avatarLetter(text)}{/if}</span>

<style>
  .avatar {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    color: #ffffff;
    font-weight: 600;
    line-height: 1;
  }
</style>
