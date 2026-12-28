import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "../../test/axe";
import { createFakeBackend } from "../../test/fakeBackend";
import KitHarness from "../../test/KitHarness.svelte";
import MenuHarness from "../../test/MenuHarness.svelte";
import ModalHarness from "../../test/ModalHarness.svelte";
import { textSnippet } from "../../test/snippets";
import { renderWithBackend } from "../../test/render";
import { mockWindows } from "@tauri-apps/api/mocks";
import { contrast } from "../../test/contrast";
import { clampToViewport } from "./menu";
import { AVATAR_PALETTE, avatarColor, avatarLetter } from "./avatar";
import Avatar from "./Avatar.svelte";
import Banner from "./Banner.svelte";
import Button from "./Button.svelte";
import Card from "./Card.svelte";
import ContextMenu from "./ContextMenu.svelte";
import EmptyState from "./EmptyState.svelte";
import FieldRow from "./FieldRow.svelte";
import Icon from "./Icon.svelte";
import { ICON_NAMES, ICON_PATHS } from "./icons";
import Modal from "./Modal.svelte";
import PaneHeader from "./PaneHeader.svelte";
import Segmented from "./Segmented.svelte";
import Select from "./Select.svelte";
import SplitPane from "./SplitPane.svelte";
import Stepper from "./Stepper.svelte";
import Toggle from "./Toggle.svelte";
import WindowControls from "./WindowControls.svelte";

describe("Modal", () => {
  it("modal_closes_on_escape_and_restores_focus", async () => {
    const user = userEvent.setup();
    const onclose = vi.fn();
    render(ModalHarness, { props: { onclose } });
    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Dialog title" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    await user.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
  });

  it("modal_header_shows_an_icon_and_a_subtitle_when_given", () => {
    render(Modal, {
      props: {
        open: true, title: "Sheet", subtitle: "file.kdbx", onclose: () => {},
        icon: textSnippet("ICON"), children: textSnippet("body"),
      },
    });
    const dialog = screen.getByRole("dialog", { name: "Sheet" });
    expect(dialog.classList.contains("roomy")).toBe(true);
    expect(dialog.querySelector(".header-icon")?.textContent).toBe("ICON");
    expect(dialog.querySelector(".subtitle")?.textContent).toBe("file.kdbx");
  });

  it("modal_without_icon_keeps_the_plain_header", () => {
    render(Modal, { props: { open: true, title: "Plain", onclose: () => {}, children: textSnippet("body") } });
    const dialog = screen.getByRole("dialog", { name: "Plain" });
    expect(dialog.classList.contains("roomy")).toBe(false);
    expect(dialog.querySelector(".header-icon")).toBeNull();
    expect(dialog.querySelector(".subtitle")).toBeNull();
  });

  it("modal_traps_tab_inside_dialog", async () => {
    const user = userEvent.setup();
    render(ModalHarness);
    await user.click(screen.getByRole("button", { name: "opener" }));
    const dialog = await screen.findByRole("dialog");
    const first = screen.getByRole("button", { name: "first" });
    const last = screen.getByRole("button", { name: "last" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    first.focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(last);
    await user.tab();
    expect(document.activeElement).toBe(first);
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });
});

describe("Toggle", () => {
  it("toggle_has_switch_role_and_toggles_with_space", async () => {
    const user = userEvent.setup();
    const onchange = vi.fn();
    render(Toggle, { props: { checked: false, label: "Launch at login", onchange } });
    const sw = screen.getByRole("switch", { name: "Launch at login" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    sw.focus();
    await user.keyboard(" ");
    expect(onchange).toHaveBeenCalledWith(true);
  });
  it("disabled_toggle_does_not_fire", async () => {
    const user = userEvent.setup();
    const onchange = vi.fn();
    render(Toggle, { props: { checked: true, label: "X", disabled: true, onchange } });
    await user.click(screen.getByRole("switch", { name: "X" }));
    expect(onchange).not.toHaveBeenCalled();
  });
});

describe("Button and IconButton", () => {
  it("button_fires_onclick_and_respects_disabled", async () => {
    const user = userEvent.setup();
    const onclick = vi.fn();
    const { unmount } = render(Button, { props: { onclick, children: textSnippet("Go") } });
    await user.click(screen.getByRole("button", { name: "Go" }));
    expect(onclick).toHaveBeenCalledTimes(1);
    unmount();
    const again = vi.fn();
    render(Button, { props: { onclick: again, disabled: true, children: textSnippet("Go") } });
    await user.click(screen.getByRole("button", { name: "Go" }));
    expect(again).not.toHaveBeenCalled();
  });
});

describe("Select", () => {
  it("select_calls_onchange_with_typed_value", async () => {
    const user = userEvent.setup();
    const onchange = vi.fn();
    render(Select<number>, {
      props: {
        value: 1,
        label: "Interval",
        options: [
          { value: 1, label: "One" },
          { value: 5, label: "Five" },
        ],
        onchange,
      },
    });
    await user.selectOptions(screen.getByRole("combobox", { name: "Interval" }), "Five");
    expect(onchange).toHaveBeenCalledWith(5);
  });
});

describe("Segmented", () => {
  it("segmented_arrow_keys_move_selection", async () => {
    const user = userEvent.setup();
    const onchange = vi.fn();
    render(Segmented<string>, {
      props: {
        value: "a",
        label: "Theme",
        options: [
          { value: "a", label: "Auto" },
          { value: "b", label: "Light" },
          { value: "c", label: "Dark" },
        ],
        onchange,
      },
    });
    expect(screen.getByRole("radiogroup", { name: "Theme" })).toBeTruthy();
    const auto = screen.getByRole("radio", { name: "Auto" });
    expect(auto.getAttribute("aria-checked")).toBe("true");
    auto.focus();
    await user.keyboard("{ArrowRight}");
    expect(onchange).toHaveBeenLastCalledWith("b");
    await user.keyboard("{ArrowLeft}");
    expect(onchange).toHaveBeenLastCalledWith("a"); // focus moved to Light, so Left is Auto
    auto.focus();
    await user.keyboard("{ArrowLeft}");
    expect(onchange).toHaveBeenLastCalledWith("c"); // wraps
  });
});

describe("Menu", () => {
  it("menu_arrow_keys_home_end_and_enter_select", async () => {
    const user = userEvent.setup();
    const onselect = vi.fn();
    render(MenuHarness, { props: { onselect } });
    await user.click(screen.getByRole("button", { name: "Actions" }));
    const menu = await screen.findByRole("menu");
    expect(menu).toBeTruthy();
    const items = screen.getAllByRole("menuitem");
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    await user.keyboard("{ArrowDown}"); // skips the disabled item
    expect(document.activeElement).toBe(items[2]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(items[3]);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard("{ArrowUp}"); // wraps to the last
    expect(document.activeElement).toBe(items[3]);
    await user.keyboard("{Enter}");
    expect(onselect).toHaveBeenCalledWith("rename");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("menu_typeahead_focuses_matching_item", async () => {
    const user = userEvent.setup();
    render(MenuHarness, { props: { onselect: vi.fn() } });
    await user.click(screen.getByRole("button", { name: "Actions" }));
    await screen.findByRole("menu");
    await user.keyboard("r");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Rename" }));
  });

  it("menu_escape_closes_and_returns_focus_to_trigger", async () => {
    const user = userEvent.setup();
    render(MenuHarness, { props: { onselect: vi.fn() } });
    const trigger = screen.getByRole("button", { name: "Actions" });
    await user.click(trigger);
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("menu_returns_focus_to_the_trigger_before_the_chosen_action_runs", async () => {
    // An action that opens a dialog must see the trigger focused, so the dialog captures it as its
    // opener and the menu cannot take focus back from the dialog afterwards.
    const user = userEvent.setup();
    const trigger = () => screen.getByRole("button", { name: "Actions" });
    let focusedDuringAction: Element | null = null;
    render(MenuHarness, { props: { onselect: () => (focusedDuringAction = document.activeElement) } });
    await user.click(trigger());
    await user.click(await screen.findByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(focusedDuringAction).toBe(trigger()));
  });

  it("disabled_menu_item_is_not_selected", async () => {
    const user = userEvent.setup();
    const onselect = vi.fn();
    render(MenuHarness, { props: { onselect } });
    await user.click(screen.getByRole("button", { name: "Actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Cut" }));
    expect(onselect).not.toHaveBeenCalled();
  });

  it("context_menu_selects_and_closes_on_escape", async () => {
    const user = userEvent.setup();
    const onselect = vi.fn();
    const onclose = vi.fn();
    render(ContextMenu, {
      props: { items: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }], onselect, onclose, x: 10, y: 20 },
    });
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onselect).toHaveBeenCalledWith("b");
    await user.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalled();
  });
});

describe("Avatar", () => {
  it("avatar_letter_and_hash_colour_stable", () => {
    expect(avatarLetter("GitHub")).toBe("G");
    expect(avatarLetter("")).toBe("#");
    expect(avatarLetter("42 Club")).toBe("#");
    expect(avatarLetter("\u{43f}\u{430}\u{440}\u{43e}\u{43b}\u{44c}")).toBe("\u{41f}");
    expect(avatarColor("GitHub")).toBe(avatarColor("github"));
    const colours = new Set(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"].map(avatarColor));
    expect(colours.size).toBeGreaterThan(3);
    const a = render(Avatar, { props: { text: "GitHub" } });
    const first = a.container.querySelector("span")?.getAttribute("style");
    expect(a.container.textContent).toBe("G");
    a.unmount();
    const b = render(Avatar, { props: { text: "github" } });
    expect(b.container.querySelector("span")?.getAttribute("style")).toBe(first);
  });
});

describe("Avatar with an icon", () => {
  it("draws_the_type_icon_in_the_colour_of_the_title", () => {
    const { container } = render(Avatar, { props: { text: "Visa", icon: "card" } });
    const tile = container.querySelector("span")!;
    expect(tile.querySelector("svg")).not.toBeNull();
    expect(tile.textContent).toBe("");
    expect(tile.getAttribute("aria-hidden")).toBe("true");
    const probe = document.createElement("span");
    probe.style.background = avatarColor("Visa");
    expect(tile.style.background).toBe(probe.style.background);
  });
});

describe("Stepper", () => {
  const props = (over: Record<string, unknown> = {}) => ({
    value: 30, min: 10, max: 120, step: 5, label: "Clear after", unit: "s", onchange: vi.fn(), ...over,
  });

  it("stepper_has_spinbutton_role_and_accessible_name", () => {
    render(Stepper, { props: props() });
    const sb = screen.getByRole("spinbutton", { name: "Clear after" });
    expect(sb.getAttribute("aria-valuemin")).toBe("10");
    expect(sb.getAttribute("aria-valuemax")).toBe("120");
    expect(sb.getAttribute("aria-valuenow")).toBe("30");
  });

  it("stepper_clamps_and_snaps_to_step", async () => {
    const user = userEvent.setup();
    for (const [typed, expected] of [["33", 35], ["7", 10], ["500", 120]] as const) {
      const p = props();
      const { unmount } = render(Stepper, { props: p });
      const sb = screen.getByRole("spinbutton", { name: "Clear after" });
      await user.clear(sb);
      await user.type(sb, `${typed}{Enter}`);
      expect(p.onchange).toHaveBeenLastCalledWith(expected);
      expect((sb as HTMLInputElement).value).toBe(String(expected));
      unmount();
    }
  });

  it("stepper_keys_and_buttons", async () => {
    const user = userEvent.setup();
    const top = props({ value: 120 });
    const a = render(Stepper, { props: top });
    screen.getByRole("spinbutton").focus();
    await user.keyboard("{ArrowUp}");
    expect(top.onchange).not.toHaveBeenCalled();
    await user.keyboard("{ArrowDown}");
    expect(top.onchange).toHaveBeenLastCalledWith(115);
    a.unmount();
    const mid = props({ value: 50 });
    render(Stepper, { props: mid });
    screen.getByRole("spinbutton").focus();
    await user.keyboard("{PageUp}");
    expect(mid.onchange).toHaveBeenLastCalledWith(75);
    await user.keyboard("{PageDown}");
    expect(mid.onchange).toHaveBeenLastCalledWith(25);
    await user.click(screen.getByRole("button", { name: "Increase" }));
    expect(mid.onchange).toHaveBeenLastCalledWith(55);
    await user.click(screen.getByRole("button", { name: "Decrease" }));
    expect(mid.onchange).toHaveBeenLastCalledWith(45);
  });
});

describe("FieldRow", () => {
  it("field_row_renders_label_and_actions", () => {
    render(FieldRow, { props: { label: "Username", children: textSnippet("alice"), actions: textSnippet("ACT") } });
    expect(screen.getByText("Username")).toBeTruthy();
    expect(screen.getByText("alice")).toBeTruthy();
    expect(screen.getByText("ACT")).toBeTruthy();
  });

  it("a_control_id_makes_the_label_belong_to_the_control", async () => {
    render(KitHarness);
    const input = screen.getByLabelText("Inline");
    expect(input.id).toBe("kit-inline");
    await userEvent.setup().click(screen.getByText("Inline"));
    expect(document.activeElement).toBe(input);
  });

  it("quiet_actions_stay_in_the_tab_order_and_status_is_never_quiet", () => {
    const { container } = render(FieldRow, {
      props: { label: "Password", children: textSnippet("v"), actions: textSnippet("ACT"), status: textSnippet("STATUS"), quietActions: true },
    });
    expect(container.querySelector(".field-row.quiet .actions")?.textContent).toBe("ACT");
    expect(container.querySelector(".actions [tabindex='-1'], .actions [aria-hidden], .actions[inert]")).toBeNull();
    expect(container.querySelector(".status")?.textContent).toBe("STATUS");
  });
});

describe("Card", () => {
  it("a_heading_names_the_group_and_the_note_follows_the_card", () => {
    render(Card, { props: { heading: "Sign-in", actions: textSnippet("ADD"), note: "Why", children: textSnippet("rows") } });
    const group = screen.getByRole("group", { name: "Sign-in" });
    expect(screen.getByRole("heading", { level: 3, name: "Sign-in" })).toBeTruthy();
    expect(group.textContent).toMatch(/ADD.*rows.*Why/);
  });

  it("a_label_names_a_card_without_a_heading_and_an_unnamed_card_is_no_group", () => {
    const named = render(Card, { props: { label: "Custom fields", children: textSnippet("rows") } });
    expect(screen.getByRole("group", { name: "Custom fields" })).toBeTruthy();
    expect(screen.queryByRole("heading")).toBeNull();
    named.unmount();
    render(Card, { props: { children: textSnippet("rows") } });
    expect(screen.queryByRole("group")).toBeNull();
  });
});

describe("PaneHeader", () => {
  it("empty_space_drags_the_window", () => {
    const { container } = render(PaneHeader, { props: { children: textSnippet("title") } });
    expect(container.querySelector(".pane-header")?.hasAttribute("data-tauri-drag-region")).toBe(true);
  });
});

describe("EmptyState", () => {
  it("shows_one_sentence_and_at_most_one_action", async () => {
    const onaction = vi.fn();
    const a = render(EmptyState, { props: { icon: "login", text: "No logins", action: "New Login", onaction } });
    await userEvent.setup().click(screen.getByRole("button", { name: "New Login" }));
    expect(onaction).toHaveBeenCalledTimes(1);
    a.unmount();
    render(EmptyState, { props: { icon: "login", text: "No logins" } });
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("Banner", () => {
  it("only_a_warning_carries_the_glyph_and_a_role_is_opt_in", () => {
    const warning = render(Banner, { props: { children: textSnippet("Careful") } });
    expect(screen.getByTestId("banner").querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    warning.unmount();
    render(Banner, { props: { tone: "info", role: "status", children: textSnippet("Note") } });
    expect(screen.getByRole("status").querySelector("svg")).toBeNull();
  });
});

describe("WindowControls", () => {
  it("window_controls_macos_has_only_inset_spacer", () => {
    render(WindowControls, { props: { os: "macos" } });
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    const inset = screen.getByTestId("titlebar-inset");
    expect(inset.style.width).toBe("80px");
  });

  it("window_controls_windows_close_button_labelled", async () => {
    const user = userEvent.setup();
    mockWindows("main");
    const calls: string[] = [];
    let maximized = false;
    const fake = createFakeBackend({
      plugins: {
        "plugin:window|close": () => void calls.push("close"),
        "plugin:window|minimize": () => void calls.push("minimize"),
        "plugin:window|maximize": () => { maximized = true; calls.push("maximize"); },
        "plugin:window|unmaximize": () => { maximized = false; calls.push("unmaximize"); },
        "plugin:window|is_maximized": () => maximized,
      },
    });
    const { container } = renderWithBackend(WindowControls, { os: "windows" }, fake);
    expect(container.querySelector("[data-tauri-drag-region]")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Minimize" }));
    await user.click(screen.getByRole("button", { name: "Maximize" }));
    await user.click(await screen.findByRole("button", { name: "Restore" }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(calls).toEqual(["minimize", "maximize", "unmaximize", "close"]);
  });
});

describe("SplitPane", () => {
  it("split_pane_clamps_to_min_widths_on_drag", async () => {
    const proto = HTMLElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 1000 });
    try {
      const onresize = vi.fn();
      render(SplitPane, {
        props: {
          widths: [200, 300], min: [160, 240, 320], onresize,
          first: textSnippet("one"), second: textSnippet("two"), third: textSnippet("three"),
        },
      });
      const [h1, h2] = screen.getAllByRole("separator");
      if (!h1 || !h2) throw new Error("separators missing");
      // Drag the first handle far left: clamped to min[0].
      await fireEvent.pointerDown(h1, { clientX: 200, pointerId: 1 });
      await fireEvent.pointerMove(window, { clientX: -500, pointerId: 1 });
      expect(onresize).toHaveBeenLastCalledWith([160, 300]);
      await fireEvent.pointerUp(window, { pointerId: 1 });
      // Drag far right: leave 320 px for detail and 2 px for the handles.
      await fireEvent.pointerDown(h1, { clientX: 200, pointerId: 1 });
      await fireEvent.pointerMove(window, { clientX: 5000, pointerId: 1 });
      expect(onresize).toHaveBeenLastCalledWith([378, 300]);
      await fireEvent.pointerUp(window, { pointerId: 1 });
      // Second handle: list width clamps to min[1] and to the room left.
      await fireEvent.pointerDown(h2, { clientX: 500, pointerId: 1 });
      await fireEvent.pointerMove(window, { clientX: -900, pointerId: 1 });
      expect(onresize).toHaveBeenLastCalledWith([200, 240]);
      await fireEvent.pointerUp(window, { pointerId: 1 });
      // Keyboard: ArrowLeft on the first handle shrinks by 16 px, never below the minimum.
      h1.focus();
      await fireEvent.keyDown(h1, { key: "ArrowLeft" });
      expect(onresize).toHaveBeenLastCalledWith([184, 300]);
    } finally {
      if (desc) Object.defineProperty(proto, "clientWidth", desc);
      else delete (proto as unknown as Record<string, unknown>).clientWidth;
    }
  });
});

describe("SplitPane collapse", () => {
  it("split_pane_collapsed_hides_the_first_pane_and_gives_its_room_to_the_list", async () => {
    const proto = HTMLElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 1000 });
    try {
      const onresize = vi.fn();
      const oncollapse = vi.fn();
      render(SplitPane, {
        props: {
          widths: [200, 300], min: [160, 240, 320], onresize, collapsed: true, oncollapse,
          first: textSnippet("one"), second: textSnippet("two"), third: textSnippet("three"),
        },
      });
      // Only the list separator is left, and the hidden pane is out of reach.
      const handles = screen.getAllByRole("separator");
      expect(handles).toHaveLength(1);
      const first = screen.getByTestId("split-first");
      expect(first.inert).toBe(true);
      expect(first.style.width).toBe("0px");
      // The list may now grow into the sidebar's room, leaving 1 px for the list handle.
      const list = handles[0];
      if (!list) throw new Error("separator missing");
      await fireEvent.pointerDown(list, { clientX: 500, pointerId: 1 });
      await fireEvent.pointerMove(window, { clientX: 5000, pointerId: 1 });
      expect(onresize).toHaveBeenLastCalledWith([200, 679]);
      await fireEvent.pointerUp(window, { pointerId: 1 });
      expect(oncollapse).not.toHaveBeenCalled();
    } finally {
      if (desc) Object.defineProperty(proto, "clientWidth", desc);
      else delete (proto as unknown as Record<string, unknown>).clientWidth;
    }
  });
});

describe("Icon", () => {
  it("icon_names_all_render_svg", () => {
    expect(ICON_NAMES.length).toBe(Object.keys(ICON_PATHS).length);
    expect(ICON_PATHS.warning).not.toBe(ICON_PATHS.security);
    for (const name of ICON_NAMES) {
      const { container, unmount } = render(Icon, { props: { name } });
      const svg = container.querySelector("svg");
      expect(svg, name).not.toBeNull();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.querySelector("path"), name).not.toBeNull();
      unmount();
    }
  });
});

describe("accessibility", () => {
  it("components_pass_axe", async () => {
    mockWindows("main");
    const { container } = renderWithBackend(KitHarness);
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});

describe("interactions", () => {
  it("avatar_palette_keeps_white_text_readable", () => {
    expect(AVATAR_PALETTE).toHaveLength(10);
    for (const colour of AVATAR_PALETTE) expect(contrast("#ffffff", colour), colour).toBeGreaterThanOrEqual(4.5);
  });

  it("menu_closes_on_outside_pointer_press", async () => {
    const user = userEvent.setup();
    render(MenuHarness, { props: { onselect: vi.fn() } });
    await user.click(screen.getByRole("button", { name: "Actions" }));
    await screen.findByRole("menu");
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("context_menu_closes_on_outside_press_and_window_blur", async () => {
    const user = userEvent.setup();
    const onclose = vi.fn();
    render(ContextMenu, { props: { items: [{ id: "a", label: "Alpha" }], onselect: vi.fn(), onclose, x: 0, y: 0 } });
    await user.click(document.body);
    expect(onclose).toHaveBeenCalledTimes(1);
    await fireEvent.blur(window);
    expect(onclose).toHaveBeenCalledTimes(2);
  });

  it("modal_backdrop_click_closes_but_a_drag_ending_there_does_not", async () => {
    const user = userEvent.setup();
    const onclose = vi.fn();
    render(ModalHarness, { props: { onclose } });
    await user.click(screen.getByRole("button", { name: "opener" }));
    const dialog = await screen.findByRole("dialog");
    const backdrop = dialog.parentElement as HTMLElement;
    await fireEvent.pointerDown(dialog);
    await fireEvent.click(backdrop);
    expect(onclose).not.toHaveBeenCalled();
    await user.click(backdrop);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("stepper_home_and_end_jump_to_the_limits", async () => {
    const user = userEvent.setup();
    const onchange = vi.fn();
    render(Stepper, { props: { value: 50, min: 10, max: 120, step: 5, label: "Seconds", onchange } });
    screen.getByRole("spinbutton").focus();
    await user.keyboard("{End}");
    expect(onchange).toHaveBeenLastCalledWith(120);
    await user.keyboard("{Home}");
    expect(onchange).toHaveBeenLastCalledWith(10);
  });

  it("split_pane_arrow_right_and_second_handle_keyboard", async () => {
    const proto = HTMLElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "clientWidth");
    Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 1000 });
    try {
      const onresize = vi.fn();
      render(SplitPane, {
        props: {
          widths: [200, 300], min: [160, 240, 320], onresize,
          first: textSnippet("one"), second: textSnippet("two"), third: textSnippet("three"),
        },
      });
      const [h1, h2] = screen.getAllByRole("separator");
      if (!h1 || !h2) throw new Error("separators missing");
      await fireEvent.keyDown(h1, { key: "ArrowRight" });
      expect(onresize).toHaveBeenLastCalledWith([216, 300]);
      await fireEvent.keyDown(h2, { key: "ArrowRight" });
      expect(onresize).toHaveBeenLastCalledWith([200, 316]);
      await fireEvent.keyDown(h2, { key: "ArrowLeft" });
      expect(onresize).toHaveBeenLastCalledWith([200, 284]);
    } finally {
      if (desc) Object.defineProperty(proto, "clientWidth", desc);
      else delete (proto as unknown as Record<string, unknown>).clientWidth;
    }
  });

  it("window_controls_label_follows_window_resize", async () => {
    mockWindows("main");
    let maximized = false;
    const fake = createFakeBackend({ plugins: { "plugin:window|is_maximized": () => maximized } });
    renderWithBackend(WindowControls, { os: "windows" }, fake);
    expect(await screen.findByRole("button", { name: "Maximize" })).toBeTruthy();
    maximized = true; // e.g. snapped by the OS
    await fireEvent(window, new Event("resize"));
    expect(await screen.findByRole("button", { name: "Restore" })).toBeTruthy();
  });

  it("button_keeps_variant_style_when_the_caller_passes_a_class", () => {
    render(Button, { props: { variant: "primary", class: "extra", children: textSnippet("Go") } });
    const cls = screen.getByRole("button", { name: "Go" }).className;
    expect(cls).toContain("primary");
    expect(cls).toContain("extra");
  });
});

describe("menu placement and focus", () => {
  const rectOf = (width: number, height: number, left = 0, top = 0) =>
    ({ width, height, left, top, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

  it("clamp_to_viewport_keeps_the_box_inside_with_a_margin", () => {
    expect(clampToViewport(10, 20, 100, 50, 1024, 768)).toEqual({ x: 10, y: 20 });
    expect(clampToViewport(1000, 750, 200, 100, 1024, 768)).toEqual({ x: 820, y: 664 });
    expect(clampToViewport(-30, -5, 100, 50, 1024, 768)).toEqual({ x: 4, y: 4 });
    // A box larger than the window starts at the margin.
    expect(clampToViewport(300, 300, 2000, 2000, 1024, 768)).toEqual({ x: 4, y: 4 });
  });

  it("context_menu_is_moved_inside_the_viewport", async () => {
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rectOf(200, 100));
    try {
      render(ContextMenu, {
        props: { items: [{ id: "a", label: "Alpha" }], onselect: vi.fn(), onclose: vi.fn(), x: window.innerWidth - 10, y: window.innerHeight - 10 },
      });
      const holder = screen.getByRole("menu").parentElement as HTMLElement;
      await waitFor(() => expect(holder.style.left).toBe(`${window.innerWidth - 204}px`));
      expect(holder.style.top).toBe(`${window.innerHeight - 104}px`);
    } finally {
      spy.mockRestore();
    }
  });

  it("context_menu_is_visible_only_once_placed_and_follows_a_resize", async () => {
    let rect = rectOf(200, 100);
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => rect);
    const width = window.innerWidth;
    try {
      render(ContextMenu, { props: { items: [{ id: "a", label: "Alpha" }], onselect: vi.fn(), onclose: vi.fn(), x: 500, y: 10 } });
      const holder = screen.getByRole("menu").parentElement as HTMLElement;
      expect(holder.style.visibility).toBe("visible");
      expect(holder.style.left).toBe("500px");
      Object.defineProperty(window, "innerWidth", { value: 400, configurable: true });
      await fireEvent(window, new Event("resize"));
      await waitFor(() => expect(holder.style.left).toBe("196px"));
    } finally {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      spy.mockRestore();
    }
  });

  it("context_menu_escape_restores_focus_to_the_opener", async () => {
    const user = userEvent.setup();
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const onclose = vi.fn();
    render(ContextMenu, { props: { items: [{ id: "a", label: "Alpha" }], onselect: vi.fn(), onclose, x: 0, y: 0 } });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Alpha" }));
    await user.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("context_menu_choice_restores_focus_before_the_handler_runs", async () => {
    const user = userEvent.setup();
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    let focusedWhenChosen: Element | null = null;
    const onselect = vi.fn(() => (focusedWhenChosen = document.activeElement));
    render(ContextMenu, { props: { items: [{ id: "a", label: "Alpha" }], onselect, onclose: vi.fn(), x: 0, y: 0 } });
    await user.keyboard("{Enter}");
    expect(onselect).toHaveBeenCalledWith("a");
    expect(focusedWhenChosen).toBe(opener);
    opener.remove();
  });

  it("an_explicit_opener_wins_over_the_focused_element", async () => {
    const user = userEvent.setup();
    const a = document.body.appendChild(document.createElement("button"));
    const b = document.body.appendChild(document.createElement("button"));
    a.focus();
    render(ContextMenu, { props: { items: [{ id: "x", label: "X" }], onselect: vi.fn(), onclose: vi.fn(), x: 0, y: 0, opener: b } });
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(b);
    a.remove();
    b.remove();
  });

  it("a_click_elsewhere_does_not_pull_focus_back", async () => {
    const user = userEvent.setup();
    const opener = document.body.appendChild(document.createElement("button"));
    const other = document.body.appendChild(document.createElement("input"));
    opener.focus();
    render(ContextMenu, { props: { items: [{ id: "a", label: "Alpha" }], onselect: vi.fn(), onclose: vi.fn(), x: 0, y: 0 } });
    await user.click(other);
    expect(document.activeElement).toBe(other);
    opener.remove();
    other.remove();
  });

  it("menu_separator_is_drawn_and_skipped_by_the_keyboard", async () => {
    const user = userEvent.setup();
    const onselect = vi.fn();
    render(ContextMenu, {
      props: {
        items: [{ id: "a", label: "Alpha" }, { id: "s", label: "", separator: true }, { id: "b", label: "Beta" }],
        onselect,
        onclose: vi.fn(),
        x: 0,
        y: 0,
      },
    });
    expect(screen.getByRole("separator")).toBeTruthy();
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onselect).toHaveBeenCalledWith("b");
  });

  it("dropdown_menu_shifts_left_when_it_would_leave_the_window", async () => {
    const user = userEvent.setup();
    render(MenuHarness, { props: { onselect: vi.fn() } });
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(rectOf(180, 100, window.innerWidth - 60, 40));
    try {
      await user.click(screen.getByRole("button", { name: "Actions" }));
      const popup = (await screen.findByRole("menu")).parentElement as HTMLElement;
      expect(popup.style.left).toBe("-124px");
    } finally {
      spy.mockRestore();
    }
  });
});
