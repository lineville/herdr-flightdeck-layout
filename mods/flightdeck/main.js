// Flight Deck: a cockpit view of the fleet. Every space (a repo) is a planet; its agents
// are craft that launch when they start work, orbit while they work, hold when they need
// you, and land when they are done. Orbits are muted gray dotted rings; each craft's tag
// takes its worktree's color, so craft working in one branch share a hue. Sub-agents circle
// their parent in flight, or the planet when their parent is docked.
// Fleet mode lays the planets out on a grid that fits the view; System mode shows one.
// Styled flat with IBM Plex Sans and Mono: dark mode keeps its own black-and-cyan cockpit,
// while light themes follow Herdr's active theme() with light-adapted starfield and craft art.
// Planets are the one place with colour: each space gets its own world from planets/.

import { View, div, svg, image, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, focused, hc, props, run, settings, shared, spaces, terminals, terminalRows, panes, theme } from "herdr";
import { createDemo } from "./demo.js";
import {
  DEFAULT_VIEW, LAND_MS, LAUNCH_MS, PITCH_MAX, PITCH_MIN, R_RATE, TAU, ZOOM_MAX, ZOOM_MIN, add, ascent, camera, clamp01,
  descent, moonOrbitOf, moonPadPoint, moonRing, orbitOf, orbitPaths, orbitPoint, padPoint, project, radiusFor, scale, spreadRadii, startAngle,
} from "./orbit.js";
import { modelLook, parseStatusLine } from "./telemetry.js";
import { ChatTelemetry, chatOf } from "./chats.js";

// Model and context come from each agent's status line. A terminal shown in a pane is read
// from its view with `terminalRows`, every READ_MS. One without a view is read with
// `hc read`, which freezes a Claude Code or Codex terminal's output for about a second (a
// plain shell doesn't), so typing into it stalls: read it only when its status changes,
// when a turn may have moved its context, and every WORKING_READ_MS while it works.
const READ_MS = 5000; // how often the reader checks which agents are due
const WORKING_READ_MS = 30000;

const VIEW_KEY = "flightdeck.view";
const MODE_KEY = "flightdeck.mode";
const DRAG_RAD_PER_PX = 0.008;
const CLICK_SLOP_PX = 4; // a press that moves less than this is still a click on a craft

const store = {
  get(key, ok, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key) ?? "null"); if (ok(v)) return v; } catch {}
    return fallback;
  },
  set(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} },
};
const loadView = () => store.get(VIEW_KEY, (v) => v && [v.yaw, v.pitch, v.zoom].every(Number.isFinite), { ...DEFAULT_VIEW });
const saveView = (v) => store.set(VIEW_KEY, v);

const MANIFEST_KEY = "flightdeck.manifest";
const MANIFEST_HEAD = 32; // the header: all that shows when collapsed
const MANIFEST_SNAP = 64; // dragged shorter than this, it collapses
const MANIFEST_MIN_OPEN = 76; // dragged open, it shows at least the header and one row
const MANIFEST_EMPTY = 41; // the "No agents in view." note: 12px padding around a 17px line
const loadManifest = () => store.get(MANIFEST_KEY, (m) => m && typeof m.collapsed === "boolean" && (m.height == null || Number.isFinite(m.height)), { collapsed: false, height: null });
const saveManifest = (m) => store.set(MANIFEST_KEY, m);

const ASSET = "mods/flightdeck";
const SANS = "IBM Plex Sans";
const MONO = "IBM Plex Mono";

const DARK = {
  light: false,
  bg: "#000000", spaceBg: "#000000", surface: "#121212", surface2: "#1f1f1f", surface3: "#272825",
  fg: "#edefea", fg2: "#b3b5b0", fg3: "#7b7c79", hairline: "#222222", border: "#4b4c4a", borderActive: "#eeefec",
  accent: "#2ee6ff",
  success: "#5bd65f", successBg: "#66ff6949", warning: "#ff844d", warningBg: "#ff530e4a",
  neutral: "#b3b5b0", neutralBg: "#fffffa30", advisory: "#ffca42",
  plateBg: "#000000cc", plateBorder: null,
  orbit: "#b3b5b0", orbitNear: "8c", orbitFar: "4d", moonNear: "80", moonFar: "33",
};

function hexRgb(hex) {
  const s = String(hex ?? "").replace(/^#/, "");
  if (s.length === 3) return [0, 1, 2].map((i) => parseInt(s[i] + s[i], 16));
  if (s.length >= 6) return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
  return null;
}

function luminance(hex) {
  const rgb = hexRgb(hex);
  if (!rgb || rgb.some(Number.isNaN)) return 0;
  return (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
}

function withAlpha(hex, aa) {
  const rgb = hexRgb(hex);
  if (!rgb || rgb.some(Number.isNaN)) return hex;
  const base = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
  return `#${base}${aa}`;
}

// Darkens bright worktree and space hues so text and leaders stay legible on light themes.
function legibleOnLight(hex) {
  const rgb = hexRgb(hex);
  if (!rgb || rgb.some(Number.isNaN)) return hex;
  const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  if (lum <= 0.44) return hex;
  const k = 0.44 / lum;
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v * k))).toString(16).padStart(2, "0")).join("")}`;
}

function mixHex(a, b, t) {
  const ra = hexRgb(a), rb = hexRgb(b);
  if (!ra || !rb) return a;
  return `#${[0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.round(ra[i] + (rb[i] - ra[i]) * t))).toString(16).padStart(2, "0")).join("")}`;
}

function palette() {
  const t = theme() ?? {};
  const bg = t.background || t.surface || "#000000";
  if (luminance(bg) <= 0.5) return DARK;
  const fg = t.foreground || "#20201f";
  const muted = t.muted || "#636462";
  const dim = t.dim || muted;
  const border = t.border || "#dcddd9";
  const accent = t.accent || "#007f82";
  const success = t.done || t.ansi2 || "#008310";
  const warning = t.blocked || t.ansi1 || "#d9111b";
  const advisory = t.working || t.ansi3 || "#9e6e00";
  // Keep the cockpit space canvas a muted gray rather than stark pure white.
  const rawSpace = t.canvas || t.raised || bg;
  const spaceLum = luminance(rawSpace);
  const spaceBg = spaceLum > 0.88 ? mixHex(rawSpace, fg, Math.min(0.22, (spaceLum - 0.87) / Math.max(0.1, spaceLum - luminance(fg)))) : rawSpace;
  return {
    light: true,
    bg,
    spaceBg,
    surface: t.chrome || t.raised || t.popover || "#f6f7f4",
    surface2: t.hover || t.raised || "#e7e8e4",
    surface3: t.selected || t.hover || "#e0e1dc",
    fg, fg2: muted, fg3: dim,
    hairline: border, border: t.input || border, borderActive: fg,
    accent,
    success, successBg: withAlpha(success, "22"),
    warning, warningBg: withAlpha(warning, "20"),
    neutral: muted, neutralBg: withAlpha(fg, "14"),
    advisory,
    plateBg: withAlpha(bg, "eb"), plateBorder: withAlpha(border, "cc"),
    orbit: muted, orbitNear: "85", orbitFar: "42", moonNear: "78", moonFar: "30",
  };
}

// Fallback orbit hues, for craft whose worktree isn't known (the demo, another layout).
const ORBIT_HUES = ["#8cabff", "#58d6b5", "#f257a5", "#b061ff", "#d9c27a", "#c0c4ff"];
const orbitHue = (slot) => ORBIT_HUES[slot % ORBIT_HUES.length];
// Space colors, the same as the sidebar's avatars.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
// Each space gets its own world from planets/ (drawn by planets/make.py). `size` is its radius
// against the orbits' unit planet; `extent` is how much wider its art is than its disc (rings).
const PLANETS = [
  { file: "jovian", size: 1.15, extent: 1 },
  { file: "terran", size: 0.9, extent: 1 },
  { file: "cinder", size: 0.72, extent: 1 },
  { file: "glacier", size: 0.82, extent: 1 },
  { file: "saturnine", size: 0.95, extent: 1.93 },
  { file: "dust", size: 0.8, extent: 1 },
  { file: "toxic", size: 1.02, extent: 1 },
  { file: "rock", size: 0.66, extent: 1 },
  { file: "neptune", size: 1.05, extent: 1.52 },
  { file: "magenta", size: 0.88, extent: 1 },
];
const hashOf = (s) => { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.codePointAt(0), 16777619); return h >>> 0; };
const ORBIT_DOTS = [1.5, 5];
// A sub-agent's orbit ring rides along with its parent: a little brighter than the big
// orbits on its near side so a crew reads as moons on tracks, not a loose cluster.
const MOON_DOTS = [1.5, 4];
// Only craft in flight draw their orbit; descending, landed and docked craft don't.
const IN_FLIGHT = new Set(["launch", "orbit", "hold"]);

const HUD_H = 40;
const EDGE = 16; // inset of the cockpit readouts, matching the top bar's padding
const ROW_H = 34;
const HEAD_H = 24;
// While craft move, a ticker places them every FRAME_MS (30fps) and redraws only the craft
// layer (`CraftLayer`). Native glides would run at the display's rate (144Hz here) and
// redraw the whole window each frame (herdr-app#413), which delays terminal echo while typing.
const FRAME_MS = 33;
const CLOCK_MS = 1000; // the rest of the view redraws this often while craft move, for its clocks

const STATUS_KEYS = new Set(["working", "blocked", "done", "idle"]);
const statusLook = (p, status) => {
  if (status === "working") return { badge: "In orbit", text: p.neutral, bg: p.neutralBg, mark: p.accent };
  if (status === "blocked") return { badge: "Needs you", text: p.warning, bg: p.warningBg, mark: p.warning };
  if (status === "done") return { badge: "Landed", text: p.success, bg: p.successBg, mark: p.success };
  return { badge: "Docked", text: p.neutral, bg: p.neutralBg, mark: p.neutral };
};

// The last 16 rows of a terminal's attached view as text, or null when it has no view.
function screenTail(address) {
  try {
    const total = terminalRows(address, 0, 1)?.total;
    if (total == null) return null;
    const got = terminalRows(address, Math.max(0, total - 16), 16);
    return got ? got.rows.map((r) => r.cells.map((c) => c.text || " ").join("")).join("\n") : null;
  } catch { return null; }
}

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
};

const mono = (size, color, weight = 400) => div().font_family(MONO).font_weight(weight).text_size(size).text_color(color).whitespace_nowrap();
const sans = (size, color, weight = 400) => div().font_family(SANS).font_weight(weight).text_size(size).text_color(color).whitespace_nowrap();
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

// Cells for n planets in a w×h view: the column count that gives each system the most room.
// A system is about 1.45 times as wide as it is tall. The last row is centered.
export function grid(n, w, h) {
  if (n <= 1) return [{ x: 0, y: 0, w, h }];
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const score = Math.min(w / cols, (h / rows) * 1.45);
    if (!best || score > best.score) best = { cols, rows, score };
  }
  const cw = w / best.cols, ch = h / best.rows;
  return Array.from({ length: n }, (_, i) => {
    const r = Math.floor(i / best.cols), c = i % best.cols;
    const inRow = r === best.rows - 1 ? n - r * best.cols : best.cols;
    return { x: c * cw + ((best.cols - inRow) * cw) / 2, y: r * ch, w: cw, h: ch };
  });
}

// The craft and moon rings, redrawn on their own by the flight ticker so the rest of the
// view (planets, orbits, HUD, manifest) doesn't rebuild 30 times a second.
class CraftLayer extends View {
  init(p) { this.p = p ?? {}; }
  update(p) { this.p = p ?? {}; }
  render() { return this.p.deck?.craftLayer() ?? div(); }
}

export default class FlightDeck extends View {
  init(_props, cx) {
    const speedProp = Number((props() ?? {}).speed);
    this.speed = speedProp > 0 && speedProp <= 1 ? speedProp : 1;
    const t0 = Date.now();
    this.clock = () => t0 + (Date.now() - t0) * this.speed;
    this.size = null;
    this.craft = new Map(); // address -> craft state, kept across systems
    this.frame = new Map(); // address -> where the craft is drawn now
    this.cams = new Map(); // space id -> its camera, in cockpit pixels
    this.cells = [];
    this.view = null; // System mode: a system picked by hand; null follows the shown space
    this.mode = store.get(MODE_KEY, (m) => m === "fleet" || m === "system", "fleet");
    this.hover = null;
    this.hoverParts = new Set(); // "address|part" under the pointer: a craft's halo, its tag, its manifest row
    this.dur = 0;
    this.orbitCache = null;
    this.look = loadView();
    this.press = null;
    this.dragged = false;
    // A dragged height lasts until the panel is resized or reopened; then it fits the crew.
    this.manifest_ = { ...loadManifest(), height: null };
    this.resizing = null;
    this.telemetry = new Map(); // address -> { ctx 0..1, model }
    const p = props() ?? {};
    this.demo = p.demo ? createDemo(this.clock, Number(p.demoStart) || 0) : null;
    this.src = this.demo ?? { agents, spaces, terminals, focused };
    const frameMs = Number(p.fps) > 0 ? Math.max(33, Math.round(1000 / Number(p.fps))) : 0;
    this.frameMs = frameMs || FRAME_MS;
    this.layer = cx.new(CraftLayer, { deck: this });
    this.layerDirty = true; // the craft layer needs a redraw
    this.deckDirty = false; // the whole view needs a redraw (hover on a craft lights its manifest row)
    this.renderedAt = 0;
    if (this.demo) {
      cx.spawn(async (cx) => {
        for (;;) {
          this.telemetry = this.demo.telemetry();
          this.wake?.();
          cx.notify();
          await cx.sleep(250);
        }
      });
    }
    // Reads the shown systems' agents one at a time. A status line that doesn't show (a dialog
    // over it) keeps the last reading. Chat-hosted agents show a transcript instead, so their
    // host reports model and context over a link (chats.js).
    if (!this.demo) {
      this.chatOf = new Map(); // address -> chat
      this.readState = new Map(); // address -> { at, status } of its last status-line read
      this.chats = new ChatTelemetry((cx) => { if (this.takeChats()) { this.wake?.(); cx.notify(); } });
    }
    if (!this.demo) cx.spawn(async (cx) => {
      for (;;) {
        const ids = new Set(this.shown().map((s) => s.id));
        const { crew, terms } = this.crewSnapshot();
        const shownAgents = crew.filter((x) => ids.has(x.space));
        const byAddress = new Map(terms.map((t) => [t.address, t]));
        this.chatOf = new Map();
        for (const a of shownAgents) {
          const chat = chatOf(byAddress.get(a.address));
          if (chat) this.chatOf.set(a.address, chat);
        }
        this.chats.want(new Set(this.chatOf.values()), cx);
        let changed = this.takeChats();
        for (const a of shownAgents) {
          if (this.chatOf.has(a.address) || a.host) continue;
          // A terminal shown in a pane is read from its view, which costs nothing and never
          // stalls it. Only one without a view falls back to `hc read`, on the slower schedule.
          const seen = screenTail(a.address);
          const last = this.readState.get(a.address);
          const due = !last || last.status !== a.status || (a.status === "working" && Date.now() - last.at >= WORKING_READ_MS);
          if (seen == null && !due) continue;
          if (seen == null) this.readState.set(a.address, { at: Date.now(), status: a.status });
          try {
            const got = parseStatusLine(seen ?? (await hc(["read", a.address, "--lines", "16"]))?.stdout);
            if (!got) continue;
            const old = this.telemetry.get(a.address);
            const next = { ctx: got.ctx, model: got.model ?? old?.model ?? null };
            if (!old || old.ctx !== next.ctx || old.model !== next.model) { this.telemetry.set(a.address, next); changed = true; }
          } catch {}
        }
        if (changed) { this.wake?.(); cx.notify(); }
        await cx.sleep(READ_MS);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const step = this.step();
        if (step) {
          this.place(this.clock(), 0);
          this.layerDirty = true;
          if (Date.now() - this.renderedAt >= CLOCK_MS) this.deckDirty = true;
        }
        if (this.deckDirty) { this.deckDirty = false; cx.notify(); }
        // The layer exists once the view has drawn it; until then there's nothing to redraw.
        if (this.layerDirty && this.renderedAt) {
          this.layerDirty = false;
          this.layerTick = (this.layerTick ?? 0) + 1;
          try { this.layer.set_props({ deck: this, tick: this.layerTick }); } catch {}
        }
        // Never wake this loop from render: a redraw requested while the view's render is still
        // settling gets dropped, and the craft layer then freezes until the next full render (~1s).
        // With nothing moving, a 250ms poll picks up what render marked dirty.
        await Promise.race([cx.sleep(step || 250), new Promise((wake) => { this.wake = wake; })]);
      }
    });
  }

  // Copies the chat hosts' readings into telemetry. True when one changed.
  takeChats() {
    let changed = false;
    for (const [address, chat] of this.chatOf) {
      const got = this.chats.get(chat);
      if (!got) continue;
      const old = this.telemetry.get(address);
      const next = { ctx: got.ctx ?? old?.ctx ?? null, model: got.model ?? old?.model ?? null };
      if (!old || old.ctx !== next.ctx || old.model !== next.model) { this.telemetry.set(address, next); changed = true; }
    }
    return changed;
  }

  // ---- model ------------------------------------------------------------------------

  systemId() {
    const all = this.src.spaces();
    if (this.view && all.some((s) => s.id === this.view)) return this.view;
    return this.src.focused()?.space ?? all.find((s) => s.active)?.id ?? all[0]?.id ?? null;
  }

  // The systems on screen: every space in Fleet mode, one in System mode.
  shown() {
    const all = this.src.spaces();
    if (this.mode === "fleet" && !this.demo) return all;
    const id = this.systemId();
    return all.filter((s) => s.id === id);
  }

  setMode(mode, view, cx) {
    this.mode = mode;
    this.view = view ?? null;
    store.set(MODE_KEY, mode);
    this.orbitCache = null;
    this.place(this.clock(), 0);
    this.wake?.();
    cx.notify();
  }

  // An agent's worktree from the sidebar's tree: { path, branch, color }, or null.
  worktree(a) {
    if (!a?.pane) return null;
    const tree = shared("deck.tree");
    const path = tree?.panes?.[a.pane];
    return path ? { path, ...tree.worktrees?.[path] } : null;
  }

  hue(c) {
    const raw = this.worktree(this.agentBy?.get(c.address))?.color ?? orbitHue(c.slot);
    return this.pal?.light ? legibleOnLight(raw) : raw;
  }

  spaceColor(id) {
    const p = this.pal ?? DARK;
    const c = (shared("space.colors") ?? {})[id] ?? "ansi6";
    const raw = c.startsWith("#") ? c : MARK[c] ?? p.fg3;
    return p.light ? legibleOnLight(raw) : raw;
  }

  // Paneless sub-agents can report status in terminals() without appearing in agents().
  crewSnapshot() {
    const terms = this.src.terminals();
    const crew = [...this.src.agents()];
    const parents = new Map(terms.map((t) => [t.address, t.parent ?? null]));
    const kids = new Map();
    for (const t of terms) {
      if (!t.parent || t.state !== "live") continue;
      if (!kids.has(t.parent)) kids.set(t.parent, []);
      kids.get(t.parent).push(t);
    }
    const seen = new Set(crew.map((a) => a.address));
    const addKids = (address, anchor) => {
      for (const t of kids.get(address) ?? []) {
        if (seen.has(t.address)) continue;
        seen.add(t.address);
        const status = t.status === "error" ? "blocked" : t.status;
        if (!STATUS_KEYS.has(status)) { addKids(t.address, anchor); continue; }
        const a = { address: t.address, space: anchor.space, tab: anchor.tab, status, since: t.status_ms ?? null,
          title: t.name || t.template, app: t.report?.app, program: t.program };
        parents.set(a.address, anchor.address);
        crew.push(a);
        addKids(t.address, a);
      }
    };
    for (const a of [...crew]) addKids(a.address, a);
    // Claude Code's built-in subagents have no terminal: claude-subagents.py (a Claude Code
    // hook) lists them in their host's `claude.subagents` label. Each flies as its moon.
    const byAddress = new Map(terms.map((t) => [t.address, t]));
    for (const host of [...crew]) {
      const raw = byAddress.get(host.address)?.labels?.["claude.subagents"];
      if (!raw) continue;
      let subs = [];
      try { subs = JSON.parse(raw); } catch {}
      for (const s of subs) {
        const a = { address: `${host.address}#${s.id}`, host: host.address, space: host.space, tab: host.tab,
          status: "working", since: s.at ? s.at * 1000 : null, title: s.title, app: host.app, program: host.program };
        parents.set(a.address, host.address);
        crew.push(a);
      }
    }
    return { crew, parents, terms };
  }

  sync(list, parents, crew) {
    const now = this.clock();
    const here = new Set(list.map((a) => a.address));
    const live = new Set(crew.map((a) => a.address));
    let changed = false;
    for (const address of [...this.craft.keys()]) {
      if (!live.has(address)) { this.craft.delete(address); this.frame.delete(address); changed = true; }
    }
    const used = new Map(); // anchor -> taken slots
    for (const c of this.craft.values()) {
      const key = c.parent ?? `space:${c.space}`;
      if (!used.has(key)) used.set(key, new Set());
      used.get(key).add(c.slot);
    }
    const freeSlot = (key) => {
      const taken = used.get(key) ?? new Set();
      let s = 0;
      while (taken.has(s)) s++;
      taken.add(s);
      used.set(key, taken);
      return s;
    };
    list.forEach((a, i) => {
      const parent = parents.get(a.address);
      const parentHere = parent && here.has(parent) ? parent : null;
      let c = this.craft.get(a.address);
      if (!c || c.parent !== parentHere || c.space !== a.space) {
        const slot = freeSlot(parentHere ?? `space:${a.space}`);
        const launch = a.status === "working" || a.status === "blocked";
        const r = radiusFor(this.telemetry.get(a.address)?.ctx ?? 0);
        c = { address: a.address, space: a.space, parent: parentHere, slot, status: a.status, shown: false,
          phase: launch ? "launch" : "parked", t0: now + i * 650, theta: startAngle(slot), thetaAt: now, r, rGoal: r, rAt: now };
        if (a.status === "blocked") c.holdAfterLaunch = true;
        this.craft.set(a.address, c);
        changed = true;
        return;
      }
      if (c.status === a.status) return;
      const was = c.status;
      c.status = a.status;
      changed = true;
      const flying = c.phase === "launch" || c.phase === "orbit" || c.phase === "hold";
      if (a.status === "working") {
        if (c.phase === "hold") { c.theta = c.holdTheta; c.thetaAt = now; c.phase = "orbit"; }
        else if (!flying) { c.from = this.worldAt(c, now); c.r = c.rGoal; c.phase = "launch"; c.t0 = now; }
      } else if (a.status === "blocked") {
        if (flying) { c.holdTheta = this.angleAt(c, now); c.phase = "hold"; }
        else { c.from = this.worldAt(c, now); c.r = c.rGoal; c.phase = "launch"; c.t0 = now; c.holdAfterLaunch = true; }
      } else if (flying || c.phase === "land") {
        if (was === "working" || was === "blocked") { c.from = this.worldAt(c, now); c.phase = "land"; c.t0 = now; }
      }
    });
    if (changed) this.place(this.clock(), 300);
  }

  orbitParent(c) {
    const p = this.craft.get(c.parent);
    return p && p.phase !== "parked" ? p : null;
  }

  orbit(c) {
    return this.orbitParent(c) ? moonOrbitOf(c.slot) : orbitOf(c.slot, c.r);
  }

  advance(c, now) {
    if (c.phase === "orbit") { c.theta = this.angleAt(c, now); c.thetaAt = now; }
    if (c.phase === "orbit" || c.phase === "hold") {
      const step = (R_RATE * Math.max(0, now - (c.rAt ?? now))) / 1000;
      c.r += Math.max(-step, Math.min(step, c.rGoal - c.r));
    } else if (c.phase === "parked") {
      c.r = c.rGoal;
    }
    c.rAt = now;
    c.period = this.orbit(c).period;
  }

  anchor(c, t) {
    const p = c.parent && this.craft.get(c.parent);
    return p ? this.worldAt(p, t) : [0, 0, 0];
  }

  pad(c) {
    return c.parent ? moonPadPoint(c.slot) : scale(padPoint(c.slot), this.planetOf(c.space).size);
  }

  // A space's world: picked by its name, so a repo keeps its planet, and moved on to the next
  // free one when another space already has it, so the fleet doesn't repeat until it must.
  planetOf(id) {
    const all = this.src.spaces();
    const key = all.map((s) => `${s.id}:${s.name}`).join("|");
    if (this.planetKey !== key) {
      this.planetKey = key;
      this.planets = new Map();
      const taken = new Set();
      for (const s of [...all].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        let i = hashOf(s.name || s.id) % PLANETS.length;
        for (let n = 0; n < PLANETS.length && taken.has(i); n++) i = (i + 1) % PLANETS.length;
        taken.add(i);
        if (taken.size >= PLANETS.length) taken.clear();
        this.planets.set(s.id, PLANETS[i]);
      }
    }
    return this.planets.get(id) ?? PLANETS[0];
  }

  angleAt(c, t) {
    if (c.phase === "hold") return c.holdTheta;
    if (c.phase === "launch") return c.theta;
    return c.theta + (TAU * (t - c.thetaAt)) / (c.period ?? this.orbit(c).period);
  }

  worldAt(c, t) {
    // Launch and landing still use the parent's pad, even on a planet-centered orbit.
    const anchor = this.anchor(c, t);
    if (c.phase === "parked") return add(anchor, this.pad(c));
    if (c.phase === "land") {
      if (t >= c.t0 + LAND_MS) { c.phase = "parked"; c.from = null; return add(anchor, this.pad(c)); }
      const from = add(c.from, scale(anchor, -1));
      return add(anchor, descent(from, this.pad(c), clamp01((t - c.t0) / LAND_MS)));
    }
    const base = this.orbitParent(c) ? anchor : [0, 0, 0];
    const o = this.orbit(c);
    if (c.phase === "hold") return add(base, orbitPoint(o, c.holdTheta));
    if (c.phase === "launch") {
      const s = clamp01((t - c.t0) / LAUNCH_MS);
      if (t >= c.t0 + LAUNCH_MS) {
        c.phase = c.holdAfterLaunch ? "hold" : "orbit";
        if (c.holdAfterLaunch) c.holdTheta = c.theta;
        c.holdAfterLaunch = false;
        c.thetaAt = c.t0 + LAUNCH_MS;
        c.rAt = c.thetaAt;
        return this.worldAt(c, t);
      }
      const start = add(c.from ?? add(anchor, this.pad(c)), scale(base, -1));
      return add(base, ascent(start, orbitPoint(o, c.theta), s));
    }
    return add(base, orbitPoint(o, this.angleAt(c, t)));
  }

  step() {
    const ids = new Set(this.shown().map((s) => s.id));
    for (const c of this.craft.values()) {
      if (!ids.has(c.space)) continue;
      if (c.phase === "launch" || c.phase === "land" || c.phase === "orbit") return this.frameMs;
    }
    return 0;
  }

  // Lays the systems out, then works out each craft's next spot. Each one glides there over `dur`.
  place(t, dur) {
    if (this.press) { t = this.clock(); dur = 0; }
    this.dur = dur;
    this.now = this.clock();
    if (!this.size) return;
    this.placedH = this.consoleH(this.size.height); // render re-places when the crew changes this
    const vp = this.viewport();
    const shown = this.shown();
    this.cells = grid(shown.length, vp.w, vp.h).map((cell, i) => ({ ...cell, space: shown[i] }));
    this.cams = new Map();
    const many = this.cells.length > 1;
    for (const cell of this.cells) {
      const cam = camera(cell.w, cell.h, this.look);
      cam.cx += cell.x;
      cam.cy += cell.y;
      this.cams.set(cell.space.id, cam);
      const craft = [...this.craft.values()].filter((c) => c.space === cell.space.id);
      const wanted = (c) => radiusFor(this.telemetry.get(c.address)?.ctx ?? 0);
      const planetOrbits = craft.filter((c) => !c.parent || (IN_FLIGHT.has(c.phase) && !this.orbitParent(c)));
      const goals = spreadRadii(planetOrbits.map((c) => ({ key: c.address, r: wanted(c) })));
      for (const c of craft) { c.rGoal = goals.get(c.address) ?? wanted(c); this.advance(c, this.now); }
    }
    this.cam = this.cams.get(shown[0]?.id) ?? camera(vp.w, vp.h, this.look);
    for (const c of this.craft.values()) {
      const cam = this.cams.get(c.space);
      if (!cam) continue;
      const q = project(cam, this.worldAt(c, c.shown ? t : this.now));
      const a = this.agentBy?.get(c.address);
      const look = modelLook(this.telemetry.get(c.address)?.model, a?.app ?? a?.program?.key);
      const least = many ? 10 : 14;
      const size = c.parent ? (many ? 9 : 12) : Math.max(least, Math.min(30, cam.planetPx * 0.2)) * look.size;
      const s = Math.round(size * q.scale);
      const off = Math.hypot(q.x - cam.cx, q.y - cam.cy);
      const hidden = q.behind && off < cam.planetPx * this.planetOf(c.space).size + s * 0.2;
      this.frame.set(c.address, { x: q.x, y: q.y, s, opacity: hidden ? 0 : q.behind ? 0.55 : 1 });
    }
    // Rings for moons in flight, around where their parent will be at `t`.
    this.moonRings = [];
    for (const c of this.craft.values()) {
      const p = this.orbitParent(c);
      const cam = this.cams.get(c.space);
      if (!p || !cam || (c.phase !== "orbit" && c.phase !== "hold")) continue;
      const pf = this.frame.get(p.address);
      if (!pf || pf.opacity === 0) continue;
      const ring = moonRing(cam, this.worldAt(p, p.shown ? t : this.now), this.orbit(c));
      this.moonRings.push({ key: c.address, opacity: pf.opacity, ...ring });
    }
  }

  viewport() {
    const { width: w, height: h } = this.size;
    return { w, h: Math.max(120, h - HUD_H - this.consoleH(h)) };
  }

  consoleH(h) {
    const most = Math.max(MANIFEST_HEAD, h - HUD_H - 120);
    if (this.manifest_.collapsed) return MANIFEST_HEAD;
    if (this.manifest_.height != null) return Math.round(Math.min(Math.max(this.manifest_.height, MANIFEST_MIN_OPEN), most));
    return Math.round(Math.min(this.fitH(), most));
  }

  // The manifest's height with every row showing and no space left over: its top rule,
  // the header, then the rows (or the empty note).
  fitH() {
    const rows = this.rows ?? [];
    const px = rows.reduce((sum, r) => sum + (r.kind === "agent" ? ROW_H : HEAD_H), 0);
    return 1 + MANIFEST_HEAD + (rows.length ? px : MANIFEST_EMPTY);
  }

  // Drops a dragged height, so the manifest fits the crew again.
  snapManifest() {
    if (this.manifest_.height == null) return;
    this.manifest_ = { ...this.manifest_, height: null };
    saveManifest(this.manifest_);
  }

  resizeTo(y) {
    const r = this.resizing;
    const want = r.h0 - (y - r.y0);
    this.manifest_ = want < MANIFEST_SNAP ? { ...this.manifest_, collapsed: true } : { collapsed: false, height: want };
    this.place(this.clock(), 0);
  }

  endResize(cx) {
    if (!this.resizing) return;
    this.resizing = null;
    saveManifest(this.manifest_);
    cx.notify();
  }

  // The manifest's rows: per system (when there are several), per worktree, its agents
  // with their sub-agents.
  buildRows(shown, list) {
    const rows = [];
    const tree = shared("deck.tree");
    let n = 0;
    for (const s of shown) {
      const mine = list.filter((a) => a.space === s.id);
      if (shown.length > 1) rows.push({ kind: "space", s, count: mine.length });
      const tops = mine.filter((a) => !this.craft.get(a.address)?.parent);
      const order = tree?.spaces?.[s.id] ?? [];
      const groups = new Map();
      for (const a of tops) {
        const wt = this.worktree(a);
        const key = wt?.path ?? "";
        if (!groups.has(key)) groups.set(key, { wt, agents: [] });
        groups.get(key).agents.push(a);
      }
      const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999));
      for (const key of keys) {
        const g = groups.get(key);
        if (g.wt) rows.push({ kind: "worktree", wt: g.wt, count: g.agents.length });
        const addRow = (a, sub = false) => {
          rows.push({ kind: "agent", a, n: ++n, sub });
          for (const b of mine) if (this.craft.get(b.address)?.parent === a.address) addRow(b, true);
        };
        for (const a of g.agents) addRow(a);
      }
    }
    return rows;
  }

  // ---- render -----------------------------------------------------------------------

  render() {
    this.pal = palette();
    const p = this.pal;
    const shown = this.shown();
    const ids = new Set(shown.map((s) => s.id));
    const { crew, parents } = this.crewSnapshot();
    const list = crew.filter((a) => ids.has(a.space));
    this.agentBy = new Map(list.map((a) => [a.address, a]));
    // A craft that leaves the view never reports the pointer leaving it.
    for (const k of this.hoverParts) if (!this.agentBy.has(k.slice(0, k.lastIndexOf("|")))) this.hoverParts.delete(k);
    if (this.hover && !this.agentBy.has(this.hover)) this.hover = null;
    this.cwd = new Map((this.demo ? [] : panes()).map((p) => [p.pane, p.cwd]));
    this.sync(list, parents, crew);
    this.rows = this.buildRows(shown, list);
    const tabs = new Map(shown.flatMap((s) => s.tabs ?? []).map((t) => [t.id, t]));
    this.renderedAt = Date.now();
    this.layerDirty = true;

    const root = v_flex().id("root").size_full().bg(p.bg).overflow_hidden()
      .when(Boolean(this.resizing), (el) => el.cursor_row_resize())
      .on_mouse_move((e, cx) => {
        if (!this.resizing) return;
        const z = Number(settings()?.zoom) || 1;
        this.resizeTo(e.position.y / z);
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => this.endResize(cx))
      .on_hover((hovered, cx) => { if (!hovered) this.endResize(cx); })
      .on_size_change((size, cx) => {
        const z = Number(settings()?.zoom) || 1;
        const next = { width: size.width / z, height: size.height / z };
        if (this.size && (Math.abs(next.width - this.size.width) > 0.5 || Math.abs(next.height - this.size.height) > 0.5) && !this.resizing) this.snapManifest();
        this.size = next;
        this.orbitCache = null;
        this.place(this.clock(), 0);
        cx.notify();
      });
    if (!this.size) return root;
    if (!this.cams.size && shown.length || this.consoleH(this.size.height) !== this.placedH) this.place(this.clock(), 0);
    const vp = this.viewport();

    return root
      .child(this.hud(shown, list))
      .child(this.cockpit(vp, shown, list, tabs))
      .child(this.manifest(list, tabs));
  }

  hud(shown, list) {
    const p = this.pal;
    const width = this.size?.width ?? 0;
    const tight = width < 620;
    const count = (s) => list.filter((a) => a.status === s).length;
    const stat = (n, label, color) => h_flex().gap(6).items_center()
      .child(div().w(6).h(6).bg(n ? color : p.border))
      .child(mono(11, n ? p.fg2 : p.fg3, 500).child(tight ? String(n) : `${n} ${label}`));
    const fleet = this.mode === "fleet" && !this.demo;
    const system = !fleet ? shown[0] ?? null : null;
    const following = !this.view || this.view === this.src.focused()?.space;
    const others = this.src.spaces().filter((s) => s.id !== system?.id);
    const chip = (s) => h_flex().id(`sys-${s.id}`).h(24).px(8).gap(6).items_center().rounded(4).border(1).border_color(p.hairline).cursor_pointer()
      .hover((st) => st.bg(p.surface2).border_color(p.border))
      .on_click((_e, cx) => this.setMode("system", s.id, cx))
      .child(div().w(6).h(6).bg(this.spaceColor(s.id)))
      .child(mono(10.5, p.fg2, 500).child(s.name.toUpperCase()))
      .when(s.status != null, (el) => el.child(div().w(6).h(6).bg(statusLook(p, s.status).mark)));
    const seg = (mode, label) => h_flex().id(`mode-${mode}`).h(22).px(8).items_center().cursor_pointer()
      .when(this.mode === mode, (el) => el.bg(p.surface3))
      .hover((st) => st.bg(p.surface2))
      .on_click((_e, cx) => this.setMode(mode, null, cx))
      .child(mono(10, this.mode === mode ? p.fg : p.fg3, 600).child(label));
    const title = fleet ? `FLEET · ${shown.length} ${shown.length === 1 ? "SYSTEM" : "SYSTEMS"}` : (system?.name ?? "NO SYSTEM").toUpperCase();
    return h_flex().h(HUD_H).flex_none().px(16).gap(12).items_center().justify_between().border_b(1).border_color(p.hairline).bg(p.bg)
      .child(h_flex().gap(10).items_center().min_w(0).overflow_hidden()
        .child(div().w(8).h(8).bg(p.accent).flex_none())
        .when(!tight, (el) => el.child(mono(12, p.fg, 600).child("FLIGHT DECK")).child(mono(12, p.fg3).child("//")))
        .child(mono(12, p.fg2, 500).truncate().child(title))
        .when(Boolean(this.demo), (el) => el.child(h_flex().h(20).px(6).items_center().rounded(4).border(1).border_color(p.border).flex_none()
          .child(mono(10, p.fg3, 600).child("DEMO DATA"))))
        .when(!fleet && !following, (el) => el.child(h_flex().id("follow").h(24).px(8).items_center().rounded(4).border(1).border_color(p.accent).cursor_pointer()
          .hover((st) => st.bg(p.surface2))
          .on_click((_e, cx) => this.setMode("system", null, cx))
          .child(mono(10.5, p.accent, 600).child("RETURN"))))
        .when(!fleet && others.length > 0 && width >= 820, (el) => el.child(div().w(1).h(16).bg(p.hairline).flex_none()).child(h_flex().gap(6).children(others.slice(0, 4).map(chip)))))
      .child(h_flex().gap(14).flex_none().items_center()
        .child(stat(count("working"), "IN ORBIT", p.accent))
        .child(stat(count("blocked"), "HOLDING", p.warning))
        .child(stat(count("done") + count("idle"), "LANDED", p.success))
        .when(!this.demo, (el) => el.child(h_flex().rounded(4).border(1).border_color(p.border).overflow_hidden()
          .child(seg("fleet", "FLEET")).child(seg("system", "SYSTEM")))));
  }

  cockpit(vp, shown, list, tabs) {
    const p = this.pal;
    const { yaw, pitch, zoom } = this.look;
    const planetOrbits = [...this.craft.values()].filter((c) => this.cams.has(c.space) && !this.orbitParent(c) && IN_FLIGHT.has(c.phase));
    const key = `${p.light ? 1 : 0}:${p.orbit}:${vp.w}x${vp.h}:${yaw}:${pitch}:${zoom}:${this.cells.map((c) => `${c.space.id}@${c.x},${c.y},${c.w},${c.h}`).join("|")}:${planetOrbits.map((c) => `${c.space}/${c.slot}@${c.r.toFixed(2)}`).sort().join(",")}`;
    if (!this.orbitCache || this.orbitCache.key !== key) {
      const build = (runs) => runs.filter((r) => r.length > 1).map((r) => {
        let path = PathBuilder.stroke(this.cells.length > 1 ? 1.2 : 1.5).dash_array(ORBIT_DOTS).move_to(r[0][0], r[0][1]);
        for (const pt of r.slice(1)) path = path.line_to(pt[0], pt[1]);
        return path.build();
      });
      const farColor = withAlpha(p.orbit, p.orbitFar);
      const nearColor = withAlpha(p.orbit, p.orbitNear);
      const rings = planetOrbits.map((c) => {
        const paths = orbitPaths(this.cams.get(c.space), this.orbit(c));
        return { far: build(paths.far), near: build(paths.near), farColor, nearColor };
      });
      this.orbitCache = { key, rings };
    }
    const layer = (path, color) => (path ? window.paint_path(path, color).absolute().left(0).top(0).w(vp.w).h(vp.h) : null);
    const farRings = this.orbitCache.rings.flatMap((r) => r.far.map((pt) => layer(pt, r.farColor)));
    const nearRings = this.orbitCache.rings.flatMap((r) => r.near.map((pt) => layer(pt, r.nearColor)));
    this.layerCtx = { vp, tabs };
    const starSide = Math.max(vp.w, vp.h);
    const moved = Math.abs(yaw - DEFAULT_VIEW.yaw) > 1e-3 || Math.abs(pitch - DEFAULT_VIEW.pitch) > 1e-3 || Math.abs(zoom - DEFAULT_VIEW.zoom) > 1e-3;
    return this.cockpitFrame(vp, shown, list, farRings, nearRings, starSide, moved);
  }

  // The moving part of the cockpit: moon rings and craft, drawn by `CraftLayer`.
  craftLayer() {
    if (!this.layerCtx || !this.size || !this.rows) return div();
    const p = this.pal ?? palette();
    const { vp, tabs } = this.layerCtx;
    const moonDur = { duration: this.dur, easing: "linear" };
    const moonPath = (run) => {
      let path = PathBuilder.stroke(1.2).dash_array(MOON_DOTS).move_to(run[0][0], run[0][1]);
      for (const pt of run.slice(1)) path = path.line_to(pt[0], pt[1]);
      return path.build();
    };
    const moonFar = withAlpha(p.orbit, p.moonFar);
    const moonNear = withAlpha(p.orbit, p.moonNear);
    const moonRings = (this.moonRings ?? []).map((m) => div().id(`moon-ring-${m.key}`).absolute()
      .left(m.x).top(m.y).w(m.w).h(m.h).opacity(m.opacity)
      .transition("left", moonDur).transition("top", moonDur).transition("opacity", moonDur)
      .children([...m.far.map((r) => [r, moonFar]), ...m.near.map((r) => [r, moonNear])]
        .filter(([r]) => r.length > 1)
        .map(([r, color]) => window.paint_path(moonPath(r), color).absolute().left(0).top(0).w(m.w).h(m.h))));
    const bodies = this.rows.filter((r) => r.kind === "agent").map((r) => this.body(r.a, tabs)).filter(Boolean);
    return div().absolute().left(0).top(0).w(vp.w).h(vp.h).children(moonRings).children(bodies);
  }

  cockpitFrame(vp, shown, list, farRings, nearRings, starSide, moved) {
    const p = this.pal;
    const artDir = p.light ? `${ASSET}/light` : ASSET;
    return div().id("cockpit").relative().w(vp.w).h(vp.h).flex_none().overflow_hidden().bg(p.spaceBg)
      .when(Boolean(this.press), (el) => el.cursor_grabbing())
      .when(!this.press, (el) => el.cursor_grab())
      .on_mouse_down("left", (e, cx) => {
        this.press = { x: e.position.x, y: e.position.y, yaw: this.look.yaw, pitch: this.look.pitch };
        this.dragged = false;
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (!this.press) return;
        const dx = e.position.x - this.press.x, dy = e.position.y - this.press.y;
        if (Math.hypot(dx, dy) > CLICK_SLOP_PX) this.dragged = true;
        if (!this.dragged) return;
        this.look = {
          ...this.look,
          yaw: this.press.yaw + dx * DRAG_RAD_PER_PX,
          pitch: Math.max(PITCH_MIN, Math.min(PITCH_MAX, this.press.pitch + dy * DRAG_RAD_PER_PX)),
        };
        this.place(this.clock(), 0);
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .on_hover((hovered, cx) => { if (!hovered && this.press) this.endDrag(cx); })
      .on_scroll_wheel((e, cx) => {
        const dy = Math.max(-60, Math.min(60, e.delta.y));
        this.look = { ...this.look, zoom: Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, this.look.zoom * Math.exp(-dy * 0.004))) };
        saveView(this.look);
        this.place(this.clock(), 0);
        cx.notify();
      })
      .child(image(`${artDir}/stars.svg`).absolute().left((vp.w - starSide) / 2).top((vp.h - starSide) / 2).w(starSide).h(starSide))
      .children(farRings)
      .children(this.cells.flatMap((cell) => this.planet(cell, list)))
      .children(nearRings)
      .child(this.layer)
      .child(this.readout(vp, shown, list))
      .child(this.viewControls(vp, moved))
      .when(shown.length === 0, (el) => el.child(v_flex().absolute().left(0).w(vp.w).top(vp.h / 2 - 20).items_center().gap(4)
        .child(mono(11, p.fg2, 600).child("NO SYSTEMS"))
        .child(sans(13, p.fg3).child("Open a repo as a space to start one."))))
      .when(shown.length === 1 && list.length === 0, (el) => el.child(v_flex().absolute().left(0).w(vp.w).top(this.cam.cy + this.cam.planetPx * this.planetOf(shown[0].id).size + 18).items_center().gap(4)
        .child(mono(11, p.fg2, 600).child("NO CREW IN THIS SYSTEM"))
        .child(sans(13, p.fg3).child("Start an agent in this space to launch it."))));
  }

  // One system's planet: its atmosphere in the space's color, a reticle on the shown space,
  // and its name under it. Click selects the space; a double-click opens it in System mode.
  planet(cell, list) {
    const p = this.pal;
    const cam = this.cams.get(cell.space.id);
    if (!cam) return [];
    const s = cell.space;
    const world = this.planetOf(s.id);
    const d = cam.planetPx * 2 * world.size;
    const art = d * world.extent;
    const color = this.spaceColor(s.id);
    const active = s.id === this.src.focused()?.space;
    const fleet = this.cells.length > 1;
    const crew = list.filter((a) => a.space === s.id).length;
    const atmo = d + Math.max(6, d * 0.08);
    const out = [
      div().absolute().left(cam.cx - atmo / 2).top(cam.cy - atmo / 2).w(atmo).h(atmo).rounded(atmo / 2)
        .border(active ? 2 : 1).border_color(withAlpha(color, active ? (p.light ? "dd" : "cc") : (p.light ? "70" : "55"))).bg(withAlpha(color, p.light ? "18" : "14")),
      image(`${ASSET}/planets/${world.file}.svg`).absolute().left(cam.cx - art / 2).top(cam.cy - art / 2).w(art).h(art),
    ];
    if (fleet && active) {
      // Thin corner brackets around the shown space's planet.
      const r = atmo + 14, arm = Math.max(6, Math.min(14, r * 0.18)), x0 = cam.cx - r / 2, y0 = cam.cy - r / 2;
      const corner = (left, topSide) => {
        let el = div().absolute().w(arm).h(arm).border_color(p.accent)
          .left(left ? x0 : x0 + r - arm).top(topSide ? y0 : y0 + r - arm);
        el = topSide ? el.border_t(1.5) : el.border_b(1.5);
        return left ? el.border_l(1.5) : el.border_r(1.5);
      };
      out.push(corner(true, true), corner(false, true), corner(true, false), corner(false, false));
    }
    if (fleet) {
      out.push(div().id(`planet-${s.id}`).absolute().left(cam.cx - d / 2).top(cam.cy - d / 2).w(d).h(d).rounded(d / 2).cursor_pointer()
        .on_click((e, cx) => {
          if (this.dragged || this.demo) return;
          if (e.click_count === 2) this.setMode("system", s.id, cx);
          else run("space.select", { id: s.id });
        }));
      const worst = ["blocked", "working", "done"].find((st) => list.some((a) => a.space === s.id && a.status === st));
      out.push(h_flex().absolute().left(cell.x).w(cell.w).top(Math.min(cam.cy + atmo / 2 + 8, cell.y + cell.h - 40)).justify_center()
        .child(h_flex().id(`planet-tag-${s.id}`).h(20).px(6).gap(6).items_center().rounded(3).bg(p.plateBg).cursor_pointer()
          .when(active, (el) => el.border(1).border_color(p.accent))
          .when(!active && Boolean(p.plateBorder), (el) => el.border(1).border_color(p.plateBorder))
          .on_click((_e, cx) => { if (!this.dragged) run("space.select", { id: s.id }); cx.notify(); })
          .child(div().w(7).h(7).bg(color))
          .child(mono(10.5, active ? p.fg : p.fg2, 600).child(s.name.toUpperCase()))
          .child(mono(10, p.fg3, 500).child(`${crew}`))
          .when(Boolean(worst), (el) => el.child(div().w(6).h(6).bg(statusLook(p, worst).mark)))));
    }
    return out;
  }

  endDrag(cx) {
    if (!this.press) return;
    this.press = null;
    saveView(this.look);
    this.wake?.();
    cx.notify();
  }

  viewControls(vp, moved) {
    const p = this.pal;
    const fleet = this.cells.length > 1;
    return h_flex().absolute().left(EDGE).bottom(EDGE).gap(10).items_center()
      .when(vp.w >= 480, (el) => el.child(mono(10, p.fg3, 500).child(fleet ? "DRAG TO TURN · SCROLL TO ZOOM · DOUBLE-CLICK A PLANET" : "DRAG TO TURN · SCROLL TO ZOOM")))
      .when(moved, (el) => el.child(h_flex().id("reset-view").h(22).px(8).items_center().rounded(4).border(1).border_color(p.border).bg(p.bg).cursor_pointer()
        .hover((st) => st.bg(p.surface2).border_color(p.borderActive))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.look = { ...DEFAULT_VIEW };
          saveView(this.look);
          this.place(this.clock(), 400);
          cx.notify();
        })
        .child(mono(10, p.fg2, 600).child("RESET VIEW"))));
  }

  readout(vp, shown, list) {
    const p = this.pal;
    const tabs = shown.flatMap((s) => s.tabs ?? []);
    const longest = list.reduce((m, a) => {
      const since = a.since ?? tabs.find((t) => t.id === a.tab)?.working_since;
      return a.status === "working" && since ? Math.max(m, (this.now ?? this.clock()) - since) : m;
    }, 0);
    const corner = (lines, left) => v_flex().absolute().top(EDGE).gap(2)
      .when(left, (el) => el.left(EDGE)).when(!left, (el) => el.right(EDGE).items_end())
      .children(lines.map(([t, c]) => mono(10, c, 500).child(t)));
    const worktrees = new Set(list.map((a) => this.worktree(a)?.path).filter(Boolean)).size;
    const system = shown[0];
    const left = this.cells.length > 1
      ? [[`SYSTEMS ${shown.length}`, p.fg3], [`WORKTREES ${worktrees}`, p.fg3]]
      : [[`SYS ${(system?.name ?? "").toUpperCase()}`, p.fg3], [`WT  ${worktrees}`, p.fg3]];
    return div().absolute().left(0).top(0).w(vp.w).h(vp.h)
      .child(corner(left, true))
      .child(corner([[`CREW ${list.length}`, p.fg3], [longest ? `T+${clock(longest)}` : "T+--:--", longest ? p.fg2 : p.fg3]], false));
  }

  label(a, tabs) {
    const session = piName(a.title, this.cwd?.get(a.pane));
    if (session) return session;
    if (/^π\s+-/.test(a.title ?? "")) return a.program?.name ?? "Pi";
    if (this.craft.get(a.address)?.parent) return (a.title || a.program?.name || a.address).trim();
    const tab = tabs.get(a.tab);
    const named = tab?.named && !/^\d+$/.test(tab.name) && tab.name !== this.worktree(a)?.branch;
    return (named ? tab.name : (a.title ?? "").replace(/^π\s+-\s+/, "") || a.program?.name || a.address).trim();
  }

  flightWord(a, c, tabs) {
    const p = this.pal ?? palette();
    const own = this.spaceColor(c.space); // the planet label's color, so a craft reads as its system's
    if (c.phase === "launch") return ["LAUNCH", own];
    if (c.phase === "land") return ["DESCENT", p.fg2];
    if (a.status === "working") {
      const since = a.since ?? tabs.get(a.tab)?.working_since;
      return [since ? `ORBIT T+${clock((this.now ?? this.clock()) - since)}` : "ORBIT", own];
    }
    if (a.status === "blocked") return ["HOLD · NEEDS YOU", p.warning];
    if (a.status === "done") return ["LANDED", p.success];
    return ["DOCKED", p.fg3];
  }

  meta(tel) {
    const model = tel?.model ? tel.model.toUpperCase() : "MODEL --";
    const ctx = tel?.ctx != null ? `CTX ${Math.round(tel.ctx * 100)}%` : "CTX --";
    return `${model} · ${ctx}`;
  }

  body(a, tabs) {
    const p = this.pal ?? palette();
    const c = this.craft.get(a.address);
    const f = c && this.frame.get(a.address);
    if (!f || !this.cams.has(c.space)) return null;
    // A sub-agent shows only while it flies: once it has landed it leaves the view (the
    // manifest still lists it). Full agents keep their docked marker on the planet.
    if (c.parent && c.phase === "parked") { c.shown = false; return null; }
    c.shown = true;
    const dur = { duration: this.dur, easing: "linear" };
    const box = f.s + 10;
    const tel = this.telemetry.get(a.address);
    const glyph = c.parent ? "sat" : modelLook(tel?.model, a.app ?? a.program?.key).glyph;
    const artDir = p.light ? `${ASSET}/light` : ASSET;
    const lit = this.hover === a.address || a.focused;
    // Rings hold still: a spin or pulse redraws the whole window about 30 times a second
    // (herdr-app#413), which delays terminal echo while typing. Color alone shows the phase.
    let ring;
    if (c.phase === "launch" || c.phase === "orbit") {
      ring = svg(`${ASSET}/ring.svg`).absolute().left(0).top(0).size_full().text_color(this.spaceColor(c.space));
    } else if (c.phase === "hold") {
      ring = svg(`${ASSET}/ring.svg`).absolute().left(0).top(0).size_full().text_color(p.warning);
    } else if (c.phase === "land") {
      ring = svg(`${ASSET}/ring.svg`).absolute().left(0).top(0).size_full().text_color(p.border);
    } else {
      ring = svg(`${ASSET}/ring.svg`).absolute().left(0).top(0).size_full().text_color(a.status === "done" ? p.success : p.border);
    }
    const [word, wordColor] = this.flightWord(a, c, tabs);
    const cell = this.cells.find((x) => x.space.id === c.space);
    const flip = f.x > (cell ? cell.x + cell.w * 0.7 : (this.size?.width ?? 0) * 0.7);
    const name = this.label(a, tabs).toUpperCase();
    const wt = this.worktree(a);
    const hue = this.hue(c);
    // Docked craft crowd the planet's face, so their tags show on hover only. With several
    // systems on screen, tags stay small.
    const quiet = c.phase === "parked" && !lit;
    const small = this.cells.length > 1;
    const max = small ? 18 : 24;
    const focus = (_e, cx) => { if (this.dragged || this.demo) return; run("agent.focus", { terminal: a.host ?? a.address }); cx.notify(); };
    const tag = v_flex().id(`craft-tag-${a.address}`).absolute().top(box / 2 - (c.parent ? 15 : 22)).gap(1).when(quiet, (el) => el.opacity(0)).px(5).py(2).rounded(2).bg(p.plateBg)
      .when(Boolean(p.plateBorder), (el) => el.border(1).border_color(p.plateBorder))
      .when(!flip, (el) => el.left(box + 10)).when(flip, (el) => el.right(box + 10).items_end())
      .child(mono(c.parent || small ? 9.5 : 10.5, lit ? p.fg : c.parent ? p.fg2 : p.fg, 600).child(name.length > max ? `${name.slice(0, max - 1)}…` : name))
      .when(!c.parent || lit, (el) => el.child(mono(9.5, wordColor, 500).child(word)))
      .when(Boolean(wt) && !c.parent && (lit || !small), (el) => el.child(mono(9.5, hue, 500).child(`⎇ ${wt.branch}`)))
      .when(!c.parent && (lit || !small), (el) => el.child(mono(9.5, p.fg3, 500).child(this.meta(tel))))
      // A shown tag is part of the target; a hidden one (a docked craft's) isn't, so the
      // planet's face doesn't light up tags you can't see.
      .when(!quiet, (el) => el.cursor_pointer()
        .on_hover((hovered, cx) => this.setHover(a.address, "tag", hovered, cx))
        .on_click(focus));
    // A halo HALO px wider than the glyph on each side, so small craft are easy to catch.
    const HALO = 8;
    const halo = div().id(`craft-halo-${a.address}`).absolute().left(-HALO).top(-HALO).w(box + 2 * HALO).h(box + 2 * HALO).rounded((box + 2 * HALO) / 2)
      .cursor_pointer()
      .on_hover((hovered, cx) => this.setHover(a.address, "halo", hovered, cx))
      .on_click(focus);
    const leaderColor = c.parent ? p.border : withAlpha(hue, lit ? "ff" : p.orbitNear);
    const leader = div().absolute().top(box / 2).h(1).w(8).bg(leaderColor).when(quiet, (el) => el.opacity(0))
      .when(!flip, (el) => el.left(box + 1)).when(flip, (el) => el.right(box + 1));
    return div().id(`craft-${a.address}`).absolute()
      .left(f.x - box / 2).top(f.y - box / 2).w(box).h(box).p(5).opacity(f.opacity)
      .transition("left", dur).transition("top", dur).transition("width", dur).transition("height", dur).transition("opacity", dur)
      .child(halo)
      .child(image(`${artDir}/${glyph}.svg`).size_full())
      .child(ring)
      .child(leader)
      .child(tag);
  }

  // A craft is hovered while the pointer is on any of its parts. Entering the tag can land
  // before or after leaving the halo, so each part reports alone and the craft stays lit
  // until the last one is left.
  setHover(address, part, hovered, cx) {
    const key = `${address}|${part}`;
    if (hovered) { this.hoverParts.add(key); this.hover = address; }
    else {
      this.hoverParts.delete(key);
      if (this.hover === address && ![...this.hoverParts].some((k) => k.startsWith(`${address}|`))) {
        const next = [...this.hoverParts].pop();
        this.hover = next ? next.slice(0, next.lastIndexOf("|")) : null;
      }
    }
    // A craft's halo and tag live in the craft layer; the manifest row in the whole view.
    cx.notify();
    this.deckDirty = true;
    this.wake?.();
  }

  ctxMeter(ctx) {
    const p = this.pal;
    const known = ctx != null;
    const color = known && ctx >= 0.8 ? p.advisory : p.fg2;
    return h_flex().w(92).flex_none().gap(6).items_center()
      .child(div().w(48).h(4).rounded(2).bg(p.surface3).child(div().h(4).rounded(2).w(known ? Math.max(2, 48 * ctx) : 0).bg(color)))
      .child(mono(10.5, known ? color : p.fg3, 500).child(known ? `${Math.round(ctx * 100)}%` : "--"));
  }

  manifest(list, tabs) {
    const p = this.pal;
    const h = this.consoleH(this.size.height);
    const narrow = this.size.width < 560;
    const collapsed = this.manifest_.collapsed;
    const toggle = h_flex().id("manifest-toggle").h(22).px(8).items_center().rounded(4).border(1).border_color(p.border).cursor_pointer()
      .hover((st) => st.bg(p.surface2).border_color(p.borderActive))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.manifest_ = collapsed ? { collapsed: false, height: null } : { ...this.manifest_, collapsed: true };
        saveManifest(this.manifest_);
        this.place(this.clock(), 0);
        cx.notify();
      })
      .child(mono(10, p.fg2, 600).child(collapsed ? "EXPAND" : "COLLAPSE"));
    const grip = div().absolute().left(0).top(4).w_full().flex().justify_center()
      .child(div().w(36).h(3).rounded(2).bg(this.resizing ? p.fg2 : p.border));
    const header = h_flex().id("manifest-head").relative().h(MANIFEST_HEAD).flex_none().px(16).gap(12).items_center().justify_between()
      .when(!collapsed, (el) => el.border_b(1).border_color(p.hairline))
      .cursor_row_resize()
      .hover((st) => st.bg(p.surface2))
      .on_mouse_down("left", (e, cx) => {
        const z = Number(settings()?.zoom) || 1;
        this.resizing = { y0: e.position.y / z, h0: this.consoleH(this.size.height) };
        cx.notify();
      })
      .child(grip)
      .child(mono(11, p.fg2, 600).child("CREW MANIFEST"))
      .child(h_flex().gap(12).items_center()
        .child(mono(10.5, p.fg3, 500).child(list.length === 1 ? "1 CRAFT" : `${list.length} CRAFT`))
        .child(toggle));
    const badge = (status) => {
      const st = statusLook(p, status);
      return h_flex().h(24).pl(4).pr(8).gap(4).items_center().rounded(4).bg(st.bg).flex_none()
        .child(div().w(16).h(16).flex().items_center().justify_center().child(div().w(6).h(6).bg(st.mark)))
        .child(sans(12, st.text, 600).child(st.badge));
    };
    const spaceHead = (r) => h_flex().id(`mh-${r.s.id}`).h(HEAD_H).flex_none().px(16).gap(8).items_center().bg(p.bg).cursor_pointer()
      .hover((st) => st.bg(p.surface2))
      .on_click((_e, cx) => { if (!this.demo) run("space.select", { id: r.s.id }); cx.notify(); })
      .child(div().w(7).h(7).bg(this.spaceColor(r.s.id)))
      .child(mono(10.5, r.s.id === this.src.focused()?.space ? p.fg : p.fg2, 600).child(r.s.name.toUpperCase()))
      .child(mono(10, p.fg3, 500).child(`${r.count} CRAFT`));
    const wtHead = (r) => {
      const wtColor = r.wt.color ? (p.light ? legibleOnLight(r.wt.color) : r.wt.color) : null;
      return h_flex().h(HEAD_H).flex_none().pl(28).pr(16).gap(7).items_center()
        .child(div().w(7).h(7).rounded(4).bg(wtColor ?? p.fg3))
        .child(mono(10.5, wtColor ?? p.fg2, 500).truncate().child(r.wt.branch ?? base(r.wt.path)))
        .when(r.wt.main, (el) => el.child(mono(9.5, p.fg3, 500).child("MAIN")));
    };
    const row = (r) => {
      const a = r.a;
      const lit = this.hover === a.address;
      const since = a.since ?? tabs.get(a.tab)?.working_since;
      return h_flex().id(`row-${a.address}`).h(ROW_H).flex_none().px(16).gap(12).items_center().cursor_pointer()
        .when(lit || a.focused, (el) => el.bg(p.surface3))
        .hover((st) => st.bg(p.surface3))
        .on_hover((hovered, cx) => this.setHover(a.address, "row", hovered, cx))
        .on_click((_e, cx) => { if (this.demo) return; run("agent.focus", { terminal: a.host ?? a.address }); cx.notify(); })
        .child(mono(10.5, p.fg3, 500).w(r.sub ? 40 : 24).flex_none().child(r.sub ? `  └ ${String(r.n).padStart(2, "0")}` : String(r.n).padStart(2, "0")))
        .child(div().w(104).flex_none().child(badge(a.status)))
        .child(sans(13, p.fg, 500).flex_1().min_w(0).truncate().child(this.label(a, tabs)))
        .when(!narrow, (el) => el.child(mono(10.5, p.fg3, 500).flex_none()
          .child((this.telemetry.get(a.address)?.model ?? a.program?.name ?? a.app ?? "AGENT").toUpperCase())))
        .child(this.ctxMeter(this.telemetry.get(a.address)?.ctx))
        .child(mono(11, a.status === "working" ? p.fg2 : p.fg3, 500).w(64).flex_none().text_right()
          .child(a.status === "working" && since ? `T+${clock((this.now ?? this.clock()) - since)}` : "--:--"));
    };
    const draw = (r) => (r.kind === "space" ? spaceHead(r) : r.kind === "worktree" ? wtHead(r) : row(r));
    return v_flex().h(h).flex_none().bg(p.surface).border_t(1).border_color(p.hairline).overflow_hidden()
      .child(header)
      .when(!collapsed, (el) => el.child(v_flex().id("manifest-rows").flex_1().min_h(0).overflow_y_scrollbar()
        .children(this.rows.map(draw))
        .when(list.length === 0, (el) => el.child(div().px(16).py(12).child(sans(13, p.fg3).child("No agents in view."))))));
  }
}
