import { fail } from "./errors.js";
import type { AgentTool, ReasoningEffort, SdlcConfig, StageConfig } from "./config.js";
import type { NextResult, TaskComplexity } from "./types.js";

export type AgentSession = {
  tool: AgentTool;
  sessionId: string;
};

export type AgentInvocation = {
  command: string[];
  stdin?: string;
  commandForLog: string[];
  reasoningEffort: ReasoningEffort;
  reasoningEffortApplied: boolean;
  stage: StageConfig;
  resumedSession?: AgentSession;
};

export type AgentRuntimeConfig = {
  tool: AgentTool;
  commandSource: "default" | "custom";
  executionMode: "full-auto" | "danger-bypass" | "custom";
  reasoningEffort: ReasoningEffort;
  reasoningEffortApplied: boolean;
  resumedSession?: AgentSession;
  cwd: string;
  command: string[];
  commandPreview: string;
  model?: string;
  agent?: string;
  variant?: string;
};

export function buildAgentInvocation(
  config: SdlcConfig,
  cwd: string,
  prompt: string,
  item: NextResult["item"],
  resumedSession?: AgentSession
): AgentInvocation {
  const stage = stageFor(config, item);
  const reasoningEffort = reasoningEffortFor(item, stage);
  if (config.agent.tool === "opencode") return buildOpenCodeInvocation(config, cwd, prompt, stage, reasoningEffort, resumedSession);
  return buildCodexInvocation(config, cwd, prompt, stage, reasoningEffort, resumedSession);
}

export function buildAgentRuntimeConfig(config: SdlcConfig, cwd: string, invocation: AgentInvocation): AgentRuntimeConfig {
  const commandSource = config.agent.command ? "custom" : "default";
  return {
    tool: config.agent.tool,
    commandSource,
    executionMode: commandSource === "custom" ? "custom" : config.agent.danger ? "danger-bypass" : "full-auto",
    reasoningEffort: invocation.reasoningEffort,
    reasoningEffortApplied: invocation.reasoningEffortApplied,
    resumedSession: invocation.resumedSession,
    cwd,
    command: invocation.commandForLog,
    commandPreview: commandPreview(invocation.commandForLog),
    model: invocation.stage.model ?? undefined,
    agent: invocation.stage.agent ?? undefined,
    variant: invocation.stage.variant ?? undefined
  };
}

export function parseAgentSession(tool: AgentTool, line: string): AgentSession | undefined {
  try {
    const parsed = JSON.parse(line) as { type?: string; thread_id?: string; sessionID?: string };
    if (tool === "codex" && parsed.type === "thread.started" && parsed.thread_id) {
      return { tool, sessionId: parsed.thread_id };
    }
    if (tool === "opencode" && typeof parsed.sessionID === "string" && parsed.sessionID) {
      return { tool, sessionId: parsed.sessionID };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function activeRunSession(
  activeRun: { agentSession?: AgentSession; codexThreadId?: string } | null | undefined,
  tool: AgentTool
): AgentSession | undefined {
  if (!activeRun) return undefined;
  if (activeRun.agentSession?.tool === tool) return activeRun.agentSession;
  if (tool === "codex" && activeRun.codexThreadId) return { tool: "codex", sessionId: activeRun.codexThreadId };
  return undefined;
}

export function splitCommand(command: string): string[] {
  const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) => part.replace(/^['"]|['"]$/g, "")) ?? [];
  if (parts.length === 0) fail("invalid_agent_command", "Agent command cannot be empty.");
  return parts;
}

export function commandPreview(command: string[]): string {
  return command
    .filter((part) => part !== "-" && part !== "<prompt>")
    .slice(0, 8)
    .join(" ");
}

function buildCodexInvocation(
  config: SdlcConfig,
  cwd: string,
  prompt: string,
  stage: StageConfig,
  reasoningEffort: ReasoningEffort,
  resumedSession?: AgentSession
): AgentInvocation {
  const base = commandBase(config, "codex");
  const args = config.agent.args;
  const reasoningArgs = ["-c", `model_reasoning_effort="${reasoningEffort}"`];
  const modelArgs = stage.model ? ["-c", `model="${stage.model}"`] : [];
  const command = config.agent.command
    ? [...base, ...args]
    : resumedSession
      ? [
          ...base,
          "exec",
          "resume",
          ...(config.agent.danger ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--full-auto"]),
          "--json",
          ...reasoningArgs,
          ...modelArgs,
          ...args,
          resumedSession.sessionId,
          "-"
        ]
      : [
          ...base,
          "exec",
          ...(config.agent.danger ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--full-auto"]),
          "--json",
          "-C",
          cwd,
          ...reasoningArgs,
          ...modelArgs,
          ...args,
          "-"
        ];
  return {
    command,
    stdin: prompt,
    commandForLog: command,
    reasoningEffort,
    reasoningEffortApplied: !config.agent.command,
    stage,
    resumedSession
  };
}

function buildOpenCodeInvocation(
  config: SdlcConfig,
  cwd: string,
  prompt: string,
  stage: StageConfig,
  reasoningEffort: ReasoningEffort,
  resumedSession?: AgentSession
): AgentInvocation {
  const base = commandBase(config, "opencode");
  const args = config.agent.args;
  const command = config.agent.command
    ? [
        ...base,
        ...args,
        ...(resumedSession ? ["--session", resumedSession.sessionId] : []),
        prompt
      ]
    : [
        ...base,
        "run",
        "--format",
        "json",
        "--thinking",
        "--dir",
        cwd,
        ...(config.agent.danger ? ["--dangerously-skip-permissions"] : []),
        ...(resumedSession ? ["--session", resumedSession.sessionId] : []),
        ...(stage.model ? ["--model", stage.model] : []),
        ...(stage.agent ? ["--agent", stage.agent] : []),
        ...(stage.variant ? ["--variant", stage.variant] : ["--variant", reasoningEffort]),
        ...args,
        prompt
      ];
  return {
    command,
    commandForLog: command.map((part) => (part === prompt ? "<prompt>" : part)),
    reasoningEffort,
    reasoningEffortApplied: !config.agent.command,
    stage,
    resumedSession
  };
}

function commandBase(config: SdlcConfig, fallback: AgentTool): string[] {
  if (!config.agent.command) return [fallback];
  return Array.isArray(config.agent.command) ? [...config.agent.command] : splitCommand(config.agent.command);
}

function stageFor(config: SdlcConfig, item: NextResult["item"]): StageConfig {
  return config.agent.stages[item.action];
}

function reasoningEffortFor(item: NextResult["item"], stage: StageConfig): ReasoningEffort {
  if (stage.reasoning) return stage.reasoning;
  if (item.type === "task") return reasoningEffortForComplexity(item.complexity ?? "medium", stage);
  return "medium";
}

function reasoningEffortForComplexity(complexity: TaskComplexity, stage: StageConfig): ReasoningEffort {
  return stage.reasoningByComplexity?.[complexity] ?? "medium";
}
