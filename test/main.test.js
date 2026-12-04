import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// main.js imports Herdr's runtime modules, which only exist inside the app: answer them with stubs.
const EL_STUB = `function el(kind) {
  const node = { kind, props: {}, kids: [] };
  const api = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => {
        if (prop === "child") target.kids.push(args[0]);
        else if (prop === "children") target.kids.push(...args[0]);
        else if (prop === "when") { if (args[0]) args[1](api); }
        else if (prop === "on_mouse_down") target.props["on_mouse_down_" + args[0]] = args[1];
        else target.props[String(prop)] = args.length <= 1 ? args[0] : args;
        return api;
      };
    },
  });
  return api;
}`;
const HERDR_NAMES = ["exec", "hc", "home", "terminals", "panes", "focused", "spaces", "run", "theme", "shared",
  "setShared", "setAgentOrder", "openOverlay", "closeOverlay", "props", "readTextFile", "window", "layout", "layoutOptions", "placement"];
const STUBS = {
  "gpui-kit": `export class View {}; ${EL_STUB} export const div = () => el("div"); export const image = () => el("image"); export const svg = (path) => el("svg").path(path);`,
  "gpui-base": `${EL_STUB} ${["v_flex", "h_flex"].map((n) => `export const ${n} = () => el("${n}");`).join(" ")}`,
  herdr: `${HERDR_NAMES.map((n) => `export const ${n} = (...a) => globalThis.__herdrMock?.${n}?.(...a);`).join(" ")} export const agents = () => globalThis.__herdrMock?.agents?.() ?? []; export const checking = () => globalThis.__checking === true;`,
};
const hooks = `const STUBS = ${JSON.stringify(STUBS)};
export function resolve(specifier, context, next) {
  if (specifier in STUBS) return { url: "stub:" + specifier, shortCircuit: true };
  return next(specifier, context);
}
export function load(url, context, next) {
  if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
  return next(url, context);
}`;
register("data:text/javascript," + encodeURIComponent(hooks));

const { default: Agents, clean, title } = await import("../mods/herdr-context-meter/main.js");

/** @param {Record<string, string>} saved */
function runInit(saved) {
  const store = { ...saved };
  const removed = [];
  globalThis.localStorage = {
    getItem: (/** @type {string} */ k) => store[k] ?? null,
    setItem: (/** @type {string} */ k, /** @type {string} */ v) => { store[k] = v; },
    removeItem: (/** @type {string} */ k) => { delete store[k]; removed.push(k); },
  };
  const timers = [];
  let polls = 0;
  const cx = { timer: { every: (/** @type {number} */ ms) => timers.push(ms) }, spawn: () => polls++, notify: () => {} };
  const view = new Agents();
  view.init({}, cx);
  return { view, timers, polls, removed, store };
}

test("clean drops a status glyph and its separator", () => {
  assert.equal(clean("✦  Working"), "Working");
  assert.equal(clean("⠋ - Thinking"), "Thinking");
  assert.equal(clean(null), "");
});

test("clean keeps a title that starts with an opening bracket or quote", () => {
  assert.equal(clean("[web] login"), "[web] login");
  assert.equal(clean("“quoted” plan"), "“quoted” plan");
  assert.equal(clean("✦ [web] login"), "[web] login");
});

test("clean strips Codex's blinking [ ! ] / [ . ] mark", () => {
  assert.equal(clean("[ ! ] fix login"), "fix login");
  assert.equal(clean("[ . ] fix login"), "fix login");
});

test("clean preserves leading emojis while stripping spinners and known status marks", () => {
  assert.equal(clean("🔴 login"), "🔴 login");
  assert.equal(clean("✦ 🔴 login"), "🔴 login");
  assert.equal(clean("⠋ - 🔴 login"), "🔴 login");
  assert.equal(clean("❤️ deploy"), "❤️ deploy");
  assert.equal(clean("✦ ❤️ deploy"), "❤️ deploy");
  assert.equal(clean("#️⃣ tags"), "#️⃣ tags");
  assert.equal(clean("*️⃣ notes"), "*️⃣ notes");
  assert.equal(clean("[ ! ] 🔴 login"), "🔴 login");
  assert.equal(clean("✋ Waiting"), "Waiting");
  assert.equal(clean("⏳ Thinking"), "Thinking");
  assert.equal(clean("⏳️ Thinking"), "Thinking");
});

test("title uses a telling live title, but not one that is the terminal's own id or address", () => {
  const tab = { name: "shell", named: false };
  assert.equal(title(tab, { terminal: "t_1", title: "fix login" }), "fix login");
  assert.equal(title(tab, { terminal: "t_1", title: "t_1" }), "shell");
  assert.equal(title(tab, { address: "a_9", title: "✦ a_9" }), "shell");
});

test("init survives corrupt saved values", () => {
  for (const [changed, pins] of [["{not json", "[oops"], ["[1,2]", '{"a":1}'], ["null", "null"], ['"text"', '"text"']]) {
    const { view } = runInit({ changed, pins });
    assert.deepEqual(view.changed, {}, changed);
    assert.deepEqual(view.pendingPins, [], pins);
  }
});

test("init keeps valid saved values", () => {
  const { view, removed } = runInit({ changed: '{"a":{"s":"idle","at":1}}', pins: '["a"]' });
  assert.deepEqual(view.changed, { a: { s: "idle", at: 1 } });
  assert.deepEqual(view.pendingPins, ["a"]);
  assert.deepEqual(removed, []);
});

test("init registers meter and refresh timers normally, and skips both while Herdr is checking the mod", () => {
  globalThis.__checking = false;
  const live = runInit({});
  assert.deepEqual(live.timers, [5000, 30000]);
  assert.equal(live.polls, 1);
  globalThis.__checking = true;
  try {
    const checked = runInit({});
    assert.deepEqual(checked.timers, []);
    assert.equal(checked.polls, 0);
  } finally {
    delete globalThis.__checking;
  }
});

/**
 * Find the first element node whose props match `pred`, returning `[node, parent]`.
 * @param {any} node
 * @param {(n: any) => boolean} pred
 * @param {any} [parent]
 * @returns {[any, any] | null}
 */
function findEl(node, pred, parent = null) {
  if (!node || typeof node !== "object") return null;
  if (pred(node)) return [node, parent];
  for (const child of node.kids ?? []) {
    const found = findEl(child, pred, node);
    if (found) return found;
  }
  return null;
}

function tabNamerFixture() {
  const saved = new Map();
  const timers = new Map();
  const renames = [];
  const overlays = [];
  const files = [];
  const commands = [];
  const jobs = [];
  const tab = { id: "tab1", name: "1", named: false };
  const terminal = { address: "t1", name: "Review notes" };
  const panes = [{ tab: tab.id, terminal: terminal.address, status: "working" }];
  const spaces = [{ tabs: [tab] }];
  const terminals = [terminal];
  const theme = { border: "#333333", done: "#589374", blocked: "#b3786b", foreground: "#dddddd", dim: "#888888" };
  const cx = {
    timer: { every: (ms, fn) => timers.set(ms, [...(timers.get(ms) ?? []), fn]) },
    spawn: (fn) => jobs.push(fn),
    notify: () => {},
    stop_propagation: () => {},
  };
  let width = 268;
  let viewProps = {};
  let rows = [];
  const view = (options = {}, { checking = false, px = 268, agents = [], context = cx } = {}) => {
    viewProps = options;
    width = px;
    rows = agents;
    globalThis.__checking = checking;
    const agentsView = new Agents();
    agentsView.init(options, context);
    return agentsView;
  };
  globalThis.localStorage = { getItem: () => null, removeItem: () => {}, setItem: () => {} };
  globalThis.__herdrMock = {
    props: () => viewProps,
    agents: () => rows,
    home: () => "/example",
    layout: () => ({ id: "sidebar", size: { px: width } }),
    theme: () => theme,
    spaces: () => spaces,
    terminals: () => terminals,
    panes: () => panes,
    shared: (key) => saved.get(key),
    setShared: (key, value) => saved.set(key, value),
    openOverlay: (overlay) => overlays.push(overlay),
    run: (name, args) => { if (name === "tab.rename") renames.push(args); },
    exec: async (...args) => {
      commands.push(args);
      return { code: 0, stdout: "/fictional/mate\n" };
    },
    readTextFile: async (path) => {
      files.push(path);
      if (path.endsWith(".fm-secondmate-home")) return "demo\n";
      return "- [ ] example - notebook: Prepare demo (repo: notebook)";
    },
  };
  return {
    view, cx, jobs, timers, renames, files, commands, overlays, saved, spaces, panes, terminals, tab, terminal, theme,
    resize: (px) => { width = px; },
    tick: () => { for (const fn of timers.get(4000) ?? []) fn(cx); },
    element: (tree, id) => findEl(tree, (node) => node.props?.id === id),
  };
}

test("only opted-in Usage views attach to one feed and hand it off on close", async (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const now = Date.parse("2026-11-12T01:30:00Z");
  t.mock.method(Date, "now", () => now);
  const report = (data) => ({ code: 0, stdout: JSON.stringify(data) });
  globalThis.__herdrMock.exec = async (...args) => {
    f.commands.push(args);
    if (args[0] === "quota-axi") return report({
      generatedAt: new Date(now).toISOString(),
      providers: [{ provider: "claude", state: { status: "fresh" }, windows: [
        { id: "five_hour", percentRemaining: 22, resetsAt: new Date(now + 3600000).toISOString() },
        { id: "model:fable", percentRemaining: 77 },
      ] }],
    });
    assert.equal(args[0], "codex-multi-auth");
    return report({ accounts: [
      { index: 0, label: "Example (ex***@***.com)", current: true, quota: {
        updatedAt: now - 46 * 60000,
        primary: { usedPercent: 12, windowMinutes: 300, resetAtMs: now - 60000 },
        secondary: { usedPercent: 95, windowMinutes: 10080, resetAtMs: now + 3600000 },
      } },
      { index: 1, enabled: false },
    ] });
  };
  Object.assign(f.theme, { chrome: "chrome", dim: "dim", muted: "muted", accent: "accent", working: "working", blocked: "blocked" });

  function context() {
    const tasks = [];
    const polls = [];
    const watchers = [];
    const timer = (kind) => (ms, fn, options) => {
      const task = { kind, ms, fn, options, cancelled: false, cancel() { this.cancelled = true; } };
      tasks.push(task);
      return task;
    };
    const cx = {
      timer: { every: timer("every"), after: timer("after") },
      spawn(fn, options) {
        if (options?.owner === null) polls.push(fn(cx));
        else watchers.push(fn(cx));
      },
      notify() {},
      tasks, polls, watchers,
    };
    return cx;
  }

  const options = { part: "usage", tab_namer: true };
  const checkCx = context();
  const checked = f.view(options, { checking: true, context: checkCx });
  const checkedTree = checked.render(checkCx);
  const [rows] = f.element(checkedTree, "usage-rows") ?? [];
  assert.ok(rows);
  assert.deepEqual(rows.kids.map((row) => row.props.id), ["usage-claude", "usage-fable", "usage-codex", "usage-gemini"]);
  assert.equal(rows.kids[0].props.tooltip, "Claude: reading…");
  assert.deepEqual([checkCx.tasks, checkCx.polls, checkCx.watchers, f.commands], [[], [], [], []]);
  checked.close();

  const firstCx = context();
  const secondCx = context();
  const first = f.view(options, { context: firstCx });
  const second = f.view(options, { context: secondCx });
  t.after(() => { first.close(); second.close(); });
  await Promise.all(firstCx.polls);
  assert.deepEqual(f.commands, [
    ["quota-axi", ["--provider", "claude,agy", "--full", "--json", "--no-credential-refresh", "--max-age", "60s"], { timeout: 30000 }],
    ["codex-multi-auth", ["limits", "--json", "--refresh"], { timeout: 180000 }],
  ]);
  assert.deepEqual(firstCx.tasks.map(({ ms, options }) => [ms, options]), [
    [120000, { owner: null }], [360000, { owner: null }], [60000, { owner: null }],
  ]);
  assert.deepEqual([secondCx.tasks, secondCx.polls], [[], []]);
  assert.deepEqual(f.renames, []);
  assert.deepEqual(f.files, []);

  const tree = second.render(secondCx);
  assert.equal(f.element(tree, "ag-list"), null);
  assert.equal(f.element(tree, "tab-namer"), null);
  assert.equal(tree.props.bg, "chrome");
  assert.equal(tree.props.border_t, 1);
  assert.equal(tree.props.border_color, f.theme.border);
  const [head] = f.element(tree, "usage-head");
  assert.deepEqual([head.props.h, head.props.px, head.props.gap], [36, 14, 6]);
  const [liveRows] = f.element(tree, "usage-rows");
  assert.deepEqual(liveRows.kids.map((row) => row.props.id), [
    "usage-claude", "usage-fable", "usage-codex:0", "usage-codex:1", "usage-gemini",
  ]);
  const [claude, fable, activeCodex, disabledCodex, gemini] = liveRows.kids;
  const elementWithText = (row, label) => findEl(row, (el) => el.kids?.includes(label))?.[0];
  assert.equal(elementWithText(claude, "22%").props.text_color, "working");
  assert.equal(elementWithText(claude, "1h00m").props.text_color, "dim");
  assert.ok(elementWithText(fable, "–"));
  assert.ok(elementWithText(fable, "77%"));
  assert.equal(elementWithText(activeCodex, "5%").props.text_color, "blocked");
  assert.ok(elementWithText(activeCodex, "reset"));
  assert.ok(findEl(activeCodex, (el) => el.props?.size === 5 && el.props?.bg === "accent"));
  assert.match(activeCodex.props.tooltip, /^Example \(ex\*\*\*@\*\*\*\.com\), in use\./);
  assert.match(disabledCodex.props.tooltip, /^Codex 2, disabled: unavailable/);
  assert.ok(elementWithText(gemini, "unavailable"));

  for (const width of [44, 259]) {
    tree.props.on_size_change({ width, height: 226 }, secondCx);
    const rail = second.render(secondCx);
    assert.equal(f.element(rail, "usage-head"), null);
    const [row] = f.element(rail, "usage-codex:0");
    for (const text of ["C1", "5%", "46m"]) assert.ok(elementWithText(row, text));
    assert.equal(row.props.min_h, 26);
  }
  tree.props.on_size_change({ width: 260, height: 226 }, secondCx);
  assert.ok(f.element(second.render(secondCx), "usage-head"));

  first.close();
  await Promise.all(firstCx.watchers);
  assert.ok(firstCx.tasks.every((task) => task.cancelled));
  const [quotaWait, codexWait, redraw] = secondCx.tasks;
  assert.equal(secondCx.tasks.length, 3);
  assert.deepEqual([quotaWait.kind, codexWait.kind, redraw.kind, redraw.ms], ["after", "after", "every", 60000]);
  assert.ok(quotaWait.ms > 0 && quotaWait.ms <= 120000);
  assert.ok(codexWait.ms > 0 && codexWait.ms <= 360000);
  assert.equal(f.commands.length, 2);
  second.close();
  await Promise.all(secondCx.watchers);
  assert.ok(secondCx.tasks.every((task) => task.cancelled));
});

test("an opted-in Agents view starts exactly one namer before its first render at either width", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  for (const px of [268, 44]) {
    const f = tabNamerFixture();
    const view = f.view({ tab_namer: true }, { px });
    assert.equal(f.timers.get(4000)?.length, 1);
    assert.deepEqual(f.renames, [{ id: "tab1", name: "Review notes" }]);
    const [control] = f.element(view.render(f.cx), "tab-namer") ?? [];
    assert.ok(control);
    f.resize(px === 44 ? 268 : 44);
    assert.ok(f.element(view.render(f.cx), "tab-namer"));
    assert.equal(f.timers.get(4000)?.length, 1);
  }
});

test("the default layout, explicit opt-out, sort overlay and app check do not start or show a namer", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  for (const [options, runtime, timerIntervals] of [
    [{ firstmate_home: "~/mate" }, {}, [5000, 30000]],
    [{ tab_namer: false, firstmate_home: "~/mate" }, {}, [5000, 30000]],
    [{ tab_namer: true, sortMenu: true, firstmate_home: "~/mate" }, {}, []],
    [{ part: "usage", tab_namer: true, sortMenu: true }, {}, []],
    [{ tab_namer: true, firstmate_home: "~/mate" }, { checking: true }, []],
  ]) {
    const f = tabNamerFixture();
    f.terminal.labels = { "firstmate.task": "fm-example" };
    const view = f.view(options, runtime);
    assert.deepEqual([...f.timers.keys()], timerIntervals);
    assert.equal(f.element(view.render(f.cx), "tab-namer"), null);
    assert.deepEqual(f.renames, []);
    assert.deepEqual(f.files, []);
    assert.deepEqual(f.commands, []);
    assert.equal(f.jobs.length, timerIntervals.length ? 1 : 0);
  }
});

test("the header and rail show a count of agent tabs across spaces and keep the Layers action", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  f.spaces.push({ tabs: [
    { id: "task", name: "Hand named", named: true },
    { id: "program", name: "2", named: false },
    { id: "shell", name: "3", named: false },
  ] });
  f.panes.push(
    { tab: "tab1", terminal: "t2", status: "idle" }, // two agents in one tab
    { tab: "task", terminal: "t3", status: null },
    { tab: "program", terminal: "t4", status: null, program: { key: "codex", agent: true } },
    { tab: "shell", terminal: "t5", status: null },
  );
  f.terminals.push({ address: "t3", labels: { "firstmate.task": "fm-preview" } });
  // The reported Agents rows omit both status-less agents.
  const rows = ["t1", "t2"].map((address, i) => ({
    address, tab: "tab1", pane: `p${i}`, status: "working", space: "s1", space_name: "Notes", seq: i,
  }));
  f.saved.set("agents.sort", "grouped");
  const view = f.view({ tab_namer: true }, { agents: rows });
  const expanded = view.render(f.cx);
  const [control, actions] = f.element(expanded, "tab-namer");
  const [sort, sortActions] = f.element(expanded, "ag-sort");
  assert.equal(actions, sortActions);
  assert.deepEqual(actions.kids, [control, sort]);
  assert.equal(control.kids[0].props.path, "mods/herdr-context-meter/tab-namer.svg");
  assert.equal(control.kids[1].kids[0], "1/3");
  assert.match(control.props.tooltip, /1 of 3 agent tabs named/);
  assert.equal(sort.kids[0].props.path, "mods/workspace-chrome/layers.svg");
  sort.props.on_click();
  assert.deepEqual(f.overlays, [{
    mod: "herdr-context-meter", kind: "popup", width: 200, height: 140, props: { sortMenu: true },
  }]);

  // Additional rows for the same tab also leave the control at 1/3.
  rows.push(...["t6", "t7"].map((address) => ({ ...rows[0], address })));
  f.resize(44);
  const rail = view.render(f.cx);
  const [railControl, railWrapper] = f.element(rail, "tab-namer");
  assert.equal(railControl.kind, "v_flex");
  assert.equal(railControl.kids[0].props.path, "mods/herdr-context-meter/tab-namer.svg");
  assert.equal(railControl.kids[1].kids[0], "1/3");
  assert.ok(rail.kids.indexOf(railWrapper) < rail.kids.indexOf(f.element(rail, "ag-list")[0]));
  assert.ok(f.element(rail, "ag-t1"));
  assert.ok(f.element(rail, "collapse"));
});

test("the tab namer is borderless in the expanded Agents header and folded rail", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const view = f.view({ tab_namer: true });
  for (const px of [268, 44]) {
    f.resize(px);
    for (const enabled of [true, false]) {
      f.saved.set("herdr-tab-namer.enabled", enabled);
      const [control] = f.element(view.render(f.cx), "tab-namer");
      assert.equal(control.props.border, undefined, `sidebar width ${px}, naming enabled: ${enabled}`);
    }
  }
});

test("the tab namer uses the neighboring control's unfilled style in both sidebar widths", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const view = f.view({ tab_namer: true });
  const hover = (node) => {
    const style = {};
    node.props.hover({
      bg: (value) => { style.bg = value; },
      text_color: (value) => { style.text_color = value; },
    });
    return style;
  };
  for (const [px, neighborId] of [[268, "ag-sort"], [44, "collapse"]]) {
    f.resize(px);
    for (const enabled of [true, false]) {
      f.saved.set("herdr-tab-namer.enabled", enabled);
      const tree = view.render(f.cx);
      const [control] = f.element(tree, "tab-namer");
      const [neighbor] = f.element(tree, neighborId);
      for (const property of ["bg", "border", "rounded", "text_size", "text_color", "h", "px"]) {
        assert.equal(control.props[property], neighbor.props[property], `${neighborId} ${property}`);
      }
      assert.deepEqual(hover(control), hover(neighbor));
      assert.equal(control.kids[0].props.size, 14);
      assert.equal(control.kids[0].props.text_color, undefined, "the icon inherits the control tint");
      assert.equal(control.props.opacity, enabled ? undefined : 0.65);
    }
  }
});

test("Agents keeps its own top border only when its mounted block has no adjacent layout divider", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const settings = { tab_namer: true };
  const agentsBlock = { id: "tasks", type: "block", content: { mod: "herdr-context-meter", props: settings } };
  const spacesBlock = { id: "spaces", type: "block", content: { mod: "spaces" } };
  const sidebar = {
    id: "sidebar", type: "column", divider: { width: 1, color: "border" }, children: [spacesBlock, agentsBlock],
  };
  const options = {
    divider: { kind: "switch", set: { off: { sidebar: { divider: null } } } },
    spaces: { kind: "switch", set: { off: { spaces: { hidden: true } } } },
  };
  const cases = [
    ["visible predecessor", sidebar, undefined],
    ["folded sidebar", { ...sidebar, size: { px: 44 } }, undefined],
    ["first child", { ...sidebar, children: [agentsBlock, spacesBlock] }, 1],
    ["only visible child", { ...sidebar, children: [{ ...spacesBlock, hidden: true }, agentsBlock] }, 1],
    ["hidden intervening sibling", { ...sidebar, children: [spacesBlock, { id: "hidden", hidden: true }, agentsBlock] }, undefined],
    ["other placement", { ...sidebar, children: [spacesBlock, { ...agentsBlock, content: { mod: "other" } }] }, 1],
    ["side-by-side divider", { ...sidebar, type: "row" }, 1],
    ["zero-width divider", { ...sidebar, divider: { ...sidebar.divider, width: 0 } }, 1],
    ["transparent divider", { ...sidebar, divider: { ...sidebar.divider, color: "#33333300" } }, 1],
    ["gap between children", { ...sidebar, gap: 6 }, 1],
    ["padding above the mounted block", { ...sidebar, children: [spacesBlock, { ...agentsBlock, padding: [4, 0] }] }, 1],
    ["hidden ancestor", { type: "row", children: [{ ...sidebar, hidden: true }] }, 1],
    ["inactive stack branch", { type: "stack", active: "other", children: [sidebar, { ...spacesBlock, id: "other" }] }, 1],
    ["active stack branch", { type: "stack", active: "sidebar", children: [sidebar, spacesBlock] }, undefined],
    ["ambiguous mounted block", { type: "row", children: [sidebar, { ...agentsBlock, id: "other" }] }, 1],
    ["option clears divider", { ...sidebar, options }, 1, { divider: false }],
    ["option hides predecessor", { ...sidebar, options }, 1, { spaces: false }],
    ["overlay has no layout divider", sidebar, 1, {}, { ...settings, overlay: "popup-1" }],
  ];
  globalThis.__herdrMock.placement = () => null;
  for (const [label, tree, expected, optionValues = {}, props = settings] of cases) {
    globalThis.__herdrMock.layout = () => tree;
    globalThis.__herdrMock.layoutOptions = () => optionValues;
    const view = f.view(props);
    assert.equal(view.render(f.cx).props.border_t, expected, label);
  }
  globalThis.__herdrMock.layout = () => sidebar;
  for (const [label, optionValues] of [["options unavailable", undefined], ["options null", null], ["options invalid", ["divider"]]]) {
    globalThis.__herdrMock.layoutOptions = () => optionValues;
    assert.equal(f.view(settings).render(f.cx).props.border_t, 1, label);
  }
  globalThis.__herdrMock.layoutOptions = () => ({});
  globalThis.__herdrMock.placement = () => undefined;
  assert.equal(f.view(settings).render(f.cx).props.border_t, 1, "a Herdr without placement() keeps its line");
  globalThis.__herdrMock.placement = () => ({ edge: "left" });
  assert.equal(f.view(settings).render(f.cx).props.border_t, 1, "a floating copy keeps its line");
});

test("left click refreshes or enables naming immediately and right click toggles it through restart", (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const enabled = "herdr-tab-namer.enabled";
  const options = { tab_namer: true };
  let view = f.view(options);
  const button = () => f.element(view.render(f.cx), "tab-namer")[0];
  let stopped = 0;
  const cx = { ...f.cx, stop_propagation: () => stopped++ };
  const left = () => {
    button().props.on_mouse_down_left(null, cx);
    button().props.on_click(null, cx);
  };
  const right = () => button().props.on_mouse_down_right(null, cx);
  assert.equal(button().props.text_color, f.theme.dim);
  left();
  assert.deepEqual(f.renames, Array(2).fill({ id: "tab1", name: "Review notes" }), "left click resends pending work");
  right();
  assert.equal(f.saved.get(enabled), false);
  assert.equal(button().props.opacity, 0.65);
  assert.match(button().props.tooltip, /Tab namer is off/);
  f.terminal.name = "Outline";
  f.tick();
  assert.equal(f.renames.length, 2);

  f.timers.clear();
  view = f.view(options, { px: 44 });
  assert.equal(f.renames.length, 2, "a new view honors the standalone's saved off value");
  right();
  assert.equal(f.saved.get(enabled), true);
  assert.equal(f.renames.length, 2, "right click waits for the next tick");
  f.tick();
  assert.deepEqual(f.renames.at(-1), { id: "tab1", name: "Outline" });

  right();
  f.terminal.name = "Final notes";
  left();
  assert.equal(f.saved.get(enabled), true);
  assert.deepEqual(f.renames.at(-1), { id: "tab1", name: "Final notes" });
  assert.equal(stopped, 5);
});

test("the mounted namer honors Firstmate home and standalone ownership while protecting manual names", async (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  const owned = "herdr-tab-namer.owned";
  f.tab.name = "example";
  f.tab.named = true;
  f.terminal.labels = { "firstmate.task": "fm-example", "firstmate.home": "2ndmate-demo-e2b8fd74" };
  // Standalone recorded a rename and restarted before Herdr showed it.
  f.saved.set(owned, { tab1: { name: "notebook · Draft", prev: "example" } });
  const options = { tab_namer: true, firstmate_home: " ~/mate/ " };
  f.view(options);
  assert.deepEqual(f.renames, []);
  assert.equal(f.jobs.length, 2, "one context poll and one naming backlog job");
  await f.jobs.pop()(f.cx);
  assert.deepEqual(f.commands, [["pwd", ["-P"], { cwd: "/example/mate" }]]);
  assert.deepEqual(f.files.sort(), ["/example/mate/.fm-secondmate-home", "/example/mate/data/backlog.md"]);
  assert.deepEqual(f.renames, [{ id: "tab1", name: "notebook · Prepare demo" }]);
  assert.deepEqual(f.saved.get(owned), { tab1: { name: "notebook · Prepare demo", prev: "example" } });
  f.tab.name = "My own label";
  f.timers.clear();
  const restarted = f.view(options);
  await f.jobs.pop()(f.cx);
  f.element(restarted.render(f.cx), "tab-namer")[0].props.on_click(null, f.cx);
  assert.equal(f.renames.length, 1, "even a forced refresh respects the manual name");
  assert.deepEqual(f.saved.get(owned), {});
});

test("the mounted namer uses the task's home tag when two backlogs share a task ID", async (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  f.spaces[0].tabs.length = f.panes.length = f.terminals.length = 0;
  for (const [id, homeTag] of [
    ["studio", "firstmate-770c9e51"], ["library", "firstmate-5e04161a"], ["unknown", ""],
  ]) {
    f.spaces[0].tabs.push({ id, name: id, named: false });
    f.panes.push({ tab: id, terminal: id, status: "working" });
    f.terminals.push({ address: id, labels: { "firstmate.task": "fm-shared", "firstmate.home": homeTag } });
  }
  globalThis.__herdrMock.exec = async (_command, _args, { cwd }) => ({
    code: 0, stdout: cwd.replace("/example/", "/fictional/") + "\n",
  });
  globalThis.__herdrMock.readTextFile = async (path) => {
    if (path === "/example/studio/data/backlog.md") return "- [ ] shared - Repair the microphone";
    if (path === "/example/library/data/backlog.md") return "- [ ] shared - Catalog the atlases";
    throw new Error("missing file");
  };

  f.view({ tab_namer: true, firstmate_homes: ["~/studio", "/example/library"] });
  await Promise.all(f.jobs.slice(1).map((job) => job(f.cx)));
  assert.deepEqual(Object.fromEntries(f.renames.map(({ id, name }) => [id, name])), {
    studio: "Repair the microphone", library: "Catalog the atlases", unknown: "shared",
  });
  assert.deepEqual(f.renames.filter(({ id }) => id === "unknown"), [{ id: "unknown", name: "shared" }]);
});

test("the mounted namer keeps titles when two configured paths spell the same home", async (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  const f = tabNamerFixture();
  f.terminal.labels = { "firstmate.task": "fm-example", "firstmate.home": "2ndmate-demo-e2b8fd74" };

  f.view({ tab_namer: true, firstmate_home: "~/mate", firstmate_homes: ["/example/mate-link"] });
  await Promise.all(f.jobs.slice(1).map((job) => job(f.cx)));
  assert.deepEqual(f.renames.at(-1), { id: "tab1", name: "notebook · Prepare demo" });
});

test("a slow, missing, or malformed backlog leaves the other configured home's titles available", async (t) => {
  t.after(() => { delete globalThis.__checking; delete globalThis.__herdrMock; });
  for (const contents of [null, "not a backlog row"]) {
    const f = tabNamerFixture();
    f.terminal.labels = { "firstmate.task": "fm-shared", "firstmate.home": "2ndmate-demo-e2b8fd74" };
    f.spaces[0].tabs.push({ id: "library", name: "2", named: false });
    f.panes.push({ tab: "library", terminal: "t2", status: "working" });
    f.terminals.push({ address: "t2", labels: { "firstmate.task": "fm-shared", "firstmate.home": "firstmate-5e04161a" } });
    let finishRead;
    const badBacklog = new Promise((resolve) => { finishRead = resolve; });
    globalThis.__herdrMock.exec = async (_command, _args, { cwd }) => ({
      code: 0, stdout: cwd.replace("/example/", "/fictional/") + "\n",
    });
    globalThis.__herdrMock.readTextFile = async (path) => {
      if (path === "/example/mate/.fm-secondmate-home") return "demo\n";
      if (path === "/example/mate/data/backlog.md") {
        const text = await badBacklog;
        if (text !== null) return text;
      }
      if (path === "/example/library/data/backlog.md") return "- [ ] shared - Catalog the atlases";
      throw new Error("missing file");
    };

    f.view({ tab_namer: true, firstmate_home: "~/mate", firstmate_homes: [" /example/library/ "] });
    const jobs = f.jobs.slice(1).map((job) => job(f.cx));
    try {
      await new Promise(setImmediate);
      assert.deepEqual(f.renames.at(-1), { id: "library", name: "Catalog the atlases" });
    } finally {
      finishRead(contents);
      await Promise.all(jobs);
    }
    assert.deepEqual(f.renames.filter(({ id }) => id === "tab1"), [{ id: "tab1", name: "shared" }]);
  }
});

test("render draws Priority space tag at exact Spaces dimensions (18x18, r5, 10.5px, 0 padding, 9px gap) and aligns rowLine", () => {
  globalThis.__checking = true;
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => ({ chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", idle: "#777" }),
    layout: () => ({ id: "sidebar", size: { px: 268 } }),
    shared: (/** @type {string} */ k) => (k === "agents.sort" ? "priority" : k === "space.colors" ? { s1: "ansi4", s2: "ansi3", s3: "ansi5" } : undefined),
    agents: () => [
      { address: "t1", space: "s1", space_name: "mail-server", tab: "tab1", pane: "p1", status: "working", seq: 1, pinned: false, focused: false, program: { name: "Claude Code", icon: "claude.svg", tint: true } },
      { address: "t2", space: "s2", space_name: "herdr-context-meter", tab: "tab2", pane: "p2", status: "idle", seq: 2, pinned: false, focused: false, program: null },
      { address: "t3", space: "s3", space_name: "herdr-firstmate", tab: "tab3", pane: "p3", status: "idle", seq: 3, pinned: false, focused: false, program: null },
    ],
    terminals: () => [],
    panes: () => [],
    focused: () => ({}),
    spaces: () => [],
  };
  try {
    const { view } = runInit({});
    const tree = view.render(/** @type {any} */ ({}));

    const [tag1, row1Line1] = findEl(tree, (n) => n.props?.id === "ag-tag-t1") ?? [];
    assert.ok(tag1, "single-letter space tag should render");
    assert.equal(tag1.kids[0], "M");
    assert.equal(tag1.props.w, 18);
    assert.equal(tag1.props.h, 18);
    assert.equal(tag1.props.rounded, 5);
    assert.equal(tag1.props.text_size, 10.5);
    for (const pad of ["p", "px", "py", "pt", "pb", "pl", "pr"]) {
      assert.equal(tag1.props[pad], undefined, `tag should have no ${pad} padding`);
    }
    assert.equal(row1Line1.props.gap, 9);

    // Second line aligns under agent name: tag (18) + gap (9) + icon+gap (25) = 52
    const [ctx1] = findEl(tree, (n) => n.props?.id === "ctx-t1") ?? [];
    assert.equal(ctx1.props.pl, 52);

    // Spaces sharing an initial keep one letter in the same 18x18 box and differ by badge color only
    const [tag2] = findEl(tree, (n) => n.props?.id === "ag-tag-t2") ?? [];
    const [tag3] = findEl(tree, (n) => n.props?.id === "ag-tag-t3") ?? [];
    for (const tag of [tag2, tag3]) {
      assert.equal(tag.kids[0], "H");
      assert.equal(tag.props.w, 18);
      assert.equal(tag.props.h, 18);
      assert.equal(tag.props.text_size, 10.5);
    }
    assert.equal(tag2.props.bg, "#e3814f");
    assert.equal(tag3.props.bg, "#8b7cf6");
    assert.equal(tag2.props.tooltip, "herdr-context-meter");
    assert.equal(tag3.props.tooltip, "herdr-firstmate");
    // No icon on this row: second line aligns under the name at tag (18) + gap (9) = 27
    const [ctx2] = findEl(tree, (n) => n.props?.id === "ctx-t2") ?? [];
    assert.equal(ctx2.props.pl, 27);
  } finally {
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});

test("render reads layout once and indexes terminals by parent once while preserving nested trees and priority", () => {
  globalThis.__checking = true;
  let layoutCalls = 0;
  let parentReads = 0;
  /** @param {string} address @param {string | null} parent @param {string} [status] */
  const term = (address, parent, status = "idle") => {
    const t = { address, state: "live", status, program: { name: "Codex" } };
    Object.defineProperty(t, "parent", {
      enumerable: true,
      get() {
        parentReads++;
        return parent;
      },
    });
    return t;
  };
  const allTerminals = [
    term("a1", null, "idle"),
    term("c1", "a1", "working"),
    term("g1", "c1", "blocked"),
    term("a2", null, "working"),
    term("c2", "a2", "idle"),
    term("dead", "a1", "idle"),
  ];
  // Last terminal is not live and must stay out of the tree.
  allTerminals[5].state = "dead";

  /** @type {string[]} */
  let agentOrder = [];
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => ({ chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", idle: "#777", raised: "#222", input: "#444" }),
    layout: () => {
      layoutCalls++;
      return { id: "sidebar", size: { px: 268 } };
    },
    shared: (/** @type {string} */ k) => (k === "agents.sort" ? "priority" : undefined),
    agents: () => [
      { address: "a2", space: "s1", space_name: "one", tab: "tab2", pane: "p2", status: "working", seq: 2, pinned: false, focused: false, program: { name: "Claude Code" } },
      { address: "a1", space: "s1", space_name: "one", tab: "tab1", pane: "p1", status: "idle", seq: 1, pinned: false, focused: false, program: { name: "Claude Code" } },
      { address: "c1", space: "s1", space_name: "one", tab: "tab1", pane: "p3", status: "working", seq: 3, pinned: false, focused: false, program: { name: "Codex" } },
    ],
    terminals: () => allTerminals,
    panes: () => [],
    focused: () => ({}),
    spaces: () => [],
    setAgentOrder: (/** @type {string[]} */ order) => { agentOrder = order; },
  };
  try {
    const { view } = runInit({});
    const tree = view.render(/** @type {any} */ ({}));
    assert.equal(layoutCalls, 1, "layout() should be read once per render");
    assert.ok(parentReads <= allTerminals.length, `expected at most ${allTerminals.length} parent reads, got ${parentReads}`);
    // c1 is nested under a1 so it gets no top-level row; a1 inherits g1's blocked urgency over a2
    assert.deepEqual(agentOrder, ["a1", "a2"]);
    assert.ok(findEl(tree, (n) => n.props?.id === "sub-c1"), "kept child c1 renders under a1");
    assert.ok(findEl(tree, (n) => n.props?.id === "sub-g1"), "grandchild g1 renders under c1");
    assert.equal(findEl(tree, (n) => n.props?.id === "sub-dead"), null, "non-live terminal is excluded");
  } finally {
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});

test("migratePins retries a pin dropped by a reconnect once the retry interval elapses and completes once core echoes the label", () => {
  globalThis.__checking = true;
  let now = 1000;
  const origNow = Date.now;
  Date.now = () => now;
  /** @type {{ cmd: string, args: any }[]} */
  const runs = [];
  /** @type {any[]} */
  let currentTerminals = [{ address: "t1", state: "live", labels: {} }];
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => ({ chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", idle: "#777" }),
    layout: () => ({ id: "sidebar", size: { px: 268 } }),
    shared: () => undefined,
    agents: () => [],
    terminals: () => currentTerminals,
    panes: () => [],
    focused: () => ({}),
    spaces: () => [],
    run: (/** @type {string} */ cmd, /** @type {any} */ args) => { runs.push({ cmd, args }); },
    setAgentOrder: () => {},
  };
  try {
    const { view, removed } = runInit({ pins: '["t1"]' });

    // First live render sends terminal.pin once.
    view.render(/** @type {any} */ ({}));
    assert.deepEqual(runs, [{ cmd: "terminal.pin", args: { terminal: "t1", pinned: true } }]);
    assert.deepEqual(view.pendingPins, ["t1"]);

    // An immediate next render while still live does not spam terminal.pin.
    now = 1050;
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 1);

    // Terminal disconnects before core applies the pin, then reconnects without the label.
    now = 1100;
    currentTerminals = [{ address: "t1", state: "offline", labels: {} }];
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 1);
    assert.deepEqual(view.pendingPins, ["t1"]);

    now = 1150;
    currentTerminals = [{ address: "t1", state: "live", labels: {} }];
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 1, "no retry before the 5 s interval elapses");

    // The dropped pin is re-sent once 5 s have passed since the first attempt.
    now = 6000;
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 2, "dropped pin must be retried after the interval");
    assert.deepEqual(runs[1], { cmd: "terminal.pin", args: { terminal: "t1", pinned: true } });

    // Once core echoes the pinned label, migration finishes and clears saved pins.
    now = 6100;
    currentTerminals = [{ address: "t1", state: "live", labels: { "herdr.pinned": "true" } }];
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 2);
    assert.deepEqual(view.pendingPins, []);
    assert.ok(removed.includes("pins"));
  } finally {
    Date.now = origNow;
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});

test("migratePins retries on a bounded interval and stops after max attempts even across repeated reconnects", () => {
  globalThis.__checking = true;
  let now = 0;
  const origNow = Date.now;
  Date.now = () => now;
  /** @type {{ cmd: string, args: any }[]} */
  const runs = [];
  /** @type {any[]} */
  let currentTerminals = [{ address: "t1", state: "live", labels: {} }];
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => ({ chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", idle: "#777" }),
    layout: () => ({ id: "sidebar", size: { px: 268 } }),
    shared: () => undefined,
    agents: () => [],
    terminals: () => currentTerminals,
    panes: () => [],
    focused: () => ({}),
    spaces: () => [],
    run: (/** @type {string} */ cmd, /** @type {any} */ args) => { runs.push({ cmd, args }); },
    setAgentOrder: () => {},
  };
  try {
    const { view } = runInit({ pins: '["t1"]' });

    // Attempt 1 at t=0 (also ensures timestamp 0 is not treated as unset).
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 1);

    // Still inside retry interval -> no retry yet.
    now = 1000;
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 1);

    // Retry interval elapsed while terminal stayed live without echoing label -> attempt 2.
    now = 5000;
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 2);

    // A disconnect and reconnect inside the interval does not retry early.
    now = 5100;
    currentTerminals = [];
    view.render(/** @type {any} */ ({}));
    now = 5200;
    currentTerminals = [{ address: "t1", state: "live", labels: {} }];
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 2);

    // Next interval elapsed -> attempt 3 (reaches cap).
    now = 10000;
    view.render(/** @type {any} */ ({}));
    assert.equal(runs.length, 3);

    // Further reconnects and long elapsed intervals never retry past the bound.
    for (let i = 0; i < 5; i++) {
      now += 10000;
      currentTerminals = [];
      view.render(/** @type {any} */ ({}));
      now += 10000;
      currentTerminals = [{ address: "t1", state: "live", labels: {} }];
      view.render(/** @type {any} */ ({}));
    }
    assert.equal(runs.length, 3, "pin migration must stop after bounded attempts");
    assert.deepEqual(view.pendingPins, ["t1"], "unconfirmed legacy pin stays preserved");
  } finally {
    Date.now = origNow;
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});

test("render keeps kept sub-agent done status on its subRow and fold badge without escalating a working parent", () => {
  globalThis.__checking = true;
  const t = { chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", done: "#4a9", idle: "#777", raised: "#222", input: "#444" };
  /** @type {string[]} */
  let agentOrder = [];
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => t,
    layout: () => ({ id: "sidebar", size: { px: 268 } }),
    shared: (/** @type {string} */ k) => (k === "agents.sort" ? "priority" : undefined),
    agents: () => [
      { address: "p1", space: "s1", space_name: "one", tab: "tab1", pane: "pane1", status: "working", seq: 1, pinned: false, focused: false, program: { name: "Claude Code" } },
      { address: "k1", space: "s1", space_name: "one", tab: "tab1", pane: "pane2", status: "done", seq: 2, pinned: false, focused: false, program: { name: "Claude Code" } },
      { address: "p2", space: "s2", space_name: "two", tab: "tab2", pane: "pane3", status: "done", seq: 3, pinned: false, focused: false, program: { name: "Claude Code" } },
      { address: "p3", space: "s3", space_name: "three", tab: "tab3", pane: "pane4", status: "working", seq: 4, pinned: false, focused: false, program: { name: "Claude Code" } },
    ],
    terminals: () => [
      { address: "p1", parent: null, state: "live", status: "working", program: { name: "Claude Code" } },
      { address: "k1", parent: "p1", state: "live", status: "done", name: "kept-done", program: { name: "Claude Code" } },
      { address: "u1", parent: "p1", state: "live", status: "done", name: "unkept-done", program: { name: "Codex" } },
      { address: "p2", parent: null, state: "live", status: "done", program: { name: "Claude Code" } },
      { address: "p3", parent: null, state: "live", status: "working", program: { name: "Claude Code" } },
      { address: "e1", parent: "p3", state: "live", status: "error", name: "unkept-err", program: { name: "Codex" } },
    ],
    panes: () => [],
    focused: () => ({}),
    spaces: () => [],
    setAgentOrder: (/** @type {string[]} */ order) => { agentOrder = order; },
  };
  try {
    const { view } = runInit({});
    const tree = view.render(/** @type {any} */ ({}));

    // p3 (working + unkept error -> blocked, rank 4) > p2 (done, rank 3) > p1 (working + kept done, stays rank 2).
    assert.deepEqual(agentOrder, ["p3", "p2", "p1"]);

    const [agList] = findEl(tree, (n) => n.props?.id === "ag-list") ?? [];
    const ids = agList.kids.map((/** @type {any} */ n) => n.props?.id);
    assert.ok(ids.indexOf("sec-2") !== -1 && ids.indexOf("sec-2") < ids.indexOf("ag-p1"), "p1 stays under Working (sec-2)");
    assert.ok(ids.indexOf("sec-3") < ids.indexOf("ag-p2") && ids.indexOf("ag-p2") < ids.indexOf("sec-2"), "p2 is the only Done (sec-3) agent");

    // Kept sub-agent k1 renders a filled done dot (bg = t.done, no border); unkept u1 renders an idle ring (border = 1.5).
    const [subK1] = findEl(tree, (n) => n.props?.id === "sub-k1") ?? [];
    const k1Status = subK1.kids.at(-1);
    assert.equal(k1Status.props.bg, t.done, "kept done sub-agent should render filled done dot");
    assert.equal(k1Status.props.border, undefined, "kept done sub-agent should not render idle ring");

    const [subU1] = findEl(tree, (n) => n.props?.id === "sub-u1") ?? [];
    const u1Status = subU1.kids.at(-1);
    assert.equal(u1Status.props.border, 1.5, "unkept done sub-agent should still render idle ring");
    assert.equal(u1Status.props.bg, undefined);

    // Folding p1 shows its sub-agent count badge colored with t.done (from kept child k1).
    const [foldBtn] = findEl(tree, (n) => n.props?.id === "fold-p1") ?? [];
    foldBtn.props.on_click({}, { stop_propagation() {}, notify() {} });
    const foldedTree = view.render(/** @type {any} */ ({}));
    const [foldedBadge] = findEl(foldedTree, (n) => n.props?.id === "fold-p1") ?? [];
    assert.equal(foldedBadge.props.text_color, t.done, "folded count badge should take done color from kept child");
  } finally {
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});

test("render highlights the focused agent in the collapsed rail while keeping rail bars intact", () => {
  globalThis.__checking = true;
  const t = { chrome: "#111", border: "#222", dim: "#666", foreground: "#eee", muted: "#999", selected: "#333", hover: "#222", working: "#eb0", blocked: "#e44", done: "#4a9", idle: "#777" };
  /** @type {any} */ (globalThis).__herdrMock = {
    theme: () => t,
    layout: () => ({ id: "sidebar", size: { px: 76 } }),
    shared: (/** @type {string} */ k) => (k === "agents.sort" ? "priority" : undefined),
    agents: () => [
      { address: "a1", space: "s1", space_name: "aurora-web", tab: "tab1", pane: "p1", status: "working", seq: 2, pinned: false, focused: true, program: { name: "Claude Code" } },
      { address: "a2", space: "s2", space_name: "cobalt-api", tab: "tab2", pane: "p2", status: "idle", seq: 1, pinned: false, focused: false, program: { name: "Claude Code" } },
    ],
    terminals: () => [],
    panes: () => [],
    focused: () => ({ agent: "a1" }),
    spaces: () => [],
    setAgentOrder: () => {},
  };
  try {
    const { view } = runInit({});
    const tree = view.render(/** @type {any} */ ({}));

    const [focusedRow] = findEl(tree, (n) => n.props?.id === "ag-a1") ?? [];
    const [unfocusedRow] = findEl(tree, (n) => n.props?.id === "ag-a2") ?? [];
    assert.ok(focusedRow && unfocusedRow, "collapsed rail rows should render");

    for (const row of [focusedRow, unfocusedRow]) {
      assert.equal(row.props.mx, 6);
      assert.equal(row.props.px, 2);
      assert.equal(row.props.rounded, 6);
    }
    assert.equal(focusedRow.props.bg, t.selected, "focused collapsed rail row gets selected background");
    assert.equal(unfocusedRow.props.bg, undefined, "unfocused collapsed rail row has no selected background");

    const [idx1] = findEl(focusedRow, (n) => n.kids?.[0] === "1") ?? [];
    const [idx2] = findEl(unfocusedRow, (n) => n.kids?.[0] === "2") ?? [];
    assert.equal(idx1.props.text_color, t.foreground, "focused rail index uses foreground color");
    assert.equal(idx2.props.text_color, t.muted, "unfocused rail index uses muted color");

    assert.ok(findEl(focusedRow, (n) => n.props?.id === "ctx-rail-a1"), "focused rail row keeps context bar");
    assert.ok(findEl(unfocusedRow, (n) => n.props?.id === "ctx-rail-a2"), "unfocused rail row keeps context bar");
  } finally {
    delete globalThis.__checking;
    delete /** @type {any} */ (globalThis).__herdrMock;
  }
});
