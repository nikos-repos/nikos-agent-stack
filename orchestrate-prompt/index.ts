import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";

// Older renderers silently return both branches as ordinary text.
function checkRenderer(pi: ExtensionAPI): void {
  const probe = '{% if "task" in tools %}on{% else %}off{% endif %}';
  const message =
    "Orchestration stopped: @oh-my-pi/pi-utils did not evaluate tool conditions. Reinstall the plugin dependencies and restart omp.";
  try {
    if (
      prompt.render(probe, { tools: ["task"] }) !== "on" ||
      prompt.render(probe, { tools: [] }) !== "off"
    ) {
      throw new Error(message);
    }
  } catch (error) {
    // Aborting can suppress the thrown error. Keep the explanation out of model context.
    pi.sendMessage({
      customType: "orchestrate-error",
      content: message,
      display: true,
      excludeFromContext: true,
    });
    throw error;
  }
}

export default function orchestratePrompt(pi: ExtensionAPI): void {
  let rendererChecked = false;
  pi.on("context", async ({ messages }, ctx) => {
    if (!messages.some((m) => m.role === "custom" && m.customType === "orchestrate-notice")) return;

    try {
      if (!rendererChecked) {
        checkRenderer(pi);
        rendererChecked = true;
      }

      let template: string;
      try {
        template = await readFile(
          join(getAgentDir(), "extensions/orchestrate-prompt/prompt.md"),
          "utf8",
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        template = await readFile(new URL("./prompt.md", import.meta.url), "utf8");
      }
      const content = prompt.render(template, { tools: pi.getActiveTools() }).trim();
      if (!content) throw new Error("orchestration prompt is empty");
      return {
        messages: messages.map((m) =>
          m.role === "custom" && m.customType === "orchestrate-notice" ? { ...m, content } : m,
        ),
      };
    } catch (error) {
      ctx.abort();
      throw error;
    }
  });
}
