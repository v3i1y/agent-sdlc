import { describe, expect, it } from "vitest";
import { buildAgentInvocation } from "../src/agentProviders.js";
import { defaultSdlcConfig, type SdlcConfig } from "../src/config.js";
import { generatePrompt, type PromptContextEntry } from "../src/prompt.js";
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
    expect(prompt).toContain("## Embedded SDLC Agent Help");
    expect(prompt).toContain("SDLC Agent Help");
    expect(prompt).toContain("Workflows:");
    expect(prompt).toContain("Epic shared context: .sdlc/docs/epic-1/context.md");
    expect(prompt).toContain("Story shared context: .sdlc/docs/epic-1/stories/story-3/context.md");
    expect(prompt).toContain("sdlc context note --story <story-id> <text>");
    expect(prompt).toContain("sdlc task create --story <story-id> <title>");
    expect(prompt).toContain("Before editing code, inspect relevant files and tests.");
    expect(prompt).toContain("Append an implementation plan to task.md");
    expect(prompt).toContain("files likely to change");
    expect(prompt).toContain("explain why in the implementation notes");
    expect(prompt).toContain("Leave activeRun set");
  });

  it("only adds the planning step for high-complexity implementation prompts", () => {
    const result = nextResult();
    result.item = {
      ...result.item,
      complexity: "medium"
    };

    const prompt = generatePrompt(result);

    expect(prompt).toContain("Complexity: medium");
    expect(prompt).toContain("Implement only this task.");
    expect(prompt).not.toContain("Append an implementation plan to task.md");
    expect(prompt).not.toContain("files likely to change");
  });

  it("embeds a context packet and softens mechanical rereading", () => {
    const packet: PromptContextEntry[] = [
      {
        label: "Epic Requirements",
        path: ".sdlc/docs/epic-1/requirements.md",
        startLine: 1,
        endLine: 2,
        totalLines: 3,
        content: "# Requirements\nBuild the thing",
        truncated: true
      }
    ];

    const prompt = generatePrompt(nextResult(), { contextPacket: packet });

    expect(prompt).toContain("## Context Packet");
    expect(prompt).toContain("Use this packet as starting context.");
    expect(prompt).toContain("`.sdlc/docs/epic-1/requirements.md L1-2`");
    expect(prompt).toContain("# Requirements\nBuild the thing");
    expect(prompt).toContain("Excerpt truncated after line 2 of 3");
    expect(prompt).toContain("Use the context packet as your starting point");
    expect(prompt).toContain("Open referenced source files only when an excerpt is truncated");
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
    expect(prompt).toContain("Current System Context");
    expect(prompt).toContain("Technical Approach");
    expect(prompt).toContain("acceptance criteria");
    expect(prompt).toContain("use high only for tasks");
  });

  it("generates addressed-feedback review prompts that forbid another change-request loop", () => {
    const result = nextResult();
    result.item = {
      ...result.item,
      action: "review-addressed-feedback",
      status: "addressed-feedback"
    };

    const prompt = generatePrompt(result);

    expect(prompt).toContain("Action: review-addressed-feedback");
    expect(prompt).toContain("Re-review only the addressed concerns");
    expect(prompt).toContain("fix them yourself");
    expect(prompt).toContain("instead of moving the task back to change-requested");
    expect(prompt).toContain("Move the task to done");
  });

  it("builds the default Codex command and danger bypass mode", () => {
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

  it("builds OpenCode commands with session, agent, model, and reasoning-backed variant", () => {
    const openCode = config();
    openCode.agent.tool = "opencode";
    openCode.agent.danger = true;
    openCode.agent.stages["implement-task"].model = "anthropic/claude-sonnet-4-5";
    openCode.agent.stages["implement-task"].agent = "build";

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
      "high",
      "hello prompt"
    ]);
    expect(invocation.commandForLog.at(-1)).toBe("<prompt>");
  });

  it("maps xhigh reasoning to OpenCode max variant", () => {
    const openCode = config();
    openCode.agent.tool = "opencode";
    const item = nextResult().item;
    item.complexity = "high";
    openCode.agent.stages["implement-task"].reasoningByComplexity = { high: "xhigh" };

    const invocation = buildAgentInvocation(openCode, "/repo", "hello prompt", item);

    expect(invocation.reasoningEffort).toBe("xhigh");
    expect(invocation.command).toContain("max");
  });

  it("supports per-stage OpenCode with reasoning disabled", () => {
    const mixed = config();
    mixed.agent.tool = "codex";
    mixed.agent.stages["implement-task"].tool = "opencode";
    mixed.agent.stages["implement-task"].model = "openrouter/moonshotai/kimi-k2.6";
    mixed.agent.stages["implement-task"].reasoning = null;

    const invocation = buildAgentInvocation(mixed, "/repo", "hello prompt", nextResult().item);

    expect(invocation.tool).toBe("opencode");
    expect(invocation.reasoningEffort).toBeNull();
    expect(invocation.command).toContain("openrouter/moonshotai/kimi-k2.6");
    expect(invocation.command).not.toContain("--variant");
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
