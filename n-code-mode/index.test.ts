import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ToolResultEvent,
  ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { workspace } from "../test-workspace.ts";
import nCodeMode from "./index.ts";

const sessionEvents = ["session_start", "session_switch", "session_branch"] as const;
type Hooks = {
  before_agent_start: (event: BeforeAgentStartEvent) => BeforeAgentStartEventResult;
  tool_result: (
    event: ToolResultEvent,
    ctx: ExtensionContext,
  ) => Promise<ToolResultEventResult | undefined>;
} & Record<(typeof sessionEvents)[number], () => void>;

function host() {
  const hooks: Partial<Hooks> = {};
  const tools = new Map<string, ToolDefinition>();
  nCodeMode({
    zod,
    on<K extends keyof Hooks>(name: K, callback: Hooks[K]) {
      hooks[name] = callback;
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI);
  return { hooks, tools, context: { cwd: workspace } as ExtensionContext };
}

function noticeText(result: ToolResultEventResult | undefined) {
  const notice = result?.content?.[1];
  return notice?.type === "text" ? notice.text : undefined;
}

test("before_agent_start appends the bundled doctrine to the existing prompt segments", async () => {
  const { hooks } = host();
  const doctrine = await Bun.file(new URL("./doctrine.md", import.meta.url)).text();
  const result = hooks.before_agent_start?.({
    type: "before_agent_start",
    reason: "prompt",
    prompt: "Inspect changes.",
    systemPrompt: ["Host policy", "Project policy"],
  });
  expect(result?.systemPrompt).toEqual(["Host policy", "Project policy", doctrine.trimEnd()]);
});

describe("in a Git work tree", () => {
  beforeEach(() => {
    execFileSync("git", ["init", "--quiet"], { cwd: workspace, env: process.env });
  });

  test("the read-only ncm tool requires a scope and flags scan failures, not findings, as tool errors", async () => {
    const { tools, context } = host();
    const tool = tools.get("ncm");
    expect(tool?.approval).toBe("read");
    expect(
      await tool?.execute("ncm-1", { command: "check" }, undefined, undefined, context),
    ).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: expect.stringContaining('{"command":"check","paths":["src/file.ts"]}'),
        },
      ],
    });
    writeFileSync(join(workspace, "scope.ts"), "// @cc[label:product] joined\n");
    expect(
      await tool?.execute(
        "ncm-2",
        { command: "check", paths: ["scope.ts"] },
        undefined,
        undefined,
        context,
      ),
    ).toEqual({
      isError: false,
      content: [
        {
          type: "text",
          text: "scope.ts:1: invalid @cc directive\nncm: scope.ts: 1 findings in 1 files",
        },
      ],
    });
    expect(
      await tool?.execute(
        "ncm-3",
        { command: "check", paths: ["missing.ts"] },
        undefined,
        undefined,
        context,
      ),
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("no such path:") }],
    });
  });

  test("edit notices preserve the result, repeat findings and surface governing contracts once per session", async () => {
    const finding = "changed.ts:1: invalid @cc directive";
    const policy = "CONTRACTS:1\tarchitecture\trepo-policy\tKeep I/O at the edge.";
    const { hooks, context } = host();
    writeFileSync(
      join(workspace, "CONTRACTS"),
      "@cc [label:architecture] repo-policy\nKeep I/O at the edge.\n",
    );
    writeFileSync(join(workspace, "changed.ts"), "// @cc[label:product] joined\n");
    writeFileSync(join(workspace, "failed.ts"), "// @cc[label:product] joined\n");
    const event = {
      type: "tool_result",
      toolCallId: "edit-1",
      toolName: "edit",
      input: {},
      isError: false,
      content: [{ type: "text", text: "Edited one file." }],
      details: { perFileResults: [{ path: "changed.ts" }, { path: "failed.ts", isError: true }] },
    } satisfies ToolResultEvent;
    const report = () => hooks.tool_result?.(event, context);
    expect(await hooks.tool_result?.({ ...event, isError: true }, context)).toBeUndefined();
    expect(
      await hooks.tool_result?.(
        {
          ...event,
          toolName: "read",
          input: { path: "changed.ts" },
          details: undefined,
        },
        context,
      ),
    ).toBeUndefined();
    const first = await report();
    expect(first?.content).toHaveLength(2);
    expect(first?.content?.[0]).toEqual({ type: "text", text: "Edited one file." });
    const firstNotice = noticeText(first);
    expect(firstNotice).toContain(policy);
    expect(firstNotice).toContain(finding);
    expect(firstNotice).not.toContain("failed.ts");
    const repeatNotice = noticeText(await report());
    expect(repeatNotice).toContain(finding);
    expect(repeatNotice).not.toContain(policy);
    for (const reset of sessionEvents) {
      hooks[reset]?.();
      expect(noticeText(await report())).toContain(policy);
    }
    writeFileSync(join(workspace, "changed.ts"), "export const value = 1;\n");
    expect(
      await hooks.tool_result?.(
        {
          ...event,
          details: { perFileResults: [{ path: "changed.ts" }] },
        },
        context,
      ),
    ).toBeUndefined();
  });
});

test("a successful write whose check cannot run still returns the scan failure reason", async () => {
  const { hooks, context } = host();
  writeFileSync(join(workspace, "new.ts"), "export const value = 1;\n");
  const result = await hooks.tool_result?.(
    {
      type: "tool_result",
      toolCallId: "write-1",
      toolName: "write",
      isError: false,
      input: { path: "new.ts" },
      details: undefined,
      content: [{ type: "text", text: "Saved." }],
    },
    context,
  );
  expect(noticeText(result)).toContain("is not inside one");
});
