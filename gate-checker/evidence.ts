import { resolve } from "node:path";
import type { AddedLine, AddedMap, CreateEvidence, EvidenceSnapshot } from "./contract.ts";
import { SNAPSHOT_TAG } from "./contract.ts";
import { provenance } from "./provenance.ts";

function isWriteTool(toolName: string): toolName is "write" | "edit" {
  return toolName === "write" || toolName === "edit";
}

function diffAdditions(diff: string): AddedLine[] {
  return [...diff.matchAll(/^\+\s*(\d+)\|(.*)$/gm)].map(([, line, text]) => ({
    line: Number(line),
    text,
  }));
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
      if (!isWriteTool(toolName)) return { writes: [] };
      const paths = input.paths ?? (input.path ? [input.path] : []);
      if (paths.length) state.wroteFiles = true;
      return { writes: paths.map((path) => resolve(cwd, input.cwd ?? "", path)) };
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
      if (toolName === "edit") {
        const added: AddedMap = new Map();
        for (const { path, diff } of details?.perFileResults ?? (details ? [details] : []))
          if (path && diff) added.set(path, [...(added.get(path) ?? []), ...diffAdditions(diff)]);
        return { added: added.size ? added : null };
      }
      const { path, content } = input;
      if (toolName !== "write" || !path || content === undefined) return { added: null };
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
      const fresh = findings.filter(({ detail }) => !flaggedDetails.has(detail));
      for (const { detail } of fresh) flaggedDetails.add(detail);
      return fresh;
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
