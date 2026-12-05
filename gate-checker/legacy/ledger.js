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
import { dirname, resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseJsonObject } from "./predicates.js";

export function ledgerPath() {
  return process.env.OMP_GATE_LEDGER || resolvePath(homedir(), ".omp/gate-checker/ledger.jsonl");
}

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

/** Yields retained records oldest first, then returns the count of malformed lines skipped. */
export function* readJsonLines(path) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let malformedLines = 0;
  for (const source of [`${path}.1`, path]) {
    let fd;
    try {
      fd = openSync(source, "r");
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    try {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      for (let size; (size = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
        pending += decoder.write(buffer.subarray(0, size));
        let start = 0;
        let end;
        while ((end = pending.indexOf("\n", start)) !== -1) {
          const record = parseJsonObject(pending.slice(start, end));
          if (record === null) malformedLines++;
          else yield record;
          start = end + 1;
        }
        pending = pending.slice(start);
      }
      pending += decoder.end();
      if (pending.length) {
        const record = parseJsonObject(pending);
        if (record === null) malformedLines++;
        else yield record;
      }
    } finally {
      closeSync(fd);
    }
  }
  return malformedLines;
}

export function append(event, fields, path = ledgerPath(), options = {}) {
  appendJsonLine({ ts: new Date().toISOString(), event, ...fields }, path, options);
}

export function read(path = ledgerPath()) {
  const records = [];
  const lines = readJsonLines(path);
  for (let line = lines.next(); ; line = lines.next()) {
    if (line.done) return { records, malformedLines: line.value };
    records.push(line.value);
  }
}

const increment = (table, key) => {
  table[key] = (table[key] || 0) + 1;
};

export function summarize({ records, malformedLines }) {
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
    chains,
    resolved,
    capHits,
    capHitRate: chains ? capHits / chains : 0,
    continuations,
    releasedWithFailures,
    releasedByReason,
    inlineFlags,
    no_git_runs,
    byRule,
    inlineByRule,
    malformedLines,
  };
}
