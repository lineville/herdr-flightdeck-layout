import { View, div, svg, image } from "gpui-kit";
import { Button, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { spaces, panes, agents, terminals, focused, run, openOverlay, theme, window, shared, setShared, layout, layoutOptions, settings, nextCommand } from "herdr";
// sidebar.js is sheet-side's (Herdr 0.1.20), so the sidebar button, the Sidebar button option
// and this tab bar agree on how the sidebar folds, hides and comes back.
import { DEFAULT_SIDEBAR_WIDTH, expanded, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";

// Same as Herdr's tabs: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live title, as the
// agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

const base = (p) => (p ?? "").replace(/\/+$/, "").split("/").pop();
// Pi's session name from its title ("π - <name> - <folder>"), or null.
function piName(title, cwd) {
  const m = /^π\s+-\s+(.*)$/.exec((title ?? "").trim());
  if (!m) return null;
  const folder = base(cwd);
  let rest = m[1];
  if (folder && rest === folder) return null;
  if (folder && rest.endsWith(` - ${folder}`)) rest = rest.slice(0, -(folder.length + 3));
  return rest || null;
}

// The folder a split of the focused pane should open in when that pane is a mod (a
// herdr-chat chat): the chat's host terminal in the same tab, else the tab's only
// terminal. null for a terminal pane, which pane.split already opens in its own folder.
export function splitFolder(ps, ts) {
  const f = focused();
  const fp = ps.find((p) => p.focused && (!f?.tab || p.tab === f.tab));
  if (!fp || fp.terminal) return null;
  const inTab = ps.filter((p) => p.tab === fp.tab && p.terminal && p.cwd);
  const role = new Map(ts.map((t) => [t.address, t.labels?.["herdr-chat.role"]]));
  const host = inTab.find((p) => role.get(p.terminal) === "host");
  return (host ?? (inTab.length === 1 ? inTab[0] : null))?.cwd ?? null;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

const TAB_HEIGHT = 35;

// The width work-body gives `main`: px children keep theirs, the rest is shared by weight,
// with each child's min and max honored. null when it can't be told.
function mainWidth(body, width, pad, gap) {
  const kids = (body?.children ?? []).filter(c => !c.hidden && c.size?.px !== 0);
  if (!kids.some(c => c.id === "main") || !Number.isFinite(width)) return null;
  let room = width - 2 * pad - gap * (kids.length - 1);
  const sized = new Map();
  for (const c of kids) if (c.size?.px != null) { sized.set(c.id, c.size.px); room -= c.size.px; }
  // Weighted children: clamp any that fall outside their limits, then share again.
  for (;;) {
    const open = kids.filter(c => !sized.has(c.id));
    const total = open.reduce((n, c) => n + (c.size?.weight ?? 1), 0);
    const clamped = open.find(c => {
      const w = room * (c.size?.weight ?? 1) / total;
      return (c.min != null && w < c.min) || (c.max != null && w > c.max);
    });
    if (!clamped) return sized.get("main") ?? room * (kids.find(c => c.id === "main").size?.weight ?? 1) / total;
    const w = room * (clamped.size?.weight ?? 1) / total;
    const fixed = clamped.min != null && w < clamped.min ? clamped.min : clamped.max;
    sized.set(clamped.id, fixed);
    room -= fixed;
  }
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    // `deck-tabs.files-search` (Cmd+Shift+O): show the Files panel and ask it, through
    // shared "files.search", to focus its search box. The tab bar is always shown, so
    // the key reaches it even while the panel is closed.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        const name = typeof c === "string" ? c : c?.name;
        // `deck-tabs.split-right` / `split-down` (Cmd+D, Cmd+Shift+D): pane.split, except
        // that a split of a chat opens in the chat's folder instead of the space's.
        if (name === "split-right" || name === "split-down") {
          const direction = name === "split-right" ? "right" : "down";
          const folder = splitFolder(panes(), terminals());
          try {
            if (folder) run("terminal.open", { folder, place: direction });
            else run("pane.split", { direction });
          } catch {}
          continue;
        }
        if (name !== "files-search") continue;
        run("layout.select", { stack: "panel-body", child: "files" });
        run("layout.show", { id: "panel" });
        setShared("files.search", Date.now());
        cx.notify();
      }
    });
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // Keeps the sidebar in step with the Sidebar button option (as Herdr's tabs do): switching
  // to Hide hides a folded rail, switching back to Fold shows a hidden sidebar as a rail.
  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;
    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // One tab per wheel notch. A touchpad sends many small events per gesture: a short swipe
  // switches one tab, a longer one keeps going a tab per 60px, at most one every 100ms.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, tip, action, size = 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(tip).tooltip(tip).on_mouse_down("left", stop).on_click(action).child(icon);
    const tree = shared("deck.tree") ?? {};
    const list = agents();
    const allPanes = panes();
    // As in Herdr's sheet-tabs: the active tab is part of the pane card under it, so a
    // full-screen program that paints its own background gives the tab that color too.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const sheetBg = sheetColor ?? t.background;
    const foot = side => svg(`mods/deck-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetBg);
    const item = (c, i) => {
      const ps = allPanes.filter(p => p.tab === c.id);
      const lead = ps.find(p => p.program?.agent) ?? ps[0];
      const program = lead?.program;
      const wt = tree.worktrees?.[tree.panes?.[lead?.pane]];
      // An agent's session name says the most; then the tab's own name; then the program.
      const session = list.filter(a => a.tab === c.id).map(a => piName(a.title, ps.find(p => p.pane === a.pane)?.cwd)).find(Boolean);
      const name = session ?? label(c, lead);
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(13).gap(7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .tooltip(wt ? `${wt.branch}${session && c.name !== session ? ` · ${c.name}` : ""}` : c.name)
        .when(c.active, el => el.bg(sheetBg).font_medium())
        .when(!(c.active && sheetColor), el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(wt), el => el.child(div().size(8).flex_none().rounded(4).bg(wt.color)))
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.accent).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      // The active tab flares into the card below it with a 9px foot on each side.
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .child(tab)
        .when(c.active, el => el.child(foot("left").left(0)))
        .when(c.active, el => el.child(foot("right").right(0)));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // sheet-side shows this margin when it hides the sidebar; keep the two in step.
    const leftMargin = find(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // The pane card starts at work-body's side padding and rounds its corner over 11px:
    // the first tab's foot starts where that corner ends.
    const gap = Number(layoutOptions().pane_gaps ?? 8) || 8;
    const inset = gap + 11;
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    const panel = find(root, "panel"), body = find(root, "panel-body");
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    this.syncPanel(space, panel, body, enabled);
    const toggle = (id, label, icon, on, action) => h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
      .accessibility_label(label).text_size(12.5).when(on, el => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
      .hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(action).child(svg(icon).size(14)).child(label);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return toggle(id, label, icon, on, () => {
        if (on) run("layout.hide", { id: "panel" });
        else { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); }
      });
    };
    const deck = find(root, "flightdeck");
    // Keep the tabs over the pane card, so the active one never hangs over Flight Deck or
    // the side panel: they end 11px before the card's right corner.
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const leftPad = Math.max(inset, lightsPadding);
    const cardWidth = mainWidth(find(root, "work-body"), rowWidth, gap, gap);
    const tabsMax = cardWidth == null ? null : Math.max(0, gap + cardWidth - 11 - leftPad - (sidebar?.hidden ? 28 : 0));
    return h_flex().id("deck-tab-row").relative().size_full().min_w(0).pl(leftPad).pr(12)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      // The tabs scroll without a gutter; a thin bar overlays the top only while it's needed.
      .child(div().relative().flex_initial().min_w(0).h_full().when(tabsMax != null, el => el.max_w(tabsMax))
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
          .children(shown.map(item)))
        .when(shown.length > 0, el => el.child(Scrollbar.horizontal("tab-scroll").viewport_from_layout().absolute().top(6).left(0).right(0).h(9))))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "deck-new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(2)
        .when(Boolean(deck), el => el.child(toggle("flightdeck", "Flight Deck", "mods/deck-tabs/orbit.svg", !deck.hidden, () => run("layout.toggle", { id: "flightdeck" }))))
        .when(enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, el => el.child(h_flex().ml(16).gap(8).flex_none()
          .child(button("minimize", w.platform === "windows" ? svg("mods/deck-tabs/win-min.svg").size(16) : "−", "Minimize", () => run("window.minimize"), 22))
          .child(button("maximize", w.platform === "windows" ? svg(`mods/deck-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), 22))
          .child(button("close-window", w.platform === "windows" ? svg("mods/deck-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), "Close window", () => run("window.close"), 22)))));
  }
}
