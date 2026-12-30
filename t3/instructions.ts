import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "instructions.md"), "utf8");

function section(tag: string): string {
  const text = source.match(new RegExp(`^<${tag}>\\n([\\s\\S]*?)\\n</${tag}>$`, "m"))?.[1];
  if (!text) throw new Error(`omp t3 adapter: instructions.md has no <${tag}> section`);
  return text;
}

const planMode = section("plan_mode");
const main = section("t3_code_instructions");
const pullRequests = section("pull_request_linking");

/** T3's own texts that instructions.md was written against: each mode, with and without browser and device tools. */
const reviewed = [
  "a79d08443a43cae6",
  "4530d4aa13936967",
  "b641c096cb955b4e",
  "74f1415f624ac478",
  "c301b55a86b6458b",
  "3f408da49358f930",
  "4e7c6bf83b45997d",
  "aeb07f57d26123d5",
];
const changed =
  "T3 Code's own instructions changed since this replacement for them was written, so it may miss something new. Tell the user once, in one sentence, that the omp T3 adapter's `instructions.md` needs a review.";

// T3 adds its blocks after the user's text, so the last match is T3's even when the user quotes one.
const mainBlock =
  /^(<user_request>\n[\s\S]*\n<\/user_request>\n\n<t3_code_instructions>\n)([\s\S]*?)(?=\n<\/t3_code_instructions>)/;
const pullRequestBlock =
  /^([\s\S]*<runtime_info>In case you're asked: you are running in T3 Code[^\n]*<\/runtime_info>\n\n<pull_request_linking>\n)[\s\S]*?(?=\n<\/pull_request_linking>)/;

/** T3 finds the user's own words in a replayed message only when its block ends in the hash of its text. */
function signed(text: string): string {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `${text}\n\n[T3 Code ${hash}]`;
}

function ownMain(theirs: string): string {
  const signature = theirs.match(/\[T3 Code ([0-9a-f]{16})\]$/)?.[1] ?? "";
  const parts = [main];
  if (theirs.startsWith("## T3 Code interaction mode: Plan")) parts.unshift(planMode);
  if (!reviewed.includes(signature)) parts.push(changed);
  return signed(parts.join("\n\n"));
}

/**
 * Swaps the instructions T3 Code adds to a prompt for the ones in `instructions.md`. The user's text, T3's
 * runtime info and a prompt without T3's blocks stay as they are.
 *
 * @cc [label:ceiling] t3.known-wrapper
 * It finds the blocks by T3's current tags. If T3 renames them, its own instructions reach omp again, unannounced.
 * until: T3 lets an ACP agent supply or turn off these instructions
 */
export function withOwnInstructions(prompt: unknown[]): unknown[] {
  return prompt.map((block) => {
    const { type, text } = block as { type?: string; text?: string };
    if (type !== "text" || text === undefined) return block;
    const swapped = text
      .replace(mainBlock, (_all, before: string, theirs: string) => before + ownMain(theirs))
      .replace(pullRequestBlock, (_all, before: string) => before + pullRequests);
    return { ...(block as object), text: swapped };
  });
}
