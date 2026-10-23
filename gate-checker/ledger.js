import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isRecord, parseJsonObject } from "./predicates.js";

export const LEDGER_PATH = process.env.OMP_GATE_LEDGER ||
  resolvePath(homedir(), ".omp/gate-checker/ledger.jsonl");

/**
 * @cc [label:product] gate-ledger-retention
 * Retains the current file and one older generation, capped at 16 MiB each
 * except for a single oversized record. Appends never rewrite existing records.
 */
export function appendJsonLine(record, path, options = {}) {
  const line = `${JSON.stringify(record)}\n`;
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  mkdirSync(dirname(path), { recursive: true });
  try {
    const size = statSync(path).size;
    if (size > 0 && size + Buffer.byteLength(line) > maxBytes) renameSync(path, `${path}.1`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  appendFileSync(path, line, "utf8");
}

/** Reads retained generations oldest first without loading an entire file string. */
export function* readJsonLines(path) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const source of [`${path}.1`, path]) {
    let fd;
    try {
      fd = openSync(source, "r");
      const decoder = new StringDecoder("utf8");
      let pending = "";
      for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
        pending += decoder.write(buffer.subarray(0, size));
        let start = 0;
        let end;
        while ((end = pending.indexOf("\n", start)) !== -1) {
          const record = parseJsonObject(pending.slice(start, end));
          if (isRecord(record)) yield record;
          start = end + 1;
        }
        pending = pending.slice(start);
      }
      const record = parseJsonObject(pending + decoder.end());
      if (isRecord(record)) yield record;
    } catch {
      // A missing or unreadable generation does not discard records already read.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export function append(event, fields, path = LEDGER_PATH, options = {}) {
  try {
    appendJsonLine({ ts: new Date().toISOString(), event, ...fields }, path, options);
  } catch {}
}

export function read(path = LEDGER_PATH) {
  return Array.from(readJsonLines(path));
}

const increment = (table, key) => { table[key] = (table[key] || 0) + 1; };

export function summarize(records) {
  const byRule = {};
  const inlineByRule = {};
  const releasedByReason = {};
  let chains = 0;
  let capHits = 0;
  let resolved = 0;
  let releasedWithFailures = 0;
  let continuations = 0;
  let inlineFlags = 0;
  let no_git_runs = 0;
  for (const record of records) {
    if (record.event === "gate_eval") {
      for (const rule of Array.isArray(record.rules) ? record.rules : []) increment(byRule, rule);
      if (record.forced) continuations++;
    } else if (record.event === "inline_flag") {
      inlineFlags++;
      increment(inlineByRule, String(record.rule ?? "unknown"));
    } else if (record.event === "chain_end") {
      chains++;
      if (record.outcome === "resolved") resolved++;
      if (record.outcome === "released_with_failures") {
        releasedWithFailures++;
        const reason = String(record.release_reason ?? "unknown");
        increment(releasedByReason, reason);
        if (reason === "continuation_cap") capHits++;
      }
    } else if (record.event === "no_git") {
      no_git_runs++;
    }
  }
  return {
    chains, resolved, capHits, capHitRate: chains ? capHits / chains : 0,
    continuations, releasedWithFailures, releasedByReason, inlineFlags,
    no_git_runs, byRule, inlineByRule,
  };
}
