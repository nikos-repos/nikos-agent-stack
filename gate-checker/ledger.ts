import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { textOf } from "./contract.ts";
import type { CreateLedger, Ledger, LedgerRow } from "./contract.ts";

/**
 * @cc [label:product] gate-ledger-retention
 * Retains the current file and one older generation, capped at 16 MiB each
 * except for a single oversized record. Appends never rewrite existing records.
 */
export function appendJsonLine(record: object, path: string): void {
  const line = `${JSON.stringify(record)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    const size = statSync(path).size;
    if (size > 0 && size + Buffer.byteLength(line) > 16 * 1024 * 1024) {
      renameSync(path, `${path}.1`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  appendFileSync(path, line, "utf8");
}

export function parseJsonObject(text: string): LedgerRow | null {
  try {
    const value = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Visits retained records oldest first and returns the number of malformed lines skipped. */
export function readJsonLines(path: string, accept: (record: LedgerRow) => void): number {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let malformedLines = 0;
  for (const source of [`${path}.1`, path]) {
    let fd: number;
    try {
      fd = openSync(source, "r");
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    try {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      for (let size: number; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
        const chunk = decoder.write(buffer.subarray(0, size));
        let start = 0;
        for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
          const record = parseJsonObject(pending + chunk.slice(start, end));
          if (record === null) malformedLines++;
          else accept(record);
          pending = "";
          start = end + 1;
        }
        pending += chunk.slice(start);
      }
      pending += decoder.end();
      if (pending.length) {
        const record = parseJsonObject(pending);
        if (record === null) malformedLines++;
        else accept(record);
      }
    } finally {
      closeSync(fd);
    }
  }
  return malformedLines;
}

function increment(table: Record<string, number>, key: string): void {
  table[key] = (table[key] || 0) + 1;
}

const summarize: Ledger["summarize"] = ({ records, malformedLines }) => {
  const byRule: Record<string, number> = {};
  const inlineByRule: Record<string, number> = {};
  const releasedByReason: Record<string, number> = {};
  let chains = 0;
  let capHits = 0;
  let resolved = 0;
  let releasedWithFailures = 0;
  let continuations = 0;
  let inlineFlags = 0;
  let noGitRuns = 0;
  for (const record of records) {
    if (record.event === "gate_eval") {
      if (Array.isArray(record.rules)) {
        for (const rule of record.rules) increment(byRule, rule);
      }
      if (record.forced) continuations++;
    } else if (record.event === "inline_flag") {
      inlineFlags++;
      increment(inlineByRule, textOf(record.rule ?? "unknown"));
    } else if (record.event === "chain_end") {
      chains++;
      if (record.outcome === "resolved") resolved++;
      if (record.outcome === "released_with_failures") {
        releasedWithFailures++;
        const reason = textOf(record.release_reason ?? "unknown");
        increment(releasedByReason, reason);
        if (reason === "continuation_cap") capHits++;
      }
    } else if (record.event === "no_git") {
      noGitRuns++;
    }
  }
  return {
    chains,
    resolved,
    capHits,
    capHitRate: chains ? capHits / chains : 0,
    continuations,
    releasedWithFailures,
    releasedByReason,
    inlineFlags,
    no_git_runs: noGitRuns,
    byRule,
    inlineByRule,
    malformedLines,
  };
};

export const createLedger: CreateLedger = (env) => {
  const path = env.OMP_GATE_LEDGER || resolve(homedir(), ".omp/gate-checker/ledger.jsonl");
  return {
    path,
    append(event, fields) {
      appendJsonLine({ ts: new Date().toISOString(), event, ...fields }, path);
    },
    read(source = path) {
      const records: LedgerRow[] = [];
      const malformedLines = readJsonLines(source, (record) => {
        records.push(record);
      });
      return { records, malformedLines };
    },
    summarize,
  };
};
