import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, openSync, readSync, closeSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXEC_TIMEOUT_MS, HEAD_BYTES, PROGRAMS, TAIL_SIZES, agyUuidsFromFiles, modelFromArgv, parseLsof, readAll, tailParse,
  withDescendants,
} from "../mods/herdr-context-meter/sources.js";
import { parseCodexTail } from "../mods/herdr-context-meter/usage.js";

const fixturePath = (/** @type {string} */ name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const CLAUDE = fixturePath("claude-transcript.jsonl");
const CODEX = fixturePath("codex-rollout.jsonl");
const CODEX_SUBAGENT = fixturePath("codex-subagent-rollout.jsonl");
const AGY = fixturePath("agy-transcript.jsonl");
const SESSION = "11111111-2222-4333-8444-555555555555";
const HOME = "/home/fake";

/** What `tail -c N file` prints: the last N bytes. */
function tail(/** @type {string} */ path, /** @type {number} */ bytes) {
  const size = statSync(path).size;
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  readSync(fd, buffer, 0, length, size - length);
  closeSync(fd);
  return buffer.toString("utf8");
}

/** What `head -c N file` prints: the first N bytes. */
function head(/** @type {string} */ path, /** @type {number} */ bytes) {
  const buffer = Buffer.alloc(Math.min(statSync(path).size, bytes));
  const fd = openSync(path, "r");
  readSync(fd, buffer, 0, buffer.length, 0);
  closeSync(fd);
  return buffer.toString("utf8");
}

/**
 * What `ps -o pid=,lstart=,comm= -p <pids>` prints in the C locale and UTC for a process table
 * of such lines: the pids asked for, or exit 1 and no output when none of them is running.
 */
function psOf(/** @type {string} */ procs, /** @type {string[]} */ args) {
  assert.deepEqual(args.slice(0, -1), ["LC_ALL=C", "TZ=UTC", PROGRAMS.ps, "-o", "pid=,lstart=,comm=", "-p"]);
  const pids = args[args.length - 1].split(",");
  const lines = procs.split("\n").filter((line) => pids.includes(line.trim().split(" ")[0]));
  return { code: lines.length > 0 ? 0 : 1, stdout: lines.map((line) => `${line}\n`).join(""), stderr: "" };
}

/**
 * A host with fake programs. `files` maps the path a program is asked for to a real file;
 * `calls` records every program run, so tests can check what was (not) asked.
 * @param {{ hc?: Record<string, unknown>, sessions?: Record<string, unknown>, textFiles?: Record<string, string>,
 *   files?: Record<string, string>, ps?: string, procs?: string, lsof?: string, lsofCode?: number, lsofStderr?: string,
 *   find?: string | ((args: string[]) => string),
 *   execFails?: (command: string, args: string[]) => Error | null }} [spec]
 */
function fakeHost(spec = {}) {
  /** @type {{ command: string, args: string[], timeout?: number }[]} */
  const calls = [];
  const host = {
    home: HOME,
    calls,
    async exec(/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{ timeout?: number }} */ options = {}) {
      calls.push({ command, args, timeout: options.timeout });
      const failure = spec.execFails?.(command, args);
      if (failure) throw failure;
      if (command === PROGRAMS.tail) {
        const file = spec.files?.[args[2]];
        return file ? { code: 0, stdout: tail(file, Number(args[1])), stderr: "" } : { code: 1, stdout: "", stderr: "no such file" };
      }
      if (command === PROGRAMS.head) {
        const file = spec.files?.[args[2]];
        return file ? { code: 0, stdout: head(file, Number(args[1])), stderr: "" } : { code: 1, stdout: "", stderr: "no such file" };
      }
      if (command === PROGRAMS.ps) return { code: 0, stdout: spec.ps ?? "", stderr: "" };
      if (command === PROGRAMS.env) return psOf(spec.procs ?? "", args);
      if (command === PROGRAMS.lsof) return { code: spec.lsofCode ?? 1, stdout: spec.lsof ?? "", stderr: spec.lsofStderr ?? "" };
      if (command === PROGRAMS.find) {
        const stdout = typeof spec.find === "function" ? spec.find(args) : (spec.find ?? "");
        return { code: 0, stdout, stderr: "" };
      }
      throw new Error(`unexpected program ${command}`);
    },
    async hc(/** @type {string[]} */ args) {
      const info = spec.hc?.[args[1]];
      return info ? { code: 0, stdout: JSON.stringify(info), stderr: "" } : { code: 1, stdout: "", stderr: "unknown terminal" };
    },
    async readTextFile(/** @type {string} */ path) {
      if (spec.textFiles && path in spec.textFiles) return spec.textFiles[path];
      const pid = /sessions\/(\d+)\.json$/.exec(path)?.[1];
      const session = pid ? spec.sessions?.[pid] : undefined;
      return session ? JSON.stringify(session) : null;
    },
  };
  return host;
}

const terminal = (/** @type {number} */ pid, /** @type {string[]} */ argv) => ({
  foreground: argv ? { pid, argv } : { pid },
});
const ctx = () => ({ paths: new Map(), subagents: new Map(), windows: {} });
const claudeAgent = (/** @type {string} */ address) => ({ address, app: "claude-code", program: { name: "Claude Code" } });
const codexAgent = (/** @type {string} */ address) => ({ address, app: "codex", program: { name: "Codex" } });
const agyAgent = (/** @type {string} */ address) => ({ address, app: "antigravity", program: { name: "Antigravity" } });
const transcriptPath = `${HOME}/.claude/projects/-work-example-project/${SESSION}.jsonl`;

test("tail reader: only a bounded slice from the end, growing until a record is found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-tail-"));
  const path = join(dir, "rollout.jsonl");
  // The only record sits behind 400 KiB of lines that are not records.
  const filler = `${JSON.stringify({ type: "response_item", payload: { text: "x".repeat(1000) } })}\n`.repeat(400);
  writeFileSync(path, `${readTail(CODEX)}${filler}`);
  const host = fakeHost({ files: { [path]: path } });
  const rec = await tailParse(host, path, parseCodexTail);
  assert.equal(rec?.tokens, 120170);
  const sizes = host.calls.map((c) => Number(c.args[1]));
  assert.deepEqual(sizes, [TAIL_SIZES[0], TAIL_SIZES[1]]);
  assert.ok(host.calls.every((c) => c.command === PROGRAMS.tail && c.args[0] === "-c" && c.timeout === EXEC_TIMEOUT_MS));
  assert.ok(Math.max(...sizes) < statSync(path).size * 4, "never asks for the whole of a large file");
});

/** All of a file, as text. */
function readTail(/** @type {string} */ path) { return tail(path, 1 << 30); }

test("tail reader: stops at the largest slice, and rejects when the file cannot be read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-tail-"));
  const path = join(dir, "empty.jsonl");
  writeFileSync(path, "not a record\n");
  const host = fakeHost({ files: { [path]: path } });
  assert.equal(await tailParse(host, path, parseCodexTail), null);
  assert.equal(host.calls.length, TAIL_SIZES.length);
  await assert.rejects(tailParse(fakeHost(), "/missing", parseCodexTail));
});

test("ps and lsof output: a process and its descendants, files by pid", () => {
  const ps = "  1     0\n 10     1\n 11    10\n 12    11\n 20     1\n bad line\n";
  assert.deepEqual(withDescendants(ps, 10), [10, 11, 12]);
  assert.deepEqual(withDescendants(ps, 99), [99]);
  const lsof = "p11\nn/a/b/rollout-1.jsonl\nn/dev/null\np12\nn/c/rollout-2.jsonl\n";
  assert.deepEqual([...parseLsof(lsof)], [[11, ["/a/b/rollout-1.jsonl", "/dev/null"]], [12, ["/c/rollout-2.jsonl"]]]);
});

test("Claude: the session file names the session, whose transcript gives the share", async () => {
  const host = fakeHost({
    hc: { t1: terminal(500) },
    sessions: { 500: { pid: 500, sessionId: SESSION, cwd: "/work/example-project", name: "must not matter" } },
    find: `${transcriptPath}\n`,
    files: { [transcriptPath]: CLAUDE },
  });
  const entries = await readAll(host, [claudeAgent("t1")], ctx());
  const entry = entries.get("t1");
  assert.equal(entry?.state, "ok");
  assert.equal(entry?.state === "ok" && entry.used, 130631);
  assert.equal(entry?.state === "ok" && Math.round(entry.pct), 13);
  assert.ok(!JSON.stringify([...entries]).includes("SECRET"), "no conversation text in a result");
  const find = host.calls.find((c) => c.command === PROGRAMS.find);
  assert.deepEqual(find?.args, [`${HOME}/.claude/projects`, "-maxdepth", "2", "-name", `${SESSION}.jsonl`]);
});

test("Claude: the transcript path is found once per session, not on every round", async () => {
  const host = fakeHost({
    hc: { t1: terminal(500) },
    sessions: { 500: { pid: 500, sessionId: SESSION } },
    find: transcriptPath,
    files: { [transcriptPath]: CLAUDE },
  });
  const shared = ctx();
  await readAll(host, [claudeAgent("t1")], shared);
  await readAll(host, [claudeAgent("t1")], shared);
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.find).length, 1);
});

test("Claude: a session file of another pid or with a bad id is not trusted", async () => {
  for (const session of [{ pid: 999, sessionId: SESSION }, { pid: 500, sessionId: "../../etc/passwd" }]) {
    const host = fakeHost({ hc: { t1: terminal(500) }, sessions: { 500: session } });
    const entry = (await readAll(host, [claudeAgent("t1")], ctx())).get("t1");
    assert.deepEqual(entry, { state: "na", reason: "no session file", kind: "claude" });
    assert.deepEqual(host.calls, [], "no search by an untrusted id");
  }
});

test("Claude without a session file: n/a, and no transcript is looked for", async () => {
  const host = fakeHost({
    hc: { t1: terminal(500) },
    find: `${transcriptPath}\n`,
    files: { [transcriptPath]: CLAUDE },
  });
  const entry = (await readAll(host, [claudeAgent("t1")], ctx())).get("t1");
  assert.deepEqual(entry, { state: "na", reason: "no session file", kind: "claude" });
  assert.deepEqual(host.calls, [], "no find or tail without a session file");
});

test("Claude: no transcript yet, or no usage in it, is n/a with the reason", async () => {
  const none = fakeHost({ hc: { t1: terminal(500) }, sessions: { 500: { pid: 500, sessionId: SESSION } }, find: "" });
  assert.deepEqual((await readAll(none, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "no transcript yet", kind: "claude" });
  const dir = mkdtempSync(join(tmpdir(), "ctx-claude-"));
  const path = join(dir, `${SESSION}.jsonl`);
  writeFileSync(path, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
  const empty = fakeHost({ hc: { t1: terminal(500) }, sessions: { 500: { pid: 500, sessionId: SESSION } }, find: path, files: { [path]: path } });
  assert.deepEqual((await readAll(empty, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "no usage recorded yet", kind: "claude" });
});

test("Codex: the rollout the terminal's Codex has open, found through its process tree", async () => {
  const rollout = "/home/fake/.codex/sessions/2026/11/12/rollout-2026-11-12T16-17-04-aaaa.jsonl";
  const host = fakeHost({
    hc: { t5: terminal(100) },
    // 100 is the node wrapper; the codex binary is its grandchild and holds the file.
    ps: "100 1\n101 100\n102 101\n200 1\n",
    lsof: `p102\nn${rollout}\nn/home/fake/.codex/logs/other.log\np200\nn/home/fake/.codex/sessions/2026/11/12/rollout-zzz.jsonl\n`,
    files: { [rollout]: CODEX },
  });
  const entry = (await readAll(host, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(entry?.state, "ok");
  assert.equal(entry?.state === "ok" && entry.used, 120170);
  assert.equal(entry?.state === "ok" && entry.window, 258400);
  assert.equal(entry?.state === "ok" && Math.round(100 - entry.pct), 56);
  const lsof = host.calls.find((c) => c.command === PROGRAMS.lsof);
  assert.deepEqual(lsof?.args, ["-n", "-P", "-p", "100,101,102", "-Fpn"], "asks only about this terminal's processes");
});

test("Codex: two terminals in the same folder each get their own session, one ps and one lsof for all", async () => {
  const a = "/home/fake/.codex/sessions/2026/11/12/rollout-a.jsonl";
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const b = join(dir, "rollout-b.jsonl");
  // Session b is at 50 000 tokens.
  writeFileSync(b, `${JSON.stringify({ timestamp: "2026-11-12T08:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 50000 }, model_context_window: 258400 } } })}\n`);
  const host = fakeHost({
    hc: { t5: terminal(100), t6: terminal(200) },
    ps: "100 1\n101 100\n200 1\n201 200\n",
    lsof: `p101\nn${a}\np201\nn${b}\n`,
    files: { [a]: CODEX, [b]: b },
  });
  const entries = await readAll(host, [codexAgent("t5"), codexAgent("t6")], ctx());
  assert.equal(entries.get("t5")?.state === "ok" && entries.get("t5").used, 120170);
  assert.equal(entries.get("t6")?.state === "ok" && entries.get("t6").used, 50000);
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.ps).length, 1);
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.lsof).length, 1);
});

test("Codex: of several open rollouts (a resumed session) the one with the newest count wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const record = (/** @type {string} */ at, /** @type {number} */ total) => `${JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: total }, model_context_window: 258400 } } })}\n`;
  const old = join(dir, "rollout-old.jsonl");
  const fresh = join(dir, "rollout-new.jsonl");
  writeFileSync(old, record("2026-11-11T10:00:00Z", 200000));
  writeFileSync(fresh, record("2026-11-12T10:00:00Z", 30000));
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${old}\nn${fresh}\n`, files: { [old]: old, [fresh]: fresh } });
  const entry = (await readAll(host, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(entry?.state === "ok" && entry.used, 30000);
});

test("Codex: nothing open, or a failed ps, is n/a with the reason", async () => {
  const closed = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: "p100\nn/dev/null\n" });
  assert.deepEqual((await readAll(closed, [codexAgent("t5")], ctx())).get("t5"), { state: "na", reason: "session file not found", kind: "codex" });
  const failing = fakeHost({ hc: { t5: terminal(100) }, execFails: (command) => (command === PROGRAMS.ps ? new Error("timed out") : null) });
  assert.deepEqual((await readAll(failing, [codexAgent("t5")], ctx())).get("t5"), { state: "na", reason: "read timed out", kind: "codex" });
});

/** The lines of a fixture after its first (session_meta) line. */
const afterMeta = (/** @type {string} */ path) => readTail(path).split("\n").slice(1).join("\n");

/**
 * A sub-agent's session_meta shaped like codex-cli 0.167.0 writes it: parent_thread_id early,
 * more keys, the sub-agent source at about 1.8 KB, then some 20 KB of base_instructions.
 */
function bigSubagentMeta() {
  return JSON.stringify({
    timestamp: "2026-11-12T07:41:02.275Z", type: "session_meta",
    payload: {
      id: "01a1ce7e-011a-7340-afe6-5bb98b786d87", forked_from_id: null,
      parent_thread_id: "01a1ce9e-034f-7f60-ab6b-1ae16853a9ba",
      cwd: "/work/example-project", originator: "codex_cli_rs", cli_version: "0.167.0",
      model_provider: "openai", git: { branch: "main", repository_url: "https://example.invalid/repo", padding: "g".repeat(1450) },
      source: { subagent: { other: "guardian" } },
      base_instructions: { text: "You are a reviewer. ".repeat(1000) },
    },
  });
}

test("Codex: a sub-agent's rollout, open beside the session's with a newer count, is left out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const guardian = join(dir, "rollout-guardian.jsonl");
  const meta = bigSubagentMeta();
  assert.ok(meta.indexOf('"source":{"subagent"') > 1500 && meta.length > 20000, "realistic shape");
  writeFileSync(guardian, `${meta}\n${afterMeta(CODEX_SUBAGENT)}`);
  const main = "/home/fake/.codex/sessions/2026/11/12/rollout-main.jsonl";
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${main}\nn${guardian}\n`, files: { [main]: CODEX, [guardian]: guardian } });
  const entry = (await readAll(host, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(entry?.state === "ok" && entry.used, 120170);
  assert.ok(!host.calls.some((c) => c.command === PROGRAMS.tail && c.args[2] === guardian), "the sub-agent's counts are not read");
});

test("Codex: only sub-agent rollouts open is n/a, whichever key marks them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const spawned = join(dir, "rollout-spawned.jsonl");
  const meta = { timestamp: "2026-11-12T07:41:02.275Z", type: "session_meta", payload: { id: "01a1ce7e-011a-7340-afe6-5bb98b786d88", padding: "p".repeat(1500), source: { subagent: { thread_spawn: { depth: 1 } } } } };
  writeFileSync(spawned, `${JSON.stringify(meta)}\n${afterMeta(CODEX_SUBAGENT)}`);
  for (const path of [CODEX_SUBAGENT, spawned]) {
    const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn/x/rollout-sub.jsonl\n`, files: { "/x/rollout-sub.jsonl": path } });
    assert.deepEqual((await readAll(host, [codexAgent("t5")], ctx())).get("t5"), { state: "na", reason: "no main session file", kind: "codex" });
  }
});

test("Codex: instruction text that mentions the sub-agent keys does not make a session a sub-agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const main = join(dir, "rollout-main.jsonl");
  const text = 'A sub-agent\'s meta has "parent_thread_id":"<id>" and "source":{"subagent":{}}. ';
  const meta = { timestamp: "2026-11-12T07:17:04.734Z", type: "session_meta", payload: { id: "01a1ce9e-034f-7f60-ab6b-1ae16853a9ba", cwd: "/work/example-project", user_instructions: text, base_instructions: { text: text.repeat(300) } } };
  writeFileSync(main, `${JSON.stringify(meta)}\n${afterMeta(CODEX)}`);
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${main}\n`, files: { [main]: main } });
  const entry = (await readAll(host, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(entry?.state === "ok" && entry.used, 120170);
});

test("Codex: a rollout whose first line is not written yet is left out, and checked again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const guardian = join(dir, "rollout-guardian.jsonl");
  const main = "/home/fake/.codex/sessions/2026/11/12/rollout-main.jsonl";
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${main}\nn${guardian}\n`, files: { [main]: CODEX, [guardian]: guardian } });
  const shared = ctx();
  // Opened by Codex, its session_meta not written yet.
  writeFileSync(guardian, "");
  const first = (await readAll(host, [codexAgent("t5")], shared)).get("t5");
  assert.equal(first?.state === "ok" && first.used, 120170);
  writeFileSync(guardian, readTail(CODEX_SUBAGENT));
  const second = (await readAll(host, [codexAgent("t5")], shared)).get("t5");
  assert.equal(second?.state === "ok" && second.used, 120170, "the guardian's newer count is not shown");
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.head && c.args[2] === guardian).length, 2);
  assert.ok(!host.calls.some((c) => c.command === PROGRAMS.tail && c.args[2] === guardian));
});

test("Codex: the only rollout, its first line half written, is n/a until it can be told apart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const path = join(dir, "rollout-new.jsonl");
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${path}\n`, files: { [path]: path } });
  const shared = ctx();
  writeFileSync(path, readTail(CODEX).slice(0, 60));
  assert.deepEqual((await readAll(host, [codexAgent("t5")], shared)).get("t5"), { state: "na", reason: "no main session file", kind: "codex" });
  writeFileSync(path, readTail(CODEX));
  const entry = (await readAll(host, [codexAgent("t5")], shared)).get("t5");
  assert.equal(entry?.state === "ok" && entry.used, 120170);
});

test("Codex: the first line is read with a bounded head, once per file", async () => {
  const main = "/home/fake/.codex/sessions/2026/11/12/rollout-main.jsonl";
  const sub = "/home/fake/.codex/sessions/2026/11/12/rollout-sub.jsonl";
  const host = fakeHost({ hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${main}\nn${sub}\n`, files: { [main]: CODEX, [sub]: CODEX_SUBAGENT } });
  const shared = ctx();
  await readAll(host, [codexAgent("t5")], shared);
  const second = (await readAll(host, [codexAgent("t5")], shared)).get("t5");
  assert.equal(second?.state === "ok" && second.used, 120170);
  const heads = host.calls.filter((c) => c.command === PROGRAMS.head);
  assert.equal(HEAD_BYTES, 4096);
  assert.deepEqual(heads.map((c) => c.args).sort(), [["-c", "4096", main], ["-c", "4096", sub]]);
  assert.ok(heads.every((c) => c.timeout === EXEC_TIMEOUT_MS));
});

test("Codex: a first line that cannot be read is n/a, not a guess", async () => {
  const main = "/home/fake/.codex/sessions/2026/11/12/rollout-main.jsonl";
  const host = fakeHost({
    hc: { t5: terminal(100) }, ps: "100 1\n", lsof: `p100\nn${main}\n`, files: { [main]: CODEX },
    execFails: (command) => (command === PROGRAMS.head ? new Error("permission denied") : null),
  });
  assert.deepEqual((await readAll(host, [codexAgent("t5")], ctx())).get("t5"), { state: "na", reason: "read failed", kind: "codex" });
  assert.ok(!host.calls.some((c) => c.command === PROGRAMS.tail));
});

test("Codex: a missing or vanished auxiliary rollout does not discard a readable one, and all-failed shows the error", async () => {
  const good = "/home/fake/.codex/sessions/2026/11/12/rollout-good.jsonl";
  const vanishedTail = "/home/fake/.codex/sessions/2026/11/12/rollout-vanished-tail.jsonl";
  const vanishedHead = "/home/fake/.codex/sessions/2026/11/12/rollout-vanished-head.jsonl";

  // Passes head, then vanishes before tail
  const hostTailMissing = fakeHost({
    hc: { t5: terminal(100) },
    ps: "100 1\n",
    lsof: `p100\nn${good}\nn${vanishedTail}\n`,
    files: { [good]: CODEX },
    execFails: (command, args) => (command === PROGRAMS.tail && args[2] === vanishedTail ? new Error("no such file") : null),
  });
  // Let head see vanishedTail as a non-subagent rollout, while tail fails on it.
  const origExec = hostTailMissing.exec.bind(hostTailMissing);
  hostTailMissing.exec = async (command, args, options) => {
    if (command === PROGRAMS.head && args[2] === vanishedTail) {
      hostTailMissing.calls.push({ command, args, timeout: options?.timeout });
      return { code: 0, stdout: '{"type":"session_meta","payload":{"id":"1"}}\n', stderr: "" };
    }
    return origExec(command, args, options);
  };
  const tailRes = (await readAll(hostTailMissing, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(tailRes?.state, "ok");
  assert.equal(tailRes?.state === "ok" && tailRes.used, 120170);

  // Fails at head alongside a good rollout
  const hostHeadMissing = fakeHost({
    hc: { t5: terminal(100) },
    ps: "100 1\n",
    lsof: `p100\nn${good}\nn${vanishedHead}\n`,
    files: { [good]: CODEX },
  });
  const headRes = (await readAll(hostHeadMissing, [codexAgent("t5")], ctx())).get("t5");
  assert.equal(headRes?.state, "ok");
  assert.equal(headRes?.state === "ok" && headRes.used, 120170);

  // When every rollout fails at tail, report the error reason
  const hostAllTailFail = fakeHost({
    hc: { t5: terminal(100) },
    ps: "100 1\n",
    lsof: `p100\nn${good}\n`,
    files: { [good]: CODEX },
    execFails: (command) => (command === PROGRAMS.tail ? new Error("timed out") : null),
  });
  assert.deepEqual((await readAll(hostAllTailFail, [codexAgent("t5")], ctx())).get("t5"), { state: "na", reason: "read timed out", kind: "codex" });
});

test("agents it cannot read are n/a, each with its own reason", async () => {
  const host = fakeHost({ hc: {} });
  const entries = await readAll(host, [
    { address: "t9", app: "agy", program: { name: "Antigravity" } },
    { address: "vps/t7", app: "codex", program: { name: "Codex" } },
    claudeAgent("t1"),
  ], ctx());
  assert.deepEqual(entries.get("t9"), { state: "na", reason: "Antigravity has no readable context record" });
  assert.deepEqual(entries.get("vps/t7"), { state: "na", reason: "terminal on another machine" });
  assert.deepEqual(entries.get("t1"), { state: "na", reason: "no agent process found", kind: "claude" });
  assert.ok(!host.calls.some((c) => c.command === PROGRAMS.ps), "no process scan without a local Codex");
});

test("one failing read does not take the others down, and no number is carried over", async () => {
  const good = `${HOME}/.claude/projects/-w/${SESSION}.jsonl`;
  const host = fakeHost({
    hc: { t1: terminal(500), t2: terminal(501) },
    sessions: { 500: { pid: 500, sessionId: SESSION }, 501: { pid: 501, sessionId: "99999999-2222-4333-8444-555555555555" } },
    find: good,
    files: { [good]: CLAUDE },
    execFails: (command, args) => (command === PROGRAMS.find && args[4].startsWith("9999") ? new Error("timed out") : null),
  });
  const entries = await readAll(host, [claudeAgent("t1"), claudeAgent("t2")], ctx());
  assert.equal(entries.get("t1")?.state, "ok");
  assert.deepEqual(entries.get("t2"), { state: "na", reason: "read timed out", kind: "claude" });
});

test("every program is run by absolute path with a time limit", async () => {
  const rollout = "/home/fake/.codex/sessions/2026/11/12/rollout-a.jsonl";
  const host = fakeHost({
    hc: { t1: terminal(500), t5: terminal(100) },
    sessions: { 500: { pid: 500, sessionId: SESSION } },
    find: transcriptPath,
    ps: "100 1\n",
    lsof: `p100\nn${rollout}\n`,
    files: { [transcriptPath]: CLAUDE, [rollout]: CODEX },
  });
  await readAll(host, [claudeAgent("t1"), codexAgent("t5")], ctx());
  assert.ok(host.calls.length >= 4);
  for (const call of host.calls) {
    assert.ok(call.command.startsWith("/"), call.command);
    assert.equal(call.timeout, EXEC_TIMEOUT_MS, call.command);
  }
});

test("Agy: extracts uuid from conversations/<uuid>.db-shm and brain/<uuid> lsof paths", () => {
  const id1 = "2e8230b5-4816-4ef8-9fee-5b61efd5e974";
  const id2 = "c4e79c68-1f64-4464-80bf-592d8f51aa9f";
  assert.deepEqual(agyUuidsFromFiles([
    `${HOME}/.gemini/antigravity-cli/conversations/${id1}.db-shm`,
    `${HOME}/.gemini/antigravity-cli/conversations/${id1}.db-wal`,
    `${HOME}/.gemini/antigravity-cli/brain/${id2}/scratch/tmp.txt`,
    `${HOME}/.gemini/antigravity-cli/cli.log`,
  ]), [id1, id2]);
  assert.equal(modelFromArgv(["/opt/homebrew/bin/agy", "--model", "gemini-4-hydrogen-medium"]), "gemini-4-hydrogen-medium");
  assert.equal(modelFromArgv(["agy", "--model=gemini-4-argon-high"]), "gemini-4-argon-high");
  assert.equal(modelFromArgv(["agy"]), null);
});

test("Agy: reads transcript.jsonl via shared ps+lsof with Codex and resolves model from argv or settings", async () => {
  const agyId1 = "2e8230b5-4816-4ef8-9fee-5b61efd5e974";
  const agyId2 = "c4e79c68-1f64-4464-80bf-592d8f51aa9f";
  const transcript1 = `${HOME}/.gemini/antigravity-cli/brain/${agyId1}/.system_generated/logs/transcript.jsonl`;
  const transcript2 = `${HOME}/.gemini/antigravity-cli/brain/${agyId2}/.system_generated/logs/transcript.jsonl`;
  const rollout = "/home/fake/.codex/sessions/2026/11/12/rollout-a.jsonl";
  const host = fakeHost({
    hc: {
      t1: terminal(101, ["/opt/homebrew/bin/agy", "--model", "gemini-4-hydrogen-medium"]),
      t2: terminal(102, ["/opt/homebrew/bin/agy"]),
      t3: terminal(103, ["/opt/homebrew/bin/agy"]),
      t4: terminal(104),
    },
    ps: "101 1\n102 1\n103 1\n104 1\n",
    lsof: [
      `p101\nn${HOME}/.gemini/antigravity-cli/conversations/${agyId1}.db-shm`,
      `p102\nn${HOME}/.gemini/antigravity-cli/brain/${agyId2}`,
      `p103\nn${HOME}/.gemini/antigravity-cli/cli.log`,
      `p104\nn${rollout}`,
    ].join("\n"),
    files: { [transcript1]: AGY, [transcript2]: AGY, [rollout]: CODEX },
    textFiles: { [`${HOME}/.gemini/antigravity-cli/settings.json`]: JSON.stringify({ model: "Gemini 4 Argon (High)" }) },
  });
  const entries = await readAll(host, [agyAgent("t1"), agyAgent("t2"), agyAgent("t3"), codexAgent("t4")], ctx());
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.ps).length, 1);
  assert.equal(host.calls.filter((c) => c.command === PROGRAMS.lsof).length, 1);
  const e1 = entries.get("t1");
  assert.equal(e1?.state, "ok");
  assert.equal(e1?.state === "ok" && e1.used, 121755);
  assert.equal(e1?.state === "ok" && e1.model, "gemini-4-hydrogen-medium");
  const e2 = entries.get("t2");
  assert.equal(e2?.state, "ok");
  assert.equal(e2?.state === "ok" && e2.model, "Gemini 4 Argon (High)");
  assert.deepEqual(entries.get("t3"), { state: "na", reason: "session file not found", kind: "agy" });
  assert.equal(entries.get("t4")?.state, "ok");
});

test("Agy: a missing transcript is no usage yet, and does not hide another open conversation's", async () => {
  const fresh = "2e8230b5-4816-4ef8-9fee-5b61efd5e974";
  const recorded = "c4e79c68-1f64-4464-80bf-592d8f51aa9f";
  const transcript = `${HOME}/.gemini/antigravity-cli/brain/${recorded}/.system_generated/logs/transcript.jsonl`;
  const host = fakeHost({
    hc: { t1: terminal(101, ["agy", "--model", "gemini-4-hydrogen-medium"]), t2: terminal(102, ["agy", "--model", "gemini-4-hydrogen-medium"]) },
    ps: "101 1\n102 1\n",
    lsof: [
      `p101\nn${HOME}/.gemini/antigravity-cli/conversations/${fresh}.db`,
      `p102\nn${HOME}/.gemini/antigravity-cli/conversations/${fresh}.db\nn${HOME}/.gemini/antigravity-cli/brain/${recorded}`,
    ].join("\n"),
    files: { [transcript]: AGY },
  });
  const entries = await readAll(host, [agyAgent("t1"), agyAgent("t2")], ctx());
  assert.deepEqual(entries.get("t1"), { state: "na", reason: "no usage recorded yet", kind: "agy" });
  const e2 = entries.get("t2");
  assert.equal(e2?.state === "ok" && e2.used, 121755);
});

test("Agy: a timed-out transcript read says so instead of no usage yet", async () => {
  const id = "c4e79c68-1f64-4464-80bf-592d8f51aa9f";
  const transcript = `${HOME}/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
  const host = fakeHost({
    hc: { t1: terminal(101, ["agy", "--model", "gemini-4-hydrogen-medium"]) },
    ps: "101 1\n",
    lsof: `p101\nn${HOME}/.gemini/antigravity-cli/brain/${id}`,
    files: { [transcript]: AGY },
    execFails: (command) => (command === PROGRAMS.tail ? new Error("timed out") : null),
  });
  const entries = await readAll(host, [agyAgent("t1")], ctx());
  assert.deepEqual(entries.get("t1"), { state: "na", reason: "read timed out", kind: "agy" });
});

test("lsof: exit 1 with valid partial output still yields the listed sessions", async () => {
  const rollout = "/home/fake/.codex/sessions/2026/11/12/rollout-a.jsonl";
  const host = fakeHost({
    hc: { t5: terminal(100), t6: terminal(200) },
    ps: "100 1\n200 1\n",
    lsofCode: 1,
    lsof: `p100\nfcwd\nn/work\nn${rollout}\n`,
    lsofStderr: "lsof: WARNING: can't stat() tmpfs file system /tmp\n",
    files: { [rollout]: CODEX },
  });
  const entries = await readAll(host, [codexAgent("t5"), codexAgent("t6")], ctx());
  assert.equal(entries.get("t5")?.state, "ok");
  assert.equal(entries.get("t5")?.state === "ok" && entries.get("t5").used, 120170);
  assert.deepEqual(entries.get("t6"), { state: "na", reason: "session file not found", kind: "codex" });
});

test("lsof: non-zero exit with no PID records reports a classified read failure instead of session file not found", async () => {
  const cases = [
    { lsofCode: 1, lsof: "", lsofStderr: "lsof: permission denied\n", reason: "read failed: permission denied" },
    { lsofCode: 1, lsof: "", lsofStderr: "lsof: Operation not permitted\n", reason: "read failed: permission denied" },
    { lsofCode: 1, lsof: "", lsofStderr: "lsof: illegal process ID: bad\nusage: lsof [-?abhln]\n", reason: "read failed: invalid lsof arguments" },
    { lsofCode: 1, lsof: "", lsofStderr: "lsof: command timed out\n", reason: "read timed out" },
    { lsofCode: 1, lsof: "", lsofStderr: "", reason: "read failed" },
    { lsofCode: 2, lsof: "permission denied\n", lsofStderr: "lsof: permission denied\n", reason: "read failed: permission denied" },
  ];
  for (const c of cases) {
    const host = fakeHost({
      hc: { t1: terminal(500), t5: terminal(100), t6: terminal(200, ["agy"]) },
      sessions: { 500: { pid: 500, sessionId: SESSION } },
      find: `${transcriptPath}\n`,
      ps: "100 1\n200 1\n",
      lsofCode: c.lsofCode,
      lsof: c.lsof,
      lsofStderr: c.lsofStderr,
      files: { [transcriptPath]: CLAUDE },
    });
    const entries = await readAll(host, [claudeAgent("t1"), codexAgent("t5"), agyAgent("t6")], ctx());
    assert.equal(entries.get("t1")?.state, "ok", "Claude must stay unaffected by lsof failure");
    assert.deepEqual(entries.get("t5"), { state: "na", reason: c.reason, kind: "codex" }, c.lsofStderr || `code ${c.lsofCode}`);
    assert.deepEqual(entries.get("t6"), { state: "na", reason: c.reason, kind: "agy" }, c.lsofStderr || `code ${c.lsofCode}`);
  }
  assert.equal(parseLsof("permission denied\nnot a pid\n").size, 0);
});

test("Claude parked job: follows live bg session and /clear resumeSessionId, never frozen foreground", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-claude-parked-"));
  const fgId = SESSION;
  const firstBgId = "22222222-3333-4444-8555-666666666666";
  const clearedBgId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const jobId = "a1b2c3d4";
  const clearedTranscript = join(dir, `${clearedBgId}.jsonl`);
  writeFileSync(clearedTranscript, `${JSON.stringify({
    type: "assistant",
    message: { model: "claude-sonnet-4-6", usage: { input_tokens: 2000, cache_creation_input_tokens: 8000, cache_read_input_tokens: 80000 } },
  })}\n`);
  const host = fakeHost({
    hc: { t1: terminal(500) },
    sessions: {
      500: { pid: 500, kind: "interactive", sessionId: fgId, parkedJobId: jobId },
      600: { pid: 600, kind: "bg", jobId, sessionId: clearedBgId, procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: {
      [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({
        state: "working",
        sessionId: firstBgId,
        resumeSessionId: clearedBgId,
      }),
    },
    find: (args) => {
      if (args[0] === `${HOME}/.claude/sessions`) return `${HOME}/.claude/sessions/500.json\n${HOME}/.claude/sessions/600.json\n`;
      if (args[4] === `${clearedBgId}.jsonl`) return `${clearedTranscript}\n`;
      if (args[4] === `${fgId}.jsonl`) return `${transcriptPath}\n`;
      return "";
    },
    procs: "600 Mon Nov 30 09:59:55 2026 /Users/fictional/.local/bin/claude\n",
    files: { [transcriptPath]: CLAUDE, [clearedTranscript]: clearedTranscript },
  });
  const entry = (await readAll(host, [claudeAgent("t1")], ctx())).get("t1");
  assert.equal(entry?.state, "ok");
  assert.equal(entry?.state === "ok" && entry.used, 90000);
  assert.equal(entry?.state === "ok" && Math.round(entry.pct), 45);
  assert.ok(!host.calls.some((c) => c.command === PROGRAMS.find && c.args[4] === `${fgId}.jsonl`), "never looks up frozen foreground transcript");
});

test("Claude parked job: tracks /clear across rounds and restores normal behavior when parkedJobId is cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-claude-clear-"));
  const fgId = SESSION;
  const bgId1 = "22222222-3333-4444-8555-666666666666";
  const bgId2 = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const jobId = "1234abcd";
  const tBg1 = join(dir, `${bgId1}.jsonl`);
  const tBg2 = join(dir, `${bgId2}.jsonl`);
  const makeTranscript = (/** @type {number} */ total) => `${JSON.stringify({
    type: "assistant",
    message: { model: "claude-sonnet-4-6", usage: { input_tokens: total, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  })}\n`;
  writeFileSync(tBg1, makeTranscript(60000));
  writeFileSync(tBg2, makeTranscript(10000));

  /** @type {Record<string, unknown>} */
  let sessions = {
    500: { pid: 500, kind: "interactive", sessionId: fgId, parkedJobId: jobId },
    600: { pid: 600, kind: "bg", jobId, sessionId: bgId1, procStart: "Mon Nov 30 09:59:50 2026" },
  };
  /** @type {Record<string, string>} */
  let textFiles = {
    [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ state: "working", sessionId: bgId1 }),
  };
  const host = {
    home: HOME,
    /** @type {{ command: string, args: string[], timeout?: number }[]} */
    calls: [],
    async hc() { return { code: 0, stdout: JSON.stringify(terminal(500)), stderr: "" }; },
    async readTextFile(/** @type {string} */ path) {
      if (path in textFiles) return textFiles[path];
      const pid = /sessions\/(\d+)\.json$/.exec(path)?.[1];
      return pid && sessions[pid] ? JSON.stringify(sessions[pid]) : null;
    },
    async exec(/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{ timeout?: number }} */ options = {}) {
      this.calls.push({ command, args, timeout: options.timeout });
      if (command === PROGRAMS.find && args[0] === `${HOME}/.claude/sessions`) {
        return { code: 0, stdout: Object.keys(sessions).map((p) => `${HOME}/.claude/sessions/${p}.json`).join("\n"), stderr: "" };
      }
      if (command === PROGRAMS.find && args[0] === `${HOME}/.claude/projects`) {
        if (args[4] === `${bgId1}.jsonl`) return { code: 0, stdout: `${tBg1}\n`, stderr: "" };
        if (args[4] === `${bgId2}.jsonl`) return { code: 0, stdout: `${tBg2}\n`, stderr: "" };
        return { code: 0, stdout: `${transcriptPath}\n`, stderr: "" };
      }
      if (command === PROGRAMS.env) return psOf("600 Mon Nov 30 09:59:50 2026 claude", args);
      if (command === PROGRAMS.tail) {
        const target = args[2];
        const map = { [tBg1]: tBg1, [tBg2]: tBg2, [transcriptPath]: CLAUDE };
        return map[target] ? { code: 0, stdout: tail(map[target], Number(args[1])), stderr: "" } : { code: 1, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected ${command}`);
    },
  };

  const shared = ctx();
  const first = (await readAll(host, [claudeAgent("t1")], shared)).get("t1");
  assert.equal(first?.state === "ok" && first.used, 60000);

  // /clear inside the bg job: state.json retains bgId1 as sessionId and updates resumeSessionId to bgId2.
  sessions = {
    500: { pid: 500, kind: "interactive", sessionId: fgId, parkedJobId: jobId },
    600: { pid: 600, kind: "bg", jobId, sessionId: bgId2, procStart: "Mon Nov 30 09:59:50 2026" },
  };
  textFiles = {
    [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ state: "working", sessionId: bgId1, resumeSessionId: bgId2 }),
  };
  const second = (await readAll(host, [claudeAgent("t1")], shared)).get("t1");
  assert.equal(second?.state === "ok" && second.used, 10000);

  // Returned to foreground cleanly (parkedJobId cleared): resumes normal fg session lookup with no ps/sessions scan.
  sessions = { 500: { pid: 500, kind: "interactive", sessionId: fgId } };
  const callsBeforeReturn = host.calls.length;
  const third = (await readAll(host, [claudeAgent("t1")], shared)).get("t1");
  assert.equal(third?.state === "ok" && third.used, 130631);
  assert.ok(!host.calls.slice(callsBeforeReturn).some((c) => c.command === PROGRAMS.env || (c.command === PROGRAMS.find && c.args[0] === `${HOME}/.claude/sessions`)));
});

test("Claude parked job: validates jobId and sessionId before any path lookup", async () => {
  for (const badJobId of ["../../etc/passwd", "a1b2c3d4/../../x", "not-hex", ""]) {
    const readPaths = [];
    const host = fakeHost({
      hc: { t1: terminal(500) },
      sessions: { 500: { pid: 500, sessionId: SESSION, parkedJobId: badJobId } },
    });
    const origRead = host.readTextFile;
    host.readTextFile = async (p) => { readPaths.push(p); return origRead(p); };
    const entry = (await readAll(host, [claudeAgent("t1")], ctx())).get("t1");
    assert.deepEqual(entry, { state: "na", reason: "invalid parked job", kind: "claude" });
    assert.deepEqual(readPaths, [`${HOME}/.claude/sessions/500.json`], "never reads jobs path for invalid jobId");
    assert.deepEqual(host.calls, [], "never runs find or ps for invalid jobId");
  }

  // Invalid resumeSessionId in state.json must not fall back to job's first sessionId or run find/ps.
  const badResumeHost = fakeHost({
    hc: { t1: terminal(500) },
    sessions: { 500: { pid: 500, sessionId: SESSION, parkedJobId: "a1b2c3d4" } },
    textFiles: {
      [`${HOME}/.claude/jobs/a1b2c3d4/state.json`]: JSON.stringify({ state: "working", sessionId: SESSION, resumeSessionId: "../../etc/passwd" }),
    },
  });
  assert.deepEqual((await readAll(badResumeHost, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "invalid parked job session", kind: "claude" });
  assert.deepEqual(badResumeHost.calls, []);

  // Invalid sessionId in live bg session record must never reach find in projects/.
  const badBgSessionHost = fakeHost({
    hc: { t1: terminal(500) },
    sessions: {
      500: { pid: 500, sessionId: SESSION, parkedJobId: "a1b2c3d4" },
      600: { pid: 600, kind: "bg", jobId: "a1b2c3d4", sessionId: "../../etc/passwd", procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: {
      [`${HOME}/.claude/jobs/a1b2c3d4/state.json`]: JSON.stringify({ state: "working", sessionId: SESSION }),
    },
    find: (args) => (args[0] === `${HOME}/.claude/sessions` ? `${HOME}/.claude/sessions/600.json\n` : ""),
    procs: "600 Mon Nov 30 09:59:55 2026 claude\n",
  });
  assert.deepEqual((await readAll(badBgSessionHost, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "invalid parked job session", kind: "claude" });
  assert.ok(!badBgSessionHost.calls.some((c) => c.command === PROGRAMS.find && c.args[0] === `${HOME}/.claude/projects`));
});

test("Claude parked job: a live job idle between turns shows usage whatever its state and tempo", async () => {
  const bgSession = "22222222-3333-4444-8555-666666666666";
  const jobId = "a1b2c3d4";
  const bgPath = `${HOME}/.claude/projects/-w/${bgSession}.jsonl`;
  for (const status of [
    { state: "done", tempo: "idle" },
    { state: "done" },
    { state: "working", tempo: "idle" },
    { state: "working", tempo: "active" },
    { state: "failed", tempo: "idle" },
    { state: "stopped", tempo: "idle" },
    {},
  ]) {
    const host = fakeHost({
      hc: { t1: terminal(500) },
      sessions: {
        500: { pid: 500, sessionId: SESSION, parkedJobId: jobId },
        600: { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Thu Dec  3 09:59:55 2026" },
      },
      textFiles: { [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ ...status, sessionId: bgSession }) },
      find: (args) => {
        if (args[0] === `${HOME}/.claude/sessions`) return `${HOME}/.claude/sessions/600.json\n`;
        return args[4] === `${bgSession}.jsonl` ? `${bgPath}\n` : "";
      },
      procs: "  600 Thu Dec  3 09:59:55 2026     /Users/fictional/.local/share/claude/versions/1.2.3\n",
      files: { [bgPath]: CLAUDE },
    });
    const entry = (await readAll(host, [claudeAgent("t1")], ctx())).get("t1");
    assert.equal(entry?.state === "ok" && entry.used, 130631, JSON.stringify(status));
  }
});

test("Claude parked job: missing, finished or returned jobs while parkedJobId is stale show n/a", async () => {
  const jobId = "a1b2c3d4";
  const statePath = `${HOME}/.claude/jobs/${jobId}/state.json`;

  for (const [stateText, reason] of [
    [null, "parked job not found"],
    ["{", "invalid parked job state"],
  ]) {
    const host = fakeHost({
      hc: { t1: terminal(500) },
      sessions: { 500: { pid: 500, sessionId: SESSION, parkedJobId: jobId } },
      ...(stateText !== null ? { textFiles: { [statePath]: stateText } } : {}),
    });
    assert.deepEqual((await readAll(host, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason, kind: "claude" });
    assert.deepEqual(host.calls, []);
  }

  const deadRecord = { pid: 600, kind: "bg", jobId, sessionId: SESSION, procStart: "Mon Nov 30 09:59:55 2026" };
  for (const status of [
    { state: "done", tempo: "idle" },
    { state: "done", tempo: "active" },
    { state: "working", tempo: "idle" },
    { state: "working", tempo: "active" },
    { state: "failed" },
    { state: "stopped" },
  ]) {
    for (const record of [undefined, deadRecord]) {
      const host = fakeHost({
        hc: { t1: terminal(500) },
        sessions: { 500: { pid: 500, sessionId: SESSION, parkedJobId: jobId }, ...(record ? { 600: record } : {}) },
        textFiles: { [statePath]: JSON.stringify({ ...status, sessionId: SESSION }) },
        find: (args) => {
          if (args[0] !== `${HOME}/.claude/sessions`) return `${transcriptPath}\n`;
          return `${HOME}/.claude/sessions/500.json\n${record ? `${HOME}/.claude/sessions/600.json\n` : ""}`;
        },
        procs: "500 Mon Nov 30 09:59:50 2026 claude\n",
        files: { [transcriptPath]: CLAUDE },
      });
      const label = `${JSON.stringify(status)} ${record ? "dead record" : "no record"}`;
      assert.deepEqual(
        (await readAll(host, [claudeAgent("t1")], ctx())).get("t1"),
        { state: "na", reason: "parked job not running", kind: "claude" }, label);
      assert.equal(host.calls.some((c) => c.command === PROGRAMS.env), record !== undefined, `${label}: ps only with a bg record`);
    }
  }
});

test("Claude parked job: rejects dead or reused PIDs and filters stale bg records alongside a live one", async () => {
  const bgSession = "22222222-3333-4444-8555-666666666666";
  const staleSession = "33333333-3333-4444-8555-666666666666";
  const jobId = "a1b2c3d4";

  // Dead or reused pids, missing or unrecognized procStart, and records of another job, pid or kind.
  const deadAndReusedCases = [
    ["dead pid", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "500 Mon Nov 30 09:59:50 2026 claude\n"],
    ["reused by non-claude", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "600 Mon Nov 30 09:59:55 2026 /bin/zsh\n"],
    ["reused claude procStart mismatch", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 08:00:00 2026" }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["no procStart", { pid: 600, kind: "bg", jobId, sessionId: bgSession }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["null procStart", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: null }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["startedAt only", { pid: 600, kind: "bg", jobId, sessionId: bgSession, startedAt: Date.parse("2026-11-30T09:59:55Z") }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["reused by claude one second later", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "600 Mon Nov 30 09:59:56 2026 claude\n"],
    ["empty procStart", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "" }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["procStart in another format", { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "2026-11-30T09:59:55Z" }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["another job", { pid: 600, kind: "bg", jobId: "d4c3b2a1", sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
    ["another pid", { pid: 601, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "600 Mon Nov 30 09:59:55 2026 claude\n601 Mon Nov 30 09:59:55 2026 claude\n"],
    ["not a bg session", { pid: 600, kind: "interactive", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" }, "600 Mon Nov 30 09:59:55 2026 claude\n"],
  ];
  for (const [label, bgRec, procs] of deadAndReusedCases) {
    const host = fakeHost({
      hc: { t1: terminal(500) },
      sessions: { 500: { pid: 500, sessionId: SESSION, parkedJobId: jobId }, 600: bgRec },
      textFiles: { [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ state: "working", sessionId: bgSession }) },
      find: (args) => (args[0] === `${HOME}/.claude/sessions` ? `${HOME}/.claude/sessions/600.json\n` : ""),
      procs: String(procs),
    });
    assert.deepEqual((await readAll(host, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "parked job not running", kind: "claude" }, String(label));
  }

  // A ps that fails says nothing about the process, unlike its message-free exit 1 for a dead pid.
  for (const [ran, reason] of /** @type {const} */ ([
    [{ code: 1, stdout: "", stderr: "" }, "parked job not running"],
    [{ code: 1, stdout: "", stderr: "ps: illegal option" }, "read failed"],
    [{ code: 127, stdout: "", stderr: "" }, "read failed"],
  ])) {
    const host = fakeHost({
      hc: { t1: terminal(500) },
      sessions: {
        500: { pid: 500, sessionId: SESSION, parkedJobId: jobId },
        600: { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" },
      },
      textFiles: { [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ state: "working", sessionId: bgSession }) },
      find: (args) => (args[0] === `${HOME}/.claude/sessions` ? `${HOME}/.claude/sessions/600.json\n` : ""),
    });
    const exec = host.exec;
    host.exec = async (command, args, options) => (command === PROGRAMS.env ? ran : exec(command, args, options));
    assert.deepEqual((await readAll(host, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason, kind: "claude" });
  }

  // Stale dead record 599 + reused record 598 + untrusted pid mismatch 597 alongside live 600.
  const bgPath = `${HOME}/.claude/projects/-w/${bgSession}.jsonl`;
  const mixedHost = fakeHost({
    hc: { t1: terminal(500) },
    sessions: {
      500: { pid: 500, sessionId: SESSION, parkedJobId: jobId },
      597: { pid: 999, kind: "bg", jobId, sessionId: staleSession },
      598: { pid: 598, kind: "bg", jobId, sessionId: staleSession, procStart: "Mon Nov 30 07:00:00 2026" },
      599: { pid: 599, kind: "bg", jobId, sessionId: staleSession, procStart: "Mon Nov 30 09:59:55 2026" },
      600: { pid: 600, kind: "bg", jobId, sessionId: bgSession, procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: { [`${HOME}/.claude/jobs/${jobId}/state.json`]: JSON.stringify({ state: "working", sessionId: bgSession }) },
    find: (args) => {
      if (args[0] === `${HOME}/.claude/sessions`) {
        return [597, 598, 599, 600].map((p) => `${HOME}/.claude/sessions/${p}.json`).join("\n");
      }
      return args[4] === `${bgSession}.jsonl` ? bgPath : "";
    },
    procs: "598 Mon Nov 30 09:59:55 2026 claude\n600 Mon Nov 30 09:59:55 2026 /Users/fictional/.local/bin/claude\n",
    files: { [bgPath]: CLAUDE },
  });
  const entry = (await readAll(mixedHost, [claudeAgent("t1")], ctx())).get("t1");
  assert.equal(entry?.state, "ok");
  assert.equal(entry?.state === "ok" && entry.used, 130631);
});

test("Claude parked job: disagreement or duplicate live bg records produce n/a, and shared scan runs once per round", async () => {
  const s1 = "22222222-3333-4444-8555-666666666666";
  const s2 = "33333333-3333-4444-8555-666666666666";
  const job1 = "a1b2c3d4";
  const job2 = "d4c3b2a1";

  // Disagreement between live bg sessionId and state.json resumeSessionId.
  const mismatchHost = fakeHost({
    hc: { t1: terminal(500) },
    sessions: {
      500: { pid: 500, sessionId: SESSION, parkedJobId: job1 },
      600: { pid: 600, kind: "bg", jobId: job1, sessionId: s1, procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: { [`${HOME}/.claude/jobs/${job1}/state.json`]: JSON.stringify({ state: "working", sessionId: s1, resumeSessionId: s2 }) },
    find: (args) => (args[0] === `${HOME}/.claude/sessions` ? `${HOME}/.claude/sessions/600.json\n` : ""),
    procs: "600 Mon Nov 30 09:59:55 2026 claude\n",
  });
  assert.deepEqual((await readAll(mismatchHost, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "parked job session mismatch", kind: "claude" });

  // Duplicate live bg records for the same jobId.
  const dupHost = fakeHost({
    hc: { t1: terminal(500) },
    sessions: {
      500: { pid: 500, sessionId: SESSION, parkedJobId: job1 },
      600: { pid: 600, kind: "bg", jobId: job1, sessionId: s1, procStart: "Mon Nov 30 09:59:55 2026" },
      601: { pid: 601, kind: "bg", jobId: job1, sessionId: s1, procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: { [`${HOME}/.claude/jobs/${job1}/state.json`]: JSON.stringify({ state: "working", sessionId: s1 }) },
    find: (args) => (args[0] === `${HOME}/.claude/sessions` ? `${HOME}/.claude/sessions/600.json\n${HOME}/.claude/sessions/601.json\n` : ""),
    procs: "600 Mon Nov 30 09:59:55 2026 claude\n601 Mon Nov 30 09:59:55 2026 claude\n",
  });
  assert.deepEqual((await readAll(dupHost, [claudeAgent("t1")], ctx())).get("t1"), { state: "na", reason: "parked job ambiguous", kind: "claude" });

  // Two parked Claude agents + one unparked Claude agent share one sessions find and one ps call.
  const p1 = `${HOME}/.claude/projects/-w/${s1}.jsonl`;
  const p2 = `${HOME}/.claude/projects/-w/${s2}.jsonl`;
  const sharedHost = fakeHost({
    hc: { t1: terminal(500), t2: terminal(501), t3: terminal(502) },
    sessions: {
      500: { pid: 500, sessionId: SESSION, parkedJobId: job1 },
      501: { pid: 501, sessionId: SESSION, parkedJobId: job2 },
      502: { pid: 502, sessionId: SESSION },
      600: { pid: 600, kind: "bg", jobId: job1, sessionId: s1, procStart: "Mon Nov 30 09:59:55 2026" },
      601: { pid: 601, kind: "bg", jobId: job2, sessionId: s2, procStart: "Mon Nov 30 09:59:55 2026" },
    },
    textFiles: {
      [`${HOME}/.claude/jobs/${job1}/state.json`]: JSON.stringify({ state: "working", sessionId: s1 }),
      [`${HOME}/.claude/jobs/${job2}/state.json`]: JSON.stringify({ state: "working", sessionId: s2 }),
    },
    find: (args) => {
      if (args[0] === `${HOME}/.claude/sessions`) {
        return [500, 501, 502, 600, 601].map((p) => `${HOME}/.claude/sessions/${p}.json`).join("\n");
      }
      if (args[4] === `${s1}.jsonl`) return p1;
      if (args[4] === `${s2}.jsonl`) return p2;
      if (args[4] === `${SESSION}.jsonl`) return transcriptPath;
      return "";
    },
    procs: "600 Mon Nov 30 09:59:55 2026 claude\n601 Mon Nov 30 09:59:55 2026 claude\n",
    files: { [p1]: CLAUDE, [p2]: CLAUDE, [transcriptPath]: CLAUDE },
  });
  const entries = await readAll(sharedHost, [claudeAgent("t1"), claudeAgent("t2"), claudeAgent("t3")], ctx());
  assert.equal(entries.get("t1")?.state, "ok");
  assert.equal(entries.get("t2")?.state, "ok");
  assert.equal(entries.get("t3")?.state, "ok");
  assert.equal(sharedHost.calls.filter((c) => c.command === PROGRAMS.find && c.args[0] === `${HOME}/.claude/sessions`).length, 1);
  assert.equal(sharedHost.calls.filter((c) => c.command === PROGRAMS.env).length, 1);
});
