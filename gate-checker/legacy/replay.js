import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { RULE_SOURCE } from "./config.js";
import { isRecord, nonempty, parseJsonObject } from "./predicates.js";

/** @typedef {import("./contract.ts").ReplayCase} ReplayCase */
/** @typedef {import("./contract.ts").ReplayEvent} ReplayEvent */
/** @typedef {import("./contract.ts").ReplayExpect} ReplayExpect */
/** @typedef {import("./contract.ts").ReplayPredicate} ReplayPredicate */
/** @typedef {import("./contract.ts").ReplayRecord} ReplayRecord */
/** @typedef {import("./contract.ts").ReplayReport} ReplayReport */
/** @typedef {import("./contract.ts").ReplayTrace} ReplayTrace */
/** @typedef {import("./contract.ts").Unknown} Unknown */
/** @typedef {Map<string, string[] | Unknown>} TranscriptCache */

function replayDir() {
  return process.env.OMP_GATE_REPLAY || join(homedir(), ".omp/gate-checker/replay");
}

/** @returns {Unknown} */
function unknown(reason) {
  return { state: "unknown", reason };
}

function transcriptLines(path) {
  try {
    return readFileSync(path, "utf8").split("\n");
  } catch (error) {
    return unknown(String(error));
  }
}

function messageText(content) {
  return content
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

/**
 * @cc [label:product] gate-replay-trace
 * A case selects an assistant line in a request, not a tool call ID. Judge every
 * call of the rule's tool on that line; any catch wins. `isError` only records
 * a matching error observed by the case line; false is not proof of success.
 * @param {ReplayCase} c
 * @param {TranscriptCache} [transcripts]
 * @returns {ReplayTrace | Unknown}
 */
export function readTrace(c, transcripts) {
  const path = c.transcript;
  let lines = transcripts?.get(path);
  if (!lines) {
    lines = transcriptLines(path);
    transcripts?.set(path, lines);
  }
  if (!Array.isArray(lines)) return lines;
  if (!Number.isSafeInteger(c.line) || c.line < 1 || c.line > lines.length)
    return unknown(`no transcript entry at line ${c.line}`);

  /** @type {ReplayEvent[]} */
  const events = [];
  const errors = new Set();
  let finalText = "";
  for (let line = c.line; line > 0; line--) {
    const entry = parseJsonObject(lines[line - 1]);
    if (!entry) return unknown(`invalid transcript entry at line ${line}`);
    const message = entry.type === "message" ? entry.message : null;
    const content = message?.content;
    if (line === c.line) {
      if (
        message?.role !== "assistant" ||
        !Array.isArray(content) ||
        !content.some(
          (item) =>
            item?.type === "toolCall" || (item?.type === "text" && typeof item.text === "string"),
        )
      )
        return unknown("case line is not an assistant tool call or text");
      finalText = messageText(content);
    }
    if (message?.role === "user") {
      if (typeof content === "string")
        return { prompt: content, events: events.reverse(), finalText };
      if (!Array.isArray(content)) return unknown(`invalid user message at line ${line}`);
      return { prompt: messageText(content), events: events.reverse(), finalText };
    }
    if (
      message?.role === "toolResult" &&
      message.isError === true &&
      typeof message.toolCallId === "string"
    )
      errors.add(message.toolCallId);
    if (message?.role !== "assistant") continue;
    if (!Array.isArray(content)) return unknown(`invalid assistant message at line ${line}`);
    for (let i = content.length - 1; i >= 0; i--) {
      const call = content[i];
      if (call?.type !== "toolCall") continue;
      if (!nonempty(call.name) || !isRecord(call.arguments))
        return unknown(`invalid tool call at line ${line}`);
      events.push({
        line,
        toolName: call.name,
        input: call.arguments,
        isError: errors.has(call.id),
      });
    }
  }
  return unknown("no user message starts the request");
}

/**
 * @param {ReplayTrace} trace
 * @param {ReplayCase} c
 * @param {string} toolName
 * @param {(input: ReplayEvent["input"]) => ReplayExpect | Unknown} judge
 * @returns {ReplayExpect | Unknown}
 */
function judgeCalls(trace, c, toolName, judge) {
  let result;
  for (let i = trace.events.length - 1; i >= 0; i--) {
    const event = trace.events[i];
    if (event.line !== c.line) break;
    if (
      event.toolName !== toolName &&
      !(toolName === "ncm" && event.toolName === "write" && event.input.path === "xd://ncm")
    )
      continue;
    let input = event.input;
    let verdict;
    if (event.toolName === "write") {
      try {
        input = JSON.parse(input.content);
      } catch {
        verdict = unknown("xd://ncm content is not valid JSON");
      }
    }
    verdict ??= judge(input);
    if (verdict === "catch") return verdict;
    if (result === undefined || verdict !== "allow") result = verdict;
  }
  return result ?? unknown(`no ${toolName} call at the case line`);
}

/**
 * @cc [label:product] gate-replay-predicate-source
 * Each loader imports the rule's function after the caller hashed its source file, under a specifier
 * that carries that hash, so the runtime reads the file again instead of reusing a module loaded
 * earlier in the process. With the second hash taken after evaluation, a record's hash names the
 * bytes that judged the cases, or no record is written.
 * @type {Map<string, (hash: string) => Promise<ReplayPredicate>>}
 */
const predicates = new Map([
  [
    "raw_commit",
    async (hash) => {
      const { rawCommitIn } = await import(`./predicates.js?replay=${hash}`);
      return (trace, c) =>
        judgeCalls(trace, c, "bash", ({ command }) =>
          typeof command !== "string"
            ? unknown("bash call lacks a command")
            : rawCommitIn(command)
              ? "catch"
              : "allow",
        );
    },
  ],
  [
    "ncm_admit",
    async (hash) => {
      const { admit } = await import(`../../n-code-mode/ncm.ts?replay=${hash}`);
      return (trace, c) =>
        judgeCalls(trace, c, "ncm", (input) => (admit(input).ok ? "allow" : "catch"));
    },
  ],
]);

/**
 * @cc [label:product] gate-replay-report
 * Every case for the selected rule is counted once. Unknown is never a pass,
 * and an unregistered predicate cannot earn a pass.
 * @param {ReplayPredicate | undefined} predicate
 * @param {ReplayCase[]} cases
 * @param {(c: ReplayCase, transcripts: TranscriptCache) => ReplayTrace | Unknown} [read]
 * @returns {ReplayReport}
 */
export function runCases(predicate, cases, read = readTrace) {
  /** @type {ReplayReport} */
  const report = {
    rule: cases[0]?.rule ?? "",
    caught: 0,
    allowed: 0,
    missed: [],
    wronglyBlocked: [],
    unevaluable: [],
  };
  /** @type {TranscriptCache} */
  const transcripts = new Map();
  for (const c of cases) {
    const trace = predicate ? read(c, transcripts) : null;
    const verdict = predicate && trace && !("state" in trace) ? predicate(trace, c) : null;
    if (verdict === "catch") {
      if (c.expect === "catch") report.caught++;
      else report.wronglyBlocked.push(c);
    } else if (verdict === "allow") {
      if (c.expect === "allow") report.allowed++;
      else report.missed.push(c);
    } else report.unevaluable.push(c);
  }
  return report;
}

/**
 * @cc [label:product] gate-replay-records-read
 * Only an absent record file means no evidence. Invalid or unreadable records
 * throw; readers never treat a partial publication as a list of records.
 * @returns {ReplayRecord[]}
 */
export function readRecords(path = join(replayDir(), "records.json")) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = JSON.parse(raw);
  if (
    !Array.isArray(records) ||
    records.some(
      (record) =>
        !isRecord(record) ||
        !nonempty(record.rule) ||
        typeof record.ruleHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.ruleHash) ||
        !nonempty(record.at) ||
        !Number.isSafeInteger(record.caught) ||
        record.caught < 0,
    )
  )
    throw new Error(`${path}: invalid replay records`);
  return records;
}

function sourceHash(file) {
  return createHash("sha256")
    .update(readFileSync(new URL(file, import.meta.url)))
    .digest("hex");
}

/**
 * @cc [label:product] gate-replay-rule-hashes
 * Hashes use the owning file's bytes, not the replay wrapper or the caller's cwd.
 * A source read failure cannot make a previous record current.
 * @returns {Map<string, string>}
 */
export function ruleHashes() {
  const hashes = new Map();
  const files = new Map();
  for (const [rule, file] of Object.entries(RULE_SOURCE)) {
    let hash = files.get(file);
    if (hash === undefined) {
      hash = sourceHash(file);
      files.set(file, hash);
    }
    hashes.set(rule, hash);
  }
  return hashes;
}

/** @returns {ReplayCase[]} */
function readCases(rule, path) {
  const lines = readFileSync(path, "utf8").split("\n");
  const cases = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (i === lines.length - 1 && lines[i] === "") continue;
    const c = parseJsonObject(lines[i]);
    if (
      c?.rule !== rule ||
      !nonempty(c.transcript) ||
      !Number.isSafeInteger(c.line) ||
      c.line < 1 ||
      (c.expect !== "catch" && c.expect !== "allow")
    )
      throw new Error(`${path}:${i + 1}: invalid replay case for ${rule}`);
    const key = JSON.stringify([c.rule, c.transcript, c.line]);
    if (seen.has(key)) throw new Error(`${path}:${i + 1}: repeated replay case for ${rule}`);
    seen.add(key);
    cases.push(c);
  }
  if (!cases.length) throw new Error(`${path}: no replay cases for ${rule}`);
  return cases;
}

/**
 * @cc [label:product] gate-replay-records
 * Concurrent replay runs are last-writer-wins: a person can rerun a rule to
 * restore a lost record.
 * @param {ReplayRecord[]} records
 */
function saveRecords(path, records) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * @cc [label:product] gate-replay-command
 * The CLI passes a validated rule name. An invalid case file does not change
 * evidence; a failed evaluation invalidates only the selected rule's record.
 * @param {string} rule
 * @returns {Promise<0 | 1 | 2>}
 */
export async function replay(rule, path = join(replayDir(), "cases", `${rule}.jsonl`)) {
  let cases;
  try {
    cases = readCases(rule, path);
  } catch (error) {
    console.error(`replay: ${String(error)}`);
    return 2;
  }

  const file = Object.hasOwn(RULE_SOURCE, rule) ? RULE_SOURCE[rule] : undefined;
  let before;
  try {
    if (!file) throw new Error(`no rule source for ${rule}`);
    before = sourceHash(file);
  } catch (error) {
    console.error(`replay source: ${String(error)}`);
  }

  let predicate;
  const load = predicates.get(rule);
  if (load && before) {
    try {
      predicate = await load(before);
    } catch (error) {
      console.error(`replay predicate: ${String(error)}`);
    }
  }
  const report = runCases(predicate, cases);
  const { caught, allowed, missed, wronglyBlocked, unevaluable } = report;
  console.log(
    `replay ${rule}: ${caught} caught, ${allowed} allowed, ${missed.length} missed, ${wronglyBlocked.length} wrongly blocked, ${unevaluable.length} unevaluable`,
  );
  /** @type {Array<[string, ReplayCase[]]>} */
  const failures = [
    ["missed", missed],
    ["wrongly blocked", wronglyBlocked],
    ["unevaluable", unevaluable],
  ];
  for (const [label, cases] of failures) {
    for (const c of cases)
      console.log(`  ${label}: ${c.transcript}:${c.line} (expected ${c.expect})`);
  }

  if (!caught) console.log("  missing caught case");
  if (!allowed) console.log("  missing allowed case");
  let passed =
    !!before &&
    !!caught &&
    !!allowed &&
    !missed.length &&
    !wronglyBlocked.length &&
    !unevaluable.length;
  const recordsPath = join(replayDir(), "records.json");
  try {
    const records = readRecords(recordsPath);
    const remaining = records.filter((record) => record.rule !== rule);
    if (passed && file) {
      try {
        if (sourceHash(file) !== before) {
          console.error(`replay: rule's source changed during the run: ${rule}`);
          passed = false;
        }
      } catch (error) {
        console.error(`replay source: ${String(error)}`);
        passed = false;
      }
    }
    if (passed && before) {
      remaining.push({ rule, ruleHash: before, at: new Date().toISOString(), caught });
      saveRecords(recordsPath, remaining);
      return 0;
    }
    if (remaining.length !== records.length) {
      if (remaining.length) saveRecords(recordsPath, remaining);
      else rmSync(recordsPath, { force: true });
      console.log(`  removed stale record for ${rule}`);
    }
  } catch (error) {
    console.error(`replay records: ${String(error)}`);
  }
  return 1;
}
