import type { admit as ncmAdmit } from "../../n-code-mode/ncm.ts";
import {
  textOf,
  type CreateRules,
  type Finding,
  type ReplayCase,
  type ReplayCatalog,
  type ReplayEvent,
  type ReplayExpect,
  type ReplayPredicate,
  type ReplayTrace,
  type Unknown,
} from "../contract.ts";
import { appendCitationFindings, appendSnapshotFindings, claimsTestSuccess } from "./citation.ts";
import { rawCommitIn } from "./commit.ts";
import {
  appendHomePathFindings,
  appendMarkerFindings,
  loadForbiddenMarkers,
} from "./completion.ts";
import { appendSubagentFindings } from "./subagent.ts";

type ReplayVerdict = ReplayExpect | Unknown;

function unknown(reason: string): Unknown {
  return { state: "unknown", reason };
}

function judgeCalls(
  trace: ReplayTrace,
  c: ReplayCase,
  toolName: string,
  judge: (event: ReplayEvent) => ReplayVerdict | undefined,
): ReplayVerdict {
  let result: ReplayVerdict | undefined;
  for (let i = trace.events.length - 1; i >= 0; i--) {
    const event = trace.events[i];
    if (event.line !== c.line) break;
    const verdict = judge(event);
    if (verdict === undefined) continue;
    if (verdict === "catch") return verdict;
    if (result === undefined || verdict !== "allow") result = verdict;
  }
  return result ?? unknown(`no ${toolName} call at the case line`);
}

const commitSource = "./commit.ts";
const ncmSource = "../../n-code-mode/ncm.ts";

/**
 * @cc [label:product] gate-replay-predicate-source
 * Each loader imports the rule's function after the caller hashed its source file, under a specifier
 * that carries that hash, so the runtime reads the file again instead of reusing a module loaded
 * earlier in the process. With the second hash taken after evaluation, a record's hash names the
 * bytes that judged the cases, or no record is written.
 */
const catalog: ReplayCatalog = new Map([
  [
    "raw_commit",
    {
      source: new URL(commitSource, import.meta.url),
      async load(hash: string): Promise<ReplayPredicate> {
        const { rawCommitIn: replayRawCommit } = (await import(
          `${commitSource}?replay=${hash}`
        )) as {
          rawCommitIn: typeof rawCommitIn;
        };
        return (trace, c) =>
          judgeCalls(trace, c, "bash", ({ toolName, input }) => {
            if (toolName !== "bash") return;
            if (typeof input.command !== "string") return unknown("bash call lacks a command");
            return replayRawCommit(input.command) ? "catch" : "allow";
          });
      },
    },
  ],
  [
    "ncm_admit",
    {
      source: new URL(ncmSource, import.meta.url),
      async load(hash: string): Promise<ReplayPredicate> {
        const { admit } = (await import(`${ncmSource}?replay=${hash}`)) as {
          admit: typeof ncmAdmit;
        };
        return (trace, c) =>
          judgeCalls(trace, c, "ncm", ({ toolName, input }) => {
            let args: unknown = input;
            if (toolName !== "ncm") {
              if (toolName !== "write" || input.path !== "xd://ncm") return;
              try {
                args = JSON.parse(input.content as string);
              } catch {
                return unknown("xd://ncm content is not valid JSON");
              }
            }
            return admit(args).ok ? "allow" : "catch";
          });
      },
    },
  ],
]);

export const createRules: CreateRules = (env) => ({
  preflight(added, repoRoot) {
    const findings: Finding[] = [];
    try {
      loadForbiddenMarkers(repoRoot);
    } catch (error) {
      findings.push({
        rule: "unfinished_code_marker",
        detail: `forbidden markers could not be loaded: ${textOf(error)}`,
      });
    }
    appendHomePathFindings(added, env, findings);
    return findings;
  },
  delivery(input) {
    const findings: Finding[] = [];
    const { added, root } = input.changes;
    appendCitationFindings(input, findings);
    appendSnapshotFindings(input, findings);
    const judged = appendSubagentFindings(input, findings);
    let markers: readonly string[] = [];
    if (added.size) {
      try {
        markers = loadForbiddenMarkers(root);
      } catch {
        // Preflight reports marker-file load failures before delivery.
      }
    }
    appendMarkerFindings(added, markers, findings);
    return { findings, judged };
  },
  claimsTestSuccess(assistantText, reports) {
    return (
      claimsTestSuccess(assistantText) || reports.some(({ report }) => claimsTestSuccess(report))
    );
  },
  inline(added, repoRoot, markersPath) {
    const findings: Finding[] = [];
    appendMarkerFindings(added, loadForbiddenMarkers(repoRoot, markersPath), findings);
    return findings;
  },
  rawCommit: rawCommitIn,
  catalog,
});
