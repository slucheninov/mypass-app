<script lang="ts">
  // Several lines of text as the body of a `Card`: no box of its own, as tall as its content from
  // `rows` up, and the focus ring of a card row.
  let {
    label,
    value,
    rows = 3,
    hidden = false,
    placeholder,
    area = $bindable(),
    oninput,
    onkeydown,
    onbeforeinput,
  }: {
    /** Accessible name, already translated; the caption of the card is the visible one. */
    label: string;
    value: string;
    rows?: number;
    hidden?: boolean;
    placeholder?: string;
    area?: HTMLTextAreaElement | undefined;
    oninput: (value: string) => void;
    onkeydown?: (event: KeyboardEvent) => void;
    onbeforeinput?: (event: InputEvent) => void;
  } = $props();
</script>

<!-- The grid makes the area as tall as an invisible copy of its text (`field-sizing` is not in the
     Safari 16.4 baseline). -->
<div class="text-area" data-value={`${value}\n`} style="--rows: {rows}" {hidden}>
  <textarea
    bind:this={area}
    aria-label={label}
    {value}
    {rows}
    {placeholder}
    {hidden}
    spellcheck="true"
    oninput={(e) => oninput(e.currentTarget.value)}
    {onkeydown}
    {onbeforeinput}
  ></textarea>
</div>

<style>
  .text-area {
    position: relative;
    display: grid;
    border-radius: inherit;
  }
  .text-area[hidden] {
    display: none;
  }
  .text-area::after {
    visibility: hidden;
    content: attr(data-value);
  }
  .text-area::after,
  textarea {
    grid-area: 1 / 1;
    box-sizing: border-box;
    min-width: 0;
    min-height: calc(var(--rows) * 20px + 22px);
    margin: 0;
    padding: 11px 14px;
    font: inherit;
    font-size: var(--font-size-value);
    line-height: 20px;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  textarea {
    overflow: hidden;
    border: 0;
    border-radius: inherit;
    outline: none;
    background: transparent;
    color: var(--text);
    resize: none;
  }
  textarea::placeholder {
    color: var(--text-2);
    opacity: 1;
  }
  textarea:focus {
    box-shadow: inset 0 0 0 2px var(--accent);
  }
</style>
