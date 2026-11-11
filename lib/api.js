/**
 * The seven exact Fetch routes, and nothing else.
 *
 * Every handler here is a pure projection of state that already exists: rounds
 * folded by the reducer, rounds archived in the store, and the last published
 * short summary. No read handler ever starts a model call — a read that could
 * start one is a read that can fail under load — so the mutating routes exist
 * only to ask for one summary and to flip the per-session switch.
 */

import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
  LIMITS,
  ROUTES,
  SCHEMA_VERSION,
  OverviewError,
  clip,
  failure,
  guarded,
  intParam,
  json,
  readJsonBody,
  requiredField,
  requiredParam
} from "./schema.js";
import { chooseStatus, evaluateVerification, materialKeyOf, outcomeDetailOf, rankFacts, readableTitle, roundStateOf, stopOf, summarizeRound, workTitleOf } from "./rounds.js?v=33";
import {
  buildSegments, commandShaped, restatesRequest, stateOnlyTitle, usableStatement, workStatement,
} from "./segments.js?v=10";

/** Response headers shared by every answer; nothing here is cacheable. */
const HEADERS = Object.freeze({ "cache-control": "no-store" });

/**
 * Header the panel sends with the working tree it was rendered for.
 *
 * The panel shows one project. A round stored under a session of another
 * project must never be served into it: memory from one project appearing in
 * another project's overview is the worst failure this plugin can have, so
 * every read after the first paint declares its project and is checked.
 */
const PROJECT_HEADER = "x-dsh-vantage-project";

/**
 * The working tree a session belongs to.
 *
 * @param {object} session - runtime session.
 * @returns {string} recorded cwd, or "" when the session has none.
 */
function projectOf(session) {
  const cwd = session?.header?.cwd;
  return typeof cwd === "string" ? cwd : "";
}

/**
 * Refuse a read that would cross project boundaries.
 *
 * A caller that declares no project can only read a session that declares none
 * either. The first paint cannot know its project yet — the snapshot is what
 * tells it — so only the snapshot may ask without declaring one.
 *
 * @param {object} session - target session.
 * @param {Request} request - incoming request.
 */
function assertProject(session, request) {
  const declared = request.headers.get(PROJECT_HEADER);
  if (declared === null) throw new OverviewError("forbidden", "跨项目读取已关闭", 403);
  if (declared !== projectOf(session)) throw new OverviewError("forbidden", "跨项目读取已关闭", 403);
}

/** Findings that earn a line of their own before the work log does. */
const RESULT_ITEMS = 2;

/**
 * Build the route table for one runtime.
 *
 * @param {object} runtime - the runtime wiring described in `index.js`.
 * @returns {object[]} Fetch route registrations.
 */
export function createRoutes(runtime) {
  return [
    {
      path: ROUTES.snapshot, // ui-copy-ignore
      methods: ["GET"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => snapshotRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.history, // ui-copy-ignore
      methods: ["GET"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => historyRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.round, // ui-copy-ignore
      methods: ["GET"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => roundRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.evidence, // ui-copy-ignore
      methods: ["GET"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => evidenceRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.summaryRequest,
      methods: ["POST"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => summaryRequestRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.ask,
      methods: ["GET", "POST"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => askRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.enable, // ui-copy-ignore
      methods: ["POST"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => enableRoute(runtime, req), runtime.warn)(request)
    },
    {
      path: ROUTES.open, // ui-copy-ignore
      methods: ["POST"], // ui-copy-ignore
      requestBody: "buffered",
      fetch: (request) => guarded((req) => openRoute(runtime, req), runtime.warn)(request)
    }
  ];
}

/**
 * `GET /snapshot` — the whole first screen in one answer.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} snapshot or unchanged marker.
 */
async function snapshotRoute(runtime, request) {
  const url = new URL(request.url);
  const session = await runtime.session(requiredParam(url, "session"));

  // The first paint is what teaches the panel its project, so it is the only
  // read that may ask without declaring one; a declared project is still checked.
  {
    const declared = request.headers.get(PROJECT_HEADER);
    if (declared !== null && declared !== projectOf(session)) throw new OverviewError("forbidden", "跨项目读取已关闭", 403);
  }
  // A saved conversation is folded for reading whether or not recording is
  // switched on: opening it must show what already happened. Folding writes
  // nothing and starts no model call, so the switch still governs recording
  // only. A brand-new conversation has no events to fold and stays empty.
  const state = runtime.hasHistory(session) ? runtime.stateOf(session) : null;
  const revision = snapshotRevision(runtime, session, state);
  if (url.searchParams.get("revision") === revision) {
    return json({ kind: "unchanged", revision, project: projectOf(session) }, 200, HEADERS);
  }
  const body = buildSnapshot(runtime, session, state, revision);
  let serialized = JSON.stringify(body);
  if (serialized.length > LIMITS.serializedSnapshot) {
    // Shed the cheapest thing first: condition text and outcome detail. The
    // verdict, the status line, and the history count always survive.
    body.verification.conditions = body.verification.conditions.slice(0, 1);
    body.outcomes.items = body.outcomes.items.slice(0, 1);
    body.outcomes.truncated = true;
    serialized = JSON.stringify(body);
  }
  return new Response(serialized, { status: 200, headers: { ...HEADERS, "content-type": "application/json; charset=utf-8" } });
}

/**
 * Assemble the snapshot payload.
 *
 * @param {object} runtime - runtime wiring.
 * @param {object} session - runtime session.
 * @param {object|undefined} state - projection state.
 * @param {string} revision - revision the client will echo back.
 * @returns {object} snapshot body.
 */
/** A heading is read at a glance: one clause, not the whole request. */
const HEADLINE_MAX = 42; // ui-copy-ignore

/**
 * A heading is printed complete: a sentence that runs past the printed width is
 * cut at its last natural break, and a fragment that would still read as half a
 * clause is dropped rather than ended with an ellipsis. The summary below the
 * heading carries the whole sentence.
 *
 * @param {string} text - candidate heading.
 * @returns {string} one whole line, or "".
 */
/** A title saved by an older build can end in the ellipsis its row used to need. */
function closeStoredCut(line) {
  // A row label is a name, not a sentence: the full stop the speaker used in
  // the conversation does not belong on the header.
  const trimmed = String(line ?? "").replace(/[。]+$/u, "").trim();
  if (!trimmed.endsWith("…")) return trimmed;
  const head = trimmed.replace(/[…\s]+$/u, "");
  const at = Math.max(head.lastIndexOf("，"), head.lastIndexOf("、"), head.lastIndexOf("；"), head.lastIndexOf("："));
  if (at < 6) return head;
  return head.slice(0, at).replace(/[\s、，：；—]+$/u, "").trim();
}

/**
 * Whether a stored line is the reader's own request, not the round's work.
 *
 * Saved records before the title source was tracked kept the request itself; a
 * row that prints it reports what was asked instead of what got done.
 *
 * @param {string} line - stored text.
 * @returns {boolean} true when the line reads as an instruction.
 */
function looksLikeRequest(line) {
  const text = String(line ?? "").trim();
  if (text === "") return false;
  if (/^(?:你|您|按|把|请在|请帮|帮忙|帮我|给|在|从|Work in |You are )/u.test(text)) return true;
  // A question is the reader talking, whatever it opens with.
  if (/[吗呢么]$|？|\?$/u.test(text)) return true;
  // Colloquial asks do not open with a polite form: they start with a filler
  // or address the agent directly. A stored row title was written by the model
  // and reads as a statement, so this test keeps the reader's own words from
  // naming a row saved before the source of the title was tracked.
  if (/^(?:嗯|哦|好|行|那|再|继续|接着|现在|这个|就是|另外)/u.test(text)) return true;
  if (/[我你咱啥嘛呢啊]|怎么|为啥|为什么|能不能|可不可以|要不要|是不是/u.test(text)) return true;
  // A stored ask often states the wanted end state instead of a question
  // （把上限提到 8G、名字换成 X），so a change demanded of an object is the
  // reader talking, not the round's own account of what it did.
  if (/(?:把|将).{1,20}(?:提到|抬到|调到|降到|改成|换成|加上|去掉)/u.test(text)) return true;
  return /\/Users\/|\/Desktop\/|\/home\//u.test(text);
}

/**
 * Close a line whose own text was cut with an ellipsis.
 *
 * Stored facts carry the ellipsis of the clip that wrote them; a row prints the
 * line up to its last whole word instead of a half word.
 *
 * @param {string} text - candidate line.
 * @returns {string} the line with no cut tail, or "" when too little is left.
 */
function closeCutTail(text) {
  const line = String(text ?? "").trim();
  if (!line.endsWith("…")) return line;
  let head = line.replace(/[…\s]+$/u, "").trim();
  if (/[A-Za-z0-9]$/u.test(head)) {
    const at = head.search(/[A-Za-z0-9]+$/u);
    head = head.slice(0, at).trim();
  }
  head = head.replace(/[\s、，：；—]+$/u, "").trim();
  return head.length < 6 ? "" : head;
}

function fitHeading(text) {
  const raw = String(text ?? "").replace(/\s+/gu, " ").trim();
  // Internal ids are not headings: a line carrying one is instrumentation.
  if (/\b(?:session|round|run|job|bash)-[0-9a-f]{6,}/iu.test(raw)) return "";
  const flat = closeStoredCut(raw);
  if (flat === "") return "";
  if (flat.length <= HEADLINE_MAX) return flat;
  const window = flat.slice(0, HEADLINE_MAX);
  const at = Math.max(
    window.lastIndexOf("——"),
    window.lastIndexOf("、"),
    window.lastIndexOf("："),
    window.lastIndexOf("，"),
    window.lastIndexOf("；")
  );
  if (at < 6) return "";
  return window.slice(0, at).replace(/[\s、，：；—]+$/u, "").trim();
}

/**
 * Turn a full request or goal sentence into a heading.
 *
 * @param {unknown} value - candidate text.
 * @returns {string} one short line, empty when there is nothing to show.
 */
function headlineOf(value) {
  const flat = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  if (flat === "") return "";
  const clause = flat.split(/[：:；;]/u)[0] ?? flat;
  const pick = clause.length >= 6 ? clause : flat;
  return fitHeading(pick);
}

/**
 * A heading a person can read: the stored title, else the goal objective, else
 * nothing. Machine markup such as `<goal_round>` is a payload tag, not a title.
 *
 * @param {string} stored - the round title already accepted from an event.
 * @param {unknown} objective - the goal objective, possibly raw.
 * @returns {string} a headline, or "" when neither source is readable.
 */
function openAskOf(round) {
  const answered = typeof round?.turnEndKind === "string" || typeof round?.replyText === "string" && round.replyText.trim() !== "";
  if (answered) return "";
  // While a round is still unanswered only a title the model wrote can head it:
  // the stored alternative is the request that opened the round, and printing
  // "继续" as a headline says nothing about what the agent is doing.
  return round?.titleSource === "generated" ? titleFrom(round?.title, "") : "";
}

function looksMidSentence(text) {
  // "我先前在后台盯着的 CI 任务也确认了" points at something said earlier;
  // a heading has to stand on its own.
  return /^(?:我|我们|你|您|他|她|它|这|那|该|其|此|上面|上述|刚才|先前|之前|还|另外|所以|但|而|并|又|再|说的是|指的是|也就是说|其实|确实|对的|是的|不是|咱们)/u.test(String(text ?? "").trim());
}

function looksInjected(text) {
  const head = String(text ?? "").trim().replace(/^(?:本轮|这一轮|本会话)\s*·\s*/u, "");
  if (/(?:Current runtime context|This snapshot supersedes)/iu.test(head)) return true;
  return /^【DSH 崩溃防线】/u.test(head);
}

function titleFrom(stored, objective) {
  const own = headlineOf(readableTitle(stored));
  // Records saved by an older build can carry the injected runtime context
  // (sometimes prefixed "本轮 ·") as their title. It reads as machine prose.
  if (own !== "" && !looksInjected(own)) return own;
  const fromGoal = headlineOf(readableTitle(objective));
  return looksInjected(fromGoal) ? "" : fromGoal;
}

/** Spoken openers a reply uses when talking to the person, never as a heading. */
const SPOKEN_LEAD_RE = /^(?:好|好了|好的|行了|可以了|搞定了|完成了|弄好了|设好了|改好了|修好了|齐了|都好了|没问题|收工)[，,、！!\s]+/u; // ui-copy-ignore
/** Aside markers a reply uses for a remark that does not belong in a heading. */
const SIDE_NOTE_LEAD_RE = /^(?:小提醒|提醒|顺带|另外|还有就是)[：:，,]\s*/u; // ui-copy-ignore

/**
 * Drop the spoken lead-in a reply opens with.
 *
 * A reply says "设好了，……" to the person it is answering; a heading that keeps
 * the greeting names the mood instead of the work. The clause is removed only
 * when something readable follows it, so a heading is never emptied.
 *
 * @param {string} text - candidate heading.
 * @returns {string} the heading without the greeting.
 */
function stripChatter(text) {
  const flat = String(text ?? "").trim();
  const stripped = flat
    .replace(SPOKEN_LEAD_RE, "")
    .replace(SIDE_NOTE_LEAD_RE, "")
    .trim();
  return stripped.length >= 6 ? stripped : flat;
}

/**
 * The heading is printed directly above the summary, and a summary that opens by
 * restating the heading reads as the same sentence twice. The repeated lead is
 * cut at the break that followed it; the rest of the paragraph stays.
 *
 * @param {string} text - summary paragraph.
 * @param {string} heading - the line printed above it.
 * @returns {string} the paragraph without its repeated opening.
 */
/**
 * The name a round is shown under, from the same three sources everywhere: a
 * recorded change or outcome, then the summary's opening clause for a round
 * still running, then the files it was reading. The row, the page and the
 * overview must agree, so they all call this.
 *
 * @param {object} runtime - runtime wiring.
 * @param {string} sessionId - the session the round belongs to.
 * @param {object} round - the round to name.
 * @param {object[]} [steps] - its visible steps, when already computed.
 * @returns {string} the heading, or "" when nothing can name it.
 */
function roundHeadingOf(runtime, sessionId, round, steps) {
  const recorded = workHeadlineOf(steps ?? timelineSteps(round, 6));
  if (recorded !== "") return recorded;
  const brief = runtime.briefOf?.(sessionId);
  if (brief === null || brief === undefined || brief.roundId !== round.roundId) return "";
  return summaryHeadingOf(brief.summary ?? "");
}

/**
 * The heading of a round that has not finished yet. While a round runs there is
 * no reply and often no outcome, but the summary still says what the work now
 * amounts to; its opening clause is that statement and the rest of the
 * paragraph says how it stands. A clause that names a file, a command or a
 * count is the trail rather than the work, so it is refused and the heading
 * stays empty.
 *
 * @param {string} text - the verified summary paragraph.
 * @returns {string} a heading, or "" when the summary does not yield one.
 */
// A heading names work, not the state of running it. "timeout 通过，正在收尾"
// tells the reader that something finished and nothing about what it was, so
// such a clause never becomes a card's title.
const PROCESS_TONE = /(?:收尾|通过|完成(?:检查|验证)?|检查|重试|超时|耗时|轮次|本轮|阶段性|继续|告一段落|暂无|未记录)/u;
const MACHINE_TONE = /(?:timeout|lint|build|test|pass|fail|ok|retry|exit|code|stdout|stderr)/iu;
function statesProcess(text) {
  const body = String(text ?? "").replace(/\s+/gu, "");
  if (body === "") return false;
  // Only a short line can be nothing but run state. A full sentence that names
  // what changed keeps its wording even when it mentions a check or a round.
  if (body.length > 24) return false;
  return PROCESS_TONE.test(body) || MACHINE_TONE.test(body);
}

/**
 * The first sentence of a reply that says what the work was, so a round the
 * model did not summarise still has a name the reader can recognise.
 *
 * @param {string} text - reply or paragraph text.
 * @returns {string} one sentence, or "" when nothing qualifies.
 */
function workSentenceFrom(text) {
  const body = String(text ?? "");
  if (body === "") return "";
  const parts = body.split(/(?<=[。！？])|\n+/u);
  for (const part of parts) {
    // Markdown emphasis and list bullets are formatting, not the sentence.
    const line = part.replace(/^[\s\-*>#·]+/u, "").replace(/[*_]{1,2}/gu, "").trim();
    if (line.length < 8 || line.length > 80) continue;
    if (line.includes("`")) continue;
    if (workStatement(line)) return line;
  }
  return "";
}

function summaryHeadingOf(text) {
  // A heading keeps the space between latin words and drops the ones the CJK
  // text does not need: removing every space glued "PR #1535" into one word.
  const body = String(text ?? "").replace(/\s+/gu, " ").replace(/(?<=[\u4e00-\u9fff])\s+|\s+(?=[\u4e00-\u9fff])/gu, "").trim();
  if (body === "") return "";
  const clause = body.split(/[。！？；]/u)[0] ?? "";
  const candidate = clause.split(/[，,]/u)[0] ?? "";
  const heading = candidate.length > 24 ? "" : candidate;
  if (heading.length < 4) return "";
  if (/[A-Za-z0-9_-]+\.[A-Za-z]{1,4}\b/u.test(heading)) return "";
  if (/(grep|node|python3?|curl|bash|sh|--[A-Za-z]|\?v=|\.mjs|\.json|\.js\b|\.md\b)/u.test(heading)) return "";
  if (statesProcess(heading)) return "";
  return heading;
}

/**
 * One sentence, short enough to be read at a glance. The card says what the
 * work amounts to in a line; a paragraph is the wrong shape for that, and a
 * sentence cut mid-clause reads as a machine transcript.
 *
 * @param {string} text - the paragraph to reduce.
 * @param {number} [max] - character ceiling.
 * @returns {string} the first sentence, cut at a clause when it is long.
 */
function oneSentenceOf(text, max = 60) {
  const body = String(text ?? "").trim();
  if (body === "") return "";
  const first = body.split(/(?<=[。！？])/u)[0] ?? body;
  const flat = first.replace(/\s+/gu, "");
  if (flat.length <= max) return first.trim();
  const head = flat.slice(0, max);
  const cut = Math.max(head.lastIndexOf("，"), head.lastIndexOf("；"), head.lastIndexOf("、"));
  if (cut >= 12) return `${flat.slice(0, cut)}。`;
  return `${head}…`;
}

function dropHeadingLead(text, heading) {
  const body = String(text ?? "").trim();
  const flat = (value) => String(value ?? "")
    .replace(/\s+/gu, "")
    .replace(/[*_`>#，,。.：:；;！!？?、「」（）()"'“”—…-]+/gu, "");
  const want = flat(heading);
  if (want.length < 6 || !flat(body).startsWith(want)) return body;
  // The heading ends where its own characters end; a separator printed there
  // introduced the rest of the sentence, so the paragraph starts after it.
  let seen = 0;
  let at = 0;
  for (; at < body.length; at += 1) {
    if (flat(body[at]) === "") continue;
    seen += 1;
    if (seen >= want.length) break;
  }
  const rest = body.slice(at + 1).replace(/^[\s、，,。.：:；;！!？?—–-]+/u, "").trim();
  if (rest !== "") return rest;
  // The heading was the whole sentence: drop the sentences it fills.
  const sentences = String(body).match(/[^。！？；;\n]+[。！？；;]?/gu) ?? [];
  let drop = 0;
  while (drop < sentences.length) {
    const sentenceFlat = flat(sentences[drop]);
    if (sentenceFlat === "") { drop += 1; continue; }
    if (!(sentenceFlat.startsWith(want) || want.startsWith(sentenceFlat))) break;
    drop += 1;
  }
  return sentences.slice(drop).join("").trim();
}

/**
 * The progress sentence that heads a round on screen: the summary's own first
 * claim, else the reply's. A rule-derived status (a check with no change) is
 * what a row says, not what a page's headline says.
 *
 * @param {object|null} round - the round being shown.
 * @param {string} summary - published summary paragraph, when the round has one.
 * @returns {string} one short heading, or "".
 */
function progressHeadlineOf(round, summary) {
  // "四件事都收尾了" counts its own sentences without naming one of them: the
  // clause after it is what the round actually delivered. Keep both when the
  // first clause names nothing a reader can check.
  const widen = (picked, line) => {
    if (picked.length >= 12 || /[A-Za-z0-9]/u.test(picked)) return picked;
    const wider = (line.split(/[：:；;]/u)[0] ?? "").replace(/\s*(?:结论|摘要|总结|小结)$/u, "").trim();
    return wider.length > picked.length && wider.length <= 32 ? wider : picked;
  };
  const line = stripChatter(closingLineOf(summary).replace(/^(?:结论|摘要|总结|小结|背景|结果)[：:]\s*/u, ""));
  if (line !== "") {
    // A heading is a whole sentence or a whole topic clause: never the first
    // half of one. A colon introduces details, so the part before it can head
    // the row; a comma does not, so the sentence keeps its own ending.
    const first = (line.split(/(?<=[。！？])/u)[0] ?? line).replace(/[。！？]$/u, "").trim();
    const topic = (first.split(/[：:]|——/u)[0] ?? first).trim();
    const cut = (topic.length >= 6 ? topic : first)
      .replace(/\s*(?:结论|摘要|总结|小结)$/u, "")
      .trim();
    const heading = cut.length >= 6 && !looksMidSentence(cut) ? fitHeading(widen(cut, line)) : "";
    if (heading !== "") return heading;
  }
  const reply = typeof round?.reply?.text === "string" ? round.reply.text : typeof round?.replyText === "string" ? round.replyText : "";
  const fromReply = headlineOf(closingLineOf(reply)).replace(/^(?:结论|摘要|总结|小结|背景|结果)[：:]\s*/u, "");
  const clean = stripChatter(fromReply.replace(/\s*(?:结论|小结)$/u, "").trim());
  if (looksMidSentence(clean)) return "";
  // A reply's first line is often a whole verdict with its reasons after a
  // colon. A heading names the verdict, not the argument for it.
  const whole = (clean.split(/(?<=[。！？])/u)[0] ?? clean).replace(/[。！？]$/u, "").trim();
  const topic = (whole.split(/[：:]|——/u)[0] ?? whole).trim();
  const head = topic.length >= 6 ? topic : whole;
  const picked = head.length >= 6 && !looksMidSentence(head) ? head : whole;
  return fitHeading(widen(picked, clean));
}

export function buildSnapshot(runtime, session, state, revision) {
  const now = runtime.now();
  // A reply seals the turn: `state.round` turns null and `state.settled` keeps
  // the finished round. Show it until the next turn starts, instead of an empty
  // wait screen between turns.
  const open = state?.round ?? null;
  const round = open ?? state?.settled?.round ?? null;
  const brief = runtime.briefOf(session.id);
  // A summary belongs to one round. Within that round it stays readable until
  // the material it describes actually changes: a no-op step end must not erase
  // it, and a genuinely new fact must not silently leave an old card in place —
  // it stays visible, marked stale, until the new one arrives.
  const summaryUsable = brief !== undefined && round !== null && brief.roundId === round.roundId;
  const summaryFresh = summaryUsable && (typeof brief.materialKey === "string"
    ? brief.materialKey === materialKeyOf(round)
    : brief.throughSeq === state?.lastSeq);
  const mode = summaryUsable ? "summary" : "facts";
  const enabled = runtime.isEnabled(session);
  const readOnly = session?.archived === true || (!enabled && (state?.lastSeq ?? -1) >= 0);
  const coverageGap = (state?.lastSeq ?? -1) < 0;
  const verification = evaluateVerification(round, { coverageGap: false });
  const shownVerification = {
    state: verification.state,
    truncated: verification.conditions.length > LIMITS.shownConditions,
    conditions: verification.conditions.slice(0, LIMITS.shownConditions)
  };
  const status = readOnly
    ? { key: "archived", line: "已保存", tone: "neutral" }
    : chooseStatus(state ?? { approvals: {}, jobs: {} }, round, {
        verificationState: verification.state,
        summaryFresh,
        disconnected: false,
        now
      });
  // Recorded work names the round first, and when nothing was recorded the page
  // leaves the heading empty instead of borrowing a sentence the conversation
  // already printed.
  // A recorded change or outcome names the round; while a round is still
  // running, the summary's opening clause is the only statement of what the
  // work amounts to, so it stands in instead of a file name.
  const recordedTitle = round === null ? "" : workHeadlineOf(timelineSteps(round, 6));
  const summaryHeadline = summaryUsable ? summaryHeadingOf(brief.summary ?? "") : "";

  const roundTitle = recordedTitle !== "" ? recordedTitle : summaryHeadline;
  // The paragraph is shown whole. A summary that is one sentence long is often
  // the only place the conclusion exists, so trimming its opening clause to
  // feed a heading leaves the reader with nothing to read.
  const rawSummary = summaryUsable ? clip(brief.summary ?? "", LIMITS.summaryChars) : "";
  const summaryLine = rawSummary === "" ? "" : dropHeadingLead(rawSummary, recordedTitle).trim();
  // While a round runs the conversation prints nothing, so the line under the
  // heading is the page's only chance to say what the work amounts to. The
  // summary says it as work; recorded facts can only say which command ran, so
  // they are the fallback for a round whose summary is not usable yet.
  const progressCandidate = round === null
    ? ""
    : summaryLine !== ""
      ? summaryLine
      : progressSentenceOf(timelineSteps(round, 12));
  // The line under the heading is the round's conclusion, at the length the
  // model wrote it. It is only dropped when it is literally the heading again.
  const progressText = progressCandidate.trim() === roundTitle.trim() || statesProcess(progressCandidate) ? "" : progressCandidate;
  // One payload for both readers: the brief rows and the work segments must
  // come from the same decided summary, or the panel says two things at once.
  const briefPayload =
    state !== null && state !== undefined
      ? buildBrief(runtime, session.id, round, brief, summaryUsable, status, readOnly, state?.reply?.text ?? state?.lastAssistant?.text)
      : { revision: `${session.id}:off`, generatedAt: now, mode: "facts", items: [], topics: [] };
  // The work the round covered, never the commands it ran: verified summary
  // topics when they exist, the round's own clean facts otherwise.
  const workSegments = decorateSegments(runtime, round, buildSegments(round, briefPayload.topics));
  return {
    kind: "snapshot", // ui-copy-ignore
    schemaVersion: SCHEMA_VERSION,
    revision,
    sessionId: session.id,
    generatedAt: now,
    project: projectOf(session), // ui-copy-ignore
    throughSeq: state?.lastSeq ?? -1,
    mode,
    agent: agentOf(session), // ui-copy-ignore
    sessionTitle: conversationTitleOf(state, round),
    goal: { // ui-copy-ignore
      state: state?.goal?.state ?? "none",
      objective: clip(readableTitle(state?.goal?.objective), LIMITS.goalStatement)
    },
    coverage: { // ui-copy-ignore
      coreObservedSeq: state?.lastSeq ?? -1,
      evidenceIndexedSeq: state?.lastSeq ?? -1,
      summaryCoveredSeq: summaryFresh ? brief.throughSeq : summaryUsable ? brief.throughSeq : -1,
      summaryFresh,
      summaryStale: summaryUsable && !summaryFresh,
      enabled,
      readOnly,
      archived: session?.archived === true,
      historyAvailable: runtime.store.count(session.id) > 0
    },
    round: // ui-copy-ignore
      round === null
        ? null
        : {
            roundId: round.roundId, // ui-copy-ignore
            startedAt: round.startedAt,
            updatedAt: round.updatedAt,
            // A round's title is its own report. A stored title can still be the
    // request that opened it (old records have no titleSource), so it only
    // stands in while the round is still unanswered.
    title: roundTitle,
            ownTitle: "", // ui-copy-ignore
            statusLine: clip(status.line, LIMITS.statusText),
            statusKey: status.key,
            statusTone: status.tone ?? "neutral",
            elapsedMs: Math.max(0, (open === null ? round.archivedAt ?? round.updatedAt : now) - round.startedAt),
            contentAt: summaryFresh ? brief.generatedAt : round.updatedAt,
            roundState: session.archived === true ? "archived" : roundStateOf(round),
            runtimeState:
              session.archived === true
                ? "idle"
                : runtime.connection === "offline"
                  ? "disconnected"
                  : round.reply === null
                    ? "running"
                    : "idle",
            goalState: state?.goal?.state ?? "unknown",
            verificationState: verification.state,
            // The reply itself is evidence, not a headline: it stays behind a
            // fold, in the shape it was written in. Markdown is kept in the text
            // so the reader can render it instead of printing the markers.
            replyExcerpt: quoteOf(round.reply?.text ?? state?.reply?.text ?? state?.lastAssistant?.text ?? "", roundTitle), // ui-copy-ignore
            replyText: clip(round.reply?.text ?? state?.reply?.text ?? state?.lastAssistant?.text ?? "", 12000), // ui-copy-ignore
            // The stretch of work behind the round, in the order it happened.
            steps: timelineSteps(round, 12), // ui-copy-ignore
            segments: workSegments, // ui-copy-ignore
            progressText: progressText // ui-copy-ignore
          },
    summaryText: summaryLine,
    brief: withoutSegmentedItems(briefPayload, workSegments),
    verification: shownVerification,
    outcomes: buildOutcomes(round, runtime),
    history: historyOf(runtime, session, round, state),
    notices: state !== null && state !== undefined ? buildNotices(runtime, session.id, state, coverageGap) : []
  };
}

/** Agent preset ids are the stored truth; the page only needs a readable name. */
const AGENT_NAMES = Object.freeze({
  cordis: "Cordis", // ui-copy-ignore
  standard: "DSH", // ui-copy-ignore
  minimal: "Minimal", // ui-copy-ignore
  ptc: "PTC" // ui-copy-ignore
});

/**
 * Who is speaking, from the session header. No header field is invented: an
 * unknown preset keeps its id, and a session without one signs as the harness.
 *
 * @param {object} session - runtime session.
 * @returns {{id: string, name: string, initial: string}} agent identity.
 */
function agentOf(session) {
  const raw = session?.header?.agentPreset;
  const id = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : "";
  const name = AGENT_NAMES[id] ?? (id === "" ? "DSH" : id);
  const initial = [...name][0] ?? "D";
  return { id, name, initial: initial.toUpperCase() };
}

/**
 * The conversation's own title. A stored session title wins; otherwise the
 * current round heading already came from the reader's request.
 *
 * @param {object|undefined} state - projection state.
 * @param {object|null} round - shown round.
 * @returns {string} one line, empty when neither source exists.
 */
function conversationTitleOf(state, round) {
  // The session name describes the conversation; the round heading describes
  // what is on screen now. A Goal objective is neither of those.
  return titleFrom(state?.sessionTitle ?? "", "")
    || titleFrom(round?.title ?? "", "")
    || "本次任务";
}

/**
 * Re-derive display fields for rows that were stored before the current reader
 * rules existed. A stored row keeps only `statusLine`; the record still has the
 * reply and facts, so the outcome can be recomputed instead of frozen.
 *
 * @param {object} runtime - runtime wiring.
 * @param {object} session - runtime session.
 * @param {object} [liveState] - already-read runtime state, to avoid a second read.
 * @returns {(items: object[]) => object[]} row enricher.
 */
/**
 * One line saying how much work a round actually covered, for the row that
 * cannot open yet: files touched, checks run, and the clock span.
 *
 * @param {object} record - stored round.
 * @param {string} [timeZone] - IANA zone; the reader's own when omitted.
 * @returns {string} compact line, or "" when nothing was recorded.
 */
export function progressLineOf(record, timeZone) {
  const facts = Array.isArray(record?.facts) ? record.facts : [];
  const files = new Set();
  let checks = 0;
  let first = 0;
  let last = 0;
  for (const fact of facts) {
    if (fact === null || fact === undefined) continue;
    const at = Number.isFinite(fact.updatedAt) ? fact.updatedAt : 0;
    if (at > 0) {
      if (first === 0 || at < first) first = at;
      if (at > last) last = at;
    }
    if (fact.kind === "change") {
      for (const file of Array.isArray(fact.files) ? fact.files : []) {
        const name = String(file).split(/[\\/]+/u).filter((part) => part !== "").pop() ?? "";
        if (name !== "") files.add(name);
      }
    }
    if (fact.kind === "check") checks += 1;
  }
  const parts = [];
  if (files.size > 0) parts.push(`改 ${files.size} 个文件`);
  if (checks > 0) parts.push(`检查 ${checks} 项`);
  // Two facts written in the same minute are not a span; a range that reads
  // "01:48–01:48" is noise on the row.
  if (first > 0 && last - first >= 60 * 1000) parts.push(`${clockOf(first, timeZone)}–${clockOf(last, timeZone)}`);
  return parts.join(" · ");
}

/**
 * A row title built from the work itself: the first thing the round did and the
 * last thing it finished, so the label summarises the lines underneath instead
 * of repeating the closing sentence the conversation already printed.
 *
 * @param {Array<{text: string}>} steps - timeline lines, oldest first.
 * @returns {string} one line, or "" when there is no work to name.
 */
export function stepTitleOf(steps) {
  const rows = (Array.isArray(steps) ? steps : [])
    .map((step) => ({ kind: String(step?.kind ?? ""), text: String(step?.text ?? "").trim() }))
    .filter((row) => row.text !== "");
  if (rows.length === 0) return "";
  // What the round produced names it better than what it typed. A command is
  // the means; a change or a check is the result.
  const settled = rows.filter((row) => row.kind === "change" || row.kind === "check" || row.kind === "deliverable");
  const named = settled.length > 0 ? settled : rows.filter((row) => !TRIVIAL_COMMAND.test(row.text));
  const picked = named.length > 0 ? named : rows;
  const usable = picked.filter((row) => !statesProcess(row.text));
  if (usable.length === 0) return "";
  const first = usable[0].text;
  const last = usable[usable.length - 1].text;
  if (first === last) return clip(first, 48);
  return clip(`${first}，${last}`, 48);
}

/** A command that only primes the shell names no work. */
const TRIVIAL_COMMAND = /^(?:set\s+-|bash\s+--version|sh\s+--version|python3?\s+-[cv]|node\s+-e|cd\s|echo\s|true$|pwd$)/u;

/** Clock label for a timeline row: the time it happened, in the reader's own day. */
function clockOf(at, timeZone) {
  const date = new Date(at);
  if (typeof timeZone === "string" && timeZone !== "") {
    // A test must not depend on the machine it runs on: the reader's zone is
    // the default, but a stored round can be rendered for any zone by name.
    const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone }).format(date);
    return clock === "24:00" ? "00:00" : clock;
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function historyEnricher(runtime, session, liveState) {
  const lookup = typeof runtime.store.get === "function" ? (roundId) => runtime.store.get(session.id, roundId) : () => undefined;
  const recent = new Map();
  const state = liveState ?? runtime.stateOf(session);
  for (const round of Array.isArray(state?.recentRounds) ? state.recentRounds : []) {
    if (round !== null && round !== undefined && round.roundId !== undefined) recent.set(round.roundId, round);
  }
  return (items) => items.map((item) => {
    // A label saved by an older build can still end in the ellipsis its row
    // no longer needs. Without the record there is no work line to close it
    // with, and a shortened stored line is a long request the archive cut, not
    // a progress report, so it stops naming the row.
    const stored = String(item.title ?? "");
    const closedLabel = closeStoredCut(stored);
    // Labels saved by older builds are re-filtered here too: the archive kept
    // lines this reader no longer prints, and a row that has no record to
    // re-derive from must not show them.
    const readableLine = (text) => (workStatement(text) && !stateOnlyTitle(text) ? String(text).trim() : "");
    const label = {
      ...item,
      title: stored.endsWith("…") && looksLikeRequest(closedLabel) ? "" : readableLine(closedLabel),
      line: readableLine(item.line),
      progress: readableLine(item.progress)
    };
    const record = lookup(item.roundId) ?? recent.get(item.roundId);
    // A row the store cannot read is openable only when the list itself kept
    // something to show. Leaving the field out made the client guess "yes" and
    // put a door on a row with no room behind it.
    if (record === undefined) {
      const stored = label.hasDetail === true;
      return { ...label, readable: stored, openable: stored };
    }
    let summary = null;
    try {
      summary = summarizeRound(record);
    } catch {
      summary = null;
    }
    if (summary === null) {
      // The paragraph is gone but the round itself may still hold a timeline:
      // that is a body the panel knows how to print.
      let leftover = 0;
      try {
        leftover = timelineSteps(record, 6).length;
      } catch {
        leftover = 0;
      }
      const stored = leftover > 0 || label.hasDetail === true;
      return { ...label, readable: true, openable: stored };
    }
    const storedSummaryRaw = typeof record.summaryText === "string" ? record.summaryText : "";
    // A summary that only says the request back is not a result: it may not
    // name the row, and the facts behind it get that chance instead.
    const storedSummary = restatesRequest(storedSummaryRaw, record.title) ? "" : storedSummaryRaw;
    // The ask names the row only when nothing was summarised yet; text stored as
    // the round's own title is cleaned first so an injected line stays out. A
    // title the fold took from the reader's own message never names a row: the
    // row reports what the round got done, not what was asked.
    const titleSource = typeof record.titleSource === "string" ? record.titleSource : "";
    const storedTitle = titleFrom(record.title, "");
    // Records saved before the source was tracked kept the request text alone,
    // so a line that still reads as an instruction is refused the same way.
    const ask = titleSource === "user" || titleSource === "session" || looksLikeRequest(storedTitle) ? "" : storedTitle;
    const stop = stopOf(record);
    const work = closeCutTail(workTitleOf(record, storedSummary, summary.outcome));
    const flat = (text) => String(text ?? "").replace(/\s+/gu, "").trim();
    const rawOutcome = closeCutTail(summary.outcome);
    // The row already prints the work line; repeating it as the outcome is the
    // same sentence twice, and an outcome that only restates the ask says
    // nothing either.
    const repeated = (text) => text === "" || (work !== "" && flat(text) === flat(work)) || (ask !== "" && flat(text) === flat(ask));
    const outcome = repeated(rawOutcome) || !usableStatement(rawOutcome) ? "" : rawOutcome;
    // The stop note is often the tool's own failure text, so it joins the detail
    // only when it reads as a sentence about the round.
    const stopNote = usableStatement(stop?.note) ? String(stop.note).trim() : "";
    // An archived paragraph is re-filtered here, at read time: records saved
    // before the gate existed still hold tool lines inside their detail.
    const detail = [summary.detail, stopNote]
      .filter((part) => part !== "")
      .join("\n\n")
      .split(/\n{2,}/u)
      .map((part) => part.trim())
      .filter((part) => part !== "" && workStatement(part))
      .join("\n\n");
    // The row's own account of how it got there: what changed and what ran,
    // never the closing paragraph the conversation already prints.
    const steps = timelineSteps(record, 6);
    const progressRaw = progressLineOf(record);
    const progressLine = workStatement(progressRaw) ? progressRaw : "";
    // The row shows the round's own work line; the stored title may still be the
    // reader's words, cut mid-phrase, so it never becomes the row label. When
    // the work itself is known, it names the row and the closing sentence does
    // not: a reader opening the panel wants the stretch before the answer.
    // The reader's own words never name a row: a question title is the thing
    // this page exists to replace. When the record kept no work, the row is
    // named by what it touched, and a row with nothing at all stays untitled.
    // A stored title is a name only when it does not read as an instruction:
    // `ask` is empty for the reader's own words, so a question never names a
    // row and what the round touched names it instead.
    // Reading is not a milestone, but it is still what the round did: it names
    // the row before any sentence the conversation already printed does.
    // The stored summary is what the round amounted to, so its opening clause
    // names the row before any mechanical detail does. A file name or a reply
    // sentence never becomes the label: when no summary clause is usable the
    // row is named by what it touched, and only then by the closing line.
    const summaryLabelRaw = summaryHeadingOf(storedSummary);
    const summaryLabel = summaryLabelRaw !== "" && workStatement(summaryLabelRaw) && !stateOnlyTitle(summaryLabelRaw) ? summaryLabelRaw : "";
    // The verified summary names the work, not the run: its topics are what the
    // round actually worked on, while the paragraph around them reports status.
    const topics = Array.isArray(record.brief?.topics) ? record.brief.topics.filter((topic) => topic !== null && topic !== undefined) : [];
    // A heading names the work only when the work behind it can be shown: a
    // topic with no conclusion, result or file is a claim with no body, and the
    // row would open onto nothing.
    const backed = (topic) => {
      if (topic === null || typeof topic !== "object") return false;
      const conclusion = String(topic.conclusion ?? "").trim();
      if (conclusion !== "") return true;
      if (Array.isArray(topic.results) && topic.results.length > 0) return true;
      return Array.isArray(topic.artifacts) && topic.artifacts.length > 0;
    };
    const topicHeadline = topics
      .filter(backed)
      .map((topic) => String(topic.headline ?? "").trim())
      .find((headline) => headline !== "" && workStatement(headline)) ?? "";
    const chosen = topics.find((topic) => String(topic.headline ?? "").trim() === topicHeadline) ?? null;
    const detailsOf = Array.isArray(chosen?.details) ? chosen.details.map((item) => String(item).trim()).filter((item) => item !== "" && workStatement(item) && !stateOnlyTitle(item)) : [];
    // The line under a heading says what changed in this stretch, never how many
    // edits or checks it took: counts describe the process, not the work.
    const factsHere = Array.isArray(record.facts) ? record.facts : [];
    const changedLine = factsHere.map((fact) => String(fact?.statement ?? "").trim()).find((text) => text !== "" && workStatement(text) && !stateOnlyTitle(text)) ?? "";
    const line = detailsOf.length > 0 ? detailsOf[0] : changedLine;
    // What the round got done names it: the verified heading first, then the
    // verified opening clause, then the work itself. The reader's words are the
    // task, never the result, so they never name a row.
    const replyBody = String(record.replyText ?? record.reply?.text ?? "").trim();
    const rowTitle = topicHeadline !== "" && !stateOnlyTitle(topicHeadline)
      ? topicHeadline
      : summaryLabel !== ""
        ? summaryLabel
        : work !== "" && workStatement(work)
          ? work
          : workStatement(progressLineOf(record))
            ? progressLineOf(record)
            : workSentenceFrom(replyBody) !== ""
              ? workSentenceFrom(replyBody)
              : workSentenceFrom(storedSummary) !== ""
                ? workSentenceFrom(storedSummary)
                : workStatement(changedLine) ? changedLine : "";
    // A stored summary is a value only if it says more than the row already
    // does. A summary that just repeats the label leaves nothing to open, and a
    // chevron over an empty box is worse than no chevron.
    const rest = storedSummary.trim();
    // Openable is a promise about the body the panel prints, so it asks the
    // same builders the round route uses: segments, kept brief rows and a real
    // stop note. A stored paragraph or a timeline alone is not a body, and the
    // reply lives in the conversation.
    let segCount = 0;
    try {
      segCount = buildSegments(record).length;
    } catch {
      segCount = 0;
    }
    const briefCount = Array.isArray(record.brief?.items)
      ? record.brief.items.filter((item) => item !== null && item !== undefined && item.id !== "no-facts" && item.source !== "transcript" && typeof item.text === "string" && item.text.trim() !== "" && !stateOnlyTitle(item.text)).length
      : 0;
    // A finished round that answered, changed or ran anything can be opened:
    // the panel prints its reply and its milestones. Only a round that recorded
    // nothing at all stays a static row.
    const openable = segCount > 0 || briefCount > 0 || stopNote !== "" || detail.length > 0 || replyBody !== "" || steps.length > 0;
    return { ...label, title: closeStoredCut(rowTitle), outcome: workStatement(outcome) ? outcome : "", work: workStatement(work) ? work : "", line, detail, hasReply: summary.hasReply, readable: true, hasDetail: openable, openable, steps, progress: progressLine, stopState: stop?.state ?? "", stopReason: stopNote, replyText: replyExcerptOf(replyBody), replyExcerpt: replyExcerptOf(replyBody) }; // ui-copy-ignore
  });
}

/**
 * The archived rounds behind the current one.
 *
 * The newest completed round is what the panel already shows, so it is not a
 * "previous round": listing it in 历史 as well made one result look like two.
 *
 * @param {object} runtime - runtime wiring.
 * @param {object} session - runtime session.
 * @param {object|null} round - the round the panel shows.
 * @returns {{count: number, hasMore: boolean, items: object[]}} history block.
 */
function historyOf(runtime, session, round, state) {
  const total = runtime.store.count(session.id);
  const recent = runtime.store.recent(session.id, LIMITS.historyPreview + 1);
  let items = round === null ? recent : recent.filter((item) => item.roundId !== round.roundId);
  let count = Math.max(0, total - (recent.length - items.length));
  // A session that was never recorded still folded its rounds in memory; they
  // are the only history it has, so show them without writing anything. The
  // same holds for a live session while the overview is off: nothing was ever
  // stored, but the reader still asked what came before this round.
  if (total === 0 && Array.isArray(state?.recentRounds)) {
    items = state.recentRounds
      .filter((item) => item !== null && item !== undefined && item.roundId !== round?.roundId)
      .map(summarizeRound);
    count = items.length;
  }
  const shown = items.slice(0, LIMITS.historyPreview);
  if (shown.length === 0) return { count, hasMore: count > LIMITS.historyPreview, items: shown };
  return { count, hasMore: count > LIMITS.historyPreview, items: historyEnricher(runtime, session, state)(shown) };
}

/**
 * The brief block: short-model lines when fresh, deterministic fact lines
 * otherwise. Both are the same shape so the client renders one list.
 *
 * @param {object} runtime - runtime wiring.
 * @param {string} sessionId - runtime session id.
 * @param {object|null} round - open round.
 * @param {object|undefined} brief - last published summary.
 * @param {boolean} fresh - whether the summary still covers `lastSeq`.
 * @param {{key: string, line: string}} status - chosen status.
 * @returns {object} brief payload.
 */
function buildBrief(runtime, sessionId, round, brief, fresh, status, readOnly = false, fallbackText = "") {
  // An archived round may carry no summary at all; the caller's `fresh` flag
  // then still says the record is complete, so the window itself decides.
  const sealed = fresh === true && brief !== null && brief !== undefined;
  const revision = sealed ? brief.revision : `${sessionId}:${round?.roundId ?? "none"}:facts`;
  // The verified topics are computed here, once, and travel on both branches so
  // the summary rows, the work segments and the history page name the same
  // work. Dropping them on the summary branch was why every segment fell back
  // to a command label.
  const topics = Array.isArray(brief?.topics) ? brief.topics.slice(0, LIMITS.briefItems) : [];
  if (sealed) {
    const items = (Array.isArray(brief.topics) ? brief.topics : [])
      .slice(0, LIMITS.briefItems)
      .map((topic) => {
        const factIds = Array.isArray(topic.factIds) ? topic.factIds : [];
        const details = Array.isArray(topic.details) ? topic.details : [];
        const matched = toneOfStatement(`${topic.headline ?? ""} ${details.join(" ")}`, round);
        const item = { id: topic.id, factIds, source: "model", urgent: false };
        item.text = topic.headline;
        item.limit = topic.qualifier ?? "";
        item.detail = details.map((line) => ({ label: "", value: line }));
        item.evidence = evidenceOfFacts(round, factIds);
        item.tone = matched.tone ?? "neutral";
        // A summary replaces the fact lines, so it must not lose the one thing a
        // reader can click: the file the topic is about.
        const delivered = deliveredPathOf(round, factIds);
        if (delivered !== "" && openablePath(delivered, runtime) !== "") item.link = { path: delivered, label: topic.headline };
        return item;
      })
      // Old archives kept model rows the gate would now refuse: a file name with
      // a verdict, a bare pass line. They are re-filtered at read time.
      .filter((item) => typeof item.text === "string" && item.text.trim() !== "" && !stateOnlyTitle(item.text));
    // Nothing usable means no body at all: an empty claim on screen is worse
    // than an empty block, and the round heading still names the round.
    const shown = uniqueItems(items);
    const shownIds = new Set(shown.flatMap((item) => item.factIds ?? []));
    const kept = topics.filter((topic) => (Array.isArray(topic.factIds) ? topic.factIds : []).some((id) => shownIds.has(id)));
    return { revision, generatedAt: brief.generatedAt, mode: "summary", items: shown, topics: kept.length > 0 ? kept : topics };
  }
  // Facts mode: only what a reader can act on. Edits and passing checks are how
  // the work happened, not what came of it, so they stay off the screen until
  // the summary names the outcome.
  const items = [];
  const resultKinds = new Set(["deliverable", "blocker", "failure"]);
  for (const fact of rankFacts(round)) {
    if (items.length >= RESULT_ITEMS) break;
    if (!resultKinds.has(fact.kind)) continue;
    const item = briefItemOf(fact, round, runtime);
    if (item !== null) items.push(item);
  }
  // A read-only transcript may hold no tool facts at all. Do not manufacture a
  // fact from its closing reply: the reply travels as `replyExcerpt` and the
  // page folds it under its own label, so a second inline copy would print the
  // same paragraph twice — and print its Markdown as text.
  const shown = uniqueItems(items);
  return { revision, generatedAt: runtime.now(), mode: "facts", items: shown, topics: [] };
}

/**
 * One piece of work is read in one place. An artifact that belongs to a segment
 * is shown inside that segment, so the same file must not appear again as a
 * separate result line underneath the timeline.
 *
 * @param {object} brief - brief payload.
 * @param {object[]} segments - decorated segments.
 * @returns {object} brief payload with the segmented items removed.
 */
function withoutSegmentedItems(brief, segments) {
  if (brief === null || brief === undefined || !Array.isArray(brief.items)) return brief;
  const rows = Array.isArray(segments) ? segments : [];
  const claimed = new Set();
  const topics = new Set();
  const keyOf = (text) => String(text ?? "").replace(/[\s。！？；：，、.!?;:,]/gu, "");
  for (const segment of rows) {
    if (typeof segment.topic === "string" && segment.topic.trim() !== "") topics.add(keyOf(segment.topic));
    for (const artifact of Array.isArray(segment.artifacts) ? segment.artifacts : []) {
      if (typeof artifact.factId === "string" && artifact.factId !== "") claimed.add(artifact.factId);
    }
  }
  if (claimed.size === 0 && topics.size === 0) return brief;
  const items = brief.items.filter((item) => {
    if ((Array.isArray(item.factIds) ? item.factIds : []).some((id) => claimed.has(id))) return false;
    const value = keyOf(item.value);
    return value === "" || !topics.has(value);
  });
  if (items.length === brief.items.length) return brief;
  return { ...brief, items };
}

/**
 * Attach the two things a segment cannot know on its own: where its sources
 * live, and which of its artifacts this runtime can actually open. Evidence is
 * bounded here so the collapsed card stays short.
 *
 * @param {object} runtime - runtime wiring.
 * @param {object|null} round - the open round.
 * @param {object[]} segments - segments from `buildSegments`.
 * @returns {object[]} segments with `evidence` and openable `artifacts`.
 */
function decorateSegments(runtime, round, segments) {
  if (!Array.isArray(segments)) return [];
  const facts = Array.isArray(round?.facts) ? round.facts.filter((fact) => fact !== null && fact !== undefined) : [];
  const byId = new Map(facts.filter((fact) => typeof fact.id === "string").map((fact) => [fact.id, fact]));
  const fileOf = (fact) => (Array.isArray(fact.files) ? fact.files : []).find((file) => typeof file === "string" && file !== "") ?? "";
  const named = (path) => String(path).split(/[\\/]+/u).filter((part) => part !== "").pop() ?? "";
  const out = [];
  for (const segment of segments) {
    const factIds = Array.isArray(segment.factIds) ? segment.factIds : [];
    const artifacts = (Array.isArray(segment.artifacts) ? segment.artifacts : [])
      .filter((artifact) => artifact !== null && artifact !== undefined && String(artifact.title ?? "").trim() !== "")
      .map((artifact) => {
        const path = typeof artifact.path === "string" ? artifact.path : "";
        return path !== "" && openablePath(path, runtime) !== "" ? { ...artifact, path } : { ...artifact, path: "" };
      });
    // A model that names a result but forgets the artifact must not hide the
    // file it produced: the fact behind the segment already points at it.
    if (artifacts.length === 0) {
      for (const id of factIds) {
        const fact = byId.get(id);
        if (fact === undefined || fact.kind !== "deliverable") continue;
        const path = fileOf(fact);
        if (path === "" || openablePath(path, runtime) === "") continue;
        artifacts.push({ id: `art:${fact.id}`, type: "file", title: named(path), factId: fact.id, path });
        break;
      }
    }
    // A headline with nothing behind it is a placeholder card. Every kept
    // milestone carries a stated conclusion, a recorded result, or a file.
    const hasConclusion = String(segment.conclusion ?? "").trim() !== "";
    const hasResults = (Array.isArray(segment.results) ? segment.results : []).length > 0;
    if (!hasConclusion && !hasResults && artifacts.length === 0) continue;
    out.push({
      ...segment,
      artifacts,
      evidence: evidenceOfFacts(round, factIds).slice(0, LIMITS.evidenceRows)
    });
  }
  return out;
}

/**
 * The first useful line of a closing reply, stripped of markdown ornament.
 *
 * @param {string|undefined} text - assistant reply text.
 * @returns {string} one bounded line, or "".
 */
function closingLineOf(text) {
  const lines = String(text ?? "").split("\n");
  for (const raw of lines) {
    const line = raw
      .replace(/^\s*(?:```|>|#{1,6}\s*|[-*+•]\s+|\d+[.、)]\s*)/u, "")
      .replace(/[*_`]/gu, "")
      .trim();
    if (line.length >= 4) return clip(line, 120);
  }
  return "";
}

/**
 * The reply, bounded, with its own line structure intact.
 *
 * @param {string} text - assistant reply text.
 * @returns {string} clipped reply, or "".
 */
function replyExcerptOf(text) {
  const body = String(text ?? "").replace(/\r/gu, "").trim();
  if (body === "") return "";
  return clip(body, LIMITS.replyExcerpt);
}

/**
 * The evidence fold quotes the reply; it is still the model's sentence, so the
 * spoken opener and the heading it repeats are cut the same way the card cut
 * them. What remains is the claim a reader can check.
 *
 * @param {string} text - assistant reply text.
 * @param {string} heading - the line printed above the fold.
 * @returns {string} the quotable part, or "" when nothing is left.
 */
function quoteOf(text, heading) {
  const excerpt = replyExcerptOf(text);
  if (excerpt === "") return "";
  const body = dropHeadingLead(stripChatter(excerpt), heading).trim();
  return body.length >= 6 ? body : "";
}

/**
 * Drop rows that restate another row. A model may write the same headline twice
 * from two fact ids, and the reader sees one finding listed twice.
 *
 * @param {object[]} items - brief rows.
 * @returns {object[]} rows with duplicate text removed.
 */
function uniqueItems(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = plainSentence(item.text ?? "");
    if (key === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Turn one stored fact into a brief row: a conclusion a reader can use, the
 * qualifier that limits it, and the detail shown only when expanded.
 *
 * Facts that merely prove work happened (an assertion in a reply) never become
 * a conclusion of their own; they stay reachable as evidence.
 *
 * @param {object} fact - stored fact.
 * @param {object|null} round - open round.
 * @returns {object|null} brief item, or null when it does not belong on screen.
 */

function briefItemOf(fact, round, runtime = undefined) {
  if (fact.kind === "report") return null;
  const item = (text, limit, detail, tone, urgent = false) =>
    ({ id: fact.id, factIds: [fact.id], source: "rule", text, limit, detail, tone, urgent, evidence: evidenceOfFacts(round, [fact.id]) });
  const sentence = shortStatement(sanitizeBriefText(fact.statement));
  // A check is evidence, never a line of its own: "代码检查未通过" above the
  // reply only repeats that the turn did not finish clean, which the status
  // line already says.
  if (fact.kind === "check") return null;
  if (fact.kind === "change") {
    // Defensive: facts mode skips edits before reaching here, but a stored round
    // may still hand one in. The line names the work, never a source file name.
    // A "change" that only says what category the edits fell into ("更新了实现")
    // is not a finding: the summary carries the meaning, and the files stay as
    // evidence on the round. Such a line is dropped rather than shown vague.
    const line = changeLineOf(fact);
    if (line === "") return null;
    // A re-check is a step the next turn decides, not a state the page can
    // promise: the line never claims verification is owed.
    return item(line, "", fileRowsOf(fact), "neutral");
  }
  if (fact.kind === "deliverable") {
    if (sentence === "") return null;
    const row = item(sentence, "", [], "success");
    const path = (Array.isArray(fact.files) ? fact.files : []).find((file) => typeof file === "string" && file !== "");
    if (path !== undefined && openablePath(path, runtime) !== "") row.link = { path, label: sentence };
    return row;
  }
  if (sentence === "") return null;
  if (fact.kind === "interruption") return item(sentence, "", [], "neutral");
  if (fact.kind === "blocker") return item(sentence, "", [], "warn", true);
  if (fact.kind === "failure") return item(sentence, "", [], "error", true);
  return null;
}

/**
 * Say what a change touched in words the reader can place. Basenames, not full
 * paths: the path list is evidence, and a bare count is not a result.
 *
 * @param {object} fact - change fact with a `files` list.
 * @returns {string} one line.
 */
function changeLineOf(fact) {
  const names = (Array.isArray(fact.files) ? fact.files : []).map(String).filter((file) => file !== "");
  if (names.length === 0) return "";
  const kinds = new Set(names.map((file) => {
    if (/\.(?:md|mdx|txt|pdf|docx?|xlsx?|pptx?)$/iu.test(file)) return "doc";
    if (/\.(?:css|scss|less|html?)$/iu.test(file)) return "ui";
    if (/\.(?:png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav)$/iu.test(file)) return "media";
    return "code";
  }));
  if (kinds.size === 1 && kinds.has("doc")) return "";
  if (kinds.size === 1 && kinds.has("ui")) return "";
  if (kinds.size === 1 && kinds.has("media")) return "";
  return "";
}

/**
 * The files behind one change, shown only when a reader expands the line.
 *
 * @param {object} fact - change fact with a `files` list.
 * @returns {object[]} detail rows, at most one.
 */
function fileRowsOf(fact) {
  const names = (Array.isArray(fact.files) ? fact.files : [])
    .map((file) => String(file).split("/").filter((part) => part !== "").pop() ?? "")
    .filter((name) => name !== "");
  if (names.length === 0) return [];
  const shown = names.slice(0, 8).join("、");
  return [{ label: "文件", value: names.length > 8 ? `${shown} 等 ${names.length} 个` : shown }];
}

/**
 * Name a failed verification by its kind. The subject of a check fact carries
 * the kind and the target the runner saw; only the kind belongs on screen.
 *
 * @param {object} fact - failed check fact.
 * @returns {string} one line.
 */
function checkFailureLine(fact) {
  const found = /^topic:([a-z]+):/u.exec(typeof fact.subject === "string" ? fact.subject : "");
  const label = found === null ? "验证" : CHECK_FAILURE_LABELS[found[1]] ?? "验证";
  return `${label}未通过`;
}

/**
 * A sentence reduced to the characters that carry meaning, so punctuation and
 * spacing cannot hide the fact a model line came from.
 *
 * @param {string} text - any short claim.
 * @returns {string} comparable text.
 */
function plainSentence(text) {
  return String(text ?? "").replace(/[\s。！？；：，、.!?;:,]/gu, "").trim();
}

/**
 * Recover the colour a model line deserves from the fact it was written from.
 * A green line therefore always points at a check that really passed, instead of
 * at the model's own optimism.
 *
 * @param {string} text - one model-written brief line.
 * @param {object} round - the round those facts belong to.
 * @returns {{tone?: string, limit?: string}} colour and qualifier, if any.
 */
function toneOfStatement(text, round) {
  const line = plainSentence(text);
  if (line.length < 4) return {};
  const tokens = tokensOf(line);
  const facts = Array.isArray(round?.facts) ? round.facts : [];
  for (const fact of facts) {
    const claim = plainSentence(fact.statement);
    if (claim.length < 4) continue;
    // The same verdict may be worded by what ran rather than by the target, and
    // that wording never becomes stored text: it only decides the colour.
    if (fact.kind === "check" && sameVerdict(line, claim)) {
      const words = CHECK_KIND_WORDS[checkKindOf(fact)] ?? [];
      if (words.some((word) => line.toLowerCase().includes(word))) return factTone(fact, round);
    }
    if (line.includes(claim) || claim.includes(line)) return factTone(fact, round);
    // A model line may add one word ("Lint 检查通过" for the fact "Lint 通过"), so
    // the fact is the one sharing at least two meaningful tokens.
    const sharedTokens = [...tokensOf(claim)].filter((token) => tokens.has(token)); // ui-copy-ignore
    if (sharedTokens.length >= 2) {
      // Check rows no longer reach the list, so the colour has to be read from
      // the check itself instead of from a row that would have carried it.
      if (fact.kind === "check" && sameVerdict(line, claim)) return factTone(fact, round);
      const broad = briefItemOf(fact, round);
      if (broad !== null) return factTone(fact, round);
      continue;
    }
    // A check paraphrased down to its subject ("Build 失败" for "Build 未通过")
    // keeps one shared word; the verdict decides the colour, never the model's
    // wording alone. // ui-copy-ignore
    if (sharedTokens.length === 1 && fact.kind === "check" && sameVerdict(line, claim)) {
      return factTone(fact, round);
    }
  }
  return {};
}

/**
 * Whether a paraphrase and a check fact name the same outcome. Both must carry
 * a verdict word, and the words must agree.
 *
 * @param {string} line - normalised model line.
 * @param {string} claim - normalised fact statement.
 * @returns {boolean} true when both say pass, or both say fail.
 */
const FAILING_WORDS = /未通过|失败|错误|报错|不通过|exit\s*(?:code\s*)?[1-9]/iu;

/**
 * Whether a stored check fact records a failure. The statement is written by this
 * plugin, so a failed run always carries its verdict words or a non-zero exit.
 *
 * @param {string} statement - check fact statement.
 * @returns {boolean} true when the check failed.
 */
function checkFailed(statement) {
  return FAILING_WORDS.test(String(statement ?? ""));
}

function sameVerdict(line, claim) {
  const failing = FAILING_WORDS;
  const passing = /通过|成功|pass/iu;
  const lineFailed = failing.test(line);
  const linePassed = passing.test(line);
  if (!lineFailed && !linePassed) return false;
  const claimFailed = failing.test(claim) || claim.includes("未通过");
  const claimPassed = passing.test(claim) && !claimFailed;
  return lineFailed === claimFailed && linePassed === claimPassed;
}

/**
 * The presentation a fact already earned in facts mode.
 *
 * @param {object} fact - the source fact.
 * @param {object} round - its round.
 * @returns {{tone?: string, limit?: string, detail?: object[]}} colour, qualifier, detail.
 */
function factTone(fact, round) {
  // A check has no row of its own any more, so its colour is read directly:
  // a failed run is red, a passed run is green, and both only colour a line.
  if (fact.kind === "check") return { tone: checkFailed(fact.statement) ? "error" : "success" };
  const item = briefItemOf(fact, round);
  if (item === null) return {};
  const out = { tone: item.tone, detail: item.detail };
  if (item.limit !== "") out.limit = item.limit;
  return out;
}

/**
 * Meaningful pieces of a short claim: Latin words plus two-character Chinese
 * runs, which is enough to tell "Lint 通过" from "已修改 3 个文件".
 *
 * @param {string} text - normalised sentence.
 * @returns {Set<string>} tokens.
 */
/** Words a reader may use for each kind of check, used only to match a model line. */
const CHECK_KIND_WORDS = Object.freeze({
  build: ["构建", "编译", "build"],
  test: ["测试", "test", "tests"],
  lint: ["lint"],
  typecheck: ["类型检查", "类型", "typecheck", "tsc"]
});

/**
 * Read the internal kind a check fact groups under.
 *
 * @param {object} fact - stored fact.
 * @returns {string} the kind, or "" when the subject carries none.
 */
function checkKindOf(fact) {
  const match = /^topic:([a-z]+):/u.exec(String(fact?.subject ?? ""));
  return match === null ? "" : match[1];
}

function tokensOf(text) {
  const out = new Set();
  for (const word of String(text).match(/[a-zA-Z0-9.]+/gu) ?? []) out.add(word.toLowerCase());
  const han = String(text).match(/[\u4e00-\u9fa5]+/gu) ?? [];
  for (const run of han) {
    for (let index = 0; index + 2 <= run.length; index += 1) out.add(run.slice(index, index + 2));
  }
  return out;
}

/**
 * The single honest row for a round with nothing reportable yet.
 * @returns {object} brief item.
 */
/** How a fact reached the record, in the reader's words. */
const EVIDENCE_LABELS = Object.freeze({ intent: "计划", reported: "汇报", observed: "观察" });

// A failed check is reported by the kind of verification, never by the runner
// or the file it happened to run: 「自动测试未通过」 is a finding, a file name
// is an implementation detail.
const CHECK_FAILURE_LABELS = Object.freeze({ lint: "代码检查", typecheck: "类型检查", build: "构建", test: "自动测试", check: "验证" });

/**
 * The facts a topic cited, as short source rows. A topic that cites nothing never
 * reaches this function: verification already dropped it.
 *
 * @param {object|null} round - the round those facts belong to.
 * @param {string[]} factIds - cited fact ids.
 * @returns {{label: string, text: string}[]} source rows.
 */
/**
 * The one delivered file a set of facts points at, if any.
 *
 * @param {object} round - the round those facts belong to.
 * @param {string[]} factIds - facts the row cites.
 * @returns {string} an absolute path, or "" when the row delivered nothing.
 */
function deliveredPathOf(round, factIds) {
  const list = round?.facts instanceof Map ? [...round.facts.values()] : Array.isArray(round?.facts) ? round.facts : [];
  const wanted = new Set(factIds);
  for (const fact of list) {
    if (!wanted.has(fact.id) || fact.kind === "check") continue;
    const files = Array.isArray(fact.files) ? fact.files : [];
    const path = files.find((file) => typeof file === "string" && file !== "");
    if (path !== undefined) return path;
  }
  return "";
}

function evidenceOfFacts(round, factIds) {
  const list = round?.facts instanceof Map ? [...round.facts.values()] : Array.isArray(round?.facts) ? round.facts : [];
  const facts = new Map(list.map((fact) => [fact.id, fact]));
  const rows = [];
  for (const id of factIds) {
    const fact = facts.get(id);
    if (fact === undefined) continue;
    if (fact.kind === "check") continue;
    const category = fact.kind === "intent" || fact.kind === "goal"
      ? "intent"
      : fact.kind === "report" || fact.kind === "activity"
        ? "reported"
        : "observed";
    const text = clip(sanitizeBriefText(fact.statement), 240);
    if (text === "") continue;
    rows.push({ label: EVIDENCE_LABELS[category], text });
  }
  return rows;
}

// A round that is still working has not failed to produce anything: saying so
// would report the wait itself as a result.
function noFactsItem() {
  return { id: "no-facts", label: "结论", value: "尚未形成可确认的结论", factIds: [], source: "rule", text: "", limit: "", detail: [], tone: "neutral", urgent: false, evidence: [] };
}

// Sentences that stand where a result should be: they carry no object, no
// change and no number, so printing them is the same as printing nothing.
const PLACEHOLDER_TEXT = /^(?:有新的结果|观察|已有进展|有关进展|相关记录|发现了一些问题|暂无|未记录|继续)[。.]?$/u;

/**
 * Remove shell lines and paths that crept into a claim, because a command is not
 * a result. The full text stays available as evidence.
 * @param {string} text - candidate statement.
 * @returns {string} a sentence, or "" when there is nothing to say.
 */

function sanitizeBriefText(text) {
  const one = String(text ?? "").split("\n")[0].trim();
  const cut = one.split(/[：:]\s*(?:cd|npm|pnpm|npx|node|python3?|bash|git|curl)\b/u)[0];
  const clean = cut.replace(/`[^`]*`/gu, "").replace(/\s{2,}/gu, " ").trim();
  // A line with nothing in it is not a result. Callers drop the row, so the
  // panel shows one fewer item instead of a sentence that says nothing.
  if (clean === "" || PLACEHOLDER_TEXT.test(clean)) return "";
  return clip(clean, 120);
}

/**
 * Tone for one fact; purely visual, never a verdict.
 * @param {object} fact - stored fact.
 * @returns {"neutral"|"warn"|"error"|"success"} tone.
 */
function toneOf(fact) {
  if (fact.kind === "failure") return "error";
  if (fact.kind === "blocker") return "warn";
  if (fact.kind === "interruption") return "neutral";
  if (fact.validity === "needsRecheck") return "warn";
  if (fact.kind === "deliverable" || fact.kind === "check") return "success";
  return "neutral";
}

/**
 * The three most recent results of the round.
 * @param {object|null} round - open round.
 * @returns {object} outcomes payload.
 */
/**
 * Stored outcomes keep their links; a link that no longer opens is dropped so
 * the archive never shows a dead target.
 *
 * @param {object|undefined} outcomes - stored outcomes block.
 * @param {object} runtime - runtime wiring.
 * @returns {object} outcomes block with only openable links.
 */
function pruneOutcomes(outcomes, runtime) {
  if (outcomes === null || outcomes === undefined) return outcomes;
  const check = typeof runtime?.fileExists === "function" ? runtime.fileExists : undefined;
  const items = (Array.isArray(outcomes.items) ? outcomes.items : []).map((item) => {
    const link = item?.link;
    if (link === null || link === undefined) return item;
    if (typeof link.path === "string" && link.path !== "") {
      return existsFile(link.path, check) ? item : { ...item, link: null };
    }
    if (typeof link.url === "string" && /^https:\/\//u.test(link.url)) return item;
    return { ...item, link: null };
  });
  return { ...outcomes, items };
}

/**
 * A link is only offered when its target can still be opened; a path that was
 * moved or deleted stays a sentence with no click.
 *
 * @param {string} path - absolute path recorded with the fact.
 * @param {object} runtime - runtime wiring.
 * @returns {string} the path, or "" when it cannot open.
 */
function openablePath(path, runtime) {
  const check = typeof runtime?.fileExists === "function" ? runtime.fileExists : undefined;
  return existsFile(path, check) ? path : "";
}

function buildOutcomes(round, runtime) {
  const check = typeof runtime?.fileExists === "function" ? runtime.fileExists : undefined;
  const seen = new Set();
  const facts = rankFacts(round).filter((fact) => {
    if (fact.kind !== "deliverable") return false;
    if (artifactTargetOf(fact, check) === null) return false;
    const key = plainSentence(fact.statement ?? "");
    if (key === "" || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    truncated: facts.length > LIMITS.outcomes,
    items: facts.slice(0, LIMITS.outcomes).map((fact) => {
      const item = {
        id: fact.id, // ui-copy-ignore
        kind: fact.kind, // ui-copy-ignore
        text: fact.statement, // ui-copy-ignore
        factIds: [fact.id] // ui-copy-ignore
      };
      const target = artifactTargetOf(fact, check);
      if (target?.url !== undefined) item.link = { url: target.url, label: fact.statement };
      else if (target?.path !== undefined) item.link = { path: target.path, label: fact.statement };
      return item;
    })
  };
}

/**
 * Whether a delivered path still exists, so the panel never shows a link that
 * cannot open. Relative paths resolve the way the opener resolves them.
 *
 * @param {unknown} target - path recorded with the fact.
 * @returns {boolean} true when it names an existing file.
 */
function existsFile(target, check) {
  if (typeof target !== "string" || target.trim() === "") return false;
  if (typeof check !== "function") return true;
  try {
    return check(resolvePath(target)) !== false;
  } catch {
    return false;
  }
}

/** Files a reader thinks of as an artifact: a document, report, archive, or media. */
const ARTIFACT_PATH_RE = /\.(?:md|mdx|pdf|docx?|xlsx?|pptx?|key|pages|numbers|zip|tgz|tar\.gz|png|jpe?g|webp|gif|svg|mp4|mov|webm|mp3|wav|html?)$/iu;

/**
 * Where a delivered artifact can be opened, if it is one.
 *
 * A single source file is not a deliverable a reader wants on this list, and a
 * check that printed "通过" is evidence, not an artifact. Only a document-level
 * file or a commit URL qualifies.
 *
 * @param {object} fact - deliverable fact.
 * @returns {{url: string}|{path: string}|null} open target.
 */
function artifactTargetOf(fact, check) {
  const url = typeof fact.url === "string" && /^https:\/\//u.test(fact.url) ? fact.url : "";
  if (url !== "") return { url };
  const files = Array.isArray(fact.files) ? fact.files : [];
  const path = files.find((file) => typeof file === "string" && ARTIFACT_PATH_RE.test(file));
  if (path !== undefined && existsFile(path, check)) return { path };
  if (typeof fact.subject === "string" && ARTIFACT_PATH_RE.test(fact.subject) && files.length === 1 && existsFile(files[0], check)) return { path: files[0] };
  return null;
}

/**
 * Coverage notices, bounded to two.
 *
 * @param {object} runtime - runtime wiring.
 * @param {string} sessionId - runtime session id.
 * @param {object|undefined} state - projection state.
 * @param {boolean} coverageGap - whether no event has been folded yet.
 * @returns {object[]} notices.
 */
function buildNotices(runtime, sessionId, state, coverageGap) {
  const notices = [];
  if (coverageGap) notices.push({ code: "no-data", text: "尚未收到本会话的记录" });
  if (runtime.connection === "offline") notices.push({ code: "disconnected", text: "连接已断开" });
  return notices.slice(0, LIMITS.notices);
}

/**
 * A revision string that changes whenever the visible content could change.
 *
 * @param {object} runtime - runtime wiring.
 * @param {object} session - runtime session.
 * @param {object|undefined} state - projection state.
 * @returns {string} revision.
 */
function snapshotRevision(runtime, session, state) {
  const brief = runtime.briefOf(session.id);
  const round = state?.round;
  return [
    state?.lastSeq ?? -1,
    round?.roundId ?? "none",
    round?.reply === null ? "open" : "archived",
    brief?.revision ?? "none",
    runtime.store.count(session.id),
    runtime.isEnabled(session) ? "on" : "off",
    session?.archived === true || (!runtime.isEnabled(session) && (state?.lastSeq ?? -1) >= 0) ? "read-only" : "live"
  ].join(":");
}

/**
 * `GET /history` — one page of archived rounds.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} history page.
 */
async function historyRoute(runtime, request) {
  const url = new URL(request.url);
  const session = await runtime.session(requiredParam(url, "session"));

  assertProject(session, request);
  const limit = intParam(url, "limit", 10, 1, 20);
  const exclude = url.searchParams.get("exclude") ?? "";
  const page = runtime.store.page(session.id, { cursor: url.searchParams.get("cursor") ?? undefined, limit });
  // Stored rows keep only statusLine, but the record still holds the reply and
  // facts. Re-derive the outcome so old history benefits from the current
  // reader rules instead of showing a status line from the archive version.
  const liveState = runtime.stateOf(session);
  let items = historyEnricher(runtime, session, liveState)(page.items);
  if (exclude !== "") items = items.filter((item) => item.roundId !== exclude);
  let nextCursor = page.nextCursor;
  if (items.length === 0) {
    const rounds = Array.isArray(liveState?.recentRounds) ? liveState.recentRounds : [];
    if (rounds.length > 0) {
      items = rounds.filter((item) => item.roundId !== exclude).map(summarizeRound).slice(0, limit);
      nextCursor = null;
    }
  }
  return json({ kind: "history", sessionId: session.id, items, nextCursor }, 200, HEADERS);
}

/**
 * `GET /round` — one archived round with its facts.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} round detail.
 */
async function roundRoute(runtime, request) {
  const url = new URL(request.url);
  const session = await runtime.session(requiredParam(url, "session"));

  assertProject(session, request);
  const roundId = requiredParam(url, "round");
  const archived = runtime.store.get(session.id, roundId);
  if (archived !== undefined) {
    // The page names the round the way its row does: by the work it covered. A
    // round that recorded nothing keeps an empty heading rather than a sentence
    // the conversation already printed.
    // A record can be shaped by an older build, so reading it must not take the
    // round down: the row would then open onto "the record could not be read".
    let archivedSummary = null;
    try { // ui-copy-ignore
      archivedSummary = summarizeRound(archived);
    } catch (error) {
      runtime.warn?.(error);
    }
    // A stored record is whatever the build that wrote it could keep; reading
    // one field must not cost the whole round. Each derivation falls back to an
    // empty value, so an older record still opens.
    const guarded = (read, fallback) => {
      try { // ui-copy-ignore
        return read();
      } catch (error) {
        runtime.warn?.(error);
        return fallback;
      }
    };
    const archivedSteps = guarded(() => timelineSteps(archived, 20), []);
    const archivedSegments = guarded(() => decorateSegments(runtime, archived, buildSegments(archived, Array.isArray(archived.brief?.topics) ? archived.brief.topics : [])), []);
    const archivedTitle = guarded(() => roundHeadingOf(runtime, session.id, archived, archivedSteps), "");
    return json(
      {
        kind: "round", // ui-copy-ignore
        revision: `${archived.archivedAt}:${archived.updatedAt}`,
        round: { // ui-copy-ignore
          roundId: archived.roundId, // ui-copy-ignore
          title: archivedTitle,
          titleSource: typeof archived.titleSource === "string" ? archived.titleSource : "", // ui-copy-ignore
          detail: guarded(() => outcomeDetailOf(archived.replyText, archivedSummary?.outcome ?? "", true), ""),
          startedAt: archived.startedAt,
          archivedAt: archived.archivedAt,
          roundState: "archived",
          runtimeState: archived.runtimeState,
          goalState: archived.goalState,
          verificationState: archived.verificationState,
          statusLine: archived.statusLine,
          summaryText: typeof archived.summaryText === "string"
            ? clip(archived.summaryText, 4000)
            : "",
          // The excerpt is clipped for a row; a reader who opened the round gets
          // the reply itself, long as it is.
          replyText: clip(archived.replyText ?? archived.reply?.text ?? "", 12000), // ui-copy-ignore
          stopState: stopOf(archived)?.state ?? "", // ui-copy-ignore
          stopReason: stopOf(archived)?.note ?? "", // ui-copy-ignore
          replyExcerpt: quoteOf(archived.replyText ?? archived.reply?.text ?? "", archivedTitle), // ui-copy-ignore
          brief: guarded(() => withoutSegmentedItems(buildBrief(runtime, session.id, archived, archived.brief, archived.brief !== undefined, archived.verificationState, true, archived.replyText), archivedSegments), null), // ui-copy-ignore
          facts: archived.facts, // ui-copy-ignore
          steps: archivedSteps, // ui-copy-ignore
          segments: archivedSegments, // ui-copy-ignore
          verification: archived.verification,
          outcomes: pruneOutcomes(archived.outcomes, runtime)
        }
      },
      200,
      HEADERS
    );
  }
  const state = runtime.stateOf(session);
  const round = state?.round;
  if (round !== null && round !== undefined && round.roundId === roundId) {
    const readOnly = session?.archived === true;
    // The row and the page name the round the same way the overview does, so
    // the same round cannot be called two things depending on where it is read.
    const liveBrief = runtime.briefOf(session.id);
    const liveSummary = liveBrief !== undefined && liveBrief.roundId === round.roundId && typeof liveBrief.summary === "string"
      ? liveBrief.summary
      : "";
    // What the round worked on is its own heading; the reply is what the
    // conversation already printed, so it is never the heading.
    const liveTitle = roundHeadingOf(runtime, session.id, round);
    const liveBriefPayload = buildBrief(runtime, session.id, round, liveBrief, liveBrief !== undefined && liveBrief.roundId === round.roundId, "", readOnly);
    const liveSegments = decorateSegments(runtime, round, buildSegments(round, liveBriefPayload.topics));
    const verification = evaluateVerification(round);
    const status = chooseStatus(state, round, {
      verificationState: verification.state,
      summaryFresh: false,
      disconnected: false,
      now: runtime.now() // ui-copy-ignore
    });
    return json(
      {
        kind: "round", // ui-copy-ignore
        revision: `${round.updatedAt}:${readOnly ? "saved" : "open"}`,
        round: { // ui-copy-ignore
          roundId: round.roundId, // ui-copy-ignore
          title: liveTitle,
          titleSource: typeof round.titleSource === "string" ? round.titleSource : "", // ui-copy-ignore
          detail: outcomeDetailOf(round.reply?.text ?? "", liveTitle, true),
          startedAt: round.startedAt,
          archivedAt: readOnly ? round.updatedAt : 0,
          roundState: readOnly ? "archived" : roundStateOf(round),
          runtimeState: readOnly ? "idle" : "running",
          goalState: state.goal?.state ?? "unknown",
          verificationState: verification.state,
          statusLine: readOnly ? "已保存" : status.line,
          // Opening an open round shows the reply itself, not a clipped row.
          replyText: clip(round.reply?.text ?? state.reply?.text ?? state.lastAssistant?.text ?? "", 12000), // ui-copy-ignore
          replyExcerpt: quoteOf(round.reply?.text ?? state.reply?.text ?? state.lastAssistant?.text ?? "", liveTitle), // ui-copy-ignore
          brief: withoutSegmentedItems(liveBriefPayload, liveSegments), // ui-copy-ignore
          facts: rankFacts(round).map(publicFact),
          steps: timelineSteps(round, 12), // ui-copy-ignore
          segments: liveSegments, // ui-copy-ignore
          verification,
          outcomes: buildOutcomes(round, runtime)
        }
      },
      200,
      HEADERS
    );
  }
  {
    const state = runtime.stateOf(session);
    const folded = Array.isArray(state?.recentRounds)
      ? state.recentRounds.find((item) => item !== null && item !== undefined && item.roundId === roundId)
      : undefined;
    if (folded !== undefined) {
      const foldedTitle = roundHeadingOf(runtime, session.id, folded);
      const foldedBrief = buildBrief(runtime, session.id, folded, undefined, false, "", true, folded.reply?.text ?? '');
      const foldedSegments = decorateSegments(runtime, folded, buildSegments(folded, foldedBrief.topics));
      const verification = evaluateVerification(folded);
      return json(
        {
          kind: "round", // ui-copy-ignore
          revision: `${folded.updatedAt}:saved`,
          round: { // ui-copy-ignore
            roundId: folded.roundId, // ui-copy-ignore
            title: foldedTitle,
            titleSource: typeof folded.titleSource === "string" ? folded.titleSource : "", // ui-copy-ignore
            detail: outcomeDetailOf(folded.reply?.text ?? "", foldedTitle, true),
            startedAt: folded.startedAt,
            archivedAt: folded.archivedAt,
            roundState: "archived",
            runtimeState: "idle",
            goalState: state.goal?.state ?? "none",
            verificationState: verification.state,
            statusLine: "已保存",
            // A row only carries a clipped excerpt; the reader who opened it
            // gets the reply itself, complete.
            replyText: clip(folded.reply?.text ?? "", 12000), // ui-copy-ignore
            replyExcerpt: quoteOf(folded.reply?.text ?? "", foldedTitle), // ui-copy-ignore
            brief: withoutSegmentedItems(foldedBrief, foldedSegments), // ui-copy-ignore
            facts: rankFacts(folded).map(publicFact),
            steps: timelineSteps(folded, 20), // ui-copy-ignore
            segments: foldedSegments, // ui-copy-ignore
            verification,
            outcomes: buildOutcomes(folded, runtime)
          }
        },
        200,
        HEADERS
      );
    }
  }
  throw new OverviewError("bad-request", `unknown round "${clip(roundId, 80)}"`, 404);
}

/**
 * A path inside a fact statement is noise on a one-line brief: the name is
 * what the reader recognises, the directory is where it happens to live.
 * Rounds folded before that rule are still in storage, so it is applied here
 * too rather than only when the fact is created.
 *
 * @param {string} statement - stored fact statement.
 * @returns {string} statement safe to show.
 */
function shortStatement(statement) {
  if (typeof statement !== "string") return statement;
  return statement.replace(/已生成：(.+)$/u, (whole, raw) => {
    const parts = raw.split(/[\\/]+/u).filter((part) => part !== "");
    return parts.length === 0 ? whole : `已生成：${parts[parts.length - 1]}`;
  });
}

/** Facts that describe how the work moved, in the order they happened. */
// Only work that changed something is a step. A command head, a read, a search
// or a sleep is evidence behind a fact, never a line the reader is shown: a
// dozen `grep` lines are how the round was carried out, not what it found.
const STEP_KINDS = Object.freeze(["change", "check", "deliverable", "blocker", "failure", "interruption"]);
/** One timeline line is a glance, not a paragraph. */
const STEP_TEXT_MAX = 120;

/**
 * What the round is doing now, in one sentence, built from the work it recorded.
 *
 * The page exists for the stretch where the model says nothing, so its lead line
 * cannot be the closing reply. It is derived from the last recorded piece of
 * work: what changed and is waiting to be checked, what was just verified, what
 * it was blocked on. No recorded work means no sentence.
 *
 * @param {Array<{kind: string, text: string}>} steps - the round's visible steps.
 * @returns {string} one sentence, or "".
 */
export function progressSentenceOf(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return "";
  const last = steps[steps.length - 1];
  const text = typeof last?.text === "string" ? last.text.trim() : "";
  if (text === "") return "";
  const body = text.replace(/[。；;]$/u, "");
  switch (last.kind) {
    case "change":
      return `已${body}，正在核对结果`;
    case "check":
      return /未通过|失败/u.test(body) ? `${body}，正在修正` : `${body}，正在收尾`;
    case "deliverable":
      return `${body}，已交付`;
    case "blocker":
    case "failure":
      return `正在处理：${body}`;
    case "interruption":
      return "上一轮被打断，已从这里继续";
    default:
      return "";
  }
}

/** File names a shell command was pointed at, as the files it was reading. */
function readingFilesOf(round, limit = 2) {
  const facts = Array.isArray(round?.facts) ? round.facts : [];
  const names = [];
  for (const fact of facts) {
    if (fact === null || fact === undefined || fact.kind !== "job") continue;
    const head = String(fact.statement ?? "");
    for (const piece of head.split(/\s+/u)) {
      const bare = piece.replace(/^['"]|['"]$/gu, "");
      if (bare.startsWith("-") || bare.includes("://") || bare.length > 60) continue;
      if (!/[A-Za-z]\.[A-Za-z0-9]{1,5}$/u.test(bare)) continue;
      const name = bare.split(/[\\/]+/u).filter((part) => part !== "").pop() ?? "";
      if (name === "" || names.includes(name)) continue;
      names.push(name);
      if (names.length >= limit) return names;
    }
  }
  return names;
}

/**
 * What a round made only of shell work was doing, in one line.
 *
 * Reading is evidence, not a milestone: ten greps are one activity, and the
 * commands themselves are never shown. The files they touched are the only part
 * a reader can use, so they are what the sentence names.
 *
 * @param {object|null} round - round with facts.
 * @returns {string} one line, or "".
 */
export function readingLineOf(round) {
  const names = readingFilesOf(round, 2);
  return names.length === 0 ? "" : `正在查阅 ${names.join("、")}`;
}

/** The same reading activity, shaped as a row title: what the round looked at. */
export function readingTitleOf(round) {
  const names = readingFilesOf(round, 2);
  return names.length === 0 ? "" : `查阅 ${names.join("、")}`;
}

/** Compare a heading and a line by the work they name, not by their tense. */
function bareWorkline(text) {
  return String(text ?? "").replace(/^正在/u, "").replace(/[。；;]+$/u, "").trim();
}

/**
 * A paragraph that says what the heading above it already said is noise.
 *
 * The heading and the progress line describe the same stretch of work, so the
 * only thing a second copy adds is length.
 */
export function repeatsHeading(heading, line) {
  const spelled = bareWorkline(heading);
  const said = bareWorkline(line);
  if (spelled === "" || said === "") return false;
  return said === spelled || said.startsWith(spelled) || spelled.startsWith(said);
}

/**
 * Name a heading by the work that changed or produced something.
 *
 * A passing check is a result, not the subject of the round: "测试通过" as a
 * heading says what state the work is in, never what it was about. So only
 * facts that moved the work are allowed to name it.
 *
 * @param {Array<object>} steps - normalized steps from `timelineSteps`.
 * @returns {string} a heading, or "" when nothing was moved.
 */
function workHeadlineOf(steps) {
  const naming = Array.isArray(steps)
    ? steps.filter((step) => step.kind === "change" || step.kind === "deliverable" || step.kind === "blocker" || step.kind === "failure")
    : [];
  return naming.length === 0 ? "" : stepTitleOf(naming);
}

/**
 * The process a round went through, as the lines a reader can follow while the
 * model says nothing: what changed, what was checked, what was produced.
 *
 * The closing summary is deliberately not a source here. It is the same
 * sentence the conversation already shows, and a reader who wants it reads the
 * turn. What they cannot see in the turn is the stretch of work before it.
 *
 * @param {object|null} round - round with facts.
 * @param {number} [limit] - newest lines to keep.
 * @returns {Array<{t: number, kind: string, text: string}>} oldest first.
 */
export function timelineSteps(round, limit = 12) {
  const facts = Array.isArray(round?.facts) ? round.facts : [];
  const steps = facts
    .filter((fact) => fact !== null && fact !== undefined && STEP_KINDS.includes(fact.kind))
    .map((fact, index) => ({
      index,
      t: Number.isFinite(fact.updatedAt) ? fact.updatedAt : 0,
      kind: fact.kind, // ui-copy-ignore
      text: clip(stepTextOf(fact), STEP_TEXT_MAX)
    }))
    .filter((step) => step.text !== "")
    // A command is evidence, not a line a reader follows. Even when a fact was
    // written from one, it never reaches the wire as a step.
    .filter((step) => !commandShaped(step.text))
    // Facts are written in the order the work happened, but a batched write can
    // land them out of order; a timeline that runs backwards reads as a bug.
    .sort((a, b) => (a.t - b.t) || (a.index - b.index))
    .map((step) => ({ t: step.t, kind: step.kind, text: step.text }));
  return steps.slice(Math.max(0, steps.length - limit));
}

/**
 * Name one fact the way a timeline row reads: a change names the files it
 * touched, everything else keeps the rule-written statement.
 *
 * @param {object} fact - stored fact.
 * @returns {string} one line.
 */
function stepTextOf(fact) {
  if (fact.kind !== "change") return shortStatement(fact.statement);
  const names = (Array.isArray(fact.files) ? fact.files : [])
    .map((file) => String(file).split(/[\\/]+/u).filter((part) => part !== "").pop() ?? "")
    .filter((name) => name !== "");
  if (names.length === 0) return shortStatement(fact.statement);
  const shown = names.slice(0, 3).join("、");
  return names.length > 3 ? `改 ${shown} 等 ${names.length} 个文件` : `改 ${shown}`;
}

/**
 * Project an internal fact onto the wire shape.
 * @param {object} fact - stored fact.
 * @returns {object} wire fact.
 */
export function publicFact(fact) {
  return {
    id: fact.id, // ui-copy-ignore
    kind: fact.kind, // ui-copy-ignore
    statement: shortStatement(fact.statement),
    basis: fact.basis, // ui-copy-ignore
    validity: fact.validity, // ui-copy-ignore
    refs: (fact.refs ?? []).map((ref) => ({ seq: ref.seq, label: clip(ref.label, 60) }))
  };
}

/**
 * `GET /evidence` — the excerpts behind one fact.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} evidence payload.
 */
async function evidenceRoute(runtime, request) {
  const url = new URL(request.url);
  const session = await runtime.session(requiredParam(url, "session"));

  assertProject(session, request);
  const roundId = requiredParam(url, "round");
  const factId = requiredParam(url, "fact");
  const archived = runtime.store.get(session.id, roundId);
  let fact;
  if (archived !== undefined) {
    fact = (archived.facts ?? []).find((item) => item.id === factId);
    if (fact === undefined) {
      // Facts past the round's own bound are still reachable through the fact id
      // check below, but their excerpts were never retained.
      throw new OverviewError("bad-request", "unknown fact", 404);
    }
  } else {
    const state = runtime.stateOf(session);
    const round = state?.round;
    if (round === null || round === undefined || round.roundId !== roundId) {
      throw new OverviewError("bad-request", "unknown round", 404);
    }
    fact = round.facts.find((item) => item.id === factId);
    if (fact === undefined) throw new OverviewError("bad-request", "unknown fact", 404);
  }
  const seen = new Set();
  const refs = [];
  for (const ref of (fact.refs ?? []).slice(0, LIMITS.factRefs)) {
    const event = session.eventAt?.(ref.seq);
    const excerpt = clip(excerptOf(event), LIMITS.excerpt);
    if (seen.has(excerpt)) continue;
    seen.add(excerpt);
    refs.push({
      seq: ref.seq,
      type: event?.type ?? "unknown",
      label: clip(ref.label ?? "", 60),
      excerpt,
      time: typeof event?.time === "number" ? event.time : 0
    });
  }
  // A reader follows at most a few traces; the rest would repeat the same line.
  const recent = refs.slice(-LIMITS.evidenceRows);
  return json({ kind: "evidence", sessionId: session.id, roundId, fact: publicFact(fact), refs: recent }, 200, HEADERS);
}

/**
 * Replace absolute paths with their file name.
 *
 * The directory a file lives in is the same for every row of one working tree,
 * so repeating it makes eight traces read as one long path wall. The name is
 * what tells two traces apart.
 *
 * @param {string} text - excerpt text.
 * @returns {string} excerpt without directory prefixes.
 */
function shortenPaths(text) {
  return text.replace(/(^|[\s("'`])(?:\/(?:[^\s"'`/]+\/)+)([^\s"'`/]+)/gu, (match, lead, name) => lead + name);
}

/**
 * One bounded plain-text line for an evidence reference. Tool payloads and
 * reasoning are never reproduced; only what a reader could already see.
 *
 * @param {object|undefined} event - session event.
 * @returns {string} excerpt text.
 */
export function excerptOf(event) {
  if (event === undefined || event === null) return "";
  const data = event.data ?? {};
  switch (event.type) {
    case "user/message":
    case "assistant/message":
      return blocksText(data.message?.content);
    case "tool/call":
      return `${data.name ?? "tool"} ${clip(typeof data.arguments === "string" ? data.arguments : "", 300)}`;
    case "tool/result":
      return shortenPaths(blocksText(data.message?.content) || data.error?.code || "");
    case "todo/write": {
      const todos = Array.isArray(data.todos) ? data.todos : [];
      return todos.map((todo) => `${todo.status === "completed" ? "[x]" : "[ ]"} ${todo.text ?? ""}`).join(" ");
    }
    case "goal/change":
      return data.operation === "clear" ? "goal cleared" : data.goal?.objective ?? data.operation ?? "";
    case "job/registered":
    case "job/settled":
      return [data.job?.kind, data.job?.status, data.outcome?.status].filter(Boolean).join(" ");
    case "approval/asked":
      return `${data.toolName ?? "tool"} ${data.reason ?? ""}`;
    case "approval/decided":
      return String(data.outcome ?? "");
    default:
      return "";
  }
}

/**
 * Visible text of a content-block list.
 * @param {unknown} content - content blocks.
 * @returns {string} joined text.
 */
function blocksText(content) {
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return clip(stripMarkup(parts.join(" ")), 600);
}

/**
 * Drop the tag-shaped markup a tool payload wraps its own fields in.
 *
 * A result body is written for a model, not for a reader: it carries
 * `<path>`, `<type>` and `<content>` around text a person would read as a
 * sentence. The brackets stay in the excerpt for a moment and read as a
 * rendering failure, so they are removed before anything is shown.
 *
 * @param {string} text - joined text.
 * @returns {string} text without tag-shaped markup.
 */
function stripMarkup(text) {
  return String(text ?? "").replace(/<\/?[a-zA-Z][^>]{0,120}>/gu, " ").replace(/[ \t]{2,}/gu, " ").trim();
}

/**
 * `POST /summary/request` — ask the scheduler for one summary. The answer is
 * always a verdict, never a summary: the next snapshot carries the result.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} queued, or a skip reason.
 */
async function summaryRequestRoute(runtime, request) {
  const body = await readJsonBody(request);
  const session = await runtime.session(requiredField(body, "session"));

  assertProject(session, request);
  if (session.archived === true) return failure("read-only", "已保存的会话只可查看", 409);
  const verdict = await runtime.requestSummary(session, { manual: true });
  return json(verdict, 200, HEADERS);
}

/**
 * Ask about one round, or read the questions already answered about it.
 *
 * The answer is produced on request and nowhere else: no timer, no queue, and
 * no session state touched. An archived round is answerable for the same
 * reason: reading a record is not resuming it.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - GET with `session`/`roundId`, or POST with a question.
 * @returns {Promise<Response>} verdict plus the thread.
 */
async function askRoute(runtime, request) {
  const url = new URL(request.url);
  // A question travels in the POST body, so the session has to be read from
  // the body too: looking only at the query string answered 403 for every ask.
  const body = request.method === "GET" ? null : await readJsonBody(request);
  const session = await runtime.session(String(url.searchParams.get("session") ?? body?.session ?? ""));

  assertProject(session, request);
  const roundId = url.searchParams.get("roundId") ?? String(body?.roundId ?? "");
  if (body === null) {
    return json({ kind: "thread", items: runtime.threadOf(session.id, roundId) }, 200, HEADERS);
  }
  const question = clip(String(body.question ?? "").trim(), LIMITS.question);
  if (question.length < 2) return failure("bad-request", "问题太短了", 400);
  return json(await runtime.askRound(session, roundId, question), 200, HEADERS);
}

/**
 * `POST /enable` — the per-session master switch. This side owns the decision:
 * every window reads the answer from the next snapshot, so two windows cannot
 * disagree, and switching off takes effect before this answer is written.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} the new state.
 */
async function enableRoute(runtime, request) {
  const body = await readJsonBody(request);
  const session = await runtime.session(requiredField(body, "session"));

  assertProject(session, request);
  if (session.archived === true) return failure("read-only", "已保存的会话只可查看", 409);
  if (typeof body.enabled !== "boolean") return failure("bad-request", "enabled is required", 400);
  const answer = await runtime.setEnabled(session, body.enabled);
  return json(
    {
      kind: "enable",
      enabled: answer.enabled,
      generation: answer.generation,
      throughSeq: answer.enabled ? (runtime.stateOf(session)?.lastSeq ?? -1) : -1
    },
    200,
    HEADERS
  );
}

/**
 * `POST /open` — open one delivered file in the system viewer.
 *
 * The path is the only thing the client sends, so it must be a deliverable the
 * current round recorded; anything else is refused rather than opened.
 *
 * @param {object} runtime - runtime wiring.
 * @param {Request} request - incoming request.
 * @returns {Promise<Response>} open acknowledgement.
 */
async function openRoute(runtime, request) {
  const body = await readJsonBody(request);
  const session = await runtime.session(requiredField(body, "session"));

  assertProject(session, request);
  const path = typeof body.path === "string" ? body.path : "";
  const url = typeof body.url === "string" ? body.url : "";
  const target = path !== "" ? path : url;
  if (target === "") return failure("bad-request", "path or url is required", 400);
  if (url !== "" && !/^https:\/\//u.test(url)) return failure("bad-request", "url must be https", 400);
  const state = runtime.stateOf(session);
  // A folded session keeps its earlier turns outside the current/settled pair,
  // and those rounds expose the same delivered files. Accept any of them.
  const folded = Array.isArray(state?.recentRounds) ? state.recentRounds : [];
  const rounds = [state?.round, state?.settled?.round, ...folded].filter(
    (round) => round !== null && round !== undefined
  );
  const known = rounds.some((round) =>
    (Array.isArray(round.facts) ? round.facts : []).some(
      (fact) =>
        fact.kind === "deliverable" &&
        ((path !== "" && (Array.isArray(fact.files) ? fact.files : []).includes(path)) ||
          (url !== "" && fact.url === url))
    )
  );
  if (!known) return failure("bad-request", "unknown deliverable", 404);
  const opener = typeof runtime.openPath === "function" ? runtime.openPath : openPath;
  try {
    opener(target);
  } catch (error) {
    return failure("unavailable", "cannot open", 500);
  }
  return json({ kind: "open", opened: true }, 200, HEADERS);
}

/**
 * Hand a path to the desktop's own file handler.
 *
 * @param {string} target - absolute path already checked against a deliverable.
 */
function openPath(target) {
  // `open` returns as soon as the viewer is told about the file, so waiting for
  // the exit code is cheap and lets the route report a real failure.
  const result = spawnSync("open", [target], { stdio: "ignore" });
  if (result.error !== undefined || result.status !== 0) throw new Error("cannot open");
}
