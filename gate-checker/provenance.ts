import type { Provenance, SubagentReport, ToolDetails } from "./contract.ts";
import { textOf } from "./contract.ts";

const manifestOpen = "<changed-files>";
const manifestClose = "</changed-files>";
const manifestJsonKeys = ["changed", "changedFiles", "changed_files", "manifest"];

/**
 * @cc [label:ceiling] gate.child-contract-system-prompt
 * Every sub agent's system prompt carries these instructions while the gate is enabled, whatever its task.
 * The contract rides the child's system prompt, not the parent's task arguments: a rewritten argument
 * persists in parent history, the model copies it into later spawns, and it compounds.
 * until: omp can send instructions to child agents only.
 */
const childInstructions = [
  "[GATE CHECKER] your report MUST end with this exact block, listing every file you changed, one path per line:",
  manifestOpen,
  "path/to/file.ts",
  manifestClose,
  "If you changed no files, emit the block empty — that is a valid answer. The listed paths are checked against the real diff, so list exactly what you changed: no more, no less.",
  `If your output is JSON, put the same list in a ${manifestJsonKeys.join("/")} field instead — an empty array is the valid answer for a read-only task.`,
  "",
  `Also: (1) do not leave forbidden markers (${"TO" + "DO"}: implement, ${"FIX" + "ME"}:, ${"Not" + "ImplementedError"}, unfinished comments) in lines you add; (2) do not claim test results you did not produce — the bash log is checked; (3) if you commit, use the git-commit skill script, not raw git commit.`,
  "",
  '(4) optional: log friction by writing JSON args (your assigned id, goal, complaint, type, severity, evidence) to `xd://record_frustration` — papercuts count even when nothing failed: confusing docs, dead ends, awkward tool output. use type "none" only when the whole session was friction-free; it requires complaint "none" and severity "low".',
  "",
].join("\n");

const isText = (value: unknown): value is string =>
  Object.prototype.toString.call(value) === "[object String]";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === "[object Object]";

function manifestLines(raw: string): string[] {
  return raw
    .replace(/\\r\\n|\\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^[-*]\s*/, "")
        .replace(/^`|`$/g, "")
        .trim(),
    )
    .filter((line) => line && line.toLowerCase() !== "none");
}

function manifestFromLiteral(text: string): string[] | null {
  const open = text.lastIndexOf(manifestOpen);
  if (open < 0) return null;
  const close = text.indexOf(manifestClose, open);
  return close < 0 ? null : manifestLines(text.slice(open + manifestOpen.length, close));
}

function manifestValue(value: unknown): string[] | null {
  if (value === null) return [];
  if (Array.isArray(value))
    return value
      .filter(isText)
      .map((item) => item.trim())
      .filter(Boolean);
  if (!isText(value)) return null;
  const literal = manifestFromLiteral(value);
  if (literal !== null) return literal;
  const lines = manifestLines(value);
  return lines.length &&
    lines.every(
      (path) => !/\s/.test(path) && (path.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(path)),
    )
    ? lines
    : null;
}

function findManifest(node: unknown, depth: number): string[] | null {
  if (depth > 8) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findManifest(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  const entries = Object.entries(node);
  for (const [key, value] of entries) {
    if (!manifestJsonKeys.includes(key)) continue;
    const found = manifestValue(value);
    if (found !== null) return found;
  }
  for (const [, value] of entries) {
    const found = findManifest(value, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function extractManifest(text: string): string[] | null {
  const literal = manifestFromLiteral(text);
  if (literal !== null) return literal;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const open = text.indexOf("{");
    const close = text.lastIndexOf("}");
    if (open < 0 || close <= open) return null;
    try {
      parsed = JSON.parse(text.slice(open, close + 1));
    } catch {
      return null;
    }
  }
  return findManifest(parsed, 0);
}

function fromDetails(details: ToolDetails | undefined): SubagentReport[] {
  const reports: SubagentReport[] = [];
  if (!isRecord(details) || !Array.isArray(details.results)) return reports;
  for (const result of details.results) {
    if (!isRecord(result) || !isText(result.id)) continue;
    const report = String(result.output ?? "");
    const structured = isRecord(result.structuredOutput) ? result.structuredOutput.data : undefined;
    const manifest = structured === undefined ? null : extractManifest(JSON.stringify(structured));
    reports.push({ id: result.id, report, manifest: manifest ?? extractManifest(report) });
  }
  return reports;
}

function fromEvent(payload: unknown): SubagentReport | null {
  if (
    !isRecord(payload) ||
    !isText(payload.id) ||
    !isRecord(payload.event) ||
    payload.event.type !== "message_end" ||
    !isRecord(payload.event.message) ||
    payload.event.message.role !== "assistant"
  )
    return null;
  const { content } = payload.event.message;
  const report = Array.isArray(content)
    ? content
        .filter((item) => isRecord(item) && item.type === "text")
        .map((item) => String(item.text ?? ""))
        .join("\n")
    : textOf(content ?? "");
  return report ? { id: payload.id, report, manifest: extractManifest(report) } : null;
}

export const provenance: Provenance = {
  childInstructions,
  fromDetails,
  fromEvent,
  merge(reports, incoming) {
    const index = reports.findIndex(({ id }) => id === incoming.id);
    if (index < 0) return [...reports, incoming];
    const current = reports[index];
    const merged = reports.slice();
    merged[index] = {
      id: incoming.id,
      report: incoming.report === "" ? current.report : incoming.report,
      manifest: incoming.manifest ?? current.manifest,
    };
    return merged;
  },
};
