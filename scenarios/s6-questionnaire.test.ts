/**
 * s6 — Questionnaire admission and continuation
 * observes: j6.1–j6.4
 * setup: manifest extensions in a session with gates off; native ask results arrive through the host.
 * steps: open a questionnaire, try write and read, answer via ask, then reopen and stop.
 * pass when:
 * - j6.1–j6.2: a pending declaration blocks write with its reason and does not block read.
 * - j6.3: a successful ask result clears the declaration and unblocks write.
 * - j6.4: reopening yields one continuation carrying the new reason (`session-stop-order`).
 */
import { expect, test } from "bun:test";
import { workspace } from "../test-workspace.ts";
import { configureGate, loadHost } from "./host.ts";

test("questionnaire gates write until a successful ask and continues stop after reopening", async () => {
  configureGate("off");
  await using host = await loadHost(workspace, "s6-questionnaire");
  await host.emit("session_start");
  const owner = "fixture-discovery";
  const reason = "Choose a review scope first.";
  expect(await host.tool("questionnaire_open", { owner, reason })).toEqual({
    content: [{ type: "text", text: "questionnaire armed by fixture-discovery" }],
  });
  const write = { toolName: "write", toolCallId: "s6-write", input: { path: "notes.txt" } };
  expect(await host.emit("tool_call", write)).toEqual({ block: true, reason });
  expect(
    await host.emit("tool_call", { ...write, toolName: "read", toolCallId: "s6-read" }),
  ).toBeUndefined();

  const ask = { toolName: "ask", toolCallId: "s6-ask", input: {} };
  expect(await host.emit("tool_call", ask)).toBeUndefined();
  await host.emit("tool_result", {
    ...ask,
    isError: false,
    content: [{ type: "text", text: "Review the parser." }],
  });
  expect(
    await host.emit("tool_call", { ...write, toolCallId: "s6-write-after-ask" }),
  ).toBeUndefined();
  expect(await host.stop("The scope is set.")).toBeUndefined();

  const nextReason = "Choose the review deadline next.";
  await host.tool("questionnaire_open", { owner, reason: nextReason });
  expect(await host.stop("Waiting for the deadline.")).toEqual({
    continue: true,
    additionalContext: nextReason,
  });
});
