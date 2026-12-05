import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const factoryprocessid = "factory.new-project";

const usage =
  "use /factory <plan-file>, /factory <project-folder> to resume it, or /factory --idea <your idea>";

export interface factoryrequest {
  projectroot: string;
  entry: { kind: string; value?: string };
}

export function factoryrequestfor(cwd: string, target: string, idea: boolean): factoryrequest {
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
}

export function factoryflags(args: string): {
  preview: boolean;
  fresh: boolean;
  idea: boolean;
  target: string;
} {
  let text = args.replace(/[\r\n]+/gu, " ").trim();
  const preview = /(^|\s)--preview(\s|$)/u.test(text);
  const fresh = /(^|\s)--fresh(\s|$)/u.test(text);
  const idea = /(^|\s)--idea(\s|$)/u.test(text);
  text = text.replace(/(^|\s)--(?:preview|fresh|idea)(?=\s|$)/gu, " ").trim();
  return { preview, fresh, idea, target: text };
}
