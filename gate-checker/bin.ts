#!/usr/bin/env bun
import { runGateCli } from "./cli.ts";
import type { GateCliModules } from "./contract.ts";
import { createFrustrations } from "./frustrations.ts";
import { worktreeLease } from "./lease.ts";
import { createLedger } from "./ledger.ts";
import { createReplay } from "./replay.ts";
import { auditRisks } from "./risks.ts";
import { createRules } from "./rules/index.ts";
import { createScope } from "./scope.ts";

const env = process.env;
const rules = createRules(env);
const modules: GateCliModules = {
  scope: createScope(),
  auditRisks,
  rules,
  ledger: createLedger(env),
  frustrations: createFrustrations(env),
  lease: worktreeLease,
  replay: createReplay(env, rules.catalog),
};

process.exit(
  await runGateCli(process.argv.slice(2), modules, { out: console.log, err: console.error }),
);
