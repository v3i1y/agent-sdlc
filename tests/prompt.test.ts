import { describe, expect, it } from "vitest";
import { buildCodexCommand } from "../src/automation.js";
import { generatePrompt } from "../src/prompt.js";
import type { NextResult } from "../src/types.js";

describe("prompt generation", () => {
  it("generates implementation prompts with scope and activeRun instructions", () => {
    const result: NextResult = {
      item: {
        type: "task",
        action: "implement-task",
        id: 7,
        epicId: 1,
        storyId: 3,
        title: "Wire CLI",
        status: "open",
        ready: true,
        blockedBy: []
      },
      context: {
        files: {
          requirements: ".sdlc/docs/epic-1/requirements.md",
          design: ".sdlc/docs/epic-1/design.md",
          spec: ".sdlc/docs/epic-1/stories/story-3/spec.md",
          task: ".sdlc/docs/epic-1/stories/story-3/tasks/task-7.md"
        }
      },
      activeRun: null
    };

    const prompt = generatePrompt(result);
    expect(prompt).toContain("Action: implement-task");
    expect(prompt).toContain("Keep the work scoped to this item.");
    expect(prompt).toContain("sdlc --plain agent help");
    expect(prompt).toContain("sdlc task create --story <story-id> <title>");
    expect(prompt).toContain("Leave activeRun set");
  });

  it("builds the default Codex command and danger bypass variant", () => {
    expect(buildCodexCommand({}, "/repo")).toEqual(["codex", "exec", "--full-auto", "--json", "-C", "/repo", "-"]);
    expect(buildCodexCommand({ dangerBypass: true }, "/repo")).toEqual([
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "-C",
      "/repo",
      "-"
    ]);
  });
});
