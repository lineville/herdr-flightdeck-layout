// deck-new-chat: the "New chat" launcher (Cmd+I), the only way into a herdr-chat chat.
//
// Lists Pi, Claude Code and Codex. Clicking a row (or p / c / x, 1 / 2 / 3, Enter on the
// selected row) opens that agent's chat in a new tab. The two buttons on each row open it
// as a split of the focused pane instead: to the right, or below. Shift with a pick key
// splits right, Option splits down. Esc closes.
//
// A launcher of its own, not herdr-chat's `new-chat`, so a herdr-chat update can't replace
// it. `new-chat` still runs as the layout's commands block (Continue as chat, updates), and
// the last pick is kept in its file, <appHome>/data/herdr-chat/launcher.json.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, closeOverlay, focused, knownAgents, notify, panes, props, readTextFile, run, spaces, terminals, theme } from "herdr";
import * as fs from "fs/promises";
import { randomBytes } from "crypto";

const CHOICES = [
  { id: "pi", label: "Pi", icon: "pi", tint: true, letter: "p" },
  { id: "claude", label: "Claude Code", icon: "claude", letter: "c" },
  { id: "codex", label: "Codex", icon: "codex", letter: "x" },
];
const PREFS = () => `${appHome()}/data/herdr-chat/launcher.json`;

// The folder a new chat starts in: the focused terminal's. A focused chat pane has none,
// so then its host terminal's (label herdr-chat.role = host), else the tab's only
// terminal's, else the space's.
function chatFolder(f) {
  if (f?.cwd) return f.cwd;
  const inTab = panes().filter((p) => p.tab === f?.tab && p.terminal && p.cwd);
  const role = new Map(terminals().map((t) => [t.address, t.labels?.["herdr-chat.role"]]));
  const host = inTab.find((p) => role.get(p.terminal) === "host");
  return (host ?? (inTab.length === 1 ? inTab[0] : null))?.cwd ?? spaces().find((s) => s.id === f?.space)?.folder ?? null;
}

/** A chat with `provider`: in a new tab, or (`split`: "right" | "down") beside the focused pane. */
async function openChat(provider, split) {
  const f = focused();
  const cwd = chatFolder(f);
  const chat = `c-${randomBytes(4).toString("hex")}`;
  const content = { mod: "chat", props: { chat, provider, ...(cwd ? { cwd } : {}) } };
  const pane = f?.pane ?? panes().find((p) => p.focused && (!f?.tab || p.tab === f.tab))?.pane;
  if (split && pane) run("pane.split", { direction: split, pane, ...content });
  else run("tab.new", { name: provider, ...content });
  await fs.mkdir(`${appHome()}/data/herdr-chat`, { recursive: true });
  await fs.writeFile(PREFS(), JSON.stringify({ last: provider }));
}

export default class DeckNewChat extends View {
  init(_props, cx) {
    this.sel = 0;
    this.done = false;
    this.installed = null; // provider id → installed (knownAgents), null until known
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      try {
        const last = JSON.parse((await readTextFile(PREFS())) ?? "{}").last;
        const i = CHOICES.findIndex((c) => c.id === last);
        if (i >= 0) this.sel = i;
      } catch {}
      this.handle.focus();
      cx.notify();
    });
    cx.spawn(async (cx) => {
      try {
        const known = await knownAgents();
        this.installed = Object.fromEntries(CHOICES.map((c) => [c.id, known.find((a) => a.key === c.id)?.installed !== false]));
      } catch {}
      cx.notify();
    });
    cx.timer.after(120, () => this.handle.focus());
  }

  // An agent knownAgents() says isn't installed (unknown yet: every one is offered).
  available(c) {
    return this.installed?.[c.id] !== false;
  }

  open(i, cx, split = null) {
    if (this.done || i < 0 || i >= CHOICES.length || !this.available(CHOICES[i])) return;
    this.done = true;
    const provider = CHOICES[i].id;
    const overlay = props()?.overlay;
    cx.spawn(async () => {
      try {
        await openChat(provider, split);
      } catch (e) {
        notify({ title: "New chat", body: String(e?.message ?? e), level: "error" });
      } finally {
        if (overlay) closeOverlay(overlay);
      }
    });
  }

  key(e, cx) {
    const m = e.modifiers ?? {};
    if (m.control || m.platform) return;
    const k = String(e.key ?? e.keystroke ?? "").toLowerCase();
    const split = m.alt ? "down" : m.shift ? "right" : null;
    const letter = CHOICES.findIndex((c) => c.letter === k);
    if (letter >= 0) this.open(letter, cx, split);
    else if (/^[1-9]$/.test(k)) this.open(Number(k) - 1, cx, split);
    else if (k === "up") this.sel = (this.sel + CHOICES.length - 1) % CHOICES.length;
    else if (k === "down" || k === "tab") this.sel = (this.sel + 1) % CHOICES.length;
    else if (k === "enter") this.open(this.sel, cx, split);
    else if (k === "escape") { const o = props()?.overlay; if (o) closeOverlay(o); }
    cx.notify();
  }

  splitButton(c, i, direction, t) {
    return div().id(`split-${direction}-${c.id}`).size(24).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim)
      .hover((s) => s.bg(t.raised).text_color(t.foreground))
      .tooltip(direction === "right" ? "Open as a split to the right" : "Open as a split below")
      .on_click((_e, cx) => { cx.stop_propagation(); this.open(i, cx, direction); })
      .child(svg(`mods/deck-new-chat/split-${direction}.svg`).size(15));
  }

  render() {
    const t = theme();
    const mark = (c) => {
      const path = `mods/chat/icons/providers/${c.icon}.svg`;
      return (c.tint ? svg(path).text_color(t.foreground) : image(path)).size(18).flex_none();
    };
    const letters = CHOICES.filter((c) => this.available(c)).map((c) => c.letter.toUpperCase()).join(" ");
    return v_flex().id("launcher").size_full().p(8).gap(2).bg(t.popover).text_color(t.foreground)
      .track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .child(div().px(8).pt(4).pb(6).text_size(11.5).text_color(t.dim).child("New chat"))
      .children(CHOICES.map((c, i) => h_flex().id(`choice-${c.id}`).h(36).pl(10).pr(6).gap(6).items_center().rounded(8).cursor_pointer()
        .when(i === this.sel, (e) => e.bg(t.selected))
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(i, cx))
        .child(mark(c))
        .child(div().flex_1().pl(4).text_size(13).text_color(this.available(c) ? t.foreground : t.dim).child(this.available(c) ? c.label : `${c.label} (not installed)`))
        .when(this.available(c), (e) => e
          .child(this.splitButton(c, i, "right", t))
          .child(this.splitButton(c, i, "down", t))
          .child(div().ml(4).px(5).rounded(4).border_1().border_color(t.border).bg(t.raised).text_size(11).text_color(t.dim).child(c.letter.toUpperCase())))))
      .child(div().px(8).pt(6).text_size(10.5).text_color(t.dim).child(`${letters} or ↑↓ Enter: tab · ⇧ right · ⌥ down`));
  }
}
