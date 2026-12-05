import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FactoryCommand } from "./contract.ts";

const usage =
  "use /factory <plan-file>, /factory <project-folder> to resume it, or /factory --idea <your idea>";

export const factoryCommand: FactoryCommand = {
  processId: "factory.new-project",
  flags(args) {
    const text = args.replace(/[\r\n]+/gu, " ").trim();
    return {
      preview: /(^|\s)--preview(\s|$)/u.test(text),
      fresh: /(^|\s)--fresh(\s|$)/u.test(text),
      idea: /(^|\s)--idea(\s|$)/u.test(text),
      target: text.replace(/(^|\s)--(?:preview|fresh|idea)(?=\s|$)/gu, " ").trim(),
    };
  },
  request(cwd, target, idea) {
    const trimmed = target.trim();
    if (!trimmed) throw new Error(`/factory needs a target. ${usage}.`);
    if (idea) return { projectroot: cwd, entry: { kind: "rough-idea", value: trimmed } };
    // `~` only expands as a whole segment prefix; a literal leading tilde elsewhere is a real name.
    const home =
      trimmed === "~"
        ? homedir()
        : trimmed.startsWith("~/")
          ? join(homedir(), trimmed.slice(2))
          : trimmed;
    const candidate = resolve(cwd, home);
    const stats = statSync(candidate, { throwIfNoEntry: false });
    if (!stats) throw new Error(`no such path: ${candidate}. ${usage}.`);
    if (stats.isFile())
      return { projectroot: dirname(candidate), entry: { kind: "spec", value: candidate } };
    if (!stats.isDirectory()) throw new Error(`${candidate} is not a file or folder. ${usage}.`);
    if (!statSync(join(candidate, ".factory", "state.json"), { throwIfNoEntry: false })) {
      throw new Error(`${candidate} has no .factory/state.json to resume. ${usage}.`);
    }
    return { projectroot: candidate, entry: { kind: "resume" } };
  },
};
