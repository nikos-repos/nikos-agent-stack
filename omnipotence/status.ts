import { basename } from "node:path";
import type { EffectRecord, RunRecord, RunStatus, StatusLine } from "./contract.ts";

// The one fact a returning user needs from the status line: whose turn is it.
const runStates: Partial<Record<RunStatus, string>> = {
  waiting_for_user: "your turn",
  blocked: "blocked",
  halted: "paused",
  completed: "done",
  failed: "failed",
};
const phaseKey = /^phase\/([a-z0-9-]+)\//u;

function runLabel({ input, processid }: RunRecord): string {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const root = input["projectRoot"];
    if (typeof root === "string" && root.length > 0) return basename(root);
  }
  return processid;
}

function runPhase(effects: readonly EffectRecord[]): string | null {
  for (const effect of effects) {
    if (effect.status !== "requested") continue;
    const phase = phaseKey.exec(effect.key)?.[1];
    if (phase) return phase;
  }
  return null;
}

export const statusLine: StatusLine = {
  runLabel,
  runSentence(run, effects) {
    const phase = effects && runPhase(effects);
    const state = runStates[run.status] ?? "working";
    let sentence = runLabel(run);
    if (phase) sentence = sentence ? `${sentence} · ${phase}` : phase;
    return sentence ? `${sentence} · ${state}` : state;
  },
};
