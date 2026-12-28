<script lang="ts">
  // The app's own icon, in the variant of the current appearance. Decorative: the name stands next
  // to it. Both pictures are in the document, so a theme change needs no script.
  import dark from "../../../src-tauri/icons/app-dark.png";
  import light from "../../../src-tauri/icons/app-light.png";

  let { size = 72 }: { size?: number } = $props();
</script>

<span class="app-icon" style:width="{size}px" style:height="{size}px" aria-hidden="true">
  <img class="light" src={light} alt={""} draggable="false" />
  <img class="dark" src={dark} alt={""} draggable="false" />
</span>

<style>
  .app-icon {
    display: block;
    flex: none;
    overflow: hidden;
  }
  /* The picture keeps a shadow margin of a tenth around the tile. */
  img {
    display: block;
    width: 122%;
    height: 122%;
    margin: -11%;
  }
  .dark {
    display: none;
  }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme])) .light {
      display: none;
    }
    :global(:root:not([data-theme])) .dark {
      display: block;
    }
  }
  :global(:root[data-theme="dark"]) .light {
    display: none;
  }
  :global(:root[data-theme="dark"]) .dark {
    display: block;
  }
</style>
