# herdr-context-meter

A [Herdr](https://herdr.dev) mod that clones the shipped `agents` sidebar list and adds a second
line under each agent row showing how full its context window is: `bar % · short model · elapsed`
(token counts stay in the hover tooltip, and at narrow widths under 240 px the model is dropped
before the elapsed time). In the Priority (and Pinned) sort, each row shows `[Space Tag][agent icon][agent name]`
using the same 18×18 colored badge and letter as the Spaces list (spaces sharing an initial differ by
color, full space name on hover) so every row's icon, name, and second line align
at one shared x. In the "Grouped by space" sort, rows already omit the space and get no tag. Sub-agent rows stay one
line: a sub-agent with its own pane shows a shorter bar and its share on that line, before a
compact status (`!` rather than "Needs you"); in a sidebar narrower than 240 px only the bar is
left, with the share in its tooltip. A sub-agent without a pane has no reading. In the collapsed
narrow sidebar rail, each agent row shows a thin 2 px bar under its index and status. The bottom
status bar (`workspace-status`) is left unchanged.

An optional Usage block shows remaining Claude, Fable, Codex and Gemini quotas.

```
Needs you 1
  [M] ▣ fix-login                !
        ▬▬▬▬ 45% · opus-4-6 · 5m
Working 2
  [M] ▣ Claude Code              ◐
        ▬▬   18% · opus-4-6 · <1m
      └ ▣ sub-helper             ◐
```

- The share and bar turn yellow (the theme's `working` color) from **40%** and red (the theme's
  `blocked` color) from **50%**. Both are props.
- Hover the second line (or the collapsed rail bar) for the tab name, the model, and the token
  counts.
- The context meter only displays usage. It never clears or compacts anything.

## What it shows, per agent

| Agent | Context in use | Window | Matches the tool's own figure |
|---|---|---|---|
| Claude Code | `input + cache creation + cache read` tokens of the latest response (output not counted) | per-model table, below | Claude Code's status line (`used_percentage` is computed the same way) |
| Codex | `last_token_usage.total_tokens` of the latest `token_count`, with Codex's 12,000-token baseline taken off both the usage and the window | `model_context_window` from the same record | Codex's `Context N% left` |
| Antigravity CLI (`agy`) | `input_tokens + cache_read_tokens` of the latest `PLANNER_RESPONSE` in `transcript.jsonl` | 1,048,576 for Gemini 4 models (other ids: 1,048,576, marked "window assumed"), `claudeWindow` for Claude models, `windows` prop override | `agy` status line (`Ctx: N%`) |
| anything else (pi, ...) | not read | | shown as `n/a`, hover says why |

An agent whose number cannot be read **always shows `n/a`** with the reason on hover; a stale or
guessed number is never shown as current.

### Cross-check against each tool's own status line

Compared at the same moment:

| Tool | Record | Mod says | The tool says |
|---|---|---|---|
| Claude Code (Sonnet 5.5, 1M window) | 130,631 tokens | 13.1% used, 86.9% left | `87% context left` |
| Claude Code (same session, later) | 195,093 tokens | 19.5% used, 80.5% left | `80% context left` |
| Codex | 120,170 tokens, window 258,400 | 43.9% used, 56.1% left | `Context 56% left` |

The plain ratio for the Codex record would be 46.5% used (53.5% left), which is not what
Codex shows; with the baseline `(window - 12000 - (tokens - 12000)) / (window - 12000)` it is.
The Codex record in that comparison is a sanitized sample kept as a test fixture
(`test/fixtures/codex-rollout.jsonl`); the Claude figures were read from a live session.

### Claude windows

Claude transcripts do not record the window, so the mod has a table (`claudeWindow` in
`mods/herdr-context-meter/usage.js`), following Claude Code's documentation:

| Model | Window |
|---|---|
| Fable models, Sonnet 5 and later, Haiku 5 and later, Opus 4.7 and later | 1,000,000 |
| earlier models (Opus/Sonnet 4.6 and before, Claude 3, ...) | 200,000 |
| an id the table cannot place | 200,000, marked "window assumed" on hover |

The 1M variants of the earlier models are an opt-in that the transcript does not name. If an
agent shows more than 200,000 tokens in use on such a model without a matching `windows` override,
the mod switches that agent to 1,000,000 (and says so on hover). To change a window, use the
`windows` prop.

### Auto-compact: no marker is drawn

Neither tool's auto-compact point can be read from its records, so no marker is drawn:

- **Claude Code** compacts at about 967K tokens by default on 1M models and at the context limit
  elsewhere, but the point moves with `autoCompactWindow`, `/autocompact`, `--autocompact`,
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, none of which is in
  the transcript.
- **Codex** compacts at 90% of the model's context window by default (a configured
  `model_auto_compact_token_limit` is clamped to that), while the rollout's
  `model_context_window` is the usable window, 95% of it for the model seen. So it lies
  somewhere above 90% of the window the mod shows, and moves with the config.

Either way it is far past the 40-50% where you would clear, so the thresholds are shares of the
window, as shown.

## How an agent is matched to its session

The mod asks Herdr for the agents (`agents()`), then for each local one runs `hc get <address>
--json`, which reports the agent's own process (`foreground`) and so its pid.

- **Claude Code.** `~/.claude/sessions/<pid>.json` names the running session; when `parkedJobId`
  is present, the mod resolves the live background job instead via
  `~/.claude/jobs/<job id>/state.json` (`resumeSessionId` after `/clear`, else `sessionId`) and
  the matching `kind: "bg"` session record. That record's pid must be a running Claude executable
  whose start time is exactly `procStart`, checked with `ps`; the job's own `state` is not used, since
  it reads `done` between turns too. Without such a process, or if the two session ids differ, the
  entry is `n/a`. The resolved session's transcript is
  `~/.claude/projects/*/<session id>.jsonl`, found once and remembered. Without a valid session
  file the entry is `n/a` ("no session file").
- **Codex.** Codex keeps its rollout file (`~/.codex/sessions/.../rollout-*.jsonl`) open, so the
  mod finds the rollout through the process tree (`ps`, then `lsof`). That is exact: it works
  when two Codex terminals share a folder and when the session's folder is a worktree. Codex
  also writes a rollout for each sub-agent thread (an approval guardian, a spawned agent),
  whose counts are that thread's context, not the session's; a rollout whose first line
  (`session_meta`) has a `parent_thread_id` or a `subagent` source is left out, and so is one
  whose first line is not fully written yet, until a later round can read it. A resumed
  session has its old rollout open too; of the rest, the one with the newest `token_count` is
  used.
- **Antigravity CLI (`agy`).** Active `agy` processes hold `conversations/<uuid>.db*` and
  `brain/<uuid>` open under `~/.gemini/antigravity-cli/`, so the shared `ps` + `lsof` pass
  extracts the session `<uuid>` and tails
  `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl` for the last
  `PLANNER_RESPONSE` record. Since that record omits the model and window size, the model comes
  from the process `--model` argument (falling back to `~/.gemini/antigravity-cli/settings.json`),
  with Gemini 4 models using 1,048,576 tokens and Claude models reusing the Claude window table.

Limits, all of which show `n/a` rather than a guess:

- Terminals on another machine (`machine/t7`): their files are not here.
- Claude without a session file (`~/.claude/sessions/<pid>.json`), as in an older Claude Code.
- A parked Claude whose job has no matching running process (it exited or returned), or whose
  session record lacks a `procStart` to check it by.
- A Codex or `agy` process without an open session file (`rollout-*.jsonl` or `conversations/<uuid>.db*`/`brain/<uuid>`), such as a fresh `agy` terminal with no conversation yet, or a failed `ps` or `lsof`.
- A Codex whose only open rollouts are sub-agents', or not fully started yet ("no main session
  file").
- A new session that has not recorded a response yet.

Claude's session and job files, Codex's open rollout and `agy`'s `transcript.jsonl` are implementation
details of those tools, not documented interfaces; if one changes, the entry reads `n/a` until the mod is updated.

The numbers are as of the last completed response: during a long tool run the entry shows the
context of the response before it. After `/compact` it updates with the next response; after
`/clear` the next round finds the new session.

## What is read, and what is not

Only the last part of each transcript is read, with `tail -c` (256 KiB, growing to 2 MiB only when no
usage record is in it), never a whole transcript. From each line only token counts, the model
id and the record's timestamp are taken (an `agy` model comes from its `--model` argument, or else
the `model` field of `~/.gemini/antigravity-cli/settings.json`). Of a Codex rollout, the first 4 KiB are also read, with
`head -c` (again each round only until its first line can be read), only to see whether its
`session_meta` names a sub-agent; the text from `base_instructions` on is not looked at.

Claude's session file is read whole, for `pid`, `sessionId` and `parkedJobId`. For a parked Claude
the mod also reads these whole: the job's `~/.claude/jobs/<job id>/state.json`, which also holds
text about the job such as its output, for `sessionId` and `resumeSessionId` only; and every
`~/.claude/sessions/<pid>.json`, for `pid`, `kind`, `jobId`, `sessionId` and `procStart`. If any of
those is a background session, it runs `ps -o pid=,lstart=,comm=` for those sessions' pids only,
and uses the start time and whether the executable's name or path says Claude; no arguments are
read.

Conversation text is not looked at, kept, logged or shown, and no reading is stored.

The context reading (`meter.js`, `sources.js`) writes nothing. The agents list it is cloned from
keeps its own behavior, which does write: the sidebar width (`layout.resize`, and
`sidebar.width`/`sidebar.collapsed` in `shared.json`), the sort choice (`agents.sort`), the agent
order (`setAgentOrder`), pins (`terminal.pin`), and each agent's last state change and pending pins
in this mod's own `localStorage` (`changed`, `pins`). With `tab_namer` on, the tab namer renames agent
tabs (`tab.rename`) and keeps its on/off setting and the names it set in `shared.json`
(`herdr-tab-namer.enabled`, `herdr-tab-namer.owned`). For each configured Firstmate home, it reads
`data/backlog.md` and `.fm-secondmate-home` and runs `pwd -P` there to match task labels.
Everything the context reading runs goes through Herdr's `exec`, `hc` and `readTextFile`, by absolute program path (`/usr/bin/tail`, `/usr/bin/head`,
`/usr/bin/find`, `/bin/ps`, `/usr/bin/env`, `/usr/sbin/lsof`: macOS locations, listed in `PROGRAMS` in `sources.js`
for other systems), so nothing depends on the `PATH` or folder Herdr was started from.

## Refreshing

Every 5 seconds, one round at a time. Each program and `hc get` lookup in a round has a 4-second
limit: an unresponsive `hc get` turns only that row to `n/a` without blocking other agents, and
an unresolved `hc get` for the same address is not started again until it settles. A round that
has not finished after 20 seconds is given up on: the next tick starts a new one, and the old
round's late answer is discarded, so one stuck read cannot freeze later updates. An entry whose
last successful read is older than 35 seconds turns to `n/a` instead of showing an old number.

## Add it

Requires Herdr 0.1.16 or later (`main.js` imports `checking` from `herdr`).

1. Copy `mods/herdr-context-meter/` into `~/.config/herdr-app/mods/` (the `.js` files,
   `tab-namer.svg` and `mod.json`; `jsconfig.json` is only for editing).
2. Herdr's own layouts are read-only, so use a clone (one you already have, or
   `herdr-app do layout.clone '{"name":"main","as":"my-main"}'`).
3. In the clone, find the `agents` block in the sidebar:

   ```json
   {
     "id": "agents",
     "type": "block",
     "size": { "weight": 1 },
     "min": 90,
     "content": { "mod": "agents" }
   }
   ```

   and point `"mod"` at `"herdr-context-meter"`:

   ```json
   {
     "id": "agents",
     "type": "block",
     "size": { "weight": 1 },
     "min": 90,
     "content": { "mod": "herdr-context-meter" }
   }
   ```

   Leave the `status` block as shipped (`workspace-status`).
4. Check it: `herdr-app check ~/.config/herdr-app/mods/herdr-context-meter`.

### Optional Usage block

Set the Usage block's `content` to:

```json
{ "mod": "herdr-context-meter", "props": { "part": "usage" } }
```

To migrate from the standalone `herdr-token-viewer`, update the existing Usage block
in place. Keep its position between the sidebar lists and footer, and preserve its
size. Use one Usage block. The default part is Agents, with separate props and polling.

Usage shows Claude, Fable, each Codex account, and Gemini in that order. Each quota
window shows the share **left** and the time until it resets. Fable has only a
weekly quota. The in-use Codex account has a dot, and disabled accounts use muted
labels. Shares below 25% use the theme's working color and shares below 10% use
its blocked color. Hover a row for the plan, reset times, reading age, any
unavailable reason, and the Codex account's already-masked label.

Readings show their age at 3 minutes for Claude, Fable and Gemini and 7 minutes
for Codex, or `old` if their time is unknown. A window that resets after its
reading shows `–` and `reset`. Below 260 px of block width the rail shows the
tighter available share and the age when stale. When the rows exceed the block
height, the list scrolls.

Usage uses the same two programs as the standalone viewer. Install them on
Herdr's `PATH` before enabling the block:

| Rows | Program | Cadence |
|---|---|---|
| Claude, Fable, Gemini | `quota-axi --provider claude,agy --full --json --no-credential-refresh --max-age 60s` | Every 2 minutes. An expired sign-in must be renewed by its own CLI. |
| Codex | `codex-multi-auth limits --json --refresh` | About every 6 minutes. The program can renew and save Codex login tokens during its live refresh. |

The mod uses the masked Codex label from the program and ignores account data from
`quota-axi`. With a program missing, its rows show `unavailable`. The sources
refresh independently, and copies of the Usage view share one feed. The view
updates ages and countdowns by the minute and releases the feed timers when the
last copy closes.

### Re-syncing with Herdr updates

Herdr overwrites its shipped `~/.config/herdr-app/mods/agents/main.js` on every app start, while
cloned mods stay untouched. `mod.json` records `cloned_from` (`agents` `0.1.18`). To keep re-syncing
simple, all meter polling/rendering lives in `meter.js` and space-tag/label helpers live in
`tags.js`. `main.js` differs from the shipped `agents/main.js` in two kinds of change.

Preserve the `UsagePart` import and the `part: "usage"` dispatch in `init()` and
`render()`, after the sort popup check and before Agents starts. The view's
`close()` delegates to `UsagePart` so it can detach from the shared feed.

The behavior hunks:

1. **Imports:** `import * as herdr from "herdr";`, `import { hasLayoutDividerAboveAgents } from "./layout-divider.js";`, `import { Meter } from "./meter.js";`, `import { TabNamer } from "./tab-namer.js";` and `import { agentRowName, SPACE_TAG_FONT_SIZE, SPACE_TAG_GAP, SPACE_TAG_H, SPACE_TAG_RADIUS, SPACE_TAG_W, spaceColor, spaceTagText } from "./tags.js";`,
   plus `checking`, `exec`, `hc`, `home`, `readTextFile` from `"herdr"`.
2. **`init(_props, cx)`:** reads `const settings = props()` once (the `sortMenu` early return tests
   `settings?.sortMenu`) and `const isChecking = checking()`, instantiates
   `this.meter = new Meter(isChecking ? null : cx, { ui: { div, h_flex }, host: { exec, hc, readTextFile, home: home() }, agents, props })`,
   guards the 30-second redraw timer with `if (!isChecking) cx.timer.every(30000, (cx) => cx.notify())`,
   and sets `this.tabNamer = !isChecking && settings?.tab_namer === true ? new TabNamer(cx) : null`;
   skipping these while `herdr-app check` runs `init()` prevents background polling (exec, file reads)
   and avoids a stranded-timer warning when `check` tears down.
3. **`render()` — `this.listed` & tags:** maps each address to its `AgentInfo` instead of its status
   (`kidStatus` checks `const kept = listed.get(k.address); if (kept) return kept.status;` so kept
   sub-agents keep `"done"`), and computes `spaceColors = shared("space.colors") ?? {}`.
4. **`subRow(t, s, shown, compact, sidebarPx)`:** `const kept = this.listed.get(k.address)`; the
   click tests `kept`, `.when(Boolean(kept), (el) => el.child(this.meter.subReading(t, kept, sidebarPx)))`
   goes before the status, and the status is compact when `compact || Boolean(kept)`. `render()`
   reads `sidebarPx` from the sidebar's `size.px` in `layout()` and passes it to each `subRow`.
5. **`row(a, i, subs)` — collapsed branch:** wraps the index + status `h_flex()` in a `v_flex()`
   (`h(30)`, `mx(6)`, `px(2)`, `rounded(6)`, `justify_center()`, `gap(3)`, keeping the focused
   `t.selected` highlight) with `.child(this.meter.railBar(t, a))` underneath.
6. **`row(a, i, subs)` — expanded branch:** in Priority/Pinned rows (`byPriority || isPinned`),
   prepends the colored space-tag badge (`spaceColor` + `spaceTagText(a.space_name)`), puts `agentRowName`
   in the primary slot, and attaches `tooltip(a.space_name)` to the badge; moves elapsed time
   (`when ? duration(now - when) : null`) off the first line into `this.meter.rowLine(t, a, nameIndent, ...)`
   underneath inside a `v_flex()` (`py(5)`, `gap(3)`).
7. **`render()` — `ag-sort` button:** `openOverlay({ mod: "herdr-context-meter", ... })` instead of
   `mod: "agents"`.
8. **`render()` — sub-agent trees:** `childrenByParent(all)` groups live terminals by parent once
   per render, `tree(byParent, addr, lead)` reads that map instead of filtering `all`, and a
   per-render `treeOf` cache reuses each tree for the nesting, urgency and sub-row passes.
   `collapsed` is `sidebarPx < 160` (the `narrow()` test) so `layout()` is read once.
9. **`migratePins(all, now)`:** retries a dropped legacy `terminal.pin` migration after a
   5-second interval (up to 3 attempts) instead of blocking further attempts after the first send.
10. **`render()` — tab namer:** reads `const allPanes = panes()` and `const allSpaces = spaces()` once
    (used by `leadPanes(allPanes)` and the `tabs` map) and builds
    `const namingControl = this.tabNamer?.control(t, collapsed, allSpaces, allPanes, all)`. The
    expanded header's `ag-sort` button is pulled into a `sortButton` local, and the header's right
    child is `h_flex().items_center().gap(6).child(namingControl).child(sortButton)` when
    `namingControl` is set (otherwise `sortButton`). When `collapsed && Boolean(namingControl)`, a
    centered `h_flex().min_h(28).flex_none()` row with `namingControl` goes above the agent list.
11. **`render()` — top separator:** reads the layout once for both the sidebar width and
    `hasLayoutDividerAboveAgents` from `layout-divider.js`. Apply the root's top border only when
    that helper finds no adjacent visible column divider for the mounted Agents block. Suppress it
    only when `herdr.placement?.()` returns `null` (a layout block) and `herdr.layoutOptions?.()`
    returns an options object; overlays, floating copies, and Herdr builds without either API keep
    their border.

The type annotations for `checkJs`, spread through the file: the `@typedef` imports at the top,
JSDoc `@param`/`@returns`/`@type` on functions, closures and fields, `this.hovered = null` in
`init`, `/** @type {Color} */` casts on the template-literal colors in `status()`, `render(_cx)`
with a cast `theme()`, and typed `reduce` accumulators.

When Herdr updates `agents/main.js`, diff the old and new shipped files and apply that diff to
`mods/herdr-context-meter/main.js` (or copy the new file over and re-apply both kinds of change),
update `cloned_from.version` in `mod.json`, and run `npm test && npm run check`; `tsc` points at
any annotation still missing.

Two more differences exist only so the tests can reach the code: `clean` and `title` are `export`ed
(Herdr only uses the default export), and `test/main.test.js` loads `main.js` against stubs of
`gpui-kit`, `gpui-base` and `herdr`.

### Props

| Prop | Default | Meaning |
|---|---|---|
| `warn` | `40` | Share (percent of the window) from which the entry is yellow. |
| `critical` | `50` | Share from which it is red. A missing value, or one that is not a number above 0 and up to 100, falls back to its own default; if `warn` is then not below `critical`, both fall back to the defaults. |
| `windows` | `{}` | Window per Claude or `agy` model, in tokens: `{ "claude-opus-5": 500000 }`. A key is a model id or its start (an `agy` display name such as `Gemini 4 Argon (High)` is matched as `gemini-4-argon`); the longest match wins and beats the built-in table. Setting a smaller window than the real one makes the shares reach the thresholds sooner. |
| `tab_namer` | `false` | Set to `true` on the Agents block to enable the tab namer and show its control. |
| `firstmate_home` | unset | Optional Firstmate home for resolving task names, for example `"~/firstmate"`. |
| `firstmate_homes` | `[]` | Additional Firstmate home paths for resolving task names. |

### Optional tab naming

Add `"tab_namer": true` to the Agents block's existing `props`. The tab icon and count sit
beside the sort button and at the top of the folded rail. The count is named agent tabs
over all agent tabs across spaces, including manually named tabs. A tab counts once if
it has a terminal pane with an agent status, a recognized agent program, or a Firstmate
task label.

Left-click to enable naming and refresh immediately, or to refresh when it is already on.
Right-click toggles naming, with naming resuming at the next refresh when turned back on.
The control uses the same dim tint and foreground hover as its neighbors. It is quieter
when naming is off. Hover for the state, count, and actions.

To use two Firstmate homes in one Agents sidebar, set their paths in the Agents block's `props`.

```json
{
  "tab_namer": true,
  "firstmate_homes": ["~/example/studio", "~/example/library"]
}
```

You can keep `firstmate_home` and add paths with `firstmate_homes`. A `home` prop supplies the
single path when `firstmate_home` is unset. The namer reads each home's backlog independently
and uses the terminal's `firstmate.home` label to choose the title, including when two homes share
a task ID. An unnamed Firstmate tab gets its task ID if its home or title is unavailable. Other
agent tabs use the terminal name, terminal title, or pane title. The namer preserves manual names
and remembers its own names across restarts.
When migrating from the standalone tab namer, keep the same `firstmate_home` value and remove
the standalone block in the same layout change. The Agents view uses the same saved on/off
setting and owned names.

## Develop

Plain JavaScript with `checkJs`, no build step. `usage.js` (reading and wording rules),
`sources.js` (finding and tailing session files; all I/O through an injected host),
`rounds.js` (the no-stall round tickets), `tags.js` (space-tag badges and row labels), and
`meter.js` (polling and row/rail drawing through injected UI/host) are tested. The cloned
`agents` view in `main.js` mounts the optional `tab-namer.js` helper. Its naming rules are
in `naming.js`, which can run outside Herdr. The optional Usage view lives in
`usage-part.js`, with quota parsing and formatting in `quota-usage.js` and shared
polling in `usage-feed.js`.

```sh
npm test            # Offline Node tests for Agents, context, tab naming, and Usage
npm run check       # herdr-app check (also writes gpui-kit.d.ts) and tsc
```
