import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CreateReplay,
  type ReplayCase,
  type ReplayEvent,
  type ReplayPredicate,
  type ReplayRecord,
  type ReplayReport,
  type ReplayRule,
  type ReplayTrace,
  type Unknown,
  isUnknown,
  textOf,
} from "./contract.ts";

type StoredReplayRecord = Omit<ReplayRecord, "rule"> & { rule: string };
type TranscriptCache = Map<string, string[] | Unknown>;
type TranscriptMessage = {
  role?: unknown;
  content?: unknown;
  isError?: unknown;
  toolCallId?: unknown;
};
type TranscriptItem = {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  arguments?: unknown;
  id?: unknown;
};

function unknown(reason: string): Unknown {
  return { state: "unknown", reason };
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function transcriptLines(path: string): string[] | Unknown {
  try {
    return readFileSync(path, "utf8").split("\n");
  } catch (error) {
    return unknown(String(error));
  }
}

function messageText(content: readonly (TranscriptItem | null)[]): string {
  const text: string[] = [];
  for (const item of content) {
    if (item?.type === "text" && typeof item.text === "string") text.push(item.text);
  }
  return text.join("\n");
}

/**
 * @cc [label:product] gate-replay-trace
 * A case selects an assistant line in a request, not a tool call ID. The predicate can
 * judge every call on that line. `isError` only records a matching error observed by the
 * case line; false is not proof of success.
 */
function readTrace(c: ReplayCase, transcripts: TranscriptCache): ReplayTrace | Unknown {
  let lines = transcripts.get(c.transcript);
  if (!lines) {
    lines = transcriptLines(c.transcript);
    transcripts.set(c.transcript, lines);
  }
  if (isUnknown(lines)) return lines;
  if (!Number.isSafeInteger(c.line) || c.line < 1 || c.line > lines.length)
    return unknown(`no transcript entry at line ${c.line}`);

  const events: ReplayEvent[] = [];
  const errors = new Set<string>();
  let finalText = "";
  for (let line = c.line; line > 0; line--) {
    const entry = parseJsonObject(lines[line - 1]);
    if (!entry) return unknown(`invalid transcript entry at line ${line}`);
    const message =
      entry.type === "message"
        ? (entry.message as TranscriptMessage | null | undefined)
        : undefined;
    const content = message?.content;
    if (line === c.line) {
      if (
        message?.role !== "assistant" ||
        !Array.isArray(content) ||
        !content.some(
          (item: TranscriptItem | null) =>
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
      const call: TranscriptItem | null = content[i];
      if (call?.type !== "toolCall") continue;
      const { name, arguments: input, id } = call;
      if (!nonempty(name) || typeof input !== "object" || input === null || Array.isArray(input))
        return unknown(`invalid tool call at line ${line}`);
      events.push({
        line,
        toolName: name,
        input: input as Record<string, unknown>,
        isError: typeof id === "string" && errors.has(id),
      });
    }
  }
  return unknown("no user message starts the request");
}

/**
 * @cc [label:product] gate-replay-report
 * Every case for the selected rule is counted once. Unknown is never a pass,
 * and an unregistered predicate cannot earn a pass.
 */
async function runCases(
  rule: ReplayRule,
  cases: ReplayCase[],
  predicate: ReplayPredicate | undefined,
): Promise<ReplayReport> {
  const report: ReplayReport = {
    rule,
    caught: 0,
    allowed: 0,
    missed: [],
    wronglyBlocked: [],
    unevaluable: predicate ? [] : cases,
  };
  if (!predicate) return report;
  const transcripts: TranscriptCache = new Map();
  for (const c of cases) {
    const trace = readTrace(c, transcripts);
    const verdict = isUnknown(trace) ? undefined : await predicate(trace, c);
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
 * fail the read; partial publications are never accepted as a list of records.
 */
function readRecords(path: string): StoredReplayRecord[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: unknown = JSON.parse(raw);
  if (
    !Array.isArray(records) ||
    !records.every((value: unknown): value is StoredReplayRecord => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const record = value as Record<string, unknown>;
      return (
        nonempty(record.rule) &&
        typeof record.ruleHash === "string" &&
        /^[a-f0-9]{64}$/.test(record.ruleHash) &&
        nonempty(record.at) &&
        typeof record.caught === "number" &&
        Number.isSafeInteger(record.caught) &&
        record.caught >= 0
      );
    })
  )
    throw new Error(`${path}: invalid replay records`);
  return records;
}

function sourceHash(file: URL): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function readCases(rule: ReplayRule, path: string): ReplayCase[] {
  const lines = readFileSync(path, "utf8").split("\n");
  const cases: ReplayCase[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    if (i === lines.length - 1 && lines[i] === "") continue;
    const c = parseJsonObject(lines[i]);
    if (
      c?.rule !== rule ||
      !nonempty(c.transcript) ||
      typeof c.line !== "number" ||
      !Number.isSafeInteger(c.line) ||
      c.line < 1 ||
      (c.expect !== "catch" && c.expect !== "allow")
    )
      throw new Error(`${path}:${i + 1}: invalid replay case for ${rule}`);
    const key = JSON.stringify([c.rule, c.transcript, c.line]);
    if (seen.has(key)) throw new Error(`${path}:${i + 1}: repeated replay case for ${rule}`);
    seen.add(key);
    cases.push(c as ReplayCase);
  }
  if (!cases.length) throw new Error(`${path}: no replay cases for ${rule}`);
  return cases;
}

/**
 * @cc [label:product] gate-replay-records
 * Concurrent replay runs are last-writer-wins: a person can rerun a rule to
 * restore a lost record.
 */
function saveRecords(path: string, records: StoredReplayRecord[]): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export const createReplay: CreateReplay = (env, catalog) => {
  const directory = env.OMP_GATE_REPLAY || join(homedir(), ".omp/gate-checker/replay");
  const recordsPath = join(directory, "records.json");

  return {
    recordsPath,
    /**
     * @cc [label:product] gate-replay-command
     * The caller passes a validated rule name. An invalid case file does not change
     * evidence; a failed evaluation invalidates only the selected rule's record.
     *
     * @cc [label:product] gate-replay-predicate-source
     * The loader receives the hash of the bytes it must evaluate. The published hash
     * identifies those bytes only if the source still matches after evaluation.
     */
    async run(rule, io, path = join(directory, "cases", `${rule}.jsonl`)) {
      let cases: ReplayCase[];
      try {
        cases = readCases(rule, path);
      } catch (error) {
        io.err(`replay: ${String(error)}`);
        return { report: null, code: 2 };
      }

      const entry = catalog.get(rule);
      let before: string | undefined;
      try {
        if (!entry) throw new Error(`no rule source for ${rule}`);
        before = sourceHash(entry.source);
      } catch (error) {
        io.err(`replay source: ${String(error)}`);
      }

      let predicate: ReplayPredicate | undefined;
      if (entry && before) {
        try {
          predicate = await entry.load(before);
        } catch (error) {
          io.err(`replay predicate: ${String(error)}`);
        }
      }
      const report = await runCases(rule, cases, predicate);
      const { caught, allowed, missed, wronglyBlocked, unevaluable } = report;
      io.out(
        `replay ${rule}: ${caught} caught, ${allowed} allowed, ${missed.length} missed, ${wronglyBlocked.length} wrongly blocked, ${unevaluable.length} unevaluable`,
      );
      const failures = [
        ["missed", missed],
        ["wrongly blocked", wronglyBlocked],
        ["unevaluable", unevaluable],
      ] as const;
      for (const [label, failedCases] of failures) {
        for (const c of failedCases)
          io.out(`  ${label}: ${c.transcript}:${c.line} (expected ${c.expect})`);
      }
      if (!caught) io.out("  missing caught case");
      if (!allowed) io.out("  missing allowed case");

      try {
        const records = readRecords(recordsPath);
        const remaining = records.filter((record) => record.rule !== rule);
        let evaluatedHash: string | undefined;
        if (
          entry &&
          before &&
          caught &&
          allowed &&
          !missed.length &&
          !wronglyBlocked.length &&
          !unevaluable.length
        ) {
          try {
            if (sourceHash(entry.source) === before) evaluatedHash = before;
            else io.err(`replay: rule's source changed during the run: ${rule}`);
          } catch (error) {
            io.err(`replay source: ${String(error)}`);
          }
        }
        if (evaluatedHash) {
          const record: ReplayRecord = {
            rule,
            ruleHash: evaluatedHash,
            at: new Date().toISOString(),
            caught,
          };
          remaining.push(record);
          saveRecords(recordsPath, remaining);
          return { report, code: 0 };
        }
        if (remaining.length !== records.length) {
          if (remaining.length) saveRecords(recordsPath, remaining);
          else rmSync(recordsPath, { force: true });
          io.out(`  removed stale record for ${rule}`);
        }
      } catch (error) {
        io.err(`replay records: ${String(error)}`);
      }
      return { report, code: 1 };
    },

    /**
     * @cc [label:product] gate-replay-rule-hashes
     * Hashes use the owning file's bytes, not the replay wrapper or the caller's cwd.
     * A source read failure cannot make a previous record current.
     */
    standing() {
      let records: StoredReplayRecord[];
      try {
        records = readRecords(recordsPath);
      } catch (error) {
        return unknown(
          `replay records could not be read; families graded block will warn: ${textOf(error)}`,
        );
      }
      try {
        const current = new Set<ReplayRule>();
        const hashes = new Map<string, string>();
        for (const [rule, { source }] of catalog) {
          let hash = hashes.get(source.href);
          if (hash === undefined) {
            hash = sourceHash(source);
            hashes.set(source.href, hash);
          }
          if (records.some((record) => record.rule === rule && record.ruleHash === hash))
            current.add(rule);
        }
        return { current };
      } catch (error) {
        return unknown(
          `replay rule hashes could not be read; families graded block will warn: ${textOf(error)}`,
        );
      }
    },
  };
};
