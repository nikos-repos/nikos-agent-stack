import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type {
  CreateFrustrations,
  FrustrationRecord,
  Frustrations,
  StoredFrustration,
} from "./contract.ts";
import { appendJsonLine, parseJsonObject, readJsonLines } from "./ledger.ts";

const fixedTypes = [
  "tooling",
  "environment",
  "requirements",
  "workflow",
  "test",
  "dependency",
  "performance",
  "other",
  "none",
];
const fixedSeverities = ["low", "medium", "high", "blocker"];

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isTimestamp(value: unknown): value is string {
  return nonempty(value) && Number.isFinite(Date.parse(value));
}

const loadTaxonomy: Frustrations["taxonomy"] = (repoRoot) => {
  const types = [...fixedTypes];
  const severities = [...fixedSeverities];
  if (repoRoot) {
    const path = resolve(repoRoot, ".omp/gates-frustrations.json");
    let data: Record<string, unknown> | null;
    try {
      data = parseJsonObject(readFileSync(path, "utf8"));
      if (!data) throw new Error(`${path}: frustration taxonomy must contain a JSON object`);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return { types, severities };
      throw error;
    }
    for (const [key, values] of [
      ["types", types],
      ["severities", severities],
    ] as const) {
      const extensions = data[key];
      if (!Array.isArray(extensions)) continue;
      for (const value of extensions) {
        if (nonempty(value) && !values.includes(value)) values.push(value);
      }
    }
  }
  return { types, severities };
};

function validEvidence(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  if (evidence.kind === "gate") return nonempty(evidence.event_id) && nonempty(evidence.rule);
  if (evidence.kind === "snapshot") {
    return (
      nonempty(evidence.path) &&
      typeof evidence.line === "number" &&
      Number.isInteger(evidence.line) &&
      evidence.line > 0 &&
      nonempty(evidence.digest) &&
      nonempty(evidence.claim)
    );
  }
  return (
    evidence.kind === "command" &&
    nonempty(evidence.command) &&
    Number.isInteger(evidence.exit_code) &&
    typeof evidence.output === "string"
  );
}

function taxonomyRoot(record: Record<string, unknown>, repoRoot: string | null): string | null {
  if (nonempty(repoRoot)) return repoRoot;
  return nonempty(record.repo_root) ? record.repo_root : null;
}

function validStoredRecord(
  record: Record<string, unknown>,
  repoRoot: string | null,
): record is StoredFrustration {
  if (
    !isTimestamp(record.ts) ||
    !nonempty(record.request_id) ||
    !nonempty(record.agent_id) ||
    !nonempty(record.session_file) ||
    !nonempty(record.session_id) ||
    !nonempty(record.primary_goal) ||
    !nonempty(record.complaint) ||
    !nonempty(record.type) ||
    !nonempty(record.severity) ||
    !Array.isArray(record.evidence) ||
    !record.evidence.length
  )
    return false;
  if (record.source !== undefined && record.source !== "agent" && record.source !== "auto")
    return false;
  const [evidence]: unknown[] = record.evidence;
  if (
    record.type === "none" &&
    (record.complaint !== "none" ||
      record.severity !== "low" ||
      record.evidence.length !== 1 ||
      typeof evidence !== "object" ||
      evidence === null ||
      Array.isArray(evidence) ||
      !("kind" in evidence) ||
      evidence.kind !== "gate" ||
      !("rule" in evidence) ||
      evidence.rule !== "clean_turn")
  )
    return false;
  const taxonomy = loadTaxonomy(repoRoot);
  return (
    taxonomy.types.includes(record.type) &&
    taxonomy.severities.includes(record.severity) &&
    record.evidence.every(validEvidence)
  );
}

function validationError(error: string) {
  return { ok: false, stage: "validation", error } as const;
}

const validateRecord: Frustrations["record"] = (input, trusted) => {
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input))
      return validationError("record must be an object");
    const { sessionFile, sessionId, requestId, cwd } = trusted;
    if (!nonempty(sessionFile)) return validationError("session_file is required");
    if (!nonempty(sessionId)) return validationError("session_id is required");
    const fields = input as Record<string, unknown>;
    const { agent_id: agentId, primary_goal: primaryGoal, complaint, type, severity } = fields;
    const evidence =
      type === "none"
        ? [{ kind: "gate", event_id: randomUUID(), rule: "clean_turn" }]
        : fields.evidence;
    if (!nonempty(agentId)) return validationError("agent_id is required");
    if (!nonempty(primaryGoal)) return validationError("primary_goal is required");
    if (!nonempty(complaint)) return validationError("complaint is required");
    if (!nonempty(type)) return validationError("type is required");
    if (!nonempty(severity)) return validationError("severity is required");
    const repoRoot = taxonomyRoot(fields, trusted.repoRoot);
    const taxonomy = loadTaxonomy(repoRoot);
    if (!taxonomy.types.includes(type))
      return validationError(`type "${type}" is not in the taxonomy`);
    if (!taxonomy.severities.includes(severity))
      return validationError(`severity "${severity}" is not in the taxonomy`);
    if (type === "none" && complaint !== "none")
      return validationError('type "none" requires complaint "none"');
    if (type === "none" && severity !== "low")
      return validationError('type "none" requires severity "low"');
    if (!Array.isArray(evidence) || !evidence.length)
      return validationError("at least one evidence entry is required");
    if (!evidence.every(validEvidence)) return validationError("invalid evidence entry");
    if (!nonempty(requestId)) return validationError("request_id is required");
    const ts = fields.ts === undefined ? new Date().toISOString() : fields.ts;
    if (!isTimestamp(ts)) return validationError("ts must be a valid timestamp");
    const record: FrustrationRecord = {
      ts,
      request_id: requestId,
      session_file: sessionFile,
      session_id: sessionId,
      agent_id: agentId,
      primary_goal: primaryGoal,
      complaint,
      type,
      severity,
      evidence,
      source: "agent",
    };
    if (nonempty(repoRoot)) record.repo_root = repoRoot;
    if (typeof cwd === "string") record.cwd = cwd;
    return validStoredRecord(record, repoRoot)
      ? { ok: true, record }
      : validationError("record is incomplete");
  } catch (error) {
    return validationError(error instanceof Error ? error.message : String(error));
  }
};

export const createFrustrations: CreateFrustrations = (env) => {
  const path =
    env.OMP_GATE_FRUSTRATIONS || resolve(homedir(), ".omp/gate-checker/frustrations.jsonl");
  return {
    path,
    taxonomy: loadTaxonomy,
    record(input, trusted) {
      const result = validateRecord(input, trusted);
      if (!result.ok) return result;
      try {
        const { record } = result;
        if (!validStoredRecord(record, taxonomyRoot(record, trusted.repoRoot))) {
          return { ok: false, stage: "append", error: "record must be complete and validated" };
        }
        appendJsonLine(record, path);
        return result;
      } catch (error) {
        return {
          ok: false,
          stage: "append",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    read(source = path) {
      const records: StoredFrustration[] = [];
      const malformedLines = readJsonLines(source, (record) => {
        if (validStoredRecord(record, taxonomyRoot(record, null))) records.push(record);
      });
      return { records, malformedLines };
    },
  };
};
