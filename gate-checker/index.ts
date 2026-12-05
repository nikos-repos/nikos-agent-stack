import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { commands } from "./commands.ts";
import { createConfigStore } from "./config.ts";
import type { GateModules } from "./contract.ts";
import { createEvidence } from "./evidence.ts";
import { registerGates } from "./extension.ts";
import { createFrustrations } from "./frustrations.ts";
import { journal } from "./journal.ts";
import { worktreeLease } from "./lease.ts";
import { createLedger } from "./ledger.ts";
import { createMutationLease } from "./mutation-lease.ts";
import { createPolicy } from "./policy.ts";
import { provenance } from "./provenance.ts";
import { createReplay } from "./replay.ts";
import { auditRisks } from "./risks.ts";
import { createRules } from "./rules/index.ts";
import { createScope } from "./scope.ts";

export default function gateChecker(pi: ExtensionAPI): void {
  const env = process.env;
  const rules = createRules(env);
  const modules: GateModules = {
    env,
    config: createConfigStore(env),
    createPolicy,
    scope: createScope(),
    auditRisks,
    evidence: createEvidence(),
    provenance,
    rules,
    commands,
    journal,
    ledger: createLedger(env),
    frustrations: createFrustrations(env),
    lease: worktreeLease,
    createMutationLease: (gate) => createMutationLease(gate, worktreeLease, env),
    replay: createReplay(env, rules.catalog),
  };
  registerGates(pi, modules);
}
