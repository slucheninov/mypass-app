<script lang="ts">
  // A revealed secret in monospace, with digits and symbols coloured so that look-alikes (O and 0,
  // l and 1) can be told apart. The text content is exactly the value.
  let { value }: { value: string } = $props();

  type Kind = "letter" | "digit" | "symbol";
  const kindOf = (ch: string): Kind => (/\p{N}/u.test(ch) ? "digit" : /[\p{L}\p{M}\s]/u.test(ch) ? "letter" : "symbol");

  const runs = $derived.by(() => {
    const out: { kind: Kind; text: string }[] = [];
    for (const ch of value) {
      const kind = kindOf(ch);
      const last = out[out.length - 1];
      if (last?.kind === kind) last.text += ch;
      else out.push({ kind, text: ch });
    }
    return out;
  });
</script>

<span class="secret">{#each runs as run, i (i)}<span class={run.kind}>{run.text}</span>{/each}</span>

<style>
  .secret {
    font-family: var(--mono);
    letter-spacing: 0.3px;
    white-space: pre-wrap;
  }
  .digit {
    color: var(--digit);
  }
  .symbol {
    color: var(--symbol);
  }
</style>
