import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { admit, runcli } from "./ncm.ts";

const doctrine = readFileSync(new URL("./doctrine.md", import.meta.url), "utf8").trimEnd();

function reasonSuffix(text: string): string {
  const reason = text.trim().replace(/[\r\n]+/g, " ");
  return reason ? `: ${reason}` : "";
}

/** install contract tooling and session-scoped edit notices on the host. */
export default function nCodeMode(pi: ExtensionAPI): void {
  const surfaced = new Set<string>();
  pi.on("before_agent_start", ({ systemPrompt }) => ({
    systemPrompt: [...systemPrompt, doctrine],
  }));

  pi.registerTool({
    name: "ncm",
    label: "ncm",
    approval: "read",
    description:
      'check @cc contracts. JSON: {"command":"check","paths":["src/file.ts"]}; "list" shows contracts governing paths; "ledger" lists ceilings. paths is required; use ["."] for the current directory.',
    parameters: pi.zod
      .object({
        command: pi.zod.unknown().optional(),
        paths: pi.zod.unknown().optional(),
      })
      .passthrough(),
    execute: async (_toolCallId, args, signal, _onUpdate, context) => {
      const admitted = admit(args);
      if (!admitted.ok)
        return { content: [{ type: "text", text: admitted.reason }], isError: true };
      const { command, paths } = admitted;
      const lines: string[] = [];
      const targets = paths.map((path) => resolve(context.cwd, path));
      const collect = (text: string) => {
        lines.push(text);
      };
      const code = await runcli([command, ...targets], collect, collect, signal);
      return { content: [{ type: "text", text: lines.join("\n") }], isError: code === 2 };
    },
  });

  const reset = () => surfaced.clear();
  pi.on("session_start", reset);
  pi.on("session_switch", reset);
  pi.on("session_branch", reset);

  // @cc [label:product] edit-notice
  // after a successful edit or write, append ncm findings and, once per session per file,
  // its governing contracts. each factory owns its notices, including in-process subagents.
  // append nothing when there are no findings or new contracts, unless the scan or listing failed.
  // include the reason for either failure when the CLI provides one.
  pi.on("tool_result", async (event, context) => {
    if (event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return;
    const details =
      event.toolName === "edit"
        ? (event.details as
            | { path?: string; perFileResults?: Array<{ path: string; isError?: boolean }> }
            | undefined)
        : undefined;
    const files = new Set<string>();
    if (event.toolName === "edit" && details?.perFileResults?.length) {
      for (const item of details.perFileResults) {
        if (!item.isError && item.path) files.add(resolve(context.cwd, item.path));
      }
    } else {
      const path =
        event.toolName === "write" ? event.input.path : (details?.path ?? event.input.path);
      if (typeof path === "string" && path) files.add(resolve(context.cwd, path));
    }
    const findings: string[] = [];
    const notices: string[] = [];
    for (const file of files) {
      if (!existsSync(file)) continue;
      const checkLines: string[] = [];
      let checkReason = "";
      const status = await runcli(
        ["check", file],
        (text) => {
          checkLines.push(text);
        },
        (text) => {
          checkReason = text;
        },
      );
      if (status === 2) {
        notices.push(
          `ncm could not scan ${relative(context.cwd, file) || "."}${reasonSuffix(checkReason)}`,
        );
        continue;
      }
      if (status === 1) findings.push(...checkLines.slice(0, -1));
      if (surfaced.has(file)) continue;
      const listLines: string[] = [];
      let listReason = "";
      if (
        (await runcli(
          ["list", file],
          (text) => {
            listLines.push(text);
          },
          (text) => {
            listReason = text;
          },
        )) !== 0
      ) {
        notices.push(
          `ncm could not list contracts for ${relative(context.cwd, file) || "."}${reasonSuffix(listReason)}`,
        );
        continue;
      }
      surfaced.add(file);
      if (listLines.length > 1)
        notices.push(
          `contracts that govern ${relative(context.cwd, file) || "."}:\n${listLines.slice(0, -1).join("\n")}`,
        );
    }
    if (findings.length) notices.unshift(`findings:\n${findings.join("\n")}`);
    if (!notices.length) return;
    return {
      content: [...event.content, { type: "text", text: `\n[n-code-mode]\n${notices.join("\n")}` }],
    };
  });
}
