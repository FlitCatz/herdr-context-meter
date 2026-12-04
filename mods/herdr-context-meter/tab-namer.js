// Timer and persisted naming behavior ported from FlitCatz/herdr-tab-namer at 96cb4e5.
import { createHash } from "crypto";
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { spaces, panes, terminals, exec, run, shared, setShared, props, readTextFile, home } from "herdr";
import { FIRSTMATE_HOME, FIRSTMATE_TASK, agentTabs, countNamed, formatHomeTag, parseBacklog, reconcile, taskId } from "./naming.js";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {import("./naming.js").AgentTab} AgentTab */
/** @typedef {import("./naming.js").Tasks} Tasks */
/** @typedef {{ id: string | null, tasks: Tasks, readAt: number, loading: boolean }} Backlog */

// Shared (persisted) state, so on/off and the names this mod set survive restarts
// and every copy of the button agrees.
const ENABLED = "herdr-tab-namer.enabled";
const OWNED = "herdr-tab-namer.owned";

// Mod timers keep running while hidden, so the reconcile tick stays gentle. Herdr's
// live data re-renders the count on its own; only renaming waits for the tick.
const TICK_MS = 4000;
const BACKLOG_MS = 15000;

/** @param {unknown} value */
function homePath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const path = value.trim().replace(/\/+$/, "");
  if (!path) return null;
  return path === "~" || path.startsWith("~/") ? home() + path.slice(1) : path;
}

function firstmateHomes() {
  const settings = props();
  const homes = Array.isArray(settings?.firstmate_homes) ? settings.firstmate_homes : [];
  const singleHome = homePath(settings?.firstmate_home) ?? homePath(settings?.home);
  return new Set([singleHome, ...homes.map(homePath)].filter((path) => path !== null));
}

/**
 * Resolves Firstmate's `firstmate.home` tag for `homeDir`, matching
 * `bin/fm-backend-hometag-lib.sh`. Returns null when `homeDir` cannot be verified.
 * @param {string} homeDir
 * @returns {Promise<string | null>}
 */
async function resolveHomeId(homeDir) {
  let root;
  try {
    const res = await exec("pwd", ["-P"], { cwd: homeDir });
    if (res.code !== 0) return null;
    root = res.stdout.trim();
  } catch {
    return null;
  }
  if (!root) return null;
  let marker = null;
  try {
    marker = await readTextFile(`${homeDir}/.fm-secondmate-home`);
  } catch { /* absent or unreadable -> primary home prefix */ }
  const hash8 = String(createHash("sha256").update(root).digest("hex")).slice(0, 8);
  return formatHomeTag(marker, hash8);
}

function tabsFrom(spaceList = spaces(), paneList = panes(), terminalList = terminals()) {
  // Herdr types a terminal as an open record; every one carries the `address` Terminal needs.
  const list = /** @type {import("./naming.js").Terminal[]} */ (/** @type {unknown} */ (terminalList));
  return agentTabs(spaceList, paneList, list);
}

export class TabNamer {
  /** @param {Context} cx */
  constructor(cx) {
    /** @type {Record<string, import("./naming.js").Sent>} */
    this.pending = {};
    /** @type {Map<string, Backlog>} */
    this.backlogs = new Map();
    cx.timer.every(TICK_MS, (cx) => this.tick(cx, false));
    this.tick(cx, false);
  }

  /** Absent means on: a fresh install starts naming with the window. */
  enabled() {
    return shared(ENABLED) !== false;
  }

  /**
   * @param {Context} cx
   * @param {boolean} force a click, which also means on (its setShared may not read back yet)
   */
  tick(cx, force) {
    if (!force && !this.enabled()) return;
    const tabs = tabsFrom();
    const homeDirs = firstmateHomes();
    for (const dir of this.backlogs.keys()) if (!homeDirs.has(dir)) this.backlogs.delete(dir);
    const taskLabels = tabs.map((t) => t.terminal?.labels).filter((l) => l?.[FIRSTMATE_TASK]);
    if (taskLabels.length) {
      for (const dir of homeDirs) {
        let backlog = this.backlogs.get(dir);
        if (!backlog) {
          backlog = { id: null, tasks: new Map(), readAt: 0, loading: false };
          this.backlogs.set(dir, backlog);
        }
        const age = Date.now() - backlog.readAt;
        const unknown = !backlog.id || taskLabels.some((l) =>
          l[FIRSTMATE_HOME] === backlog.id && !backlog.tasks.has(taskId(l[FIRSTMATE_TASK]))
        );
        if (force || age > BACKLOG_MS || (unknown && age > TICK_MS)) this.loadBacklog(cx, dir, backlog);
      }
    }
    this.apply(tabs, force);
  }

  /**
   * @param {Context} cx
   * @param {string} homeDir
   * @param {Backlog} backlog
   */
  loadBacklog(cx, homeDir, backlog) {
    if (backlog.loading) return;
    backlog.loading = true;
    backlog.readAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const homeId = await resolveHomeId(homeDir);
        let text = null;
        try { text = await readTextFile(`${homeDir}/data/backlog.md`); } catch { /* keep cached tasks */ }
        if (this.backlogs.get(homeDir) !== backlog) return;
        backlog.id = homeId;
        // Known tasks are kept: one that leaves the backlog keeps its name while its terminal
        // lives, and a missing or unreadable backlog changes nothing.
        const parsed = parseBacklog(text);
        if (parsed) for (const [id, task] of parsed) backlog.tasks.set(id, task);
        if (this.enabled()) this.apply(tabsFrom(), false);
        cx.notify();
      } finally {
        backlog.loading = false;
      }
    });
  }

  /**
   * @param {AgentTab[]} tabs
   * @param {boolean} force
   */
  apply(tabs, force) {
    const owned = /** @type {Record<string, import("./naming.js").Owned>} */ (shared(OWNED) ?? {});
    const tabIds = new Set(spaces().flatMap((s) => s.tabs.map((t) => t.id)));
    /** @type {Map<string, Tasks | null>} */
    const tasksByHome = new Map();
    // A tag shared by two backlogs cannot establish which one owns a terminal.
    for (const { id, tasks } of this.backlogs.values()) {
      if (id) tasksByHome.set(id, tasksByHome.has(id) ? null : tasks);
    }
    const next = reconcile(tabs, {
      owned,
      pending: this.pending,
      tasksByHome,
      now: Date.now(),
      tabIds,
      force,
    });
    for (const r of next.renames) run("tab.rename", { id: r.id, name: r.name });
    this.pending = next.pending;
    if (JSON.stringify(next.owned) !== JSON.stringify(owned)) setShared(OWNED, next.owned);
  }

  /**
   * @param {Record<string, import("gpui-kit").Color>} t
   * @param {boolean} rail
   * @param {ReturnType<typeof spaces>} spaceList
   * @param {ReturnType<typeof panes>} paneList
   * @param {ReturnType<typeof terminals>} terminalList
   */
  control(t, rail, spaceList, paneList, terminalList) {
    const on = this.enabled();
    const { named, total } = countNamed(tabsFrom(spaceList, paneList, terminalList));
    const tip = on
      ? `Tab namer is on: ${named} of ${total} agent tabs named. Click to re-apply names, right-click to turn it off.`
      : `Tab namer is off: ${named} of ${total} agent tabs named. Click to turn it on, or right-click to turn it on for the next refresh.`;
    return (rail ? v_flex() : h_flex())
      .id("tab-namer")
      .when(rail, (el) => el.w_full().min_w(0))
      .gap(rail ? 1 : 4)
      .flex_none()
      .items_center()
      .justify_center()
      .text_size(rail ? 13 : 11)
      .text_color(t.dim)
      .when(!on, (el) => el.opacity(0.65))
      .hover((s) => s.text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        setShared(ENABLED, !on);
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (!on) setShared(ENABLED, true);
        this.tick(cx, true);
        cx.notify();
      })
      .child(svg("mods/herdr-context-meter/tab-namer.svg").size(14).flex_none())
      .child(div().max_w_full().truncate().child(`${named}/${total}`));
  }
}
