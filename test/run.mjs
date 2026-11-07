/**
 * Contract tests for dsh-vantage.
 *
 * Run with `node test/run.mjs`. Everything here is deterministic and offline:
 * the reducer, the bounded store, the switch/summary lifecycle, and the HTTP
 * payload shapes are exercised without a harness process, a model, or a
 * privileged connection.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  LIMITS,
  ROUTES,
  STATUS_KEYS,
  clip,
  factIdOf,
  failure,
  guarded,
  intParam,
  json,
  readJsonBody,
  requiredParam,
  roundIdOf
} from "../lib/schema.js";
import { apply, evaluateVerification, initState, outcomeDetailOf, rankFacts, roundStateOf, stopOf, summarizeRound, workTitleOf } from "../lib/rounds.js";
import { HistoryStore } from "../lib/store.js";
import { DEFAULT_CONFIG, Runtime } from "../index.js";
import { SUMMARY_SYSTEM_PROMPT, SummaryScheduler, buildPacket, estimateTokens, publishVerdict, verifyAnswer, verifyTopics } from "../lib/summary.js";
import { buildSnapshot, createRoutes, excerptOf, progressLineOf, publicFact, stepTitleOf, timelineSteps } from "../lib/api.js";
import { buildSegments, commandShaped, restatesRequest, usableStatement, workStatement } from "../lib/segments.js";
import { answerQuestion, readRequestOf } from "../lib/ask.js";

// The panel declares the project it is rendering; a test request does the same.
const PROJECT_HEADER = "x-dsh-vantage-project";
const req = (url, init = {}) => new Request(url, Object.assign({}, init, {
  headers: Object.assign({ [PROJECT_HEADER]: "" }, init.headers ?? {})
}));

let passed = 0;
const failures = [];

function test(name, body) {
  try {
    body();
    passed += 1;
  } catch (error) {
    failures.push({ name, error });
  }
}

async function testAsync(name, body) {
  try {
    await body();
    passed += 1;
  } catch (error) {
    failures.push({ name, error });
  }
}

const SESSION = "0192f0aa-bbcc-4dde-8f00-112233445566";
let clock = 1_760_000_000_000;
const now = () => clock;
const warn = () => {};

function ev(seq, type, data) {
  clock += 15;
  return { type, seq, time: clock, data };
}

const userTurn = (seq, text) => [
  ev(seq, "turn/start", { turn: seq, step: 0 }),
  ev(seq + 1, "user/message", { content: [{ type: "text", text }] })
];

const checkCall = (seq, callId, command) => [
  ev(seq, "tool/call", { callId, name: "shell", arguments: JSON.stringify({ command }) }),
  // A real tool/call carries the model's raw JSON text, not an object.
  ev(seq + 1, "tool/result", {
    message: {
      toolCallId: callId,
      content: [{ type: "text", text: "ok" }]
    }
  })
];

const changeCall = (seq, callId, path) => [
  ev(seq, "tool/call", { callId, name: "write", arguments: JSON.stringify({ path }) }),
  ev(seq + 1, "tool/result", { message: { toolCallId: callId, content: [{ type: "text", text: "written" }] } })
];

const finalMessage = (seq, text) =>
  ev(seq, "assistant/message", {
    turn: 1,
    step: 1,
    message: { role: "assistant", content: [{ type: "text", text }] }
  });

// --- work segments ----------------------------------------------------------
// One stretch of work, not one tool call: a round that ran dozens of commands
// and touched nothing visible still reads as "no work recorded", never as a log.
{
  const facts = [
    { id: "j1", kind: "job", statement: "grep -c ov- client.js", updatedAt: 1000 },
    { id: "j2", kind: "job", statement: "python3 - <<'PY'", updatedAt: 2000 },
    { id: "j3", kind: "job", statement: "git status --short", updatedAt: 3000 },
    { id: "j4", kind: "job", statement: "sleep 20", updatedAt: 4000 },
    { id: "f1", kind: "change", statement: "概览改成分段叙述", updatedAt: 5000 },
    { id: "f2", kind: "check", statement: "用例检查没有报错", updatedAt: 6000 }
  ];
  // A changed file and a passing check describe the state of the work, not a
  // milestone a reader can open: with no verified topic there is no card.
  assert.deepEqual(buildSegments({ roundId: "sg-1", facts }, []), [], "a change and a check do not invent two milestones");
  const delivered = buildSegments({ roundId: "sg-8", facts: [...facts, { id: "d1", kind: "deliverable", statement: "已生成：/repo/dist/overview.html", files: ["/repo/dist/overview.html"], updatedAt: 7000 }] }, []);
  assert.equal(delivered.length, 1, "a delivered file is concrete enough to stand alone");
  assert.equal(delivered[0].state, "done");
  assert.equal(delivered[0].conclusion, "", "the fallback never invents a conclusion");
  assert.equal(delivered[0].artifacts[0].path, "/repo/dist/overview.html");
  const blocked = buildSegments({ roundId: "sg-9", facts: [{ id: "b1", kind: "blocker", statement: "远端拒绝推送，需要重新授权", updatedAt: 8000 }] }, []);
  assert.equal(blocked.length, 1, "a recorded stop is work a reader must see");
  assert.equal(blocked[0].state, "blocked");
  const onlyCommands = buildSegments({ roundId: "sg-2", facts: facts.slice(0, 4) }, []);
  assert.deepEqual(onlyCommands, [], "commands alone never become a segment");
  assert.deepEqual(buildSegments({ roundId: "sg-2b", facts: facts.slice(2, 4) }, []), [], "reading and waiting are no progress at all");
  assert.equal(commandShaped("grep -n ov- client.js"), true);
  assert.equal(commandShaped("概览改成分段叙述"), false);
  assert.equal(commandShaped("已生成：/repo/dist/out.txt"), false, "a sentence with a path is still a sentence");
  assert.equal(usableStatement("用例检查通过"), false, "a check passing is a result, not the work it held");
  assert.equal(usableStatement("用例检查没有报错"), true, "a check that found something is still a statement");
  assert.equal(usableStatement("lib 通过"), false, "a test runner's name plus its verdict is still only a state");
  assert.equal(usableStatement("全部通过"), false, "a pass line with no subject names nothing to act on");
  assert.equal(usableStatement("时区参数补齐后 CI 通过"), true, "a pass line that names the work is a statement");
  assert.equal(commandShaped("wc -l lib/ask.js && sed -n 1,200p lib/ask.js"), true, "a chained command is a command");
  assert.equal(commandShaped("wc -l lib/ask.js"), true, "a tool the list forgot is still a command");
  assert.equal(commandShaped('Error: cannot modify "/repo/lib/summary.js"'), true, "a thrown error is tool output, not a statement");
  assert.equal(commandShaped("失败: Error: [LIFEGUARD_BLOCKED] 本次操作未执行。插件: dsh-vantage 位"), true, "a blocked write reaches the panel as tool output, so it never names a row");
  assert.equal(usableStatement("失败: Error: [LIFEGUARD_BLOCKED] 本次操作未执行。插件: dsh-vantage"), false, "a failure banner is not a sentence about the work");
  assert.equal(usableStatement("locale/ 通过"), false, "a folder plus its verdict is a check's state, not work");
  assert.equal(commandShaped("locale/ 通过"), true, "a folder path with a verdict is not a statement");
assert.equal(usableStatement("The tool call was interrupted after it was recorded, but no result was durably recorded."), false, "the harness's own note about a tool is not work");
assert.equal(commandShaped("Background subagent 2d718cc5-e99b-4280-b"), true, "a background job's id is not a round's title");
}

{
  const topics = [
    {
      id: "t1",
      headline: "把过程列表换成分段叙述",
      conclusion: "概览从按命令列出改成一件事一段",
      results: ["面板不再逐条打印命令"],
      artifacts: [{ title: "概览页", factId: "f2" }],
      conditions: ["仅在会话可读时"],
      details: ["面板不再逐条打印命令"],
      factIds: ["f1", "f2"]
    },
    { id: "t2", headline: "收尾", conclusion: "", results: [], artifacts: [], conditions: [], details: [], factIds: [] }
  ];
  const facts = [
    { id: "f1", kind: "change", statement: "概览改成分段叙述", updatedAt: 5000 },
    { id: "f2", kind: "deliverable", statement: "已生成：/repo/dist/overview.html", files: ["/repo/dist/overview.html"], updatedAt: 6000 }
  ];
  const segments = buildSegments({ roundId: "sg-3", facts }, topics);
  assert.equal(segments.length, 1, "a verified topic wins and is not doubled by a fact");
  assert.equal(segments[0].topic, "把过程列表换成分段叙述");
  assert.equal(segments[0].conclusion, "概览从按命令列出改成一件事一段");
  assert.deepEqual(segments[0].results, ["面板不再逐条打印命令"]);
  assert.deepEqual(segments[0].artifacts.map((row) => row.factId), ["f2"], "an artifact keeps the fact it came from");
  assert.equal(segments[0].artifacts[0].path, "/repo/dist/overview.html");
  assert.deepEqual(segments[0].conditions, ["仅在会话可读时"]);
  assert.deepEqual(segments[0].details, ["面板不再逐条打印命令"]);
  // Layers never collapse into one list: the reader needs conclusion, results
  // and evidence as different things, which is the whole point of the card.
  assert.equal(segments[0].evidence.length, 0, "evidence is resolved by the API against the round");
  const retired = [{ id: "t9", headline: "概览改按工作片段展示", conclusion: "", results: [], artifacts: [], conditions: [], details: [], factIds: [] }];
  assert.equal(buildSegments({ roundId: "sg-4", facts: [] }, retired)[0].state, "recorded", "without a fact the state is recorded, never done");
  // A passing check says the work held; it never says the work is finished.
  const checked = [
    { id: "t11", headline: "修正历史标题的取名依据", conclusion: "标题改由工作主题生成", results: [], artifacts: [], conditions: [], details: [], factIds: ["c1"] }
  ];
  const checkFacts = [{ id: "c1", kind: "check", statement: "用例检查没有报错", updatedAt: 7000 }];
  const settled = buildSegments({ roundId: "sg-6", facts: checkFacts }, checked);
  assert.equal(settled[0].state, "in_progress", "a check behind a closed round does not close the work");
  const live = buildSegments({ roundId: "sg-7", facts: checkFacts }, checked);
  assert.equal(live[0].state, "in_progress", "the same check in a live round is work still running");
}

// --- timeline ---------------------------------------------------------------
// A round's timeline is the work itself: the lines a reader can follow while
// the model prints nothing. The closing summary is never a source.
{
  const round = {
    roundId: "tl-1",
    facts: [
      { id: "f3", kind: "check", statement: "scripts/lint.mjs 0 error", updatedAt: Date.parse("2026-10-28T10:04:00+08:00") },
      { id: "f1", kind: "change", statement: "改了启动脚本", files: ["/repo/a.command"], updatedAt: Date.parse("2026-10-28T10:01:00+08:00") },
      { id: "f2", kind: "report", statement: "总结一下", updatedAt: Date.parse("2026-10-28T10:02:00+08:00") },
      { id: "f4", kind: "deliverable", statement: "已生成：/repo/dist/out.txt", updatedAt: Date.parse("2026-10-28T10:03:00+08:00") }
    ]
  };
  const steps = timelineSteps(round, 10);
  assert.deepEqual(steps.map((step) => step.kind), ["change", "deliverable", "check"]);
  assert.equal(steps[0].text, "改 a.command");
  assert.ok(steps.every((step) => step.t > 0), "every line carries the time it happened");
  assert.ok(steps[0].t <= steps[1].t && steps[1].t <= steps[2].t, "the timeline runs oldest first");
  assert.equal(timelineSteps(round, 2).length, 2, "the limit keeps the newest lines");
  assert.deepEqual(timelineSteps({ roundId: "x" }, 5), [], "no facts, no timeline");
  assert.ok(steps.every((step) => !String(step.text).includes("总结")), "a report fact is not process");
}

{
  const steps = [
    { t: Date.parse("2026-10-28T10:01:00+08:00"), kind: "change", text: "改 a.command" },
    { t: Date.parse("2026-10-28T10:02:00+08:00"), kind: "check", text: "lint 通过" },
    { t: Date.parse("2026-10-28T10:26:00+08:00"), kind: "check", text: "重启后回读 6 GB" }
  ];
  assert.equal(stepTitleOf(steps), "改 a.command，重启后回读 6 GB", "the row title summarises the lines under it");
  assert.equal(stepTitleOf([{ text: "只有一个动作" }]), "只有一个动作");
  assert.equal(stepTitleOf([]), "");
  assert.ok(stepTitleOf(steps).length <= 49);

  // A round that only ran commands is named by the command that did the work,
  // never by the line that primed the shell.
  const commands = [
    { kind: "job", text: "set -e" },
    { kind: "job", text: "bash --version | head -1" },
    { kind: "job", text: "grep -n heapsize watchdog.mjs" },
    { kind: "job", text: "tail -2 ~/.dsh/lifeguard/heap.jsonl" }
  ];
  assert.equal(stepTitleOf(commands), "grep -n heapsize watchdog.mjs，tail -2…", "the setup lines are not what names the round");
  assert.equal(stepTitleOf([{ kind: "job", text: "set -e" }]), "set -e", "a round with nothing but setup still has a line");

  const line = progressLineOf({ facts: [
    { kind: "change", files: ["/repo/a.command", "/repo/b.mjs"], updatedAt: Date.parse("2026-10-28T10:01:30+08:00") },
    { kind: "check", statement: "lint", updatedAt: Date.parse("2026-10-28T10:26:00+08:00") }
  ] });
  assert.equal(progressLineOf({ facts: [
    { kind: "change", files: ["/repo/a.command", "/repo/b.mjs"], updatedAt: Date.parse("2026-10-28T10:01:30+08:00") },
    { kind: "check", statement: "lint", updatedAt: Date.parse("2026-10-28T10:26:00+08:00") }
  ] }, "Asia/Shanghai"), "改 2 个文件 · 检查 1 项 · 10:01–10:26");
  const sameMinute = progressLineOf({ facts: [
    { kind: "check", statement: "a", updatedAt: Date.parse("2026-10-28T10:01:05+08:00") },
    { kind: "check", statement: "b", updatedAt: Date.parse("2026-10-28T10:01:50+08:00") }
  ] });
  assert.equal(sameMinute, "检查 2 项", "same-minute facts are not a span");
  assert.equal(progressLineOf({}), "");
}


// --- schema -----------------------------------------------------------------

test("schema: clip keeps short strings and bounds long ones", () => {
  assert.equal(clip("abc", 10), "abc");
  const clipped = clip("x".repeat(400), 40);
  assert.ok(Array.from(clipped).length <= 41, "a bound plus one ellipsis");
  assert.ok(clipped.endsWith("…"));
  assert.ok(clipped.length < 400);
  assert.equal(clip(undefined, 10), "");
});

test("schema: round ids are stable and session-prefixed", () => {
  assert.equal(roundIdOf(SESSION, 12), `${SESSION.replace(/^session-/u, "")}:12`);
  assert.notEqual(roundIdOf("session-aaaaaaaa-1", 12), roundIdOf("session-aaaaaaaa-2", 12));
  assert.equal(roundIdOf(SESSION, 12), roundIdOf(SESSION, 12));
  assert.notEqual(roundIdOf(SESSION, 12), roundIdOf(SESSION, 13));
  assert.equal(factIdOf("a:1", "check", "pnpm test"), factIdOf("a:1", "check", "pnpm test"));
});

test("schema: responses carry the documented envelope", () => {
  const ok = json({ kind: "snapshot" });
  assert.equal(ok.status, 200);
  const bad = failure("bad-request", "nope", 400);
  assert.equal(bad.status, 400);
  assert.deepEqual(STATUS_KEYS.includes("needs-input"), true);
});

test("schema: params are required and bounded", () => {
  const url = new URL("http://x/y?session=s1&limit=500");
  assert.equal(requiredParam(url, "session"), "s1");
  assert.throws(() => requiredParam(url, "round"));
  assert.equal(intParam(url, "limit", 10, 1, 20), 20);
  assert.equal(intParam(url, "missing", 7, 1, 20), 7);
});

await testAsync("schema: body reads reject empty and oversized payloads", async () => {
  const empty = req("http://x/y", { method: "POST", body: "" });
  await assert.rejects(() => readJsonBody(empty));
  const big = req("http://x/y", { method: "POST", body: JSON.stringify({ a: "x".repeat(5000) }) });
  await assert.rejects(() => readJsonBody(big, 100));
  const good = req("http://x/y", { method: "POST", body: JSON.stringify({ session: "s1" }) });
  assert.deepEqual(await readJsonBody(good), { session: "s1" });
});

// --- rounds -----------------------------------------------------------------

function folded(events) {
  let state = initState(SESSION);
  for (const event of events) state = apply(state, event);
  return state;
}

test("rounds: an ignored event only advances the watermark", () => {
  const state = folded([ev(0, "assistant/thinking", { text: "x" })]);
  assert.equal(state.round, null);
  assert.equal(state.lastSeq, 0);
  const same = apply(state, ev(9, "assistant/thinking", {}));
  assert.equal(same, state);
  assert.equal(state.lastSeq, 9);
  const replay = apply(state, ev(3, "assistant/thinking", {}));
  assert.equal(replay, state);
  assert.equal(state.lastSeq, 9, "an out-of-order event must not move the watermark back");
});

test("rounds: a user turn opens exactly one round", () => {
  const state = folded(userTurn(0, "修一下登录"));
  assert.ok(state.round !== null);
  assert.equal(state.round.roundId, roundIdOf(SESSION, 0));
  assert.equal(state.round.title, "修一下登录");
  assert.equal(state.round.userMessages, 1);
  assert.equal(state.recent.length, 0);
});

test("rounds: a fast-mode notice never opens a round or becomes its title", () => {
  // dsh-fast-mode writes its schedule reminders as user messages whose source
  // kind is `plugin:fast-mode`. They are context for the model, not a request:
  // a round must not open on them, and they must never rename the user's round.
  const notice = (seq) =>
    ev(seq, "user/message", {
      content: [{ type: "text", text: "Auto schedule: this turn is long enough that prose is now the cost." }],
      source: { kind: "plugin:fast-mode", form: "notice", summary: "auto: compress output" }
    });

  const alone = folded([notice(0)]);
  assert.equal(alone.round, null);

  const state = folded([...userTurn(1, "修一下登录"), notice(5), notice(6)]);
  assert.equal(state.round.userMessages, 1);
  assert.equal(state.round.title, "修一下登录");
});

test("rounds: a check becomes one fact and one condition", () => {
  const state = folded([...userTurn(0, "跑测试"), ...checkCall(2, "c1", "pnpm test")]);
  const kinds = state.round.facts.map((fact) => fact.kind);
  assert.ok(kinds.includes("check"));
  assert.equal(state.round.conditions.length, 1);
  assert.equal(state.round.conditions[0].state, "passed");
  assert.equal(evaluateVerification(state.round).state, "passed");
});

test("rounds: a failed check never passes verification", () => {
  const state = folded([
    ...userTurn(0, "跑测试"),
    ev(2, "tool/call", { callId: "c1", name: "shell", arguments: JSON.stringify({ command: "pnpm test" }) }),
    ev(3, "tool/result", { message: { toolCallId: "c1", isError: true, content: [] } })
  ]);
  assert.equal(state.round.conditions[0].state, "failed");
  assert.equal(evaluateVerification(state.round).state, "failed");
  const fact = state.round.facts.find((entry) => entry.kind === "check");
  assert.ok(fact.statement.endsWith("未通过"), fact.statement);
  assert.equal(fact.statement, "测试未通过", "a targetless check is named by what ran, not by the command");
});

test("rounds: a check names the work it covered, never the runner", () => {
  const state = folded([
    ...userTurn(0, "跑登录测试"),
    ev(2, "tool/call", { callId: "c1", name: "shell", arguments: JSON.stringify({ command: "pnpm vitest run src/login.test.ts" }) }),
    ev(3, "tool/result", { message: { toolCallId: "c1", content: [{ type: "text", text: "fail\n[exit code: 1]" }] } })
  ]);
  const fact = state.round.facts.find((entry) => entry.kind === "check");
  assert.equal(fact.statement, "src/login.test.ts 未通过");
  assert.equal(state.round.conditions[0].text, "src/login.test.ts");
});

test("rounds: a shell command that is not a check is still recorded work", () => {
  const state = folded([
    ...userTurn(0, "看看日志"),
    ev(2, "tool/call", { callId: "c1", name: "shell", arguments: JSON.stringify({ command: "tail -14 /tmp/dsh6g-launch.log" }) }),
    ev(3, "tool/result", { message: { toolCallId: "c1", content: [{ type: "text", text: "ok" }] } })
  ]);
  const fact = state.round.facts.find((entry) => entry.kind === "job");
  assert.ok(fact !== undefined, "the command is a fact of the round");
  assert.equal(fact.statement, "tail -14 /tmp/dsh6g-launch.log");
  assert.equal(state.round.facts.some((entry) => entry.kind === "report"), false, "a command is not completion prose");
});

test("rounds: a non-zero tool result is evidence, never a task failure", () => {
  const state = folded([
    ...userTurn(0, "继续"),
    ev(2, "tool/result", { message: { toolCallId: "ghost", isError: true, content: [] } })
  ]);
  assert.equal(state.round.conditions.length, 0);
  assert.equal(state.round.facts.some((fact) => fact.kind === "failure"), false);
  assert.ok(state.round.facts.some((fact) => fact.kind === "note"));
});

test("rounds: a file written after a pass puts the check back to recheck", () => {
  const state = folded([
    ...userTurn(0, "跑测试"),
    ...checkCall(2, "c1", "pnpm test"),
    ev(4, "tool/call", { callId: "w1", name: "write", arguments: "{\"path\":\"a.js\",\"content\":\"x\"}" }),
    ev(5, "tool/result", { message: { toolCallId: "w1", content: [] } })
  ]);
  assert.equal(state.round.conditions[0].state, "recheck");
  assert.equal(evaluateVerification(state.round).state, "recheck");
  assert.equal(state.round.facts.find((fact) => fact.kind === "check").validity, "needsRecheck");
});

test("rounds: empty conditions evaluate to unknown, never to passed", () => {
  const state = folded(userTurn(0, "还没开始"));
  assert.equal(evaluateVerification(state.round).state, "unknown");
  assert.equal(evaluateVerification(null).state, "unknown");
});

test("rounds: the next user turn archives the previous one", () => {
  const state = folded([
    ...userTurn(0, "第一轮"),
    ...checkCall(2, "c1", "pnpm test"),
    finalMessage(4, "第一轮已经处理完"),
    ...userTurn(5, "第二轮")
  ]);
  assert.equal(state.recent.length, 1);
  assert.equal(state.recent[0].roundId, roundIdOf(SESSION, 0));
  assert.ok(typeof state.recent[0].archivedAt === "number");
  assert.equal(state.round.roundId, roundIdOf(SESSION, 5));
});

test("rounds: urgent facts and rank order keep blockers first", () => {
  const state = folded([
    ...userTurn(0, "处理失败"),
    ev(2, "tool/call", { callId: "c1", name: "write", arguments: '{"path":"a.js"}' }),
    ev(3, "tool/result", { message: { toolCallId: "c1", isError: true, content: [{ type: "text", text: "boom" }] } }),
    ...checkCall(4, "c2", "pnpm test")
  ]);
  const ranked = rankFacts(state.round);
  assert.equal(ranked[0].kind, "failure");
  assert.ok(ranked.some((fact) => fact.kind === "check"));
});

test("rounds: round state is one of the documented values", () => {
  const state = folded(userTurn(0, "开始"));
  assert.ok(["awaiting-reply", "archived"].includes(roundStateOf(state.round)));
});

test("rounds: the folder never keeps more than the round fact bound", () => {
  const events = [...userTurn(0, "很多工具")];
  for (let index = 0; index < 260; index += 1) {
    events.push(ev(2 + index, "tool/call", { callId: `c${index}`, name: "shell", arguments: "{}" }));
    events.push(ev(3 + index, "tool/result", {
      message: { toolCallId: `c${index}`, isError: true, content: [{ type: "text", text: `失败 ${index}` }] }
    }));
  }
  const state = folded(events);
  assert.ok(state.round.facts.length <= 200, `facts=${state.round.facts.length}`);
  assert.ok(state.round.facts.filter((fact) => fact.urgent === true).length <= 64);
});

// --- regressions reported against 0.1.2 -------------------------------------

function toolCall(seq, callId, name, args) {
  return ev(seq, "tool/call", { callId, name, arguments: JSON.stringify(args) });
}

function toolResult(seq, callId, text) {
  return ev(seq, "tool/result", { message: { toolCallId: callId, content: [{ type: "text", text }] } });
}

function conditionOf(state, prefix) {
  return state.round.conditions.find((condition) => condition.subject.startsWith(prefix));
}

test("regression: a non-zero exit is a failed check, not a pass", () => {
  const state = folded([
    ...userTurn(1, "跑一下测试"),
    toolCall(3, "c1", "shell", { command: "pnpm test" }),
    toolResult(4, "c1", "1 failed\n[exit code: 1]")
  ]);
  assert.equal(conditionOf(state, "check:").state, "failed");
  const check = state.round.facts.find((fact) => fact.kind === "check");
  assert.match(check.statement, /未通过/u);
});

test("regression: a check started in the background is not a pass", () => {
  const state = folded([
    ...userTurn(1, "后台跑测试"),
    toolCall(3, "c1", "shell", { command: "pnpm test" }),
    toolResult(4, "c1", "后台任务已启动：pnpm test")
  ]);
  assert.equal(conditionOf(state, "check:").state, "pending");
  assert.equal(state.round.facts.some((fact) => fact.kind === "check"), false);
});

test("regression: a plan is not a workspace change", () => {
  const state = folded([
    ...userTurn(1, "列个计划"),
    toolCall(3, "c1", "todo_write", { todos: [{ text: "写测试", status: "pending" }] }),
    toolResult(4, "c1", "ok")
  ]);
  assert.equal(state.round.facts.some((fact) => fact.kind === "change"), false);
});

test("regression: a formal reply archives the round immediately", () => {
  const state = folded([
    ...userTurn(1, "改一下"),
    ev(3, "assistant/message", { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "tool_call", name: "write", arguments: "{}" }] } }),
    finalMessage(4, "已改好，测试通过。"),
    ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  assert.equal(state.round, null);
  assert.equal(state.settled.roundId, state.recent[0].roundId);
});

test("regression: a goal continuation after a reply opens a new round", () => {
  let state = folded([
    ...userTurn(1, "改一下"),
    finalMessage(3, "已完成。"),
    ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  const archived = state.settled.roundId;
  state = apply(state, ev(5, "user/message", { content: [{ type: "text", text: "继续推进" }], source: { kind: "goal" } }));
  assert.notEqual(state.round, null);
  assert.notEqual(state.round.roundId, archived);
});

test("regression: a late result lands on the round that started the job", () => {
  let state = folded([
    ...userTurn(1, "后台跑测试"),
    ev(3, "job/registered", { jobId: "j1", kind: "bash", label: "pnpm test", startedAt: 3 }),
    finalMessage(4, "已经安排好了。"),
    ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  const archived = state.settled.roundId;
  state = apply(state, ev(6, "job/settled", { jobId: "j1", status: "completed", detail: "exit code: 0" }));
  assert.equal(state.round, null);
  const round = state.recentRounds.find((item) => item.roundId === archived);
  assert.equal(conditionOf({ round }, "check:").state, "passed");
  assert.equal(round.facts.some((fact) => fact.kind === "late"), true);
});

test("regression: a finished background job reports its exit status", () => {
  let state = folded([
    ...userTurn(1, "后台跑测试"),
    ev(3, "job/registered", { jobId: "j1", kind: "bash", label: "pnpm test", startedAt: 3 }),
    ev(4, "job/settled", { jobId: "j1", status: "completed", detail: "exit code: 2" })
  ]);
  assert.equal(conditionOf(state, "check:").state, "failed");
});

// --- summary ----------------------------------------------------------------

test("regression: an injected checkpoint never renames the round", () => {
  const state = folded([
    ...userTurn(0, "修一下登录"),
    ev(3, "user/message", {
      content: [{ type: "text", text: "## 交接摘要\n上一轮已经改完登录表单" }],
      source: { kind: "compact-checkpoint" }
    })
  ]);
  assert.equal(state.round.title, "修一下登录");
  assert.equal(state.round.userMessages, 1, "a checkpoint is not a request");
});

test("regression: a session title never replaces this round's request", () => {
  const state = folded([
    ...userTurn(0, "修一下登录"),
    ev(3, "session/title", { title: "修复登录表单", source: { kind: "user" } }),
    ev(4, "session/title", { title: "登录页重构", source: { kind: "provider" } })
  ]);
  // The heading answers "what am I looking at here", so the round's own ask
  // wins; the session name describes the whole conversation, not this round.
  assert.equal(state.round.title, "修一下登录");
  assert.equal(state.sessionTitle, "修复登录表单");
});

test("regression: a path-like generated title never becomes the heading", () => {
  const state = folded([
    ...userTurn(0, "修一下登录"),
    ev(3, "session/title", { title: "/Users/me/Desktop/DSH/dsh-vantage/index.js", source: { kind: "provider" } })
  ]);
  assert.equal(state.round.title, "修一下登录");
  assert.equal(state.sessionTitle, "");
});

test("summary: the cadence decides when a summary is due", () => {
  const scheduler = new SummaryScheduler({ cadenceMs: 180_000, firstEligibleMs: 60_000 });
  const t0 = 1_000_000;
  assert.deepEqual(scheduler.due(SESSION, { lastAt: 0, firstAt: t0, now: t0 + 30_000 }), { ok: false, reason: "interval" });
  assert.deepEqual(scheduler.due(SESSION, { lastAt: 0, firstAt: t0, now: t0 + 70_000 }), { ok: true });
  assert.deepEqual(scheduler.due(SESSION, { lastAt: t0, firstAt: t0, now: t0 + 120_000 }), { ok: false, reason: "interval" });
  assert.deepEqual(scheduler.due(SESSION, { lastAt: t0, firstAt: t0, now: t0 + 181_000 }), { ok: true });
});

test("summary: one call per session, and a duplicate position is refused", () => {
  const scheduler = new SummaryScheduler({ cadenceMs: 180_000, firstEligibleMs: 60_000 });
  scheduler.begin(SESSION);
  assert.equal(scheduler.busy(SESSION), true);
  assert.equal(scheduler.due(SESSION, { lastAt: 0, firstAt: 0, now: 999_999 }).reason, "running");
  scheduler.end(SESSION);
  assert.equal(scheduler.busy(SESSION), false);
  assert.equal(scheduler.duplicate(SESSION, "r1", 42), false);
  scheduler.remember(SESSION, "r1", 42);
  assert.equal(scheduler.duplicate(SESSION, "r1", 42), true);
  assert.equal(scheduler.duplicate(SESSION, "r1", 43), false);
  scheduler.forget(SESSION);
  assert.equal(scheduler.duplicate(SESSION, "r1", 42), false, "switching off forgets the position");
});

test("summary: the shipped defaults match the documented policy", () => {
  const { summary } = DEFAULT_CONFIG;
  assert.equal(summary.enabled, true);
  // A reader should not wait three minutes for the first read of a live round:
  // the first summary is eligible at once, and a changed round is republished
  // on the next minute rather than on the next speech.
  assert.equal(summary.cadenceMs, 60_000);
  assert.equal(summary.firstEligibleMs, 0);
  assert.equal(summary.maxTopics, 3);
  // The packet is assembled from what the round actually holds, not clipped to
  // a fixed 2400/400 pair that cut the request and the reply out of it.
  assert.equal(summary.maxInputTokens, 12000);
  assert.equal(summary.maxOutputTokens, 1200);
  assert.equal(summary.requestDeadlineMs, 25_000);
});

test("summary: publish re-validation discards a stale, superseded, or switched-off answer", () => {
  const base = { requestId: "r1", currentRequestId: "r1", manual: false, enabled: true, generation: 2, expectedGeneration: 2, roundId: "s:1", seq: 7 };
  const live = { round: { roundId: "s:1" }, lastSeq: 7 };
  assert.equal(publishVerdict({ ...base, state: live }), null);
  assert.equal(publishVerdict({ ...base, state: live, currentRequestId: "r2" }).reason, "cancelled");
  assert.equal(publishVerdict({ ...base, state: live, generation: 3 }).reason, "cancelled", "a restart invalidates it");
  assert.equal(publishVerdict({ ...base, state: live, enabled: false }).reason, "disabled");
  assert.equal(publishVerdict({ ...base, state: live, enabled: false, manual: true }), null, "a manual read still answers");
  assert.equal(publishVerdict({ ...base, state: { round: { roundId: "s:1" }, lastSeq: 8 } }).reason, "fresh");
  assert.equal(publishVerdict({ ...base, state: { round: { roundId: "s:2" }, lastSeq: 7 } }).reason, "fresh");
  assert.equal(publishVerdict({ ...base, state: undefined }).reason, "fresh");
});

test("summary: a few topics is fine, none is fine, and ids follow the facts", () => {
  const facts = new Map([
    ["f1", { id: "f1", statement: "src/login.test.ts 未通过", kind: "check" }],
    ["f2", { id: "f2", statement: "src/login.ts 已改动", kind: "change" }],
    ["f3", { id: "f3", statement: "登录流程无法保存", kind: "blocker" }]
  ]);
  const answer = (headline, factIds) => JSON.stringify({ topics: [{ headline, factIds, details: [] }] });
  const many = JSON.stringify({
    topics: [
      { headline: "登录流程无法保存", factIds: ["f3"] },
      { headline: "src/login.test.ts 未通过", factIds: ["f1"] },
      { headline: "src/login.ts 已改动", factIds: ["f2"] },
      { headline: "登录流程无法保存", factIds: ["f3"] },
      { headline: "src/login.ts 已改动", factIds: ["f2"] }
    ]
  });
  const capped = verifyTopics(many, facts, 3);
  // Two of the five candidates only name a file, so they never reach the panel.
  assert.deepEqual(capped.map((topic) => topic.headline), ["登录流程无法保存"], "a file name is not a headline");
  assert.deepEqual(verifyTopics(answer("登录流程无法保存", ["f3"]), facts, 3).map((topic) => topic.id), ["t:f3"]);
  assert.deepEqual(verifyTopics(answer("登录流程无法保存", ["f3"]), facts, 3).map((topic) => topic.id), ["t:f3"], "the same facts name the same topic");
  assert.deepEqual(verifyTopics(JSON.stringify({ topics: [] }), facts, 3), []);
  assert.deepEqual(verifyTopics("not json", facts, 3), []);
  assert.deepEqual(
    verifyTopics(answer("已修改 4 个文件", ["f2"]), facts, 3),
    [],
    "a count of files is not a topic"
  );
  assert.deepEqual(
    verifyTopics(answer("登录页的提交按钮", ["f2"]), facts, 3).map((topic) => topic.headline),
    ["登录页的提交按钮"],
    "a named piece of work survives"
  );
});

test("summary: a passing check never becomes a milestone", () => {
  const facts = new Map([["c1", { id: "c1", statement: "lib 检查通过", kind: "check" }]]);
  const topic = (headline) => JSON.stringify({ topics: [{ headline, factIds: ["c1"] }] });
  assert.deepEqual(verifyTopics(topic("lib 通过"), facts, 3), [], "a verdict is not a piece of work");
  assert.deepEqual(verifyTopics(topic("全部通过"), facts, 3), []);
  const round = { roundId: "sg-10", facts: [{ id: "c1", kind: "check", statement: "lib 检查通过", updatedAt: 1000 }] };
  assert.deepEqual(buildSegments(round, [{ headline: "lib 通过", factIds: ["c1"] }]), [], "the panel never prints a check verdict as work");
});

test("summary: a number is only accepted from the fact the topic cites", () => {
  const facts = new Map([
    ["f1", { id: "f1", statement: "首屏耗时 3200 毫秒", kind: "check" }],
    ["f2", { id: "f2", statement: "内存回读 6 GB", kind: "check" }],
    ["f3", { id: "f3", statement: "改了启动脚本", kind: "change", detail: "冷启动从 3200 毫秒降到 1800 毫秒" }]
  ]);
  const topic = (headline, factIds, extra = {}) => JSON.stringify({ topics: [{ headline, factIds, ...extra }] });
  assert.deepEqual(verifyTopics(topic("首屏耗时 3200 毫秒", ["f2"]), facts, 3), [], "a figure from another piece of work proves nothing here");
  assert.deepEqual(verifyTopics(topic("首屏耗时 3200 毫秒", ["f1"]), facts, 3).map((row) => row.headline), ["首屏耗时 3200 毫秒"]);
  // Numbers stated in the fact's own detail or before/after change are real
  // measurements, not inventions.
  const measured = verifyTopics(topic("冷启动已降到 1800 毫秒", ["f3"], { results: ["从 3200 毫秒降到 1800 毫秒"] }), facts, 3);
  assert.equal(measured.length, 1);
  assert.deepEqual(measured[0].results, ["从 3200 毫秒降到 1800 毫秒"], "a measured value keeps its provenance");
  assert.deepEqual(verifyTopics(topic("冷启动已降到 1800 毫秒", ["f3"], { results: ["降到 1200 毫秒"] }), facts, 3)[0].results, [], "an unstated figure is dropped, not printed");
});

test("summary: the packet carries the goal and the previous topics as delta", () => {
  const state = folded([...userTurn(0, "把登录修好"), ...changeCall(2, "c1", "src/login.js")]);
  const round = state.round;
  const packet = buildPacket(round, {
    goal: "把登录修好，让会话能在刷新后恢复",
    previousTopics: ["登录表单无法保存", "src/login.js 已改动", "第三个旧主题", "第四个旧主题"]
  });
  assert.ok(packet.text.includes("goal: 把登录修好"), packet.text);
  assert.ok(packet.text.includes("previous: 登录表单无法保存 / src/login.js 已改动"), "only the last topics ride along");
  assert.equal((packet.text.match(/^previous:/gmu) ?? []).length, 1, "one delta line, never a history dump");
  const long = buildPacket(round, { goal: "长".repeat(300) });
  const goalLine = long.text.split("\n").find((line) => line.startsWith("goal:"));
  assert.ok(Array.from(goalLine).length <= "goal: ".length + 121, "the goal is clipped, not shipped whole");
});

test("summary: one topic can restate facts from several events", () => {
  const facts = new Map([
    ["f1", { id: "f1", statement: "把登录修好", kind: "intent" }],
    ["f2", { id: "f2", statement: "登录表单无法保存", kind: "blocker" }],
    ["f3", { id: "f3", statement: "src/login.js 已改动", kind: "change" }]
  ]);
  const answer = JSON.stringify({
    topics: [{ headline: "登录流程无法保存", factIds: ["f1", "f2", "f3"], details: ["已改动 src/login.js"] }]
  });
  const topics = verifyTopics(answer, facts, 3);
  assert.equal(topics.length, 1);
  assert.deepEqual(topics[0].factIds, ["f1", "f2", "f3"], "every cited fact survives");
  assert.equal(topics[0].id, "t:f1+f2+f3", "the id names the whole group");
  const partial = verifyTopics(JSON.stringify({ topics: [{ headline: "登录流程无法保存", factIds: ["f2", "ghost"] }] }), facts, 3);
  assert.deepEqual(partial[0].factIds, ["f2"], "a cited fact that does not exist is dropped");
});

test("summary: passing checks never become headroom for a topic", () => {
  const onlyChecks = folded([...userTurn(0, "跑测试"), ...checkCall(2, "c1", "pnpm test")]);
  assert.equal(buildPacket(onlyChecks.round, { maxFacts: 8 }).text.length, 0, "a pass alone is not a summary topic");
});

test("summary: the packet is bounded and only ships observed facts", () => {
  const state = folded([...userTurn(0, "改一下 hero"), ...changeCall(2, "w1", "site/hero.md"), ...checkCall(4, "c1", "pnpm test")]);
  const packet = buildPacket(state.round, { maxFacts: 8 });
  assert.ok(packet.text.length > 0);
  assert.ok(packet.facts.size >= 1);
  assert.ok(packet.text.split("\n").length <= 8);
});

test("summary: public progress and concrete edits reach the packet", () => {
  const state = folded([
    ...userTurn(0, "修一下登录"),
    finalMessage(2, "先改保存逻辑"),
    ev(3, "tool/call", {
      callId: "w1",
      name: "edit",
      arguments: JSON.stringify({ path: "src/login.js", old_string: "saved = false", new_string: "saved = true" })
    }),
    ev(4, "tool/result", { message: { toolCallId: "w1", content: [{ type: "text", text: "ok" }] } })
  ]);
  const packet = buildPacket(state.round, { maxFacts: 8 });
  assert.ok(packet.text.includes("progress:"), "what the round said it was doing is material");
  assert.ok(packet.text.includes("changes:"), "the edit itself, not only the file name");
  assert.ok(packet.text.includes("saved = true"), "the meaning of the edit survives");
});

test("summary: a summary stands without a headline list", () => {
  const state = folded([...userTurn(0, "修一下登录"), finalMessage(2, "保存逻辑改好了")]);
  const packet = buildPacket(state.round, { maxFacts: 8 });
  const answered = verifyAnswer(JSON.stringify({ summary: "把保存逻辑改成写入后立即生效。" }), packet.facts, 3, packet.text);
  assert.ok(answered.summary.length > 0, "the paragraph alone is publishable");
  assert.deepEqual(answered.topics, [], "no headlines is not a failure");
});

test("summary: invented numbers, conclusions, and citations are dropped", () => {
  const factId = "f-check";
  const check = { id: factId, kind: "check", statement: "测试通过", basis: "observed", validity: "valid", refs: [] };
  const packet = { facts: new Map([[factId, check]]) };
  const topics = verifyTopics(
    JSON.stringify({
      topics: [
        { factIds: [factId], headline: "已通过 pnpm test" },
        { factIds: [factId], headline: "已完成任务，测试全过" },
        { factIds: [factId], headline: "耗时 999 毫秒" },
        { factIds: ["f-not-in-packet"], headline: "已通过 pnpm test" },
        { headline: "没有引用任何事实" }
      ]
    }),
    packet.facts,
    3
  );
  const lines = topics.map((topic) => topic.headline);
  assert.ok(lines.includes("已通过 pnpm test"), `topics=${JSON.stringify(topics)}`);
  for (const line of lines) assert.ok(!line.includes("测试全过"), line);
  for (const line of lines) assert.ok(!line.includes("999"), line);
  assert.ok(topics.every((topic) => topic.factIds.every((id) => packet.facts.has(id))), "every citation exists");
  assert.ok(topics.every((topic) => topic.id === `t:${topic.factIds.join("+")}`), "the id is derived from its evidence");
  assert.equal(verifyTopics("已通过 pnpm test\n已完成任务", packet.facts, 3).length, 0, "prose is not an answer");
});

test("summary: the packet cap keeps the input inside the cap", () => {
  const facts = [];
  for (let index = 0; index < 40; index += 1) {
    facts.push({ id: `f${index}`, kind: "change", subject: "workspace", statement: `已修改 ${index} 个文件 ${"site/section-".repeat(2)}${index}.md`, basis: "observed", validity: "valid", updatedAt: index, refs: [] });
  }
  const round = { roundId: "r", facts };
  const loose = buildPacket(round, { maxFacts: 200 });
  const tight = buildPacket(round, { maxFacts: 200, maxTokens: 20 });
  assert.ok(tight.text.length < loose.text.length, "the cap drops facts");
  assert.ok(estimateTokens(tight.text) <= 20, `tokens=${estimateTokens(tight.text)}`);
  assert.equal(tight.truncated, true);
});

test("summary: the packet plus its instruction stays inside the input cap", () => {
  const state = folded([...userTurn(0, "改一下 hero"), ...changeCall(2, "w1", "site/hero.md"), ...checkCall(4, "c1", "pnpm test")]);
  const cap = DEFAULT_CONFIG.summary.maxInputTokens;
  const room = Math.max(64, cap - estimateTokens(SUMMARY_SYSTEM_PROMPT) - 8);
  const packet = buildPacket(state.round, { maxTokens: room });
  assert.ok(estimateTokens(SUMMARY_SYSTEM_PROMPT) + estimateTokens(packet.text) <= cap, "whole request fits");
});

// --- store ------------------------------------------------------------------

function roundRecord(index, sessionId = SESSION) {
  return {
    schemaVersion: 1,
    sessionId,
    roundId: roundIdOf(sessionId, index),
    title: `第 ${index} 轮`,
    startedAt: 1000 + index,
    archivedAt: 2000 + index,
    updatedAt: 2000 + index,
    roundState: "archived",
    runtimeState: "idle",
    goalState: "none",
    verificationState: "unknown",
    turnEndKind: "completed",
    replyText: `第 ${index} 轮把页面收拾干净了。`,
    statusLine: "已记录",
    facts: [],
    verification: { state: "unknown", truncated: false, conditions: [] },
    outcomes: { truncated: false, items: [] }
  };
}

await testAsync("store: memory mode keeps order, paging, and ceilings", async () => {
  const store = new HistoryStore({ maxRoundsPerSession: 3, maxRoundsTotal: 5, maxSerializedBytes: 64 * 1024, warn });
  await store.open(undefined, { version: 1 });
  assert.equal(store.persistent, false);
  for (let index = 0; index < 6; index += 1) store.insert(roundRecord(index));
  assert.equal(store.count(SESSION), 3);
  const page = store.page(SESSION, { limit: 2 });
  assert.equal(page.items.length, 2);
  assert.ok(page.nextCursor !== undefined);
  const recent = store.recent(SESSION, 1);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].roundId, roundIdOf(SESSION, 5));
  assert.equal(store.get(SESSION, roundIdOf(SESSION, 5)).title, "第 5 轮");
  assert.equal(store.get(SESSION, "missing"), undefined);
});

await testAsync("store: a summary written after sealing is what the row reads", async () => {
  const store = new HistoryStore({ maxRoundsPerSession: 5, maxRoundsTotal: 50, maxSerializedBytes: 1 << 20, warn });
  await store.open(undefined, { version: 1 });
  const record = roundRecord(0);
  store.insert(record);
  assert.equal(store.get(SESSION, record.roundId).summaryText, "", "a sealed round may start with no paragraph");
  const brief = {
    revision: "r0:12",
    generatedAt: 5,
    materialKey: "k",
    summary: "把登录的保存逻辑改到写入后立即生效。",
    topics: [{ headline: "保存逻辑", qualifier: "", details: ["改成写入后生效"], factIds: ["f1"] }],
    tokens: 40
  };
  assert.equal(store.patch(SESSION, record.roundId, { brief, summaryText: brief.summary }), true);
  const patched = store.get(SESSION, record.roundId);
  assert.equal(patched.summaryText, brief.summary);
  assert.equal(patched.brief.summary, brief.summary, "the brief survives the round trip");
  assert.deepEqual(patched.brief.topics[0].factIds, ["f1"]);
  assert.equal(store.patch(SESSION, "missing", { summaryText: "x" }), false, "an unknown round is not invented");
});

await testAsync("store: the storage declaration is legal and evictions reach disk", async () => {
  const keys = [];
  const deletes = [];
  const table = {
    entries: () => [],
    put: async (key) => {
      keys.push(key);
    },
    delete: async (key) => {
      deletes.push(key);
    }
  };
  const service = {
    open: async (declaration) => {
      assert.equal(declaration.name, "dsh_vantage");
      assert.equal(declaration.version, 1);
      assert.equal(typeof declaration.tables.rounds.valueSchema.parse, "function");
      return { table: () => table, close: async () => {} };
    }
  };
  const store = new HistoryStore({ maxRoundsPerSession: 2, maxRoundsTotal: 20, maxSerializedBytes: 64 * 1024, warn });
  await store.open(service, { version: 1 });
  assert.equal(store.persistent, true);
  for (let index = 0; index < 4; index += 1) store.insert(roundRecord(index));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(keys.length, 4);
  assert.equal(new Set(keys).size, 4, "one key per round");
  assert.ok(keys.every((key) => /^[a-zA-Z0-9_-]+$/u.test(key)), "the medium refuses separators");
  assert.equal(deletes.length, 2);
  assert.ok(deletes.every((key) => typeof key === "string" && /^[a-zA-Z0-9_-]+$/u.test(key)), "keys stay path-safe");
  await store.close();
});

await testAsync("store: a domain answering after the boot gave up is closed, not adopted", async () => {
  let closed = false;
  let answer;
  const table = { entries: () => [], put: async () => {}, delete: async () => {} };
  const service = {
    open: () =>
      new Promise((resolve) => {
        answer = () => resolve({ table: () => table, close: async () => (closed = true) });
      })
  };
  const store = new HistoryStore({ maxRoundsPerSession: 3, maxRoundsTotal: 5, maxSerializedBytes: 64 * 1024, warn });
  const opening = store.open(service, { version: 1 });
  store.abandon();
  answer();
  await opening;
  assert.equal(store.persistent, false);
  assert.equal(store.domain, null);
  assert.equal(closed, true);
});

await testAsync("store: closing during a pending open never claims the domain", async () => {
  const table = { entries: () => [], put: async () => {}, delete: async () => {} };
  let closed = false;
  let answer = null;
  const service = {
    open: () =>
      new Promise((resolve) => {
        answer = () => resolve({ table: () => table, close: async () => (closed = true) });
      })
  };
  const store = new HistoryStore({ maxRoundsPerSession: 3, maxRoundsTotal: 5, maxSerializedBytes: 64 * 1024, warn });
  const opening = store.open(service, { version: 1 });
  await store.close();
  answer();
  await opening;
  assert.equal(store.persistent, false, "a closed store stays in memory");
  assert.equal(closed, true, "the late domain is released, not leaked");
  assert.equal(store.count(SESSION), 0);
});

await testAsync("store: a name left open by a dead instance is reclaimed", async () => {
  const table = { entries: () => [], put: async () => {}, delete: async () => {} };
  let held = true;
  let releases = 0;
  const service = {
    open: async () => {
      if (held) throw new Error("domain 'dsh_vantage' is already open");
      return { table: () => table, close: async () => {} };
    },
    get: () => ({
      close: async () => {
        held = false;
        releases += 1;
      }
    })
  };
  const notes = [];
  const store = new HistoryStore({ maxRoundsPerSession: 3, maxRoundsTotal: 5, maxSerializedBytes: 64 * 1024, warn: (m) => notes.push(m) });
  await store.open(service, { version: 1 });
  assert.equal(releases, 1, "the leaked name was closed");
  assert.equal(store.persistent, true, "the store reopens on its own data");
  assert.equal(notes.length, 0);
});

await testAsync("store: a cold session reads its rounds back from the domain", async () => {
  const disk = new Map();
  const table = {
    entries: () => [...disk.entries()],
    put: async (key, row) => {
      disk.set(key, row);
    },
    delete: async (key) => {
      disk.delete(key);
    }
  };
  const service = { open: async () => ({ table: () => table, close: async () => {} }) };
  const first = new HistoryStore({ maxRoundsPerSession: 20, maxRoundsTotal: 200, maxSerializedBytes: 2 * 1024 * 1024, warn });
  await first.open(service, { version: 1 });
  for (let index = 0; index < 3; index += 1) first.insert(roundRecord(index));
  await first.close();
  assert.equal(disk.size, 3);
  const second = new HistoryStore({ maxRoundsPerSession: 20, maxRoundsTotal: 200, maxSerializedBytes: 2 * 1024 * 1024, warn });
  await second.open(service, { version: 1 });
  assert.equal(second.persistent, true);
  assert.equal(second.count(SESSION), 3);
  assert.equal(second.recent(SESSION, 1)[0].title, "第 2 轮");
  assert.equal(second.get(SESSION, roundIdOf(SESSION, 1)).title, "第 1 轮");
  assert.equal(second.get(SESSION, roundIdOf(SESSION, 1)).replyText, "第 1 轮把页面收拾干净了。");
  assert.equal(summarizeRound(second.get(SESSION, roundIdOf(SESSION, 1))).outcome, "第 1 轮把页面收拾干净了");
  assert.equal(second.page(SESSION, { limit: 2 }).items.length, 2);
  await second.close();
});

await testAsync("store: a row saved under the old separated key still loads", async () => {
  const legacyKey = `${encodeURIComponent(SESSION)}|${encodeURIComponent(roundIdOf(SESSION, 2))}`;
  const disk = new Map([[legacyKey, roundRecord(2)]]);
  const table = {
    entries: () => [...disk.entries()],
    put: async (key, row) => {
      disk.set(key, row);
    },
    delete: async (key) => {
      disk.delete(key);
    }
  };
  const service = { open: async () => ({ table: () => table, close: async () => {} }) };
  const store = new HistoryStore({ maxRoundsPerSession: 20, maxRoundsTotal: 200, maxSerializedBytes: 2 * 1024 * 1024, warn });
  await store.open(service, { version: 1 });
  assert.equal(store.count(SESSION), 1, "the old row is not dropped");
  await store.close();
});

await testAsync("store: a broken storage domain degrades to memory", async () => {
  const broken = {
    open() {
      throw new Error("facet unsupported");
    }
  };
  const notes = [];
  const store = new HistoryStore({ maxRoundsPerSession: 3, maxRoundsTotal: 5, maxSerializedBytes: 64 * 1024, warn: (m) => notes.push(m) });
  await store.open(broken, { version: 1 });
  assert.equal(store.persistent, false);
  assert.equal(store.domain, null, "no domain was adopted");
  assert.equal(notes.length, 1);
  assert.ok(notes[0].includes("history store stays in memory"), notes[0]);
  store.insert(roundRecord(1));
  assert.equal(store.count(SESSION), 1, "reads still answer without a domain");
  assert.equal(store.abandoned, false);
});

// --- client module ----------------------------------------------------------

test("client: registers exactly one view and stays inside the panel", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(source.match(/ctx\.slots\.register\(/gu)?.length, 1, "one registration, never two");
  assert.ok(source.includes("const VIEW_ID = 'vantage'"), "the view keeps its documented id");
  assert.ok(source.includes("id: VIEW_ID"), "the registration uses that id");
  assert.ok(source.includes("inject: ['slots', 'locale']"), "the module declares what it needs");
  assert.ok(!source.includes("document.body.appendChild"), "no overlay is mounted on the page");
  assert.equal(source.match(/createPortal/gu), null, "the panel is not teleported out of its slot");
});

test("client: only a row with more to show is a control", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(!source.includes("'data-static': 'true'"), "a bare conclusion is no longer a disclosure");
  assert.ok(source.includes("'ov-item ov-item-static'"), "it renders as plain text instead");
  assert.ok(source.includes("'ov-item-link-arrow'"), "a delivered file carries an open affordance");
  assert.ok(source.includes("'ov-fact-label'"), "a pending row renders as label and value");
});

test("client: the ask box is labelled 答疑", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.match(source, /askPlaceholder: '答疑'/u, "the field says what it answers");
  assert.ok(!source.includes("问这一轮里的事"), "no conversational prompt survives");
});

test("client: the history list opens exactly the row that was clicked", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(source.match(/view\.roundId === ''/gu), null, "empty is no longer a stand-in for the round on screen");
  assert.ok(source.includes('expandedRef.current.has(`h:${key}`)'), "each history row owns its own open state");
  assert.ok(source.includes("view.roundId === id"), "the clicked row compares against its own id");
  assert.equal(source.match(/roundId: null/gu)?.length >= 2, true, "a fold sets no round");
  assert.equal(source.match(/leadLive/gu), null, "the history list does not copy the round on screen");
  assert.ok(source.includes("seqRef.current = {}"), "switching sessions drops the old session's answers");
  assert.ok(source.includes("answered !== id"), "a detail for another round is not shown");
});

test("client: a round body shows the work, never the reply", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(source.match(/replyQuote\(/gu), null, "no body prints the round's reply");
  assert.equal(source.match(/ov-summary-text/gu), null, "the closing summary is not a body");
  assert.ok(source.includes("function withoutRepeatedLead(text, head)"), "one helper still owns the repeat cut");
  assert.ok(source.includes("const segmentsNode = (target, named) =>"), "a body reads the work segments of the round");
  assert.ok(source.includes("segmentsNode(loaded, rowTitle)"), "a work item repeating the row label is not printed twice");
  assert.ok(source.includes("segmentsNode(roundOfSnapshot)"), "a stored round renders its own work");
  assert.ok(source.includes("roundOfSnapshot.progressText"), "the current round is one sentence about the work");
  assert.equal(source.match(/digestStepsOf/gu), null, "commands are never a body");
  assert.equal(source.match(/timelineNode/gu), null, "the per-command timeline is gone");
  assert.ok(source.includes("words.noProcess"), "a round with nothing recorded says so");
});

test("client: a hidden page stops polling and a narrow one keeps its controls", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(source.includes("document.visibilityState !== 'visible'"), "a hidden tab skips the request");
  assert.ok(source.includes("setInterval(tickOnce, POLL_MS)"), "polling has one fixed timer");
  assert.ok(source.includes("@media (max-width: 560px)"), "a 360px viewport has its own layout");
  assert.ok(source.includes(":focus-visible"), "keyboard focus stays visible");
  assert.ok(source.includes("'aria-checked'"), "the recording switch reports its state");
  assert.ok(source.includes("'aria-label': words.switchLabel"), "the switch has a name");
});

test("client: the panel never prints the model's own title", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(!source.includes("roundOfSnapshot.title"), "the round title is never a heading");
  assert.ok(!source.includes("function titleOf"), "no sanitizer is needed for a title that is never shown");
});

test("client: a history row states the outcome, never its storage state", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(!source.includes("archivedRound"), "no saved-round placeholder exists");
  const start = source.indexOf("const primaryOf = (row");
  const row = source.slice(start, start + 900);
  assert.ok(!row.includes("titleSource === 'user'"), "the reader's request never names a row");
  assert.ok(row.includes("row?.work"), "the progress statement leads");
  assert.ok(row.includes("row?.outcome"), "without one, the rule-derived outcome speaks");
  assert.ok(row.includes("words.noSummary"), "a silent round says so instead of naming storage");
});

test("client: a table in the model's answer renders as rows, not as pipes", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const start = source.indexOf("function richText(text, keyPrefix)");
  assert.ok(start > 0, "the renderer exists");
  const body = source.slice(start, start + 2600);
  assert.ok(body.includes("ov-tr-head"), "the first row is the header");
  assert.ok(body.includes("^:?-{2,}:?$"), "the separator row is dropped");
  assert.ok(body.includes("split('|')"), "cells split on the pipe");
  assert.ok(!source.includes("ov-history-detail"), "raw paragraph rendering is gone");
});

test("client: a side question reads the round record instead of touching the session", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const start = source.indexOf("function SideAsk(props)");
  assert.ok(start > 0, "the side-question panel exists");
  const body = source.slice(start, start + 4200);
  assert.ok(body.includes("method: 'POST'"), "a question is one explicit request");
  assert.ok(body.includes("JSON.stringify({ session: sessionId, roundId: String(roundId), question })"), "the round is named, not the session's head");
  assert.ok(body.includes("key === 'Enter'"), "Enter asks, nothing asks on its own");
  assert.ok(!body.includes("setInterval"), "no polling loop");
});

test("client: the ask box exists only under the current round", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  const sites = source.split("h(SideAsk").length - 1;
  assert.equal(sites, 1, "one ask box, under the round being read");
  const start = source.indexOf("h(SideAsk");
  const body = source.slice(start - 260, start + 160);
  assert.ok(body.includes("roundOfSnapshot"), "it belongs to the current round body");
  assert.ok(!body.includes("loaded.roundId"), "a history card carries no ask box");
  assert.ok(!body.includes("liveId"), "the live-history card carries no ask box either");
});

test("api: an ask reads its session from the request body", () => {
  const source = readFileSync(new URL("../lib/api.js", import.meta.url), "utf8");
  const start = source.indexOf("async function askRoute");
  assert.ok(start > 0, "the route exists");
  const body = source.slice(start, start + 1200);
  assert.ok(body.includes('url.searchParams.get("session") ?? body?.session'), "a POST names the session in its body");
  assert.ok(body.indexOf("await readJsonBody(request)") < body.indexOf("runtime.session("), "the body is read before the session resolves");
});

test("rounds: a sentence that points back is never a row title", () => {
  const reply = "我先前在后台盯着的 CI 任务也确认了：市场 PR 的 check 检查通过。";
  const title = workTitleOf({ roundId: "r", reply: { text: reply } }, "", reply);
  assert.equal(/^(?:我|我们|这|该|前)/u.test(title), false, title);
  assert.ok(title.length >= 6);
});

test("client: only rounds that name a result become history rows", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.ok(source.includes(".filter(substantiveOf)"), "the list applies the result filter");
  const start = source.indexOf("const substantiveOf = (row");
  assert.ok(start > 0, "the filter exists");
  const body = source.slice(start, start + 1100);
  assert.ok(body.includes("outcome.length < 6"), "a count or a status is not a row");
  assert.ok(body.includes("row?.work"), "a row is kept for its progress statement");
  assert.ok(body.includes("没留下结论"), "a silent round is not a row");
  assert.ok(body.includes("[0-9]+[.、)]"), "a numbered aside is not a row");
  assert.ok(body.includes("可以|好的"), "a bare acknowledgement is not a row");
});

test("rounds: an expanded row shows the sentence the row was cut from", () => {
  const inside = summarizeRound({
    roundId: "r",
    reply: { text: "已经按「让第一次按就成功」改完并发布了 1.14.11。先把两次按压的真相讲清楚：第一次失败是插件导入时抛错。" }
  });
  assert.equal(inside.outcome, "已经按「让第一次按就成功」改完并发布了 1.14.11");
  assert.ok(inside.detail.includes("真相"), "the rest of the paragraph is kept");
  assert.ok(!inside.detail.includes("已经按"), "the row text is never repeated");
  const code = summarizeRound({ roundId: "c", reply: { text: "每次 ask 都是 context.exit(() => service.runExclusive(x))。" } });
  assert.equal(code.outcome, "", "code is not a result line");
});

test("locale: every dictionary line is one the panel really renders", () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  for (const lang of ["zh", "en"]) {
    const dict = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), "utf8"));
    const flat = Object.entries(dict).flatMap(([key, value]) => key === "status" || key === "verify"
      ? Object.keys(value).map((inner) => `${key}.${inner}`)
      : [key]);
    for (const entry of flat) {
      const leaf = entry.includes(".") ? entry.split(".")[1] : entry;
      assert.ok(
        source.includes(`${entry}:`) || source.includes(`${leaf}:`) || source.includes(`'${leaf}':`),
        `${lang}.${entry} is declared in the panel`
      );
    }
  }
});

// --- session switches -------------------------------------------------------

const fakeSession = (id, extra = {}) => ({ id, header: { createdAt: 1, cwd: "/w" }, ...extra });

await testAsync("switch: a session without a stored flag is off until it is turned on", async () => {
  const runtime = new Runtime({}, DEFAULT_CONFIG, () => {});
  const first = fakeSession("s1");
  assert.equal(runtime.isEnabled(first), false, "no stored flag means disabled");
  assert.equal(runtime.switches.size, 0, "reading the state never writes a switch");
  const on = await runtime.setEnabled(first, true);
  assert.deepEqual(on, { enabled: true, generation: 1 });
  assert.equal(runtime.isEnabled(first), true);
  const off = await runtime.setEnabled(first, false);
  assert.equal(off.enabled, false);
  assert.equal(off.generation, 2, "every flip bumps the generation");
  assert.equal(runtime.isEnabled(first), false);
});

await testAsync("switch: the flag follows the conversation when the live cursor moves", async () => {
  const runtime = new Runtime({}, DEFAULT_CONFIG, () => {});
  const before = fakeSession("s1", { firstLiveSeq: 10, inheritedEventCount: 0 });
  await runtime.setEnabled(before, true);
  const after = fakeSession("s1", { firstLiveSeq: 40, inheritedEventCount: 2 });
  assert.equal(runtime.isEnabled(after), true, "a re-attached session keeps its switch");
  const other = fakeSession("s2", { firstLiveSeq: 40, inheritedEventCount: 2 });
  assert.equal(runtime.isEnabled(other), false, "the cursor-free key is still per session");
});

await testAsync("switch: a disabled session builds no state and asks the model for nothing", async () => {
  const runtime = new Runtime({}, DEFAULT_CONFIG, () => {});
  const session = { id: "quiet", header: { createdAt: 3, cwd: "/w" }, ownEvents: () => [] };
  assert.equal(runtime.cache.size, 0, "nothing is cached");
  const answer = await runtime.requestSummary(session, {});
  assert.equal(answer.kind, "skipped");
  assert.equal(answer.reason, "disabled", "the model is never asked while off");
});

await testAsync("switch: enabling one session never enables another, and a fork starts off", async () => {
  const runtime = new Runtime({}, DEFAULT_CONFIG, () => {});
  const a = fakeSession("a", { header: { createdAt: 1, cwd: "/w" } });
  const b = fakeSession("b", { header: { createdAt: 2, cwd: "/w" } });
  const fork = fakeSession("fork", { header: { createdAt: 1, cwd: "/w", isSeeded: true } });
  await runtime.setEnabled(a, true);
  assert.equal(runtime.isEnabled(a), true);
  assert.equal(runtime.isEnabled(b), false, "B stays disabled");
  assert.equal(runtime.isEnabled(fork), false, "a fork inherits no switch");
  await runtime.setEnabled(b, true);
  assert.equal(runtime.isEnabled(a), true, "enabling B leaves A alone");
  assert.equal(runtime.isEnabled(b), true);
});

await testAsync("history: a cold tab is read-only even while the session registry still holds it", async () => {
  const events = userTurn(0, "跑测试");
  const cold = {
    id: "cold",
    header: { createdAt: 1, cwd: "/w" },
    ownEvents: () => events
  };
  const live = { ...cold, id: "live" };
  const agents = { get: (id) => (id === "live" ? { session: live } : undefined) };
  const runtime = new Runtime({ get: (name) => (name === "agents" ? agents : undefined) }, DEFAULT_CONFIG, () => {});
  const readOnly = runtime.readOnlyOf(cold);
  assert.equal(readOnly?.archived, true, "a stored conversation without an Agent is history");
  assert.equal(readOnly?.firstLiveSeq, -1);
  assert.equal(readOnly?.ownEvents(), events, "its events still come from the open Session");
  assert.equal(runtime.readOnlyOf(live), undefined, "a session with a live Agent keeps its switch");
  const unknown = new Runtime({ get: () => undefined }, DEFAULT_CONFIG, () => {});
  assert.equal(unknown.readOnlyOf(cold), undefined, "without the Agent service, nothing is reclassified");
  const resumed = {
    id: "resumed",
    header: { createdAt: 1, cwd: "/w" },
    firstLiveSeq: 0,
    inheritedEventCount: 12,
    seq: 12,
    ownEvents: () => []
  };
  assert.equal(unknown.storedOnly(resumed), true, "an opened history tab holds only its persisted prefix");
  const fresh = { id: "fresh", header: { createdAt: 2, cwd: "/w" }, firstLiveSeq: 0, inheritedEventCount: 0, seq: 0, ownEvents: () => [] };
  assert.equal(unknown.storedOnly(fresh), false, "a brand-new conversation stays live");
  assert.equal(unknown.hasHistory({ ...cold, archived: true, ownEvents: () => [] }), true, "a stored conversation is always readable");
  assert.equal(unknown.hasHistory(cold), true, "a live session with events is readable");
  assert.equal(unknown.hasHistory({ id: "empty", archived: false, ownEvents: () => [] }), false, "a blank session has nothing to read");
});

await testAsync("history: opening a stored session keeps its projection, not its events", async () => {
  const events = [...userTurn(0, "跑测试"), ...checkCall(2, "c1", "pnpm test")];
  let closed = 0;
  const persistence = {
    stat: async () => ({ header: { createdAt: 1, cwd: "/w" } }),
    open: async () => ({
      read: async () => ({ events }),
      close: async () => { closed += 1; }
    })
  };
  const runtime = new Runtime({ get: (name) => (name === "sessionPersistence" ? persistence : undefined) }, DEFAULT_CONFIG, () => {});
  const session = await runtime.archivedSession("old");
  assert.equal(closed, 1, "the read handle is closed");
  assert.deepEqual(session.ownEvents(), [], "no event array is retained by the adapter");
  const state = runtime.stateOf(session);
  assert.equal(state?.round?.title, "跑测试", "the projection was folded once from the stored log");
  assert.equal(runtime.stateOf(session), state, "later reads reuse that projection");
});

// --- http payloads ----------------------------------------------------------

async function testRoutes() {
  const store = new HistoryStore({ maxRoundsPerSession: 20, maxRoundsTotal: 200, maxSerializedBytes: 2 * 1024 * 1024, warn });
  await store.open(undefined, { version: 1 });
  const state = folded([...userTurn(0, "跑测试"), ...checkCall(2, "c1", "pnpm test")]);
  const session = {
    id: SESSION,
    eventAt: (seq) => {
      const all = [...userTurn(0, "跑测试"), ...checkCall(2, "c1", "pnpm test")];
      return all.find((event) => event.seq === seq);
    }
  };
  const runtime = {
    warn,
    now,
    connection: "online",
    store,
    stateOf: () => state, // ui-copy-ignore
    briefOf: () => undefined, // ui-copy-ignore
    session: async () => session,
    hasHistory: () => true,
    requestSummary: async () => ({ kind: "skipped", reason: "disabled", text: "概览已关闭" }),
    isEnabled: () => true,
    setEnabled: async (_session, enabled) => ({ enabled: enabled === true, generation: 1 })
  };

  await testAsync("routes: a round from another project is never served", async () => {
    const owned = { ...session, header: { createdAt: 1, cwd: "/w/own" } };
    const route = createRoutes({ ...runtime, session: async () => owned }).find((entry) => entry.path === ROUTES.round);
    const roundId = state.round.roundId;
    const foreign = await route.fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${roundId}`));
    assert.equal(foreign.status, 403, "an undeclared project cannot read a project's rounds");
    const other = await route.fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${roundId}`, {
      headers: { [PROJECT_HEADER]: "/w/other" }
    }));
    assert.equal(other.status, 403, "a different project is refused the same way");
    const same = await route.fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${roundId}`, {
      headers: { [PROJECT_HEADER]: "/w/own" }
    }));
    assert.equal(same.status, 200, "the panel's own project still reads its own rounds");
    const body = await same.json();
    assert.equal(body.round.roundId, roundId, "and the round arrives whole");
  });

  await testAsync("routes: a stored round without a summary still opens", async () => {
    const owned = { ...session, header: { createdAt: 1, cwd: "/w/own" } };
    const archived = { ...folded([...userTurn(0, "改一下标题"), changeCall(2, "w1", "site/a.md")]).round, brief: null, replyText: "" };
    const store = {
      get: (_sessionId, roundId) => (roundId === archived.roundId ? archived : undefined),
      count: () => 1,
      recent: () => [archived]
    };
    const route = createRoutes({ ...runtime, session: async () => owned, store }).find((entry) => entry.path === ROUTES.round);
    const response = await route.fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${archived.roundId}`, {
      headers: { [PROJECT_HEADER]: "/w/own" }
    }));
    const raw = await response.text();
    assert.equal(response.status, 200, `a record whose summary is missing opens: ${raw.slice(0, 200)}`);
    const body = JSON.parse(raw);
    assert.ok(body.round.roundId === archived.roundId, "the row the reader clicked is the one that opens");
  });

  await testAsync("routes: an opened round carries the same segments as the snapshot", async () => {
    const delivered = folded([
      ...userTurn(0, "导出视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/out.mp4", name: "out.mp4" }] })
    ]);
    const owned = { ...session, header: { createdAt: 1, cwd: "/w/own" } };
    const route = createRoutes({ ...runtime, session: async () => owned, stateOf: () => delivered }).find((entry) => entry.path === ROUTES.round);
    const response = await route.fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${delivered.round.roundId}`, {
      headers: { [PROJECT_HEADER]: "/w/own" }
    }));
    assert.equal(response.status, 200, "the round is served to the panel that owns it");
    const { round } = await response.json();
    assert.ok(Array.isArray(round.segments) && round.segments.length >= 1, "an opened round reads as work segments");
    const segment = round.segments.find((row) => row.artifacts.length > 0);
    assert.ok(segment !== undefined, "the delivered file is an artifact of its segment");
    assert.equal(segment.artifacts[0].path, "/Users/me/CreatorStudio/deliver/out.mp4", "the artifact keeps the path a reader can open");
    assert.equal(segment.state, "done", "a delivered file is work that finished");
    assert.ok(segment.evidence.every((row) => row.text.trim() !== "" && row.label.trim() !== ""), "evidence is a labelled sentence");
    assert.ok(!JSON.stringify(segment.evidence).includes("deliverables/presented"), "evidence never repeats the event name");
    assert.ok(!round.segments.some((row) => /pnpm|node |deliverables\//u.test(row.topic)), "no segment is a command or an event name");
    assert.ok(!round.brief.items.some((item) => round.segments.some((row) => row.topic === item.value)), "no piece of work is listed twice");
  });

  await testAsync("routes: the snapshot teaches the panel its project", async () => {
    const owned = { ...session, header: { createdAt: 1, cwd: "/w/own" } };
    const route = createRoutes({ ...runtime, session: async () => owned }).find((entry) => entry.path === ROUTES.snapshot);
    const first = await route.fetch(new Request(`http://x${ROUTES.snapshot}?session=${SESSION}`));
    assert.equal(first.status, 200, "the first paint may ask before it knows its project");
    const body = await first.json();
    assert.equal(body.project, "/w/own", "and is told which project it is rendering");
    const poll = await route.fetch(new Request(`http://x${ROUTES.snapshot}?session=${SESSION}&revision=${body.revision}`));
    const again = await poll.json();
    assert.equal(again.kind, "unchanged");
    assert.equal(again.project, "/w/own", "even a poll that changed nothing still declares the project");
  });

  await testAsync("open route: only a delivered file is handed to the system viewer", async () => {
    const delivered = folded([
      ...userTurn(0, "导出视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/out.mp4", name: "out.mp4" }] })
    ]);
    const opened = [];
    const routes = createRoutes({ ...runtime, stateOf: () => delivered, openPath: (target) => opened.push(target) });
    const route = routes.find((item) => item.path === ROUTES.open);
    const call = (target) => route.fetch(req(`http://x${ROUTES.open}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: SESSION, path: target })
    }));
    const denied = await call("/etc/passwd");
    assert.equal(denied.status, 404, "a path no round delivered is refused");
    assert.deepEqual(opened, [], "nothing outside the round opens");
    const allowed = await call("/Users/me/CreatorStudio/deliver/out.mp4");
    assert.equal(allowed.status, 200);
    assert.deepEqual(opened, ["/Users/me/CreatorStudio/deliver/out.mp4"], "the delivered path opens once");
    const missing = await route.fetch(req(`http://x${ROUTES.open}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: SESSION }) }));
    assert.equal(missing.status, 400, "a request without a path is rejected");
  });

  await testAsync("open route: a recorded commit opens at its URL, nothing else", async () => {
    const commit = folded([
      ...userTurn(0, "发布修复"),
      ev(2, "tool/call", { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "git commit -m fix" }) }),
      ev(3, "tool/result", {
        message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "[main abc1234] fix\nhttps://github.com/acme/repo/commit/abc1234def" }] }
      })
    ]);
    const opened = [];
    const routes = createRoutes({ ...runtime, stateOf: () => commit, openPath: (target) => opened.push(target) });
    const route = routes.find((item) => item.path === ROUTES.open);
    const call = (body) => route.fetch(req(`http://x${ROUTES.open}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: SESSION, ...body })
    }));
    const denied = await call({ url: "https://github.com/acme/repo/commit/deadbeef" });
    assert.equal(denied.status, 404, "an unrecorded URL is refused");
    assert.deepEqual(opened, [], "nothing outside the round opens");
    const allowed = await call({ url: "https://github.com/acme/repo/commit/abc1234def" });
    assert.equal(allowed.status, 200);
    assert.deepEqual(opened, ["https://github.com/acme/repo/commit/abc1234def"], "the recorded commit opens once");
    const insecure = await call({ url: "http://github.com/acme/repo/commit/abc1234def" });
    assert.equal(insecure.status, 400, "only https reaches the opener");
  });

  test("rounds: a saved round never repeats a raw tool failure as its summary", () => {
    const state = folded([
      ...userTurn(0, "改一下页面"),
      ev(2, "tool/call", { callId: "c1", name: "edit", arguments: JSON.stringify({ path: "/w/page.js" }) }),
      ev(3, "tool/result", {
        message: { toolCallId: "c1", isError: true, content: [{ type: "text", text: 'Error: cannot edit "/w/page.js": permission denied' }] }
      })
    ]);
    const failure = [...state.round.facts.values()].find((fact) => fact.kind === "failure");
    assert.ok(failure !== undefined, "the failure is still evidence");
    assert.ok(failure.statement.startsWith("失败"), "and reads as a failure");
    assert.equal(summarizeRound(state.round).outcome, "", "but the one-line summary says nothing it cannot stand behind");
  });

  test("rounds: an empty reply does not count as an answer", () => {
    assert.equal(summarizeRound({ title: "t", reply: { text: "  " } }).hasReply, false, "blank text is no reply");
    assert.equal(summarizeRound({ title: "t", replyText: "" }).hasReply, false, "empty stored text is no reply");
    assert.equal(summarizeRound({ title: "t", reply: { text: "改完了" } }).hasReply, true, "real text is an answer");
  });

  test("rounds: a row with nothing to show does not ask to be opened", () => {
    const cut = summarizeRound({ title: "t", replyText: "" });
    assert.equal(cut.hasDetail, false, "no reply and no facts means no panel");
  });

  test("rounds: a row headline stops at the colon, not inside the detail", () => {
    const summary = summarizeRound({
      title: "t",
      replyText: "打断现在是一条事件，不再写成「没有结论」：\n- 你终止 → 你终止了这一轮 - 发版检查仍在跑"
    });
    assert.equal(summary.outcome, "打断现在是一条事件，不再写成「没有结论」");

    const clock = summarizeRound({ title: "t", replyText: "8 小时持续开发窗口已到 10:00，目标标记完成" });
    assert.equal(clock.outcome, "8 小时持续开发窗口已到 10:00，目标标记完成", "a clock time is not a colon break");

    const chatty = summarizeRound({ title: "t", replyText: "这一轮把概览按你指出的四点理顺了，改完已在真实会话上看过" });
    assert.equal(chatty.outcome, "把概览按你指出的四点理顺了", "a row drops the talk about checking itself");

    const metaOnly = summarizeRound({ title: "t", replyText: "是我把本轮范围和后续迁移放在一起说了" });
    assert.equal(metaOnly.outcome, "", "a sentence about the conversation is not an outcome");
  });

  test("rounds: a history row names the work, not the file that ran", () => {
    const state = folded([
      ...userTurn(0, "跑一遍检查"),
      ...checkCall(2, "c1", "node test/run.mjs"),
      finalMessage(4, "把轮次条从目标改成对话回合。"),
      ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const summary = summarizeRound(state.settled.round);
    assert.equal(state.settled.round.title, "跑一遍检查", "the round still remembers what was asked");
    assert.equal(summary.work, "把轮次条从目标改成对话回合", "the row reports the work, not the request");
  });

  test("rounds: an interruption is run state, not an outcome", () => {
    const continued = folded([
      ...userTurn(0, "改一下页面"),
      ...checkCall(2, "c1", "node test/run.mjs"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "interrupted" } }),
      ...userTurn(6, "继续")
    ]);
    const round = continued.settled.round;
    assert.equal(stopOf(round).state, "已停止", "the row carries a stop state of its own");
    assert.match(stopOf(round).note, /执行停止/u, "and a sentence for the detail");
    assert.doesNotMatch(summarizeRound(round).outcome, /中断|原因未记录/u, "but the work summary never opens with the event");

    // `session/end-seed` only proves a new process segment began. It cannot tell
    // a restart from a crash, so the stop state must not name either one.
    const restarted = folded([
      ...userTurn(0, "改一下页面"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "interrupted" } }),
      ev(5, "session/end-seed", {}),
      ...userTurn(6, "继续")
    ]);
    assert.doesNotMatch(stopOf(restarted.settled.round).note, /重启|崩溃/u, "no cause is invented");

    const unknown = folded([
      ...userTurn(0, "改一下页面"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "interrupted" } })
    ]);
    assert.equal(stopOf(unknown.round).state, "已停止");
  });

  test("rounds: a terminated turn names who terminated it in the run state", () => {
    const state = folded([
      ...userTurn(0, "改一下页面"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } }),
      ...userTurn(6, "继续")
    ]);
    assert.equal(stopOf(state.settled.round).reason, "你手动停止");
    assert.equal(stopOf(state.settled.round).note, "你终止了这一轮。");
  });

  test("rounds: an upstream timeout is named as the stop reason", () => {
    const state = folded([
      ...userTurn(0, "改一下页面"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "error", error: { code: "ETIMEDOUT", message: "request timed out" } } }),
      ...userTurn(6, "继续")
    ]);
    assert.equal(stopOf(state.settled.round).note, "上游请求超时，执行停止。");
    assert.equal(stopOf(state.settled.round).state, "已停止");
  });

  test("rounds: a check-only round names the check it ran", () => {
    const state = folded([
      ...userTurn(0, "跑一遍检查"),
      ...checkCall(2, "c1", "node test/run.mjs"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ...userTurn(6, "继续")
    ]);
    assert.equal(summarizeRound(state.settled.round).outcome, "用例检查通过");
  });

  test("rounds: a check names the surface it covered, never its runner file", () => {
    const named = (command) => {
      const state = folded([
        ...userTurn(0, "跑一遍检查"),
        ...checkCall(2, "c1", command),
        ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } }),
        ...userTurn(6, "继续")
      ]);
      return summarizeRound(state.settled.round).outcome;
    };
    assert.equal(named("node /Users/me/.dsh/skills/ui-restraint/scripts/ui-copy-lint.mjs ."), "界面文案检查通过");
    assert.equal(named("node /Users/me/.agents/skills/zh-ui-type-lint/scripts/zh-lint.mjs ."), "中文排印检查通过");
    assert.equal(named("node /Users/me/.dsh/tools/style-lint.mjs ."), "视觉样式检查通过");
    // A path is its own object: the file it names stays in the line.
    assert.equal(named("node --test src/login.test.ts"), "src/login.test.ts 通过");
  });

  test("rounds: a goal's state survives a clear and never invents an objective", () => {
    const cleared = folded([
      ...userTurn(0, "做点事"),
      ev(3, "goal/change", { operation: "clear" })
    ]);
    assert.equal(cleared.goal.state, "none");
    assert.equal(cleared.goal.objective, "");
  });

  test("snapshot: an archived session is readable without its switch and says it is saved", async () => {
    const archivedState = folded([
      ...userTurn(0, "跑测试"),
      ...checkCall(2, "c1", "pnpm test"),
      finalMessage(4, "做完了"),
      ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } }),
      ...userTurn(10, "再跑一次")
    ]);
    const archivedSession = { ...session, archived: true };
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      session: async () => archivedSession,
      stateOf: () => archivedState,
      store: Object.assign(Object.create(store), { count: () => 0, recent: () => [] })
    });
    const answer = await routes.find((entry) => entry.path === ROUTES.snapshot)
      .fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}`));
    const body = await answer.json();
    assert.equal(answer.status, 200, "no switch is needed to read history");
    assert.equal(body.coverage.readOnly, true);
    assert.equal(body.round.statusKey, "archived");
    assert.equal(body.round.statusLine, "已保存");
    assert.equal(body.round.roundState, "archived", "a saved round is not running");
    assert.equal(body.round.runtimeState, "idle");
    const history = await routes.find((entry) => entry.path === ROUTES.history)
      .fetch(req(`http://x${ROUTES.history}?session=${SESSION}&exclude=${body.round.roundId}`));
    const page = await history.json();
    assert.equal(history.status, 200);
    assert.equal(page.items.length, 1, "the finished round comes from the folded log when the store is empty");
    assert.ok(page.items[0].archivedAt > 0, "the saved round keeps when it was saved");
  });

  await testAsync("history: a shortened stored request stops naming the row", async () => {
    const rows = [{
      roundId: "old:1",
      title: "你是 C 线开发，仓库 /Users/me/work/St…",
      archivedAt: 1,
      updatedAt: 1
    }];
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      session: async () => ({ ...session, archived: true }),
      stateOf: () => ({ lastSeq: 0, round: null, recentRounds: [] }),
      store: Object.assign(Object.create(store), { count: () => 0, page: () => ({ items: rows, nextCursor: null }) })
    });
    const response = await routes.find((entry) => entry.path === ROUTES.history)
      .fetch(req(`http://x${ROUTES.history}?session=${SESSION}&limit=5`));
    const page = await response.json();
    assert.equal(response.status, 200);
    assert.equal(page.items.length, 1, "the stored row still comes back");
    assert.equal(page.items[0].title, "", "but a shortened request is not a row label");
  });

  await testAsync("round: an archived round never claims to be running", async () => {
    const archivedState = folded([
      ...userTurn(0, "跑测试"),
      ...checkCall(2, "c1", "pnpm test"),
      finalMessage(4, "做完了"),
      ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const archivedSession = { ...session, archived: true };
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      session: async () => archivedSession,
      stateOf: () => archivedState,
      store: Object.assign(Object.create(store), { count: () => 0, get: () => undefined })
    });
    const answer = await routes.find((entry) => entry.path === ROUTES.round)
      .fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${archivedState.settled.roundId}`));
    const body = await answer.json();
    assert.equal(answer.status, 200);
    assert.equal(body.round.roundState, "archived");
    assert.equal(body.round.runtimeState, "idle");
    assert.equal(body.round.statusLine, "已保存");
    assert.ok(body.round.archivedAt > 0, "a saved round carries the time it was saved");
  });

  await testAsync("round: a saved round with no tool facts quotes its closing reply instead of claiming nothing happened", async () => {
    const archivedState = folded([
      ...userTurn(0, "整理归档页"),
      finalMessage(2, "这一轮把归档页的开关收起来了，历史里只看最近三轮。"),
      ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      stateOf: () => archivedState,
      store: Object.assign(Object.create(store), { count: () => 0, get: () => undefined })
    });
    const answer = await routes.find((entry) => entry.path === ROUTES.round)
      .fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${archivedState.settled.roundId}`));
    const body = await answer.json();
    assert.equal(body.round.brief.items.length, 0, "no fact stands in for the reply");
    assert.match(body.round.replyExcerpt, /归档页的开关/u, "the closing reply is quoted, not rewritten");
  });

  await testAsync("round: an opened row shows the whole reply, not its excerpt", async () => {
    const long = "四件事都收尾了，0.9.139 已发布。不显示思考过程与系统提示词：渲染时过滤，存储不动。设备实测两次，三条注入文本只显示「过滤器自检：这一条应该显示」。第 2 项是开关双向切换，第 3 项是展开正文完整，第 4 项是失效链接不再提供。";
    const archivedState = folded([
      ...userTurn(0, "继续"),
      finalMessage(2, long),
      ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      stateOf: () => archivedState,
      store: Object.assign(Object.create(store), { count: () => 0, get: () => undefined })
    });
    const answer = await routes.find((entry) => entry.path === ROUTES.round)
      .fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${archivedState.settled.roundId}`));
    const body = await answer.json();
    assert.equal(answer.status, 200);
    assert.equal(body.round.replyText.includes("…"), false, "the opened body carries no cut marker");
    assert.ok(body.round.replyText.length >= long.length - 2, `the whole reply is sent: ${body.round.replyText.length} of ${long.length}`);
    assert.ok(body.round.replyText.includes("第 4 项是失效链接不再提供"), "the tail of the reply survives");
  });

  await testAsync("round: a closed round with no recorded work has no heading", async () => {
    const archivedState = folded([
      ...userTurn(0, "发布吧"),
      finalMessage(2, "四件事都收尾了，`0.9.139` 已发布。开关双向切换、正文完整、链接可用三项都在设备上验过。"),
      ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const routes = createRoutes({
      ...runtime,
      isEnabled: () => false,
      stateOf: () => archivedState,
      store: Object.assign(Object.create(store), { count: () => 0, get: () => undefined })
    });
    const answer = await routes.find((entry) => entry.path === ROUTES.round)
      .fetch(req(`http://x${ROUTES.round}?session=${SESSION}&round=${archivedState.settled.roundId}`));
    const body = await answer.json();
    assert.equal(body.round.title, "", "a reply is not a summary of work");
    assert.equal(body.round.title.includes("…"), false, "a heading is not a cut");
  });

  await testAsync("enable and summary: a saved session refuses both instead of recording", async () => {
    const archivedSession = { ...session, archived: true };
    let asked = 0;
    const routes = createRoutes({
      ...runtime,
      session: async () => archivedSession,
      setEnabled: async () => { asked += 1; return { enabled: true, generation: 1 }; },
      requestSummary: async () => { asked += 1; return { kind: "queued" }; }
    });
    const post = (path, payload) => routes.find((entry) => entry.path === path)
      .fetch(req(`http://x${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session: SESSION, ...payload })
      }));
    const on = await post(ROUTES.enable, { enabled: true });
    const summary = await post(ROUTES.summaryRequest, {});
    assert.equal(on.status, 409);
    assert.equal(summary.status, 409);
    assert.equal((await on.json()).error.code, "read-only");
    assert.equal((await summary.json()).error.code, "read-only");
    assert.equal(asked, 0, "nothing was switched or sent to the model");
  });

  test("routes: exactly the documented eight paths, no duplicates", () => {
    const routes = createRoutes(runtime);
    const paths = routes.map((route) => route.path);
    assert.equal(new Set(paths).size, paths.length);
    assert.deepEqual(
      [...paths].sort(),
      [
        ROUTES.ask,
        ROUTES.evidence,
        ROUTES.enable,
        ROUTES.history,
        ROUTES.open,
        ROUTES.round,
        ROUTES.snapshot,
        ROUTES.summaryRequest
      ].sort()
    );
    for (const route of routes) assert.ok(route.methods.length >= 1);
  });

  await testAsync("snapshot: a switched-off session still shows its saved round, read-only", async () => {
    let folded = 0;
    const closed = {
      ...runtime,
      isEnabled: () => false,
      stateOf: () => {
        folded += 1;
        return state;
      }
    };
    const route = createRoutes(closed).find((entry) => entry.path === ROUTES.snapshot);
    const answer = await route.fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`));
    const body = await answer.json();
    assert.equal(answer.status, 200);
    assert.equal(body.coverage.enabled, false, "recording is still off");
    assert.equal(body.coverage.readOnly, true, "the shown facts come from the saved log");
    assert.equal(body.coverage.archived, false, "the switch stays available");
    assert.equal(body.round.statusLine, "已保存");
    assert.equal(body.brief.items.length, 0, "a passing check alone is no finding to show");
    assert.equal(body.coverage.coreObservedSeq, state.lastSeq);
    assert.equal(folded, 1, "a read may fold the saved log; it records nothing");
    const blank = {
      ...runtime,
      hasHistory: () => false,
      isEnabled: () => false,
      stateOf: () => {
        folded += 1;
        return state;
      }
    };
    const blankAnswer = await createRoutes(blank).find((entry) => entry.path === ROUTES.snapshot)
      .fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`));
    assert.equal(blankAnswer.status, 200);
    assert.equal((await blankAnswer.json()).round, null, "a brand-new off session stays empty");
    assert.equal(folded, 1, "an empty session is never folded");
  });

  await testAsync("snapshot: an aborted saved turn still shows what the agent last said", async () => {
    const aborted = folded([
      ...userTurn(1, "看下进度"),
      finalMessage(3, "先收归档页的开关。"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "aborted" } })
    ]);
    assert.equal(aborted.reply, null);
    assert.equal(aborted.lastAssistant.text, "先收归档页的开关。");
    const route = createRoutes({ ...runtime, isEnabled: () => false, stateOf: () => aborted })
      .find((entry) => entry.path === ROUTES.snapshot);
    const body = await (await route.fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`))).json();
    assert.equal(body.brief.items.length, 0, "no fact stands in for the reply");
    assert.match(body.round.replyExcerpt, /归档页/u);
  });

  await testAsync("snapshot: an unfinished saved round shows its latest reply instead of nothing", async () => {
    const open = folded([...userTurn(1, "看下进度"), finalMessage(3, "先把归档页的开关收起来。")]);
    const route = createRoutes({ ...runtime, isEnabled: () => false, stateOf: () => open })
      .find((entry) => entry.path === ROUTES.snapshot);
    const body = await (await route.fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`))).json();
    assert.equal(body.brief.items.length, 0, "no fact stands in for the reply");
    assert.match(body.round.replyExcerpt, /归档页的开关/u);
  });

  await testAsync("snapshot: a saved transcript with no tool facts shows its closing reply", async () => {
    const sealed = folded([
      ...userTurn(1, "整理归档页"),
      finalMessage(3, "这轮把归档页的开关收起来了。"),
      ev(4, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const route = createRoutes({ ...runtime, isEnabled: () => false, stateOf: () => sealed })
      .find((entry) => entry.path === ROUTES.snapshot);
    const body = await (await route.fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`))).json();
    assert.equal(body.brief.items.length, 0, "no fact stands in for the reply");
    assert.match(body.round.replyExcerpt, /归档页的开关/u, "the reply is quoted, not rewritten");
  });

  test("snapshot: the round that just finished stays on screen after the reply seals it", () => {
    const sealed = folded([
      ...userTurn(0, "修一下概览页"),
      ...changeCall(2, "c1", "client.js"),
      ...checkCall(4, "c2", "pnpm test"),
      finalMessage(6, "已经修好了，测试通过。"),
      ev(7, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    assert.equal(sealed.round, null, "a reply seals the open round");
    assert.ok(sealed.settled?.round !== undefined, "the finished round waits in settled");
    const body = buildSnapshot(runtime, session, sealed, "rev-sealed");
    assert.equal(body.round?.roundId, sealed.settled.roundId, "the panel shows the round that just finished");
    assert.equal(body.round.runtimeState, "idle", "nothing is running once the reply landed");
    assert.equal(body.round.elapsedMs, sealed.settled.round.archivedAt - sealed.settled.round.startedAt, "a finished round stops its clock");
    // A category-only edit ("更新了实现") is not a finding: the summary says what
    // happened, and a passing check proves a claim instead of taking a line.
    assert.equal(body.brief.items.length, 0, JSON.stringify(body.brief.items.map((item) => item.text)));
  });

  test("snapshot: a spoken lead-in never becomes the heading", () => {
  const state = folded([
    ...userTurn(0, "把启动上限提一点"),
    finalMessage(2, "设好了，给以后的启动加了个 6G 的上限：原来是 4G 左右。"),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  const body = buildSnapshot(runtime, session, state, "rev-chatter");
  assert.equal(body.round?.title, "", "the heading names recorded work, never the model's prose");
  assert.ok(body.round?.replyExcerpt.includes("6G"), "the reply stays quotable evidence");
});

  await testAsync("round route: the page names the round the way the list does", async () => {
    const live = folded([
      ...userTurn(0, "把启动上限提一点"),
      finalMessage(2, "给以后的启动加了个 6G 的上限：原来是 4G 左右。")
    ]);
    const brief = { roundId: live.round.roundId, summary: "把启动上限提到 6G，原来的上限是 4G。", materialKey: "", throughSeq: live.lastSeq };
    const routes = createRoutes({ ...runtime, stateOf: () => live, briefOf: () => brief });
    const snapshotRoute = routes.find((entry) => entry.path === ROUTES.snapshot);
    const snapshot = await (await snapshotRoute.fetch(req(`http://local${ROUTES.snapshot}?session=${SESSION}`))).json();
    const roundRoute = routes.find((entry) => entry.path === ROUTES.round);
    const body = await (await roundRoute.fetch(req(`http://local${ROUTES.round}?session=${SESSION}&round=${snapshot.round.roundId}`))).json();
    assert.equal(body.round.title, snapshot.round.title, "one round, one name");
    assert.equal(body.round.title, "把启动上限提到6G", "a summary's opening clause names a round still in progress");
  });

  test("snapshot: the heading is whole and the summary does not repeat it", () => {
  const state = folded([
    ...userTurn(0, "过滤宿主写进用户消息的文本"),
    finalMessage(2, "过滤已经接上，按来源分了几类。"),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  const text = "手机端 App 里宿主写进用户消息的文本——压缩摘要、Fast mode 提醒、轮内调度提醒和环境块——现在统一走一层过滤，不再作为思考过程或系统提示显示出来。";
  const summary = {
    roundId: state.settled.round.roundId,
    throughSeq: state.lastSeq,
    revision: "summary-long",
    generatedAt: now(),
    summary: text,
    topics: []
  };
  const body = buildSnapshot({ ...runtime, briefOf: () => summary }, session, state, "rev-long");
  assert.equal(body.round.title, "", "the summary is not the heading");
  assert.ok(!body.round.title.includes("…"), "a heading is printed whole");

test("history: the reader's own message never names a row", () => {
  const source = readFileSync(new URL("../lib/api.js", import.meta.url), "utf8");
  const at = source.indexOf("const titleSource = typeof record.titleSource");
  assert.ok(at > 0, "the row reads the stored title source");
  const block = source.slice(at, at + 420);
  assert.ok(block.includes('titleSource === "user"'), "a request-sourced title is refused");
  assert.ok(block.includes("looksLikeRequest(storedTitle)"), "an untracked request title is refused too");
  assert.ok(block.includes('? "" : storedTitle'), "so the row falls back to its own work line");
});

test("history row title stops at a clause, never an ellipsis", () => {
  const long = "归档轮次现在能挂接后续写入的收尾小结，并把当时的停顿按原因写成一行事件，面板据此折叠旧的细节";
  const title = workTitleOf({ roundId: "r", summaryText: long }, long);
  assert.ok(!title.includes("…"), "a row line is not cut with an ellipsis");
  assert.ok(title.length <= 40, "the row stays one line");
  assert.ok(long.startsWith(title) && /[，、；：]/u.test(long.charAt(title.length)), "it stops where a clause ends");
});
  assert.ok(body.summaryText.startsWith("手机端 App"), "no heading is printed, so the summary drops nothing");
  assert.equal(body.round.title, "", "the paragraph is not promoted to a heading");
});

  test("snapshot: a goal never stands in for this round's heading", () => {
  const state = folded([
    ...userTurn(0, "<goal_round>"),
    ev(3, "goal/change", { goal: { phase: "active", objective: "整理概览页的标题" } })
  ]);
  const body = buildSnapshot(runtime, session, state, "rev-goal-title");
  // The Goal names the whole session's objective. The round heading answers the
  // request made here, so an unreadable request leaves it empty rather than
  // borrowing the Goal.
  assert.equal(body.round?.title, "");
  assert.equal(body.brief.items.length, 0, "a round with nothing to say renders no body");
});

test("api: the heading is stripped from the paragraph under it", () => {
  const source = readFileSync(new URL("../lib/api.js", import.meta.url), "utf8");
  assert.ok(source.includes("const summaryLine = rawSummary"), "the snapshot body keeps the whole paragraph");
  assert.ok(source.includes("clip(archived.summaryText"), "the archived view keeps it too");
  assert.ok(source.includes("quoteOf(round.reply?.text"), "the fold quotes the reply after the same normalization");
});

test("rounds: machine markup in a goal never becomes the heading", () => {
    const state = folded([
      ...userTurn(0, "把这个页面整理一下"),
      ev(3, "goal/change", { goal: { phase: "active", objective: "<goal_round>" } })
    ]);
    assert.equal(state.round.title, "把这个页面整理一下", "the opening request is readable; the tag is not");
  });

  test("snapshot: an answered permission stops the round waiting", () => {
    const waiting = folded([
      ...userTurn(0, "把插件装上"),
      ev(2, "approval/asked", { requestId: "req-1" })
    ]);
    const before = buildSnapshot(runtime, session, waiting, "rev-asked");
    assert.equal(before.brief.items.some((item) => item.text === "等待授权后继续"), true, "a pending request is the round's blocker");
    assert.equal(before.verification.state, "pending");
    const answered = apply(waiting, ev(3, "approval/decided", { requestId: "req-1", decision: "allow" }));
    const after = buildSnapshot(runtime, session, answered, "rev-decided");
    assert.equal(after.brief.items.some((item) => item.text === "等待授权后继续"), false, "a given permission is not a blocker");
    assert.notEqual(after.verification.state, "pending", "and nothing is still waiting");
  });

  test("snapshot: a replaced plan does not leave the old steps behind", () => {
    const state = folded([
      ...userTurn(0, "先写测试再改"),
      ev(2, "todo/write", { todos: [
        { text: "补一个失败用例", status: "pending" },
        { text: "改实现", status: "pending" }
      ] })
    ]);
    const before = buildSnapshot(runtime, session, state, "rev-plan-1");
    assert.equal(before.verification.conditions.some((condition) => condition.text === "补一个失败用例"), true);
    const replanned = apply(state, ev(4, "todo/write", { todos: [{ text: "直接改实现", status: "pending" }] }));
    const after = buildSnapshot(runtime, session, replanned, "rev-plan-2");
    assert.equal(after.verification.conditions.some((condition) => condition.text === "补一个失败用例"), false, "a dropped step is not still pending");
    assert.equal(after.verification.conditions.some((condition) => condition.text === "直接改实现"), true);
  });

  test("snapshot: 历史 lists the rounds before the one on screen", () => {
    const sealed = folded([
      ...userTurn(0, "跑测试"),
      ...checkCall(2, "c1", "pnpm test"),
      finalMessage(4, "做完了"),
      ev(5, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    const shown = sealed.settled.roundId;
    const older = { roundId: `${SESSION}:1`, title: "更早的一轮", statusLine: "", at: 1 };
    const archived = [{ roundId: shown, title: "刚刚这一轮", statusLine: "", at: 2 }, older];
    const withStore = { ...runtime, store: { count: () => archived.length, recent: () => archived } };
    const body = buildSnapshot(withStore, session, sealed, "rev-history");
    assert.deepEqual(body.history.items.map((item) => item.roundId), [older.roundId], "the shown round is not a previous round");
    assert.equal(body.history.count, 1, "the count matches what 历史 can open");
    assert.equal(body.history.hasMore, false);
  });

  test("snapshot: an unrecorded live session still lists the rounds it folded", () => {
    const base = folded([...userTurn(0, "继续优化")]);
    const shownRound = { ...base.round, roundId: `${SESSION}:2`, title: "继续优化" };
    const olderRound = { ...base.round, roundId: `${SESSION}:1`, title: "先整理页面", archivedAt: 1 };
    const withRounds = { ...base, round: shownRound, settled: null, recentRounds: [shownRound, olderRound] };
    const body = buildSnapshot(runtime, session, withRounds, "rev-folded-history");
    assert.deepEqual(body.history.items.map((item) => item.roundId), [olderRound.roundId], "the round on screen is not repeated");
    assert.equal(body.history.count, 1, "the folded round is what 历史 can open");
  });

  await testAsync("history: an unrecorded session answers its folded rounds", async () => {
    const base = folded([...userTurn(0, "继续优化")]);
    const shownRound = { ...base.round, roundId: `${SESSION}:2`, title: "继续优化" };
    const olderRound = { ...base.round, roundId: `${SESSION}:1`, title: "先整理页面", archivedAt: 1 };
    const withRounds = { ...base, round: shownRound, settled: null, recentRounds: [shownRound, olderRound] };
    const route = createRoutes({ ...runtime, stateOf: () => withRounds }).find((entry) => entry.path === ROUTES.history);
    const answer = await route.fetch(req(`http://x${ROUTES.history}?session=${SESSION}&exclude=${shownRound.roundId}`));
    assert.equal(answer.status, 200);
    assert.deepEqual((await answer.json()).items.map((item) => item.roundId), [olderRound.roundId]);
  });

  await testAsync("history: a row label is the round's work, never a cut ask", async () => {
    const ask = "连续的中断干脆就写中断前的那些东西吧 写在这也没意义啊";
    const base = folded([...userTurn(0, "继续优化")]);
    const shownRound = { ...base.round, roundId: `${SESSION}:2`, title: "继续优化" };
    const olderRound = { ...base.round, roundId: `${SESSION}:1`, title: ask, archivedAt: 1 };
    const withRounds = { ...base, round: shownRound, settled: null, recentRounds: [shownRound, olderRound] };
    const route = createRoutes({ ...runtime, stateOf: () => withRounds }).find((entry) => entry.path === ROUTES.history);
    const body = await (await route.fetch(req(`http://x${ROUTES.history}?session=${SESSION}&exclude=${shownRound.roundId}`))).json();
    assert.equal(body.items[0].title, ask, "the ask is printed whole, not cut");
    assert.ok(!body.items[0].title.includes("…"), "a row label never ends in an ellipsis");
    const stored = "输入框已复刻正式对话里的 composer - 圆角容器…";
    const cutStore = Object.assign(Object.create(Object.getPrototypeOf(runtime.store)), runtime.store, {
      count: () => 1,
      recent: () => [{ roundId: `${SESSION}:0`, title: stored, statusLine: "", at: 0 }],
      page: () => ({ items: [{ roundId: `${SESSION}:0`, title: stored, statusLine: "", at: 0 }], nextCursor: null }),
      get: () => undefined
    });
    const cutRoute = createRoutes({ ...runtime, store: cutStore }).find((entry) => entry.path === ROUTES.history);
    const cutBody = await (await cutRoute.fetch(req(`http://x${ROUTES.history}?session=${SESSION}&exclude=${shownRound.roundId}`))).json();
    assert.equal(cutBody.items[0].title, "输入框已复刻正式对话里的 composer - 圆角容器", "an old cut label is closed instead of printed");
  });

  await testAsync("history: a stored summary names a row without promising a body", async () => {
    const record = {
      roundId: `${SESSION}:0`,
      // A record saved before the source was tracked keeps the reader's words
      // as its title; the verified summary is what may name the row.
      title: "这次不是再换几个文案就能解决了",
      statusLine: "",
      at: 0,
      replyText: "",
      summaryText: "跨轮读取仍待验证。"
    };
    const page = { items: [{ roundId: record.roundId, title: record.title, statusLine: "", at: 0 }], nextCursor: null };
    const flagged = Object.assign(Object.create(Object.getPrototypeOf(runtime.store)), runtime.store, {
      page: () => page,
      get: () => record
    });
    const route = createRoutes({ ...runtime, store: flagged }).find((entry) => entry.path === ROUTES.history);
    const body = await (await route.fetch(req(`http://x${ROUTES.history}?session=${SESSION}`))).json();
    // Text alone is a name, not a body: the panel prints segments, kept brief
    // rows and a stop note, so a paragraph alone earns no chevron.
    assert.equal(body.items[0].openable, false, "a paragraph on its own is not a body");
    assert.equal(body.items[0].readable, true, "the record itself is still readable");
    assert.equal(body.items[0].title, "跨轮读取仍待验证", "the verified summary names the row, not the reader's words");
  });

  await testAsync("history: a row only opens onto a body the panel can print", async () => {
    const recordOf = (fields) => ({
      roundId: `${SESSION}:0`, title: "", statusLine: "", at: 0, replyText: "", ...fields
    });
    const rowOf = async (record) => {
      const page = { items: [{ roundId: record.roundId, title: record.title, statusLine: "", at: 0 }], nextCursor: null };
      const flagged = Object.assign(Object.create(Object.getPrototypeOf(runtime.store)), runtime.store, {
        page: () => page,
        get: () => record
      });
      const route = createRoutes({ ...runtime, store: flagged }).find((entry) => entry.path === ROUTES.history);
      const body = await (await route.fetch(req(`http://x${ROUTES.history}?session=${SESSION}`))).json();
      return body.items[0];
    };
    // A round that answered can always be opened: the panel prints the reply
    // it gave, so hiding the chevron made finished work look unreadable.
    const replyOnly = await rowOf(recordOf({ replyText: "已经改好了" }));
    assert.equal(replyOnly.openable, true, "a reply is a body the panel prints");
    // The steps are the last section of that body, so they keep it openable too.
    const stepsOnly = await rowOf(recordOf({ facts: [{ kind: "change", statement: "改好了首页的间距", updatedAt: 1 }] }));
    assert.equal(stepsOnly.openable, true, "steps are printed under the conclusion");
    // A kept brief row is exactly what the panel prints under the title.
    const briefed = await rowOf(recordOf({ brief: { items: [{ text: "登录流程无法保存" }] } }));
    assert.equal(briefed.openable, true, "a kept brief row is a body");
    // A record with no row at all is not guessed into a door either.
    const empty = await rowOf(recordOf({}));
    assert.equal(empty.openable, false, "nothing to print means no chevron");
  });

  test("statements: tool vocabulary stays out, real names stay in", () => {
    assert.equal(usableStatement("withoutPreview firstSentenceOf digestReply withoutBackReference titleOf"), false, "an identifier chain is tool output");
    assert.equal(usableStatement("for n in withoutPreview firstSentenceOf digestReply"), false, "a code fragment is tool output");
    assert.equal(usableStatement("接入 FastAPI 与 WebSocket 的 MCP 服务"), true, "a real technical object stays readable");
    assert.equal(usableStatement("outcome is unknown, no result was recorded"), false, "a runtime note about its own machinery is not work");
    // A summary that says the ask back is not a result, even when it is spelled
    // differently; one that adds an object or a number is.
    assert.equal(restatesRequest("把历史记录展开改成独立缓存", "把历史记录展开改成独立缓存"), true, "the ask said back is not a result");
    assert.equal(restatesRequest("把历史记录展开改成独立缓存吧", "把历史记录展开改成独立缓存"), true, "the same ask with a particle is still the ask");
    assert.equal(restatesRequest("历史行现在各自缓存，重开不再请求", "把历史记录展开改成独立缓存"), false, "a new fact is a result");
    // A row label is read, not executed: hashes, flags, file names, edit counts,
    // clock ranges and shell loops describe the run, so they never name a row.
    assert.equal(workStatement("结论 82a49b52 已经通过 --ff-only 合"), false, "a hash and a flag are not a name");
    assert.equal(workStatement("plugin-review 已从 d934cf60 快进到 336d2bdb（322 个提交"), false, "an unfinished bracket is not a name");
    assert.equal(workStatement("改 1 个文件"), false, "an edit count is process, not work");
    assert.equal(workStatement("13:42–14:04"), false, "a clock range is when, not what");
    assert.equal(workStatement("for d in raven skills plugins-dist"), false, "a shell loop is a command");
    assert.equal(workStatement("scripts/run-unit-tests.mjs 通过"), false, "a file name is not a name");
    assert.equal(workStatement("PR #1535 已关闭，分支留在远端"), true, "a real technical object stays");
  });

  await testAsync("history: the round on screen can be asked out of a page", async () => {
    const shown = "session:9";
    const page = { items: [{ roundId: shown }, { roundId: "session:8" }], nextCursor: "next" };
    const withStore = { ...runtime, store: { ...store, page: () => page } };
    const route = createRoutes(withStore).find((entry) => entry.path === ROUTES.history);
    const answer = await route.fetch(req(`http://local${ROUTES.history}?session=${SESSION}&exclude=${shown}`));
    const body = await answer.json();
    assert.deepEqual(body.items.map((item) => item.roundId), ["session:8"]);
    assert.equal(body.nextCursor, "next", "paging still works after the shown round is dropped");
  });

  test("snapshot: a fresh summary replaces the fact lines without losing their evidence", () => {
    const fact = [...state.round.facts.values()].find((item) => item.kind !== "check") ?? [...state.round.facts.values()][0];
    assert.ok(fact !== undefined, "the round recorded a fact");
    const summary = {
      roundId: state.round.roundId,
      throughSeq: state.lastSeq,
      revision: "summary-1", // ui-copy-ignore
      generatedAt: now(),
      topics: [{ id: `t:${fact.id}`, headline: "登录流程无法保存", qualifier: "需要一次决定", details: [], factIds: [fact.id] }]
    };
    const withSummary = { ...runtime, briefOf: () => summary };
    const body = buildSnapshot(withSummary, session, state, "rev-summary");
    assert.equal(body.mode, "summary");
    assert.equal(body.brief.mode, "summary");
    assert.equal(body.brief.items[0].source, "model");
    assert.equal(body.brief.items[0].text, "登录流程无法保存");
    assert.equal(Array.isArray(body.brief.items[0].evidence), true, "the topic still points at its record");
    const stale = { ...runtime, briefOf: () => ({ ...summary, throughSeq: state.lastSeq - 1 }) };
    const staleBody = buildSnapshot(stale, session, state, "rev-stale");
    // An older summary stays readable until the new one arrives, but it is
    // marked stale instead of being passed off as current.
    assert.equal(staleBody.brief.mode, "summary");
    assert.equal(staleBody.coverage.summaryFresh, false);
    assert.equal(staleBody.coverage.summaryStale, true);
  });

  test("snapshot: a summary keeps the delivered file clickable", () => {
    const delivered = folded([
      ...userTurn(0, "导出讲解视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/out.mp4", name: "out.mp4" }] })
    ]);
    const fact = [...delivered.round.facts.values()].find((item) => item.kind === "deliverable");
    assert.ok(fact !== undefined, "the round recorded the delivery");
    const summary = {
      roundId: delivered.round.roundId,
      throughSeq: delivered.lastSeq,
      revision: "summary-link",
      generatedAt: now(),
      topics: [{ id: `t:${fact.id}`, headline: "讲解视频已导出", qualifier: "", details: [], factIds: [fact.id] }]
    };
    const body = buildSnapshot({ ...runtime, briefOf: () => summary }, session, delivered, "rev-link");
    // The file the round delivered stays openable even though the model did
    // not list it: the segment links the deliverable fact behind it.
    assert.equal(body.round.segments.length, 1);
    assert.equal(body.round.segments[0].artifacts[0].path, "/Users/me/CreatorStudio/deliver/out.mp4", "the milestone still opens the file");
    assert.equal(body.brief.items.some((row) => row.link?.path === "/Users/me/CreatorStudio/deliver/out.mp4"), false, "the same file is not repeated as a separate row");
  });

  test("snapshot: a milestone shows its supporting sentences and never a placeholder", () => {
    const delivered = folded([
      ...userTurn(0, "导出讲解视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/out.mp4", name: "out.mp4" }] })
    ]);
    const fact = [...delivered.round.facts.values()].find((item) => item.kind === "deliverable");
    const typed = (topics) => ({
      roundId: delivered.round.roundId,
      throughSeq: delivered.lastSeq,
      revision: "summary-details",
      generatedAt: now(),
      topics
    });
    const full = buildSnapshot({ ...runtime, briefOf: () => typed([{
      id: `t:${fact.id}`,
      headline: "讲解视频已导出",
      conclusion: "成片已生成",
      results: ["文件为 1080p"],
      artifacts: [{ title: "out.mp4", factId: fact.id }],
      conditions: ["在 6 GB 的平板录制"],
      details: ["旁白与画面同步"],
      factIds: [fact.id]
    }]) }, session, delivered, "rev-details");
    assert.deepEqual(full.round.segments[0].details, ["旁白与画面同步"], "supporting sentences reach the opened milestone");
    assert.deepEqual(full.round.segments[0].conditions, ["在 6 GB 的平板录制"]);
    // A headline with no conclusion, result or file is a placeholder card: the
    // reader would open it and find nothing, so it is dropped, not rendered.
    const edited = folded([...userTurn(0, "重构首页"), ...changeCall(2, "w1", "site/a.md")]);
    const editFact = [...edited.round.facts.values()].find((item) => item.kind === "change");
    const bare = buildSnapshot({ ...runtime, briefOf: () => ({
      roundId: edited.round.roundId, throughSeq: edited.lastSeq, revision: "summary-bare", generatedAt: now(),
      topics: [{ id: `t:${editFact.id}`, headline: "首页结构已调整", conclusion: "", results: [], artifacts: [], conditions: [], details: [], factIds: [editFact.id] }]
    }) }, session, edited, "rev-bare");
    assert.equal(bare.round.segments.some((row) => row.topic === "首页结构已调整"), false, "no card is built on a headline alone");
    assert.equal(JSON.stringify(bare).includes("尚未形成"), false, "the panel is never handed placeholder copy");
  });

  test("snapshot: an edit alone never prints a category line", () => {
    const edited = folded([
      ...userTurn(0, "重构首页"),
      ...changeCall(2, "w1", "site/a.md"),
      ...changeCall(4, "w2", "site/b.md")
    ]);
    const body = buildSnapshot(runtime, session, edited, "rev-edits");
    const texts = body.brief.items.map((row) => row.text);
    assert.equal(texts.some((text) => /更新了(?:实现|文档|界面样式|素材)/u.test(text)), false, JSON.stringify(texts));
    assert.equal(texts.length, 0, "what the edit meant belongs to the summary, not to a category row");
  });

  test("snapshot: a delivered file that is gone is not offered as a link", () => {
    const delivered = folded([
      ...userTurn(0, "导出视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/old/envoy-gone.mp4", name: "envoy-gone.mp4" }] })
    ]);
    const missing = { ...runtime, fileExists: () => false };
    const body = buildSnapshot(missing, session, delivered, "rev-gone");
    assert.equal(body.outcomes.items.length, 0, "a target that cannot open is not an artifact line");
    const offered = body.brief.items.filter((item) => item.link !== undefined && item.link !== null);
    assert.equal(offered.length, 0, JSON.stringify(body.brief.items));
  });

  test("round: an opened round prints the whole claim, not a cut", () => {
    const full = "四件事都收尾了，0.9.139 已发布：插件重载、开关切换、正文完整、链接可用，四张证据图分别是开关前后、展开前后、失效链接点击前后与历史行。";
    const opened = outcomeDetailOf(full, "", true);
    assert.equal(opened, full, "an opened round keeps every word");
    assert.equal(opened.includes("…"), false, "an opened round never ends on a pointer to more");
    const row = outcomeDetailOf(full, "");
    assert.ok(row.length <= 421, `a row stays short: ${row.length}`);
  });

  test("snapshot: a delivered file opens from the line that names it", () => {
    const delivered = folded([
      ...userTurn(0, "导出视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/envoy-f52motion.mp4", name: "envoy-f52motion.mp4" }] })
    ]);
    const body = buildSnapshot(runtime, session, delivered, "rev-link");
    const artifacts = body.round.segments.flatMap((segment) => segment.artifacts);
    assert.equal(artifacts.length, 1, "the delivered file is read as an artifact");
    assert.equal(artifacts[0].title, "已生成：envoy-f52motion.mp4");
    assert.equal(artifacts[0].path, "/Users/me/CreatorStudio/deliver/envoy-f52motion.mp4", "the artifact carries its real path");
    assert.equal(body.brief.items.some((item) => item.link), false, "and it is not repeated as a result line");
  });

  test("snapshot: a passing check never takes a line, even after a new edit", () => {
    const round = folded([
      ...userTurn(0, "修首页"),
      ...checkCall(2, "c1", "pnpm test"),
      ...changeCall(4, "w1", "site/a.md")
    ]);
    const body = buildSnapshot(runtime, session, round, "rev-stale");
    const texts = body.brief.items.map((item) => item.text);
    assert.equal(texts.some((text) => text.includes("通过")), false, JSON.stringify(texts));
    assert.equal(texts.length, 0, "neither a passing check nor a category-only edit takes a line");
  });

  test("snapshot: the same headline from two topics is shown once", () => {
    const fact = [...state.round.facts.values()][0];
    const summary = {
      roundId: state.round.roundId,
      throughSeq: state.lastSeq,
      revision: "summary-dup", // ui-copy-ignore
      generatedAt: now(),
      topics: [
        { id: `t:${fact.id}-a`, headline: "登录流程无法保存", qualifier: "", details: [], factIds: [fact.id] },
        { id: `t:${fact.id}-b`, headline: "登录流程无法保存。", qualifier: "", details: [], factIds: [fact.id] }
      ]
    };
    const body = buildSnapshot({ ...runtime, briefOf: () => summary }, session, state, "rev-dup");
    assert.equal(body.brief.items.length, 1, JSON.stringify(body.brief.items.map((item) => item.text)));
  });

  test("snapshot: the payload is small, complete, and JSON-pure", async () => {
    const routes = createRoutes(runtime);
    const route = routes.find((item) => item.path === ROUTES.snapshot);
    const response = await route.fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.kind, "snapshot");
    assert.equal(body.sessionId, SESSION);
    assert.equal(body.brief.mode, "facts");
    assert.ok(Array.isArray(body.brief.items), "the brief always carries a list, empty when nothing is worth a line");
    assert.ok(Array.isArray(body.notices));
    assert.ok(body.verification.conditions.length <= LIMITS.shownConditions);
    const serialized = JSON.stringify(body);
    assert.ok(serialized.length <= LIMITS.serializedSnapshot);
    assert.deepEqual(JSON.parse(serialized), body);
  });

  test("projection: a deliverable is named by its file, not its directory", () => {
    const state = folded([
      ...userTurn(0, "导出视频"),
      ev(2, "deliverables/presented", { files: [{ path: "/Users/me/CreatorStudio/deliver/envoy-f52motion.mp4", name: "envoy-f52motion.mp4" }] })
    ]);
    const fact = state.round.facts.find((item) => item.kind === "deliverable");
    assert.equal(fact.statement, "已生成：envoy-f52motion.mp4");
    assert.equal(fact.subject, "envoy-f52motion.mp4");
  });

  test("rounds: a commit URL in test output is text, not a delivered commit", () => {
    const state = folded([
      ...userTurn(0, "跑一下测试"),
      ev(2, "tool/call", { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "node test/run.mjs" }) }),
      ev(3, "tool/result", {
        message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok https://github.com/acme/repo/commit/0123456789abcdef" }] }
      })
    ]);
    const commits = [...state.round.facts.values()].filter((fact) => fact.kind === "deliverable");
    assert.equal(commits.length, 0, "the URL came from a fixture, not a commit");
  });

  test("api: a stored deliverable path is shown as its file name", () => {
  // Rounds sealed before the basename rule are still in storage; the wire shape
  // is the last place that can keep a directory out of a one-line brief.
  const wire = publicFact({
    id: "b:1",
    kind: "deliverable",
    statement: "已生成：/Users/me/CreatorStudio/deliver/promo-261028.mp4",
    basis: "passed",
    validity: "current",
    refs: [{ seq: 3, label: "工具结果" }]
  });
  assert.equal(wire.statement, "已生成：promo-261028.mp4");
  assert.equal(wire.id, "b:1");
  assert.equal(wire.refs[0].seq, 3);
  const plain = publicFact({ id: "b:2", kind: "check", statement: "测试通过", basis: "passed", validity: "current", refs: [] });
  assert.equal(plain.statement, "测试通过");
});

  test("snapshot: a goal objective never renames the round it continues", () => {
    const state = folded([
      ...userTurn(0, "把概览页的轮次改清楚"),
      ev(2, "goal/change", { goal: { phase: "active", objective: "继续优化记忆系统" } })
    ]);
    assert.equal(state.round.title, "把概览页的轮次改清楚", "the request names the round");
    const body = buildSnapshot(runtime, session, state, "rev-own-title");
    assert.equal(body.round?.title, "", "an unanswered round is never headed by the request that opened it");
    assert.equal(body.round?.ownTitle, "", "the small row carries only 本轮, so the ask appears once");
    assert.equal(body.goal.objective, "继续优化记忆系统", "the goal keeps its own line");
  });

  test("snapshot: artifacts are documents and commits, never a source file or a check", () => {
    const state = folded([
      ...userTurn(0, "交付一版"),
      ev(2, "tool/call", { callId: "c1", name: "edit", arguments: JSON.stringify({ path: "/w/client.js" }) }),
      ev(3, "tool/result", { message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "ok" }] } }),
      ev(4, "deliverables/presented", { files: [{ path: "/w/client.js", name: "client.js" }] }),
      ev(5, "deliverables/presented", { files: [{ path: "/w/docs/ACCEPTANCE.md", name: "ACCEPTANCE.md" }] })
    ]);
    const body = buildSnapshot(runtime, session, state, "rev-artifacts");
    const items = body.outcomes.items;
    assert.equal(items.length, 1, JSON.stringify(items));
    assert.equal(items[0].text, "已生成：ACCEPTANCE.md");
    assert.equal(items[0].link.path, "/w/docs/ACCEPTANCE.md", "the document opens where it lives");
    assert.equal(JSON.stringify(items).includes("client.js"), false, "a single source file is not an artifact");
    assert.equal(JSON.stringify(items).includes("通过"), false, "a check is evidence, not an artifact");
  });

  test("snapshot: a recorded commit becomes a linked artifact", () => {
    const state = folded([
      ...userTurn(0, "发布一版"),
      ev(2, "tool/call", { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "git commit -m drop" }) }),
      ev(3, "tool/result", {
        message: { toolCallId: "c1", isError: false, content: [{ type: "text", text: "main\nhttps://github.com/acme/repo/commit/0123456789abcdef" }] }
      })
    ]);
    const body = buildSnapshot(runtime, session, state, "rev-commit");
    assert.equal(body.outcomes.items.length, 1, JSON.stringify(body.outcomes.items));
    assert.equal(body.outcomes.items[0].link.url, "https://github.com/acme/repo/commit/0123456789abcdef");
    assert.equal(body.outcomes.items[0].text, "提交 0123456");
  });

await testAsync("snapshot: a model-written round title never heads the overview", async () => {
    const routes = createRoutes({ ...runtime, stateOf: () => ({ ...state, round: { ...state.round, titleSource: "generated", title: "10 小时低资源开发：修复 Envoy 确定性缺陷（ASR 稳定身份、游标、预算），并补齐恢复路径" } }) });
    const route = routes.find((item) => item.path === ROUTES.snapshot);
    const body = await (await route.fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}`))).json();
    assert.equal(body.round.title, "", "a round with no recorded work stays untitled");
    assert.equal(JSON.stringify(body).includes("Envoy"), false, "the model's own paragraph is not the card");
  });

await testAsync("snapshot: a run-state sentence never heads the overview", async () => {
    const routes = createRoutes({
      ...runtime,
      briefOf: () => ({ roundId: state.round.roundId, revision: 1, summary: "timeout 通过，正在收尾。" })
    });
    const route = routes.find((item) => item.path === ROUTES.snapshot);
    const body = await (await route.fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}`))).json();
    assert.equal(body.round.title, "", "a sentence about how the run ended is not a heading");
    assert.equal(body.round.progressText, "", "and it is not the line under it either");
  });

  test("snapshot: a matching revision answers unchanged and can be read again", async () => {
    const routes = createRoutes(runtime);
    const route = routes.find((item) => item.path === ROUTES.snapshot);
    const first = await (await route.fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}`))).json();
    const second = await (
      await route.fetch(req(`http://x${ROUTES.snapshot}?session=${SESSION}&revision=${encodeURIComponent(first.revision)}`))
    ).json();
    assert.equal(second.kind, "unchanged");
    assert.equal(second.revision, first.revision);
  });

  test("snapshot: buildSnapshot stays factual and carries every dimension", () => {
    const body = buildSnapshot(runtime, session, state, "rev");
    assert.equal(body.round.roundState, roundStateOf(state.round));
    assert.ok(["running", "idle"].includes(body.round.runtimeState));
    assert.ok(typeof body.round.goalState === "string");
    assert.ok(typeof body.round.verificationState === "string");
    assert.ok(body.coverage.summaryCoveredSeq <= body.coverage.coreObservedSeq);
  });

  test("snapshot: a paraphrased failed check cannot stay green", () => {
    const failedState = folded([
      ...userTurn(0, "构建"),
      ev(2, "tool/call", { callId: "b1", name: "shell", arguments: JSON.stringify({ command: "pnpm build" }) }),
      ev(3, "tool/result", { message: { toolCallId: "b1", content: [{ type: "text", text: "boom\n[exit code: 1]" }] } })
    ]);
    const check = failedState.round.facts.find((fact) => fact.kind === "check");
    assert.ok(check !== undefined, "the failed run left a check fact");
    const brief = {
      roundId: failedState.round.roundId,
      throughSeq: failedState.lastSeq,
      revision: "r",
      generatedAt: now(),
      topics: [{ id: "b:1", factIds: [check.id], headline: "构建 失败", qualifier: "", details: [], state: "recorded" }]
    };
    const body = buildSnapshot({ ...runtime, briefOf: () => brief }, session, failedState, "rev2");
    // A model-written line is the summary's own wording: it may still report a
    // failure, and it keeps the error tone. Only rule rows are check-free.
    const item = body.brief.items[0];
    assert.equal(item.text, "构建 失败");
    assert.equal(item.tone, "error");
  });

  test("snapshot: a non-zero exit is a failed check even when the line paraphrases it", () => {
    const failedState = folded([
      ...userTurn(0, "构建"),
      ev(2, "tool/call", { callId: "x1", name: "shell", arguments: JSON.stringify({ command: "pnpm build" }) }),
      ev(3, "tool/result", { message: { toolCallId: "x1", content: [{ type: "text", text: "boom\n[exit code: 1]" }] } })
    ]);
    const check = failedState.round.facts.find((fact) => fact.kind === "check");
    assert.ok(check !== undefined, "the failed run left a check fact");
    const brief = {
      roundId: failedState.round.roundId,
      throughSeq: failedState.lastSeq,
      revision: "r",
      generatedAt: now(),
      topics: [{ id: "x:1", factIds: [check.id], headline: "构建以 exit 1 结束", qualifier: "", details: [], state: "recorded" }]
    };
    const body = buildSnapshot({ ...runtime, briefOf: () => brief }, session, failedState, "rev3");
    assert.equal(body.brief.items[0].tone, "error", "a paraphrased failure still colours its line");
  });

  testAsync("store: the domain declaration passes the storage contract", async () => {
  let captured = null;
  const store = new HistoryStore({ maxRoundsPerSession: 10, maxRoundsTotal: 100, maxSerializedBytes: 1 << 20, warn: () => {} });
  await store.open({ open: async (declaration) => {
    captured = declaration;
    return { close() {} };
  } }, { version: 3, compatibleVersions: [1, 2, "x", 3, -1] });
  assert.ok(captured !== null, "the domain was opened");
  assert.equal(captured.name, "dsh_vantage");
  assert.equal(captured.version, 3);
  assert.deepEqual(captured.compatibleVersions, [1, 2], "only integers below the version survive");
  assert.equal(captured.layout, "per-record");
  assert.equal(captured.invalidRecords, "backup-and-skip");
  assert.deepEqual(Object.keys(captured.tables).sort(), ["rounds", "sessions"]);
  const record = { any: "value" };
  assert.equal(captured.tables.rounds.valueSchema.parse(record), record, "the value schema passes records through");
});

test("store: a failed open leaves the store readable in memory", () => {
  const store = new HistoryStore({ maxRoundsPerSession: 10, maxRoundsTotal: 100, maxSerializedBytes: 1 << 20, warn: () => {} });
  assert.equal(store.persistent, false);
  assert.equal(store.domain, null, "no domain was adopted");
  assert.equal(store.abandoned, false);
});

test("snapshot: rule rows carry no raw command or tool material", () => {
  const state = folded([
    ...userTurn(0, "跑测试"),
    ev(2, "tool/call", { callId: "e1", name: "shell", arguments: JSON.stringify({ command: "pnpm test" }) }),
    ev(3, "tool/result", { message: { toolCallId: "e1", content: [{ type: "text", text: "1 failed\n[exit code: 1]" }] } }),
    ev(4, "deliverables/presented", { files: [{ path: "/w/report.html", name: "report.html" }] })
  ]);
  const body = buildSnapshot(runtime, session, state, "rev4");
  assert.ok(body.round.segments.length >= 1, "there is something to show");
  for (const item of body.brief.items) {
    assert.ok(Array.isArray(item.evidence), `evidence is an array on ${item.id}`);
    for (const row of item.evidence) {
      assert.equal(typeof row.label, "string");
      assert.equal(typeof row.text, "string");
      assert.equal(row.text.includes("<"), false, "no markup reaches the panel");
    }
    assert.ok(item.source === "rule" || item.source === "model");
  }
  assert.equal(body.brief.items.some((item) => item.tone === "error"), false, "a failed check is evidence, not a row");
  assert.equal(JSON.stringify(body).includes("pnpm test"), false, "a raw command line stays out of the payload");
});

test("schema: the documented statuses no longer include a spent budget", () => {
  assert.ok(STATUS_KEYS.includes("running"));
    assert.ok(STATUS_KEYS.includes("waiting"));
    assert.ok(!STATUS_KEYS.includes("summary-paused"));
  });

  await testAsync("evidence: excerpts are plain text, never payloads", async () => {
    const routes = createRoutes(runtime);
    const fact = state.round.facts.find((item) => item.kind === "check");
    const request = req(
      `http://x${ROUTES.evidence}?session=${SESSION}&round=${encodeURIComponent(state.round.roundId)}&fact=${encodeURIComponent(fact.id)}`
    );
    const response = await routes.find((item) => item.path === ROUTES.evidence).fetch(request);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.kind, "evidence");
    assert.ok(body.refs.length >= 1);
    for (const ref of body.refs) {
      assert.equal(typeof ref.excerpt, "string");
      assert.ok(ref.excerpt.length <= LIMITS.excerpt);
    }
  });

  await testAsync("routes: unknown sessions answer a structured error, not a crash", async () => {
    const routes = createRoutes({ ...runtime, session: async () => { throw Object.assign(new Error("nope"), { code: "session/not-found" }); } });
    const response = await routes.find((item) => item.path === ROUTES.snapshot).fetch(
      req(`http://x${ROUTES.snapshot}?session=${SESSION}`)
    );
    assert.ok(response.status >= 400);
    const body = await response.json();
    assert.ok(typeof body.error.code === "string");
    assert.ok(typeof body.error.message === "string");
  });

  await testAsync("enable: the switch answers the state the Host now holds", async () => {
    const seen = [];
    const routes = createRoutes({
      ...runtime,
      setEnabled: async (_session, enabled) => {
        seen.push(enabled);
        return { enabled, generation: 2 };
      }
    });
    const route = routes.find((item) => item.path === ROUTES.enable);
    const post = (enabled) =>
      route.fetch(req(`http://x${ROUTES.enable}`, {
        method: "POST",
        body: JSON.stringify({ session: SESSION, enabled })
      }));
    const on = await post(true);
    assert.equal(on.status, 200);
    assert.deepEqual(await on.json(), { kind: "enable", enabled: true, generation: 2, throughSeq: state.lastSeq });
    const off = await post(false);
    assert.deepEqual(await off.json(), { kind: "enable", enabled: false, generation: 2, throughSeq: -1 });
    assert.deepEqual(seen, [true, false]);
    const bad = await post("yes");
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "bad-request");
  });

  test("guarded: an internal failure is logged and returned as JSON", async () => {
    const notes = [];
    const handler = guarded(() => {
      throw new Error("kaboom");
    }, (message) => notes.push(message));
    const response = await handler(req("http://x/y"));
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.equal(body.error.code, "internal");
    assert.equal(notes.length, 1);
    assert.ok(!body.error.message.includes("kaboom"), "the internal message must not leak");
  });

  test("excerptOf: tool arguments and reasoning never become excerpts", () => {
    const text = excerptOf({ type: "tool/call", data: { name: "shell", arguments: '{"token":"secret"}' } }); // ui-copy-ignore
    assert.equal(typeof text, "string");
    assert.ok(!text.includes("secret") || text.length <= LIMITS.excerpt);
    assert.equal(excerptOf({ type: "assistant/thinking", data: { text: "secret reasoning" } }), "");
  });
}

// --- client registration ----------------------------------------------------

function loadClient() {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  let definition;
  const window = { __ModuleLoader__: { load: (value) => { definition = value } } };
  new Function("window", "navigator", source)(window, { language: "zh-CN" });
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === "function" ? value() : value, () => {}]
  };
  return definition.factory((name) => {
    if (name === "react") return react;
    throw new Error(`unexpected require ${name}`);
  });
}

function testClient() {
  const plugin = loadClient();
  // locale is a declared dependency: reading ctx.locale without it throws
  // at boot and leaves the shell entry stuck on loading.
  assert.deepEqual(plugin.inject, ["slots", "locale"]); // ui-copy-ignore
  let registration;
  let injectedSlot = "";
  const ctx = {
    locale: { getSnapshot: () => ({ active: "zh" }) },
    slots: {
      inject: (name, run) => {
        injectedSlot = name;
        return run();
      },
      register: (definition, Component) => {
        registration = definition;
        return Component;
      }
    }
  };
  plugin.apply(ctx);
  // The slot graph only accepts a contribution declared through slots.inject;
  // a bare register() fails boot with "slot ... is not declared".
  assert.equal(injectedSlot, "conversation.view");
  assert.equal(registration.name, "conversation.view");
  assert.equal(registration.id, "vantage");
  assert.equal(registration.label(), "概览");
  // conversation.view passes sessionId as a standard prop, not an injected view prop.
  assert.equal(registration.inject, undefined);

  const en = { locale: { getSnapshot: () => ({ active: "en" }) }, slots: ctx.slots };
  plugin.apply(en);
  assert.equal(registration.name, "conversation.view");
  assert.equal(registration.label(), "Overview");
}

test("rounds: injected runtime context is never a request or a title", () => {
  const state = folded([
    ...userTurn(0, "Current runtime context. This snapshot supersedes earlier runtime-context snapshots."),
    finalMessage(2, "整理完了轮次条。"),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  assert.equal(state.round, null, "context the harness injected opens no round");
  assert.equal(state.settled?.round?.title ?? "", "", "and never names one");
});

test("rounds: a history row reports progress, never what the reader said", () => {
  const state = folded([
    ...userTurn(0, "还是太口语化了 不够干练呢"),
    finalMessage(2, "把行标题从原话改成进度陈述。"),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  const row = summarizeRound(state.settled.round);
  assert.equal(row.work, "把行标题从原话改成进度陈述", "the row reports what got done");
  assert.notEqual(row.work, "还是太口语化了 不够干练呢", "the ask never becomes a title");
});

test("rounds: a list fragment or command line never becomes a title", () => {
  const rowWith = (reply) => {
    const state = folded([
      ...userTurn(0, "看一下"),
      finalMessage(2, reply),
      ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
    ]);
    return summarizeRound(state.settled.round).work;
  };
  assert.equal(rowWith("含 host-live 场景"), "", "a fragment starts mid-list");
  assert.equal(rowWith("每次运行的退出码与通过数 - node → 0"), "", "a command output is evidence");
  assert.equal(rowWith("mock 模型流"), "", "a tool name is not a result");
  assert.equal(rowWith("审计报告 结论"), "", "a label alone leaves no title");
});

test("rounds: machine prose never becomes a progress title", () => {
  const state = folded([
    ...userTurn(0, "继续"),
    finalMessage(2, "Current runtime context. This snapshot supersedes earlier runtime-context snapshots."),
    ev(3, "turn/end", { turn: 1, reason: { kind: "completed" } })
  ]);
  assert.equal(summarizeRound(state.settled.round).work, "", "an English runtime snapshot is not progress");
});

// --- side questions ---------------------------------------------------------

const fakeLlm = (handler) => ({
  get: (name) => (name === "llm" ? { prepareCall: async (_cfg, signal) => ({ config: {}, stream: (opts) => handler(opts, signal) }) } : undefined)
});

await testAsync("ask: the answer is the text the model streamed, nothing else", async () => {
  const ctx = fakeLlm(async function* () {
    yield { type: "text-delta", text: "本轮只改了" };
    yield { type: "text-delta", text: "一处配置。" };
  });
  const result = await answerQuestion(ctx, { provider: "p", model: "m", maxOutputTokens: 64, deadlineMs: 2000, packet: "问", sessionId: "s" });
  assert.equal(result?.answer, "本轮只改了一处配置。", "deltas are joined in order");
});

await testAsync("ask: closing the panel cancels the model call", async () => {
  let leaked = false;
  const stop = new AbortController();
  const ctx = fakeLlm(async function* (opts) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    leaked = opts.signal.aborted === false;
    yield { type: "text-delta", text: "迟到的回答" };
  });
  const pending = answerQuestion(ctx, { provider: "p", model: "m", maxOutputTokens: 64, deadlineMs: 5000, signal: stop.signal, packet: "问", sessionId: "s" });
  stop.abort();
  const result = await pending;
  assert.equal(result, null, "an aborted call produces no answer");
  assert.equal(leaked, false, "the request carries the abort down to the stream");
});

await testAsync("ask: an answer never outlives its deadline", async () => {
  const ctx = fakeLlm(async function* (opts) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (opts.signal.aborted) return;
    yield { type: "text-delta", text: "太晚了" };
  });
  const result = await answerQuestion(ctx, { provider: "p", model: "m", maxOutputTokens: 64, deadlineMs: 30, packet: "问", sessionId: "s" });
  assert.equal(result, null, "a stuck call is dropped instead of hanging the panel");
});

test("ask: a read request is a line of its own, not a sentence", () => {
  assert.deepEqual(readRequestOf("@@READ facts earlier"), ["facts", "earlier"], "names are read in order");
  assert.deepEqual(readRequestOf("还需要看看。\n@@READ facts，checks"), ["facts", "checks"], "a full-width comma separates names too");
  assert.deepEqual(readRequestOf("@@READ facts facts"), ["facts"], "the same name is read once");
  assert.deepEqual(readRequestOf("这个结论来自 @@READ facts"), [], "a marker inside a sentence is not a request");
  assert.deepEqual(readRequestOf("@@READ "), [], "a marker with no name reads nothing");
  assert.deepEqual(readRequestOf("本轮只改了一处配置。"), [], "an answer asks for nothing");
});

await testAsync("ask: a question may ask for one more piece of the record", async () => {
  const seen = [];
  let call = 0;
  const ctx = fakeLlm(async function* (opts) {
    call += 1;
    seen.push(opts.messages.map((message) => message.content.map((block) => block.text).join("")).join(" || "));
    if (call === 1) {
      yield { type: "text-delta", text: "@@READ reply" };
      return;
    }
    yield { type: "text-delta", text: "完整回复里说通过了三项检查。" };
  });
  const result = await answerQuestion(ctx, {
    provider: "p", model: "m", maxOutputTokens: 64, deadlineMs: 2000, packet: "问：检查过了吗", sessionId: "s",
    read: (names) => (names.includes("reply") ? "本轮回复：三项检查都通过。" : "")
  });
  assert.equal(result?.answer, "完整回复里说通过了三项检查。", "the second call answers");
  assert.equal(call, 2, "the read costs exactly one more call");
  assert.ok(seen[1].includes("已经读取"), "the material is handed back as a user message");
  assert.ok(seen[1].includes("三项检查都通过"), "the material itself is sent");
});

await testAsync("ask: a read that returns nothing is answered with what the model had", async () => {
  let call = 0;
  const ctx = fakeLlm(async function* () {
    call += 1;
    yield { type: "text-delta", text: "@@READ missing" };
  });
  const result = await answerQuestion(ctx, {
    provider: "p", model: "m", maxOutputTokens: 64, deadlineMs: 2000, packet: "问", sessionId: "s",
    read: () => ""
  });
  assert.equal(call, 1, "an empty read does not start another call");
  assert.equal(result?.answer, "@@READ missing", "the text is returned instead of hanging");
});

test("ask: a reading surface cannot hold more model calls than the host allows", () => {
  const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.ok(source.includes("const ASK_CONCURRENCY = 2;"), "the cap is a fixed number");
  assert.ok(source.includes("this.askCalls.size >= ASK_CONCURRENCY"), "past it the box waits");
  assert.ok(source.includes("for (const call of runtime.askCalls) call.abort();"), "shutdown cancels what is still streaming");
  assert.ok(source.includes("本轮小结："), "the answer sees what the card prints");
});

testClient();

await testRoutes();

// --- report -----------------------------------------------------------------

for (const failure of failures) {
  console.error(`FAIL ${failure.name}`);
  console.error(failure.error instanceof Error ? failure.error.stack : String(failure.error));
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}

console.log(`${passed} passed`);
