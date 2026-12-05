#!/usr/bin/env bun
import { advisorActivationMessage, advisorInstallMessage, installAdvisor } from "./install.ts";

function run(argv: string[]): number {
  if (argv[0] !== "install") {
    console.error(`advisor: unknown subcommand "${argv[0] ?? ""}"`);
    console.error("usage: nikos-advisor install [model]");
    return 2;
  }
  if (argv.length > 2) {
    console.error("advisor install: unexpected arguments");
    return 2;
  }
  try {
    const file = installAdvisor(argv[1]);
    console.log(advisorInstallMessage("installed", file));
    console.log(advisorActivationMessage);
    return 0;
  } catch (error) {
    console.error(advisorInstallMessage("failed", error));
    return 2;
  }
}

process.exit(run(process.argv.slice(2)));
