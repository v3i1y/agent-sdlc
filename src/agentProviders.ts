import { fail } from "./errors.js";
import type { AgentTool, ReasoningEffort, SdlcConfig, StageConfig } from "./config.js";
import { agentSessionGroupForAction, type AgentSessionGroup, type NextResult } from "./types.js";

export type AgentSession = {
  tool: AgentTool;
  sessionId: string;
};

export type AgentInvocation = {
  tool: AgentTool;
  command: string[];
  stdin?: string;
  commandForLog: string[];
  reasoningEffort: ReasoningEffort | null;
  reasoningEffortApplied: boolean;
  stage: StageConfig;
  resumedSession?: AgentSession;
};

export type AgentRuntimeConfig = {
  tool: AgentTool;
  commandSource: "default" | "custom";
  executionMode: "full-auto" | "danger-bypass" | "custom";
  reasoningEffort: ReasoningEffort | null;
  reasoningEffortApplied: boolean;
  resumedSession?: AgentSession;
  cwd: string;
  command: string[];
  commandPreview: string;
  model?: string;
  agent?: string;
};

export function buildAgentInvocation(
  config: SdlcConfig,
  cwd: string,
  prompt: string,
  item: NextResult["item"],
  resumedSession?: AgentSession,
  options: { stage?: StageConfig } = {}
): AgentInvocation {
  const stage = options.stage ?? stageConfigFor(config, item);
  const tool = stage.tool ?? config.agent.tool;
  const reasoningEffort = reasoningEffortFor(stage);
  if (tool === "opencode") return buildOpenCodeInvocation(config, cwd, prompt, stage, reasoningEffort, resumedSession);
  return buildCodexInvocation(config, cwd, prompt, stage, reasoningEffort, resumedSession);
}

export function agentToolFor(config: SdlcConfig, item: NextResult["item"]): AgentTool {
  return stageConfigFor(config, item).tool ?? config.agent.tool;
}

export function buildAgentRuntimeConfig(config: SdlcConfig, cwd: string, invocation: AgentInvocation): AgentRuntimeConfig {
  const commandSource = config.agent.command ? "custom" : "default";
  return {
    tool: invocation.tool,
    commandSource,
    executionMode: commandSource === "custom" ? "custom" : config.agent.danger ? "danger-bypass" : "full-auto",
    reasoningEffort: invocation.reasoningEffort,
    reasoningEffortApplied: invocation.reasoningEffortApplied,
    resumedSession: invocation.resumedSession,
    cwd,
    command: invocation.commandForLog,
    commandPreview: commandPreview(invocation.commandForLog),
    model: invocation.stage.model ?? undefined,
    agent: invocation.stage.agent ?? undefined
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
  activeRun: { action?: NextResult["item"]["action"]; agentSession?: AgentSession; agentSessions?: Partial<Record<AgentSessionGroup, AgentSession>>; codexThreadId?: string } | null | undefined,
  tool: AgentTool,
  group?: AgentSessionGroup
): AgentSession | undefined {
  if (!activeRun) return undefined;
  const targetGroup = group ?? (activeRun.action ? agentSessionGroupForAction(activeRun.action) : undefined);
  const groupedSession = targetGroup ? activeRun.agentSessions?.[targetGroup] : undefined;
  if (groupedSession?.tool === tool) return groupedSession;
  const currentGroup = activeRun.action ? agentSessionGroupForAction(activeRun.action) : undefined;
  if (targetGroup && currentGroup && targetGroup !== currentGroup) return undefined;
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
  reasoningEffort: ReasoningEffort | null,
  resumedSession?: AgentSession
): AgentInvocation {
  const base = commandBase(config, "codex");
  const args = config.agent.args;
  const reasoningArgs = reasoningEffort ? ["-c", `model_reasoning_effort="${reasoningEffort}"`] : [];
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
    tool: "codex",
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
  reasoningEffort: ReasoningEffort | null,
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
        ...(reasoningEffort ? ["--variant", openCodeVariantFor(reasoningEffort)] : []),
        ...args,
        prompt
      ];
  return {
    tool: "opencode",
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

export function stageConfigFor(config: SdlcConfig, item: NextResult["item"]): StageConfig {
  const baseKey = stageKeyForAction(item.action);
  const base = config.agent.stages[baseKey];
  if (item.type !== "task" || (baseKey !== "implement-task" && baseKey !== "review-task")) return base;
  const complexity = item.complexity ?? "medium";
  const complexityKey = `${baseKey}:${complexity}` as const;
  const override = config.agent.stages[complexityKey];
  return override ? { ...base, ...override } : base;
}

function reasoningEffortFor(stage: StageConfig): ReasoningEffort | null {
  if ("reasoning" in stage) return stage.reasoning ?? null;
  return "medium";
}

function stageKeyForAction(action: NextResult["item"]["action"]): "specify-story" | "plan-task" | "implement-task" | "review-task" {
  if (action === "address-review") return "implement-task";
  if (action === "review-addressed-feedback") return "review-task";
  return action;
}

function openCodeVariantFor(reasoningEffort: ReasoningEffort): string {
  if (reasoningEffort === "xhigh") return "max";
  if (reasoningEffort === "low") return "minimal";
  return reasoningEffort;
}
