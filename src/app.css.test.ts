import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrast } from "./test/contrast";

const css = readFileSync(resolve(process.cwd(), "src/app.css"), "utf8");

/** The body of the first rule whose selector text equals `selector`, or the empty string. */
function block(selector: string, from = 0): string {
  const start = css.indexOf(selector, from);
  if (start === -1) return "";
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

describe("design tokens", () => {
  it("tokens_match_the_design", () => {
    const root = block(":root {");
    const dark = block(':root[data-theme="dark"]');
    const pairs = {
      "--accent": ["#197652", "#45c48c"],
      "--accent-text": ["#ffffff", "#06170f"],
      "--bg": ["#ffffff", "#1c1c1e"],
      "--canvas": ["#f6f6f7", "#161618"],
      "--sidebar-bg": ["#ececef", "#252528"],
      "--card": ["#ffffff", "#232326"],
      "--separator": ["#e4e4e7", "#343438"],
      "--text": ["#1d1d1f", "#f2f2f4"],
      "--text-2": ["#5e5e63", "#a9a9b0"],
      "--warning": ["#9a5b00", "#ffc53d"],
      "--warning-bg": ["#fff4dc", "#3a2f16"],
      "--danger": ["#c42f29", "#ff7b73"],
    };
    for (const [name, [light, night]] of Object.entries(pairs)) {
      expect(root).toContain(`${name}: ${light};`);
      expect(dark).toContain(`${name}: ${night};`);
    }
    for (const radius of ["--radius: 7px", "--radius-row: 9px", "--radius-card: 12px", "--radius-sheet: 14px"]) {
      expect(root).toContain(radius);
    }
    expect(root).toContain("--sep: 1px solid var(--separator)");
  });

  it("dark_follows_system_only_when_theme_unset", () => {
    const media = css.indexOf("@media (prefers-color-scheme: dark)");
    expect(media).toBeGreaterThan(-1);
    const guarded = block(":root:not([data-theme])", media);
    expect(guarded).toContain("--bg: #1c1c1e");
    expect(css).toContain(':root[data-theme="dark"]');
    // The forced-dark block sits outside the media query.
    expect(css.indexOf(':root[data-theme="dark"]')).toBeGreaterThan(css.indexOf("}\n}", media));
  });

  it("font_stack_starts_with_system_ui_fonts", () => {
    const m = /--font:\s*([^;]+);/.exec(css);
    expect(m?.[1]).toBe('-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif');
  });

  it("has_one_visible_focus_rule_on_focus_visible", () => {
    expect(css).toContain(":focus-visible");
  });
});

// ---- contrast -------------------------------------------------------------------------------

function token(body: string, name: string): string {
  const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(body);
  if (!m?.[1]) throw new Error(`token ${name} missing`);
  return m[1];
}

function composite(body: string, overlay: string, background: string): string {
  const rgba = new RegExp(`${overlay}:\\s*rgba\\(([^)]+)\\)`).exec(body)?.[1];
  if (!rgba) throw new Error(`token ${overlay} missing`);
  const [red, green, blue, alpha] = rgba.split(",").map(Number);
  if (alpha === undefined) throw new Error(`token ${overlay} has no alpha`);
  return "#" + [red, green, blue].map((channel, index) => {
    if (channel === undefined) throw new Error(`token ${overlay} is missing a channel`);
    const offset = 1 + index * 2;
    const below = parseInt(background.slice(offset, offset + 2), 16);
    return Math.round(channel * alpha + below * (1 - alpha)).toString(16).padStart(2, "0");
  }).join("");
}

describe("contrast", () => {
  const light = block(":root {");
  const dark = block(':root[data-theme="dark"]');
  const media = block(":root:not([data-theme])", css.indexOf("@media (prefers-color-scheme: dark)"));

  it("contrast_helper_matches_known_values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 0);
    expect(contrast("#777777", "#777777")).toBeCloseTo(1, 5);
  });

  it("accent_text_on_accent_reaches_aa_in_light_and_both_dark_blocks", () => {
    for (const body of [light, dark, media]) {
      expect(contrast(token(body, "--accent-text"), token(body, "--accent"))).toBeGreaterThanOrEqual(4.5);
    }
  });

  // Each surface with the row states drawn on it: the plain surface, a hovered row and the selection it uses.
  const SURFACES = {
    "--bg": ["--hover", "--selected-tint"],
    "--card": ["--hover"],
    "--canvas": ["--hover"],
    "--popover": ["--hover"],
    "--sidebar-bg": ["--hover", "--selected"],
  } as const;
  function* backgrounds(body: string, only?: (keyof typeof SURFACES)[]): Generator<[string, string]> {
    for (const [surface, overlays] of Object.entries(SURFACES)) {
      if (only && !(only as string[]).includes(surface)) continue;
      const plain = token(body, surface);
      yield [surface, plain];
      for (const overlay of overlays) yield [`${surface} ${overlay}`, composite(body, overlay, plain)];
    }
  }
  const THEMES = [["light", light], ["forced dark", dark], ["system dark", media]] as const;

  it("filled danger buttons meet AA at rest, on hover and when pressed", () => {
    for (const [theme, body] of THEMES) {
      const foreground = token(body, "--danger-text");
      const fill = token(body, "--danger");
      for (const surface of [fill, composite(body, "--hover", fill), composite(body, "--selected", fill)]) {
        expect(contrast(foreground, surface), theme).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("text_reaches_aa_on_every_surface_hovered_and_selected_rows_included", () => {
    for (const [theme, body] of THEMES) {
      for (const [where, background] of backgrounds(body)) {
        for (const name of ["--text", "--text-2"]) {
          expect(contrast(token(body, name), background), `${theme} ${name} on ${where}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("coloured_text_reaches_aa_where_it_is_used", () => {
    for (const [theme, body] of THEMES) {
      for (const name of ["--accent", "--danger", "--digit", "--symbol", "--warning"]) {
        for (const [where, background] of backgrounds(body, ["--bg", "--card", "--canvas", "--popover"])) {
          expect(contrast(token(body, name), background), `${theme} ${name} on ${where}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const name of ["--warning", "--text", "--text-2"]) {
        expect(contrast(token(body, name), token(body, "--warning-bg")), `${theme} ${name} on the banner`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("icons_and_control_boundaries_reach_three_to_one_on_every_surface", () => {
    for (const [theme, body] of THEMES) {
      for (const [where, background] of backgrounds(body)) {
        for (const name of ["--accent", "--favorite", "--warning"]) {
          expect(contrast(token(body, name), background), `${theme} ${name} on ${where}`).toBeGreaterThanOrEqual(3);
        }
      }
      for (const surface of Object.keys(SURFACES)) {
        expect(contrast(token(body, "--control-border"), token(body, surface)), `${theme} control on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("the_search_field_is_bounded_by_the_control_border", () => {
    // The fill alone is 1.12:1 in light and 1.18:1 in dark against the list.
    const header = readFileSync(resolve(process.cwd(), "src/screens/ListHeader.svelte"), "utf8");
    const rule = /\n  \.search \{([^}]*)\}/.exec(header)?.[1] ?? "";
    expect(rule).toContain("border: 1px solid var(--control-border)");
    for (const [theme, body] of THEMES) {
      expect(contrast(token(body, "--control-border"), token(body, "--control-bg")), theme).toBeGreaterThanOrEqual(3);
    }
  });

  it("close_hover_reaches_aa", () => {
    expect(contrast(token(light, "--danger-hover-text"), token(light, "--danger-hover"))).toBeGreaterThanOrEqual(4.5);
  });

  it("the_two_dark_blocks_declare_identical_tokens", () => {
    const norm = (b: string) => b.split(";").map((x) => x.trim()).filter(Boolean).sort();
    expect(norm(media)).toEqual(norm(dark));
  });
});

describe("spacing tokens", () => {
  it("spacing_and_type_tokens_are_declared_once_on_the_root", () => {
    const root = block(":root {");
    for (const name of ["--space-1", "--space-6", "--font-size-sm", "--font-size-md", "--row-height", "--field-height"]) {
      expect(root).toContain(`${name}:`);
    }
    expect(root).toContain("--row-height: 28px");
    expect(css).toMatch(/\nbody \{[^}]*font-size: var\(--font-size-md\)/);
  });

  it("windows_gets_its_own_body_size_through_the_root_os_attribute", () => {
    expect(block(':root[data-os="windows"]')).toContain("--font-size-md: 14px");
  });
});
