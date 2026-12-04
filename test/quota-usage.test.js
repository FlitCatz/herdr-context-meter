import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SOURCES,
  age, cell, clock, codexRows, pendingRows, quotaRows, rail, span, tightest, tip, unavailable,
} from "../mods/herdr-context-meter/quota-usage.js";

const MIN = 60000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-12T01:30:00Z");

/** @param {unknown} report */
const ran = (report, code = 0) => ({ code, stdout: JSON.stringify(report) });

// Fictional reports shaped like `quota-axi --provider claude,agy --full --json`.
const quota = {
  schemaVersion: 5,
  generatedAt: "2026-11-12T01:30:00.000Z",
  providers: [
    {
      provider: "claude", plan: "max", accountKeys: ["default"], state: { status: "fresh", stale: false },
      windows: [
        { id: "five_hour", kind: "session", percentRemaining: 84, resetsAt: "2026-11-12T05:10:00.381247+00:00" },
        { id: "seven_day", kind: "weekly", percentRemaining: 38, resetsAt: "2026-11-13T19:00:00+00:00" },
        { id: "model:fable", kind: "model", percentRemaining: 77, resetsAt: "2026-11-13T19:00:00+00:00" },
      ],
    },
    {
      provider: "agy", accountKeys: ["default"], state: { status: "fresh", stale: false },
      windows: [
        { id: "gemini_5h", kind: "session", percentRemaining: 98, resetsAt: "2026-11-12T06:00:00.000Z" },
        { id: "gemini_weekly", kind: "weekly", percentRemaining: 95, resetsAt: "2026-11-16T02:30:00.000Z" },
        { id: "claude_gpt_5h", kind: "session", percentRemaining: 100, resetsAt: "2026-11-12T06:30:00.000Z" },
      ],
    },
  ],
};

// Fictional accounts shaped like `codex-multi-auth limits --json`.
/** @param {number} index @param {object} [over] */
const account = (index, over = {}) => ({
  index, enabled: true, current: false,
  label: `Account ${index + 1} (Example Team [id:ab12c${index}], ex***@***.com, id:ab12c${index})`,
  quota: {
    updatedAt: NOW - 46 * MIN, status: 200, planType: "team",
    primary: { usedPercent: 12, windowMinutes: 300, resetAtMs: NOW + 4 * HOUR + 14 * MIN },
    secondary: { usedPercent: 95, windowMinutes: 10080, resetAtMs: NOW + 26 * HOUR },
  },
  ...over,
});
const limits = { schemaVersion: 1, generatedAt: NOW, mode: "cached", accounts: [account(0), account(1), account(2, { current: true })] };

test("quotaRows reads Claude and Gemini's 5-hour and weekly windows, and Fable's own weekly one", () => {
  const [claude, fable, gemini] = quotaRows(ran(quota));
  assert.deepEqual(claude, {
    id: "claude", name: "Claude", plan: "max", readAt: NOW,
    fiveHour: { left: 84, resetAt: Date.parse("2026-11-12T05:10:00.381Z") },
    weekly: { left: 38, resetAt: Date.parse("2026-11-13T19:00:00Z") },
  });
  assert.deepEqual(gemini, {
    id: "gemini", name: "Gemini", plan: undefined, readAt: NOW,
    fiveHour: { left: 98, resetAt: Date.parse("2026-11-12T06:00:00Z") },
    weekly: { left: 95, resetAt: Date.parse("2026-11-16T02:30:00Z") },
  });
  assert.deepEqual(fable, {
    id: "fable", name: "Fable", plan: "max", readAt: NOW, fiveHour: null,
    weekly: { left: 77, resetAt: Date.parse("2026-11-13T19:00:00Z") },
  });
  // No other window makes a row: not agy's claude_gpt ones, not a model window that isn't Fable.
  assert.equal(quotaRows(ran(quota)).length, 3);
});

test("quotaRows takes a reused reading's own time, not the report's", () => {
  const report = structuredClone(quota);
  Object.assign(report.providers[0].state, { reused: true, refreshedAt: "2026-11-12T01:20:00.000Z" });
  assert.equal(quotaRows(ran(report))[0].readAt, NOW - 10 * MIN);
});

test("quotaRows doesn't date a stale reading without its time as new", () => {
  // An edge case: a stale reading whose state carries no refreshedAt of its own.
  const report = structuredClone(quota);
  report.providers[0].state = { status: "stale", stale: true };
  const [claude] = quotaRows(ran(report));
  assert.equal(claude.readAt, null);
  assert.deepEqual(claude.weekly, { left: 38, resetAt: Date.parse("2026-11-13T19:00:00Z") });
  assert.equal(age(claude, NOW), "old");
  assert.match(tip(claude, NOW), /Read at an unknown time\.$/);
});

test("quotaRows keeps a live agy reading current when quota-axi --full --json marks it stale", () => {
  const report = structuredClone(quota);
  report.providers[1] = {
    provider: "agy",
    source: "cli",
    accountKeys: ["default"],
    attempts: [{ source: "cli", status: "success" }],
    state: { status: "stale", stale: true, refreshedAt: "2026-11-12T01:29:59.000Z", sourcesTried: ["cli"] },
    windows: [
      { id: "gemini_5h", kind: "session", percentRemaining: 81, resetsAt: "2026-11-12T05:14:32.000Z" },
      { id: "gemini_weekly", kind: "weekly", percentRemaining: 19, resetsAt: "2026-11-17T01:53:10.000Z" },
      { id: "claude_gpt_5h", kind: "session", percentRemaining: 100, resetsAt: "1970-01-01T00:00:00.000Z" },
      { id: "claude_gpt_weekly", kind: "weekly", percentRemaining: 100, resetsAt: "1970-01-01T00:00:00.000Z" },
    ],
  };
  const [claude, fable, gemini] = quotaRows(ran(report));
  assert.equal(gemini.readAt, NOW - 1000);
  assert.equal(age(gemini, NOW, SOURCES.quota.staleMs), null);
  assert.match(tip(gemini, NOW), /Read <1m ago\.$/);
  // Unaffected providers keep their readings and timestamps.
  assert.equal(claude.readAt, NOW);
  assert.equal(fable.readAt, NOW);
});

test("quotaRows preserves cached age or unknown 'old' on failed, cached, or reused stale reads", () => {
  const cachedWithTime = structuredClone(quota);
  cachedWithTime.providers[1] = {
    provider: "agy",
    source: "cache",
    attempts: [{ source: "cli", status: "failed", error: "timeout" }, { source: "loopback", status: "failed", error: "no endpoint" }],
    state: {
      status: "stale",
      stale: true,
      refreshedAt: new Date(NOW - 46 * MIN).toISOString(),
      error: "timeout",
      sourcesTried: ["cli", "loopback", "cache"],
    },
    windows: [
      { id: "gemini_5h", kind: "session", percentRemaining: 81, resetsAt: "2026-11-12T05:14:32.000Z" },
      { id: "gemini_weekly", kind: "weekly", percentRemaining: 19, resetsAt: "2026-11-17T01:53:10.000Z" },
    ],
  };
  const [, , cachedGemini] = quotaRows(ran(cachedWithTime));
  assert.equal(cachedGemini.readAt, NOW - 46 * MIN);
  assert.equal(age(cachedGemini, NOW, SOURCES.quota.staleMs), "46m");
  assert.match(tip(cachedGemini, NOW), /Read 46m ago\.$/);

  // An untimed cached Claude fallback stays "old".
  const untimedCached = structuredClone(quota);
  untimedCached.providers[0] = {
    provider: "claude",
    source: "cache",
    state: { status: "stale", stale: true, error: "rate_limited", sourcesTried: ["oauth-profile", "cache"] },
    windows: [
      { id: "five_hour", kind: "session", percentRemaining: 84, resetsAt: "2026-11-12T05:10:00.000Z" },
    ],
  };
  const [untimedClaude] = quotaRows(ran(untimedCached));
  assert.equal(untimedClaude.readAt, null);
  assert.equal(age(untimedClaude, NOW, SOURCES.quota.staleMs), "old");

  // A defensive edge case quota-axi does not normally print: a reused stale reading without
  // refreshedAt never falls back to generatedAt.
  const untimedReused = structuredClone(quota);
  untimedReused.providers[1] = {
    provider: "agy",
    state: { status: "stale", stale: true, reused: true },
    windows: [
      { id: "gemini_5h", kind: "session", percentRemaining: 81, resetsAt: "2026-11-12T05:14:32.000Z" },
    ],
  };
  const [, , reusedGemini] = quotaRows(ran(untimedReused));
  assert.equal(reusedGemini.readAt, null);
  assert.equal(age(reusedGemini, NOW, SOURCES.quota.staleMs), "old");
});

test("quotaRows dates Claude and Fable as plain --json would, though --full keeps every refreshedAt", () => {
  // quota-axi's `--json` (render.js quotaJsonReport) keeps state.refreshedAt only for a reused
  // reading; `--full` keeps it always. Claude and Fable rows must read the same either way.
  const fresh = structuredClone(quota);
  fresh.providers[0].state = { status: "fresh", stale: false, refreshedAt: new Date(NOW - 5 * MIN).toISOString() };
  const [freshClaude, freshFable] = quotaRows(ran(fresh));
  assert.equal(freshClaude.readAt, NOW);
  assert.equal(freshFable.readAt, NOW);

  // A cached fallback after a failed oauth read, shaped like quota-axi's staleClaudeReport.
  const fallback = structuredClone(quota);
  Object.assign(fallback.providers[0], {
    source: "cache",
    attempts: [{ source: "oauth", status: "failed", error: "rate_limited" }],
    state: {
      status: "stale", stale: true, refreshedAt: new Date(NOW - 46 * MIN).toISOString(),
      error: "rate_limited", sourcesTried: ["oauth", "cache"],
    },
  });
  const [cachedClaude, cachedFable] = quotaRows(ran(fallback));
  assert.equal(cachedClaude.readAt, null);
  assert.equal(age(cachedClaude, NOW, SOURCES.quota.staleMs), "old");
  assert.equal(cachedFable.readAt, null);

  const reused = structuredClone(quota);
  reused.providers[0].state = { status: "stale", stale: true, reused: true, refreshedAt: new Date(NOW - 46 * MIN).toISOString() };
  const [reusedClaude] = quotaRows(ran(reused));
  assert.equal(reusedClaude.readAt, NOW - 46 * MIN);
  assert.equal(age(reusedClaude, NOW, SOURCES.quota.staleMs), "46m");
});

test("quotaRows says unavailable, with the reason, instead of guessing", () => {
  const reasons = (/** @type {import("../mods/herdr-context-meter/quota-usage.js").Ran} */ r) => quotaRows(r).map((row) => row.reason);
  assert.deepEqual(reasons(null), Array(3).fill("quota-axi could not be run"));
  assert.deepEqual(reasons({ code: 0, stdout: "" }), Array(3).fill("quota-axi printed no reading"));
  assert.deepEqual(reasons({ code: 2, stdout: "boom" }), Array(3).fill("quota-axi failed (exit 2)"));

  const report = structuredClone(quota);
  report.providers[0].state = { status: "auth_required", stale: false };
  Object.assign(report.providers[1], { notSetUp: true });
  // A valid report is read even when the program exits non-zero for a provider it couldn't read.
  const rows = quotaRows(ran(report, 1));
  assert.deepEqual(rows[0], unavailable("claude", "Claude", "sign-in needed"));
  assert.deepEqual(rows[1], unavailable("fable", "Fable", "sign-in needed"));
  assert.deepEqual(rows[2], unavailable("gemini", "Gemini", "not set up on this Mac"));

  report.providers = [{ provider: "claude", state: { status: "fresh", stale: false }, windows: [{ id: "model:fable", percentRemaining: 77 }] }];
  assert.deepEqual(reasons(ran(report)), [
    "no 5-hour or weekly window reported", undefined, "not set up on this Mac",
  ]);
});

test("quotaRows shows Fable as unavailable when its window is missing from the reading", () => {
  const report = structuredClone(quota);
  report.providers[0].windows = report.providers[0].windows.filter((w) => w.id !== "model:fable");
  const rows = quotaRows(ran(report));
  assert.deepEqual(rows[1], unavailable("fable", "Fable", "no weekly window reported"));
  // Claude and Gemini keep their own numbers.
  assert.equal(rows[0].weekly?.left, 38);
  assert.equal(rows[2].weekly?.left, 95);
});

test("quotaRows keeps the window it has when the other is missing", () => {
  const report = structuredClone(quota);
  report.providers[0].windows = [{ id: "seven_day", kind: "weekly", percentRemaining: 140.2, resetsAt: "not a date" }];
  const [claude] = quotaRows(ran(report));
  assert.equal(claude.fiveHour, null);
  assert.deepEqual(claude.weekly, { left: 100, resetAt: null });
});

test("codexRows lists every account in order, with what is left of each window", () => {
  const rows = codexRows(ran(limits));
  assert.deepEqual(rows.map((r) => r.name), ["Codex 1", "Codex 2", "Codex 3"]);
  assert.deepEqual(rows.map((r) => r.current), [false, false, true]);
  assert.deepEqual(rows[0], {
    id: "codex:0", name: "Codex 1",
    label: "Account 1 (Example Team [id:ab12c0], ex***@***.com, id:ab12c0)", current: false, enabled: true,
    plan: "team", readAt: NOW - 46 * MIN,
    fiveHour: { left: 88, resetAt: NOW + 4 * HOUR + 14 * MIN },
    weekly: { left: 5, resetAt: NOW + 26 * HOUR },
  });
});

test("codexRows goes by each window's length, not its position", () => {
  const weekOnly = account(0, { quota: { updatedAt: NOW, status: 200, primary: { usedPercent: 30, windowMinutes: 10080, resetAtMs: NOW + HOUR } } });
  const [row] = codexRows(ran({ accounts: [weekOnly] }));
  assert.equal(row.fiveHour, null);
  assert.deepEqual(row.weekly, { left: 70, resetAt: NOW + HOUR });

  const odd = account(0, { quota: { updatedAt: NOW, status: 200, primary: { usedPercent: 30, windowMinutes: 60, resetAtMs: NOW + HOUR } } });
  assert.equal(codexRows(ran({ accounts: [odd] }))[0].reason, "no 5-hour or weekly window reported");
});

test("codexRows shows a rate-limited account's windows", () => {
  // codex-multi-auth caches a 429 answer with its quota headers and lists it as rate-limited.
  const exhausted = account(1, { quota: {
    updatedAt: NOW - 5 * MIN, status: 429, planType: "team",
    primary: { usedPercent: 40, windowMinutes: 300, resetAtMs: NOW + HOUR },
    secondary: { usedPercent: 100, windowMinutes: 10080, resetAtMs: NOW + 50 * HOUR },
  } });
  const [row] = codexRows(ran({ accounts: [exhausted] }));
  assert.equal(row.reason, undefined);
  assert.deepEqual(row.fiveHour, { left: 60, resetAt: NOW + HOUR });
  assert.deepEqual(row.weekly, { left: 0, resetAt: NOW + 50 * HOUR });
  assert.deepEqual(tightest(row, NOW), { text: "0%", level: "low" });
});

test("codexRows says unavailable for an account without a reading, and when the program fails", () => {
  const rows = codexRows(ran({ accounts: [account(0), account(1, { quota: undefined, enabled: false })] }));
  assert.equal(rows[1].reason, "no reading yet");
  assert.equal(rows[1].enabled, false);
  assert.equal(rows[1].name, "Codex 2");
  assert.equal(age(rows[1], NOW), null);

  assert.deepEqual(codexRows(null), [unavailable("codex", "Codex", "codex-multi-auth could not be run")]);
  assert.deepEqual(codexRows({ code: 1, stdout: "" }), [unavailable("codex", "Codex", "codex-multi-auth failed (exit 1)")]);
  assert.deepEqual(codexRows(ran({ accounts: [] })), [unavailable("codex", "Codex", "no Codex accounts listed")]);
});

test("codexRows falls back to the account's place when it has no label or index", () => {
  const [row] = codexRows(ran({ accounts: [{ quota: account(0).quota }] }));
  assert.equal(row.id, "codex:0");
  assert.equal(row.name, "Codex 1");
});

test("codexRows gives distinct ids even when accounts share a masked label or index", () => {
  const sameLabel = "Account (ex***@***.com)";
  const rows = codexRows(ran({
    accounts: [
      account(0, { label: sameLabel }),
      account(1, { label: sameLabel }),
      account(1, { label: sameLabel }),
      { label: sameLabel, quota: account(0).quota },
    ],
  }));
  const ids = rows.map((r) => r.id);
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(ids, ["codex:0", "codex:1", "codex:2", "codex:3"]);
  // The masked label stays display-only (used in the tooltip).
  assert.ok(rows.every((r) => r.label === sameLabel));
  assert.match(tip(rows[0], NOW), /^Account \(ex\*\*\*@\*\*\*\.com\)/);
  assert.match(tip(rows[1], NOW), /^Account \(ex\*\*\*@\*\*\*\.com\)/);
});

test("span is short at every size", () => {
  assert.equal(span(-5), "<1m");
  assert.equal(span(59999), "<1m");
  assert.equal(span(42 * MIN), "42m");
  assert.equal(span(4 * HOUR + 5 * MIN), "4h05m");
  assert.equal(span(23 * HOUR + 59 * MIN), "23h59m");
  assert.equal(span(51 * HOUR + 20 * MIN), "2d3h");
  assert.equal(span(96 * HOUR + 59 * MIN), "4d");
});

test("cell shows the share left, the time to the reset and a level", () => {
  assert.deepEqual(cell({ left: 84.4, resetAt: NOW + 3 * HOUR + 40 * MIN }, NOW), { percent: "84%", reset: "3h40m", left: 84.4, level: "ok" });
  assert.equal(cell({ left: 24.9, resetAt: null }, NOW).level, "warn");
  assert.equal(cell({ left: 25, resetAt: null }, NOW).level, "ok");
  assert.equal(cell({ left: 9.9, resetAt: null }, NOW).level, "low");
  assert.deepEqual(cell({ left: 0, resetAt: null }, NOW), { percent: "0%", reset: "", left: 0, level: "low" });
  assert.deepEqual(cell(null, NOW), { percent: "–", reset: "", left: null, level: "none" });
});

test("cell drops a share that was read before its window reset", () => {
  assert.deepEqual(cell({ left: 5, resetAt: NOW - MIN }, NOW), { percent: "–", reset: "reset", left: null, level: "none" });
  assert.deepEqual(cell({ left: 5, resetAt: NOW }, NOW), { percent: "–", reset: "reset", left: null, level: "none" });
});

test("conflicting resetAt at or before readAt keeps the share and leaves only the reset time unknown", () => {
  // Codex reading taken 1s after the reported resetAtMs with 80% remaining.
  const lagged = account(0, {
    quota: {
      updatedAt: NOW, status: 200, planType: "team",
      primary: { usedPercent: 20, windowMinutes: 300, resetAtMs: NOW - 1000 },
      secondary: { usedPercent: 10, windowMinutes: 10080, resetAtMs: NOW + 24 * HOUR },
    },
  });
  const [codexRow] = codexRows(ran({ accounts: [lagged] }));
  assert.deepEqual(codexRow.fiveHour, { left: 80, resetAt: null });
  assert.deepEqual(cell(codexRow.fiveHour, NOW), { percent: "80%", reset: "", left: 80, level: "ok" });
  assert.deepEqual(tightest(codexRow, NOW), { text: "80%", level: "ok" });
  assert.match(tip(codexRow, NOW), /5-hour: 80% left\./);
  assert.doesNotMatch(tip(codexRow, NOW), /after this reading/);

  // quota-axi fresh reading whose resetsAt is equal to or earlier than generatedAt.
  const qReport = structuredClone(quota);
  qReport.providers[0].windows[0] = { id: "five_hour", kind: "session", percentRemaining: 75, resetsAt: "2026-11-12T01:30:00.000Z" };
  const [claudeRow] = quotaRows(ran(qReport));
  assert.deepEqual(claudeRow.fiveHour, { left: 75, resetAt: null });
  assert.deepEqual(cell(claudeRow.fiveHour, NOW), { percent: "75%", reset: "", left: 75, level: "ok" });

  // A reading genuinely taken before resetAt keeps its reset and drops to reset once now >= resetAt.
  const before = account(0, {
    quota: {
      updatedAt: NOW - 2 * MIN, status: 200, planType: "team",
      primary: { usedPercent: 95, windowMinutes: 300, resetAtMs: NOW - MIN },
      secondary: { usedPercent: 10, windowMinutes: 10080, resetAtMs: NOW + 24 * HOUR },
    },
  });
  const [beforeRow] = codexRows(ran({ accounts: [before] }));
  assert.deepEqual(beforeRow.fiveHour, { left: 5, resetAt: NOW - MIN });
  assert.deepEqual(cell(beforeRow.fiveHour, NOW), { percent: "–", reset: "reset", left: null, level: "none" });
  assert.match(tip(beforeRow, NOW), /5-hour: reset .+, after this reading\./);

  // An unknown readAt still drops an already-past resetAt without falsely claiming "after this reading".
  const stalePast = {
    id: "claude", name: "Claude", readAt: null,
    fiveHour: { left: 5, resetAt: new Date(2026, 10, 12, 9, 30).getTime() }, weekly: null,
  };
  const later = new Date(2026, 10, 12, 10, 30).getTime();
  assert.deepEqual(cell(stalePast.fiveHour, later), { percent: "–", reset: "reset", left: null, level: "none" });
  assert.equal(tip(stalePast, later), "Claude. 5-hour: reset Thu 09:30. Weekly: not reported. Read at an unknown time.");
});

test("age speaks up only once a reading is older than its source's refresh", () => {
  const [row] = codexRows(ran(limits));
  const stale = 3 * MIN;
  assert.equal(age(row, NOW, stale), "46m");
  assert.equal(age({ ...row, readAt: NOW - stale + 1 }, NOW, stale), null);
  assert.equal(age({ ...row, readAt: NOW - stale }, NOW, stale), "3m");
  assert.equal(age({ ...row, readAt: NOW - 7 * MIN }, NOW, 7 * MIN), "7m");
  assert.equal(age({ ...row, readAt: NOW - 7 * MIN + 1 }, NOW, 7 * MIN), null);
  assert.equal(age({ ...row, readAt: NOW - 7 * HOUR - 59 * MIN }, NOW, stale), "7h");
  assert.equal(age({ ...row, readAt: NOW - 49 * HOUR }, NOW, stale), "2d");
  assert.equal(age({ ...row, readAt: null }, NOW, stale), "old");
  assert.equal(age(pendingRows().codex[0], NOW, stale), null);
});

test("tightest picks the smaller share for the folded sidebar", () => {
  const [row] = codexRows(ran(limits));
  assert.deepEqual(tightest(row, NOW), { text: "5%", level: "low" });
  assert.deepEqual(tightest({ ...row, weekly: null }, NOW), { text: "88%", level: "ok" });
  // The weekly window reset since the reading, so only the 5-hour one still counts.
  assert.deepEqual(tightest({ ...row, weekly: { left: 5, resetAt: NOW + HOUR } }, NOW + 2 * HOUR), { text: "88%", level: "ok" });
  assert.deepEqual(tightest(unavailable("codex", "Codex", "x"), NOW), { text: "–", level: "none" });
});

test("rail keeps the reading's age on stale folded rows instead of showing them like fresh ones", () => {
  const [staleCodex] = codexRows(ran(limits));
  assert.deepEqual(rail(staleCodex, NOW, SOURCES.codex.staleMs), {
    short: "C1", text: "5%", level: "low", age: "46m",
  });
  const freshCodex = { ...staleCodex, readAt: NOW - SOURCES.codex.intervalMs };
  assert.deepEqual(rail(freshCodex, NOW, SOURCES.codex.staleMs), {
    short: "C1", text: "5%", level: "low", age: null,
  });
  const unknownAgeClaude = { ...quotaRows(ran(quota))[0], readAt: null };
  assert.deepEqual(rail(unknownAgeClaude, NOW, SOURCES.quota.staleMs), {
    short: "C", text: "38%", level: "ok", age: "old",
  });
  assert.deepEqual(rail(unavailable("codex:1", "Codex 2", "no reading yet"), NOW, SOURCES.codex.staleMs), {
    short: "C2", text: "–", level: "none", age: null,
  });
});

test("a weekly-only row folds to its weekly share and says the 5-hour window isn't reported", () => {
  const [, fable] = quotaRows(ran(quota));
  assert.deepEqual(tightest(fable, NOW), { text: "77%", level: "ok" });
  assert.match(tip(fable, NOW), /^Fable, max plan\. 5-hour: not reported\. Weekly: 77% left, resets /);
});

test("clock is local time with the weekday", () => {
  assert.equal(clock(new Date(2026, 10, 12, 14, 5).getTime()), "Thu 14:05");
  assert.equal(clock(new Date(2026, 10, 15, 0, 0).getTime()), "Sun 00:00");
});

test("tip spells the row out", () => {
  const at = new Date(2026, 10, 12, 10, 30).getTime();
  /** @type {import("../mods/herdr-context-meter/quota-usage.js").Row} */
  const row = {
    id: "claude", name: "Claude", plan: "max", readAt: at - 30000,
    fiveHour: { left: 84, resetAt: at + 3 * HOUR + 40 * MIN }, weekly: { left: 38, resetAt: at + 41 * HOUR + 30 * MIN },
  };
  assert.equal(tip(row, at), "Claude, max plan. 5-hour: 84% left, resets Thu 14:10. Weekly: 38% left, resets Sat 04:00. Read <1m ago.");
  assert.equal(
    tip({ ...row, label: "Account 3 (ex***@***.com)", current: true, weekly: null, fiveHour: { left: 5, resetAt: at - HOUR }, readAt: at - 2 * HOUR }, at),
    "Account 3 (ex***@***.com), in use, max plan. 5-hour: reset Thu 09:30, after this reading. Weekly: not reported. Read 2h00m ago.",
  );
  assert.equal(tip({ ...unavailable("gemini", "Gemini", "sign-in needed") }, at), "Gemini: unavailable, sign-in needed.");
  assert.equal(tip({ ...unavailable("codex:1", "Codex 2", "no reading yet"), enabled: false }, at), "Codex 2, disabled: unavailable, no reading yet.");
  assert.equal(tip(pendingRows().codex[0], at), "Codex: reading…");
});

test("pendingRows stands in for every row until the first read", () => {
  const { quota: q, codex } = pendingRows();
  assert.deepEqual([...q, ...codex].map((r) => [r.name, r.pending]), [["Claude", true], ["Fable", true], ["Gemini", true], ["Codex", true]]);
});

test("SOURCES reads Codex live past codex-multi-auth's 5-minute gate, quota without renewing", () => {
  // codex-multi-auth's `limits --refresh` skips an account read less than 5 minutes ago.
  assert.ok(SOURCES.codex.intervalMs > 5 * MIN);
  assert.ok(SOURCES.codex.args.includes("--refresh"));
  assert.ok(SOURCES.quota.args.includes("--full"));
  assert.ok(SOURCES.quota.args.includes("--json"));
  assert.ok(SOURCES.quota.args.includes("--no-credential-refresh"));
  for (const [key, source] of Object.entries(SOURCES)) {
    // A row waiting for its next refresh shows no age, and a read ends before the next is due.
    assert.ok(source.staleMs > source.intervalMs, key);
    assert.ok(source.timeoutMs < source.intervalMs, key);
    const row = { ...codexRows(ran(limits))[0], readAt: NOW - source.intervalMs };
    assert.equal(age(row, NOW, source.staleMs), null, key);
  }
});
