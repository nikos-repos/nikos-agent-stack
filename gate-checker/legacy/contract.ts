/**
 * @cc [label:architecture] gate.shared-shapes
 * Types only. Every gate module imports these shapes and no sibling module's internals;
 * `index.ts` is the one place that wires modules together.
 */

/** one way to say "not known". never rendered as pass. */
export type Unknown = { state: "unknown"; reason: string };

/** the gate config file. `verify` maps a repository's git common dir to its verify command. */
export type GateConfig = {
  level: "off" | "lo" | "med" | "hi";
  verify: Record<string, string>;
  complexityCmd: string | null;
  source: string;
};

/** fields every ledger row carries so a row can be joined to its request and session transcript. */
export type LedgerEnvelope = { request_id: string | null; session_id: string };

/** one gate-run verification: what ran, where, on which tree, and how it ended. */
export type VerifyReceipt = {
  verify_id: string;
  root: string;
  tree_key: string;
  command: string;
  passed: boolean;
};

/** a gate finding before grading. */
export type Finding = { rule: string; detail: string; severity?: "block" | "warn" };

/**
 * satisfied: no finding. contradicted: at least one finding grades to block.
 * unknown: findings exist and none blocks. released: the stop was let go with blocking findings unresolved.
 */
export type SettlementState = "satisfied" | "contradicted" | "unknown" | "released";
export type Settlement = { state: SettlementState; blocking: Finding[]; unsettled: Finding[] };

export type ReplayExpect = "catch" | "allow";
/** one historical decision: a transcript file, the 1-based line of the event, and what the rule should do there. */
export type ReplayCase = { rule: string; transcript: string; line: number; expect: ReplayExpect };
/** one tool call as the transcript recorded it. */
export type ReplayEvent = {
  line: number;
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
};
/** the request up to and including the case line, in order. finalText is the assistant text at that line, "" for a tool call. */
export type ReplayTrace = { prompt: string; events: ReplayEvent[]; finalText: string };
/** Unknown when the trace lacks an observation the rule needs. */
export type ReplayPredicate = (trace: ReplayTrace, c: ReplayCase) => ReplayExpect | Unknown;
export type ReplayReport = {
  rule: string;
  caught: number;
  allowed: number;
  missed: ReplayCase[];
  wronglyBlocked: ReplayCase[];
  unevaluable: ReplayCase[];
};
/** written only when missed, wronglyBlocked and unevaluable are all empty. current only while ruleHash equals the hash of the file that owns the rule. */
export type ReplayRecord = { rule: string; ruleHash: string; at: string; caught: number };
