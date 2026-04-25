import { describe, expect, it } from "vitest";
import { buildAgentInvocation } from "../src/agentProviders.js";
import { defaultSdlcConfig, type SdlcConfig } from "../src/config.js";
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
        complexity: "high",
        ready: true,
        blockedBy: []
      },
      context: {
        files: {
          requirements: ".sdlc/docs/epic-1/requirements.md",
          design: ".sdlc/docs/epic-1/design.md",
          epicContext: ".sdlc/docs/epic-1/context.md",
          spec: ".sdlc/docs/epic-1/stories/story-3/spec.md",
          storyContext: ".sdlc/docs/epic-1/stories/story-3/context.md",
          task: ".sdlc/docs/epic-1/stories/story-3/tasks/task-7.md"
        }
      },
      activeRun: null
    };

    const prompt = generatePrompt(result);
    expect(prompt).toContain("Action: implement-task");
    expect(prompt).toContain("Complexity: high");
    expect(prompt).toContain("Keep the work scoped to this item.");
    expect(prompt).toContain("sdlc --plain agent help");
    expect(prompt).toContain("Epic shared context: .sdlc/docs/epic-1/context.md");
    expect(prompt).toContain("Story shared context: .sdlc/docs/epic-1/stories/story-3/context.md");
    expect(prompt).toContain("sdlc context note --story <story-id> <text>");
    expect(prompt).toContain("sdlc task create --story <story-id> <title>");
    expect(prompt).toContain("Leave activeRun set");
  });

  it("instructs story specification agents to avoid over-splitting tasks", () => {
    const result = nextResult();
    result.item = {
      type: "story",
      action: "specify-story",
      id: 3,
      epicId: 1,
      title: "Persistence",
      status: "open",
      ready: true,
      blockedBy: []
    };

    const prompt = generatePrompt(result);

    expect(prompt).toContain("Prefer medium-sized tasks");
    expect(prompt).toContain("medium-or-larger coherent chunks");
    expect(prompt).toContain("fine to create only one task");
    expect(prompt).toContain("do not create tiny tasks");
  });

  it("builds the default Codex command and danger bypass variant", () => {
    const result = nextResult();
    expect(buildAgentInvocation(config(), "/repo", "prompt", result.item).command).toEqual([
      "codex",
      "exec",
      "--full-auto",
      "--json",
      "-C",
      "/repo",
      "-c",
      'model_reasoning_effort="high"',
      "-"
    ]);
    const withModel = config();
    withModel.agent.stages["implement-task"].model = "gpt-5.5";
    expect(buildAgentInvocation(withModel, "/repo", "prompt", result.item, { tool: "codex", sessionId: "thread-1" }).command).toEqual([
      "codex",
      "exec",
      "resume",
      "--full-auto",
      "--json",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      'model="gpt-5.5"',
      "thread-1",
      "-"
    ]);
    const danger = config();
    danger.agent.danger = true;
    expect(buildAgentInvocation(danger, "/repo", "prompt", result.item).command).toEqual([
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "-C",
      "/repo",
      "-c",
      'model_reasoning_effort="high"',
      "-"
    ]);
  });

  it("builds OpenCode commands with session, agent, model, and variant", () => {
    const openCode = config();
    openCode.agent.tool = "opencode";
    openCode.agent.danger = true;
    openCode.agent.stages["implement-task"].model = "anthropic/claude-sonnet-4-5";
    openCode.agent.stages["implement-task"].agent = "build";
    openCode.agent.stages["implement-task"].variant = "max";

    const invocation = buildAgentInvocation(openCode, "/repo", "hello prompt", nextResult().item, {
      tool: "opencode",
      sessionId: "ses_1"
    });

    expect(invocation.command).toEqual([
      "opencode",
      "run",
      "--format",
      "json",
      "--thinking",
      "--dir",
      "/repo",
      "--dangerously-skip-permissions",
      "--session",
      "ses_1",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--agent",
      "build",
      "--variant",
      "max",
      "hello prompt"
    ]);
    expect(invocation.commandForLog.at(-1)).toBe("<prompt>");
  });
});

function config(): SdlcConfig {
  return structuredClone(defaultSdlcConfig);
}

function nextResult(): NextResult {
  return {
    item: {
      type: "task",
      action: "implement-task",
      id: 7,
      epicId: 1,
      storyId: 3,
      title: "Wire CLI",
      status: "open",
      complexity: "high",
      ready: true,
      blockedBy: []
    },
    context: {
      files: {
        requirements: ".sdlc/docs/epic-1/requirements.md",
        design: ".sdlc/docs/epic-1/design.md",
        task: ".sdlc/docs/epic-1/stories/story-3/tasks/task-7.md"
      }
    },
    activeRun: null
  };
}
