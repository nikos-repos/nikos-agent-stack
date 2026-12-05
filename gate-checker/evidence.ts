import { isAbsolute, resolve } from "node:path";
import type { AddedLine, AddedMap, CreateEvidence, EvidenceSnapshot } from "./contract.ts";
import { SNAPSHOT_TAG } from "./contract.ts";
import { provenance } from "./provenance.ts";

function isWriteTool(toolName: string): toolName is "write" | "edit" {
  return toolName === "write" || toolName === "edit";
}

function diffAdditions(diff: string, fallbackPath: string): AddedMap {
  let lines: AddedLine[] | undefined = [];
  const added: AddedMap = new Map([[fallbackPath, lines]]);
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const header = raw.slice(4).trim();
      const path = header === "/dev/null" ? "" : header.replace(/^b\//, "");
      lines = path ? added.get(path) : undefined;
      if (path && !lines) {
        lines = [];
        added.set(path, lines);
      }
      continue;
    }
    if (raw.startsWith("@@")) {
      const match = raw.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (match) newLine = Number(match[1]);
      continue;
    }
    if (!lines) continue;
    if (raw.startsWith("+")) lines.push({ line: newLine++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) newLine++;
  }
  return added;
}

function freshEvidence(): EvidenceSnapshot & {
  snapshotTags: Set<string>;
  judgedChildren: Set<string>;
} {
  return {
    askedUser: false,
    wroteFiles: false,
    hadToolError: false,
    verifyPassed: false,
    snapshotTags: new Set(),
    subagents: [],
    judgedChildren: new Set(),
  };
}

export const createEvidence: CreateEvidence = () => {
  let state = freshEvidence();
  const flaggedDetails = new Set<string>();
  return {
    reset() {
      state = freshEvidence();
      flaggedDetails.clear();
    },
    observeCall({ toolName, input }, cwd) {
      if (toolName === "ask") state.askedUser = true;
      const { path } = input;
      if (!isWriteTool(toolName) || !path) return { writes: null };
      state.wroteFiles = true;
      return { writes: isAbsolute(path) ? path : resolve(cwd, input.cwd ?? "", path) };
    },
    observeResult({ toolName, input, text, details, isError }) {
      if (toolName === "read" || toolName === "edit") {
        SNAPSHOT_TAG.lastIndex = 0;
        for (let match = SNAPSHOT_TAG.exec(text); match; match = SNAPSHOT_TAG.exec(text))
          state.snapshotTags.add(match[2].toUpperCase());
      }
      if (isError) {
        state.hadToolError = true;
        return { added: null };
      }
      if (toolName === "task") {
        for (const report of provenance.fromDetails(details))
          state.subagents = provenance.merge(state.subagents, report);
        return { added: null };
      }
      const { path } = input;
      if (!isWriteTool(toolName) || !path) return { added: null };
      if (toolName === "edit" && details?.diff) return { added: diffAdditions(details.diff, path) };
      const content = toolName === "edit" ? input.newText : input.content;
      if (content === undefined) return { added: null };
      const lines = content.split("\n").map((text, index) => ({ line: index + 1, text }));
      return { added: new Map([[path, lines]]) };
    },
    setSubagents(reports) {
      state.subagents = reports;
    },
    markWrote() {
      state.wroteFiles = true;
    },
    setVerified(passed) {
      state.verifyPassed = passed;
    },
    markJudged(keys) {
      for (const key of keys) state.judgedChildren.add(key);
    },
    unflagged(findings) {
      return findings.filter(({ detail }) => {
        if (flaggedDetails.has(detail)) return false;
        flaggedDetails.add(detail);
        return true;
      });
    },
    snapshot() {
      return {
        ...state,
        snapshotTags: new Set(state.snapshotTags),
        judgedChildren: new Set(state.judgedChildren),
      };
    },
  };
};
