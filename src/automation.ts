import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import {
  activeRunSession,
  agentToolFor,
  buildAgentInvocation,
  buildAgentRuntimeConfig,
  parseAgentSession,
  stageConfigFor,
  type AgentRuntimeConfig,
  type AgentSession
} from "./agentProviders.js";
import { loadSdlcConfig, type SdlcConfig, type StageConfig } from "./config.js";
import { AppError, fail, isAppError } from "./errors.js";
import { generateActiveEscalationPrompt, generatePromptWithContext } from "./prompt.js";
import { sendRunNotifications, type RunNotificationStatus } from "./notifications.js";
import { SdlcService } from "./domain.js";
import { resolveWorkspacePath } from "./storage.js";
import { agentSessionGroupForAction, type AgentSessionGroup } from "./types.js";
import type { NextResult } from "./types.js";

export type StartOptions = {
  epicId: number;
  once?: boolean;
  dryRun?: boolean;
  promptOnly?: boolean;
  maxIterations?: number;
  newThread?: boolean;
  logRuns?: boolean;
  onProgress?: (event: StartEvent) => void;
};

export type EscalateOptions = {
  message: string;
  logRuns?: boolean;
  onProgress?: (event: StartEvent) => void;
};

export type StartEvent =
  | { type: "no-work"; epicId: number; iterations: number }
  | { type: "prompt"; iteration: number; work: NextResult["item"]; prompt: string }
  | { type: "agent-start"; iteration: number; work: NextResult["item"]; command: string[]; agentConfig: AgentRuntimeConfig; resumedSession?: AgentSession }
  | { type: "agent-recovery"; iteration: number; work: NextResult["item"]; mode: "retry" | "escalation" | "context-overflow"; reason: string; prompt?: string }
  | { type: "run-log"; iteration: number; work: NextResult["item"]; dir: string; prompt: string; events: string; agentConfig: AgentRuntimeConfig }
  | { type: "agent-session"; iteration: number; work: NextResult["item"]; session: AgentSession }
  | {
      type: "agent-output";
      iteration: number;
      work: NextResult["item"];
      tool: AgentSession["tool"];
      stream: "stdout" | "stderr";
      line: string;
      agentConfig?: AgentRuntimeConfig;
    }
  | { type: "agent-complete"; iteration: number; work: NextResult["item"]; tool: AgentSession["tool"]; exitCode: number; agentConfig?: AgentRuntimeConfig }
  | { type: "file-changes"; iteration: number; work: NextResult["item"]; files: GitFileChange[] }
  | { type: "git-commit"; iteration: number; work: NextResult["item"]; message: string }
  | { type: "interrupted"; iteration: number; work: NextResult["item"]; session?: AgentSession }
  | { type: "notification"; channel: string; name?: string }
  | { type: "notification-failed"; channel: string; name?: string; error: string }
  | { type: "completed"; iterations: number };

export async function startLoop(service: SdlcService, options: StartOptions): Promise<StartEvent[]> {
  const events: StartEvent[] = [];
  const maxIterations = options.once ? 1 : options.maxIterations ?? 100;
  const root = await service.workspaceRoot();
  const { config } = await loadSdlcConfig(root);
  const logRuns = options.logRuns === false ? false : config.agent.logRuns;
  const notify = !options.promptOnly && !options.dryRun;

  try {
    for (let iteration = 1; iteration <= maxIterations; iteration++) {
      const shouldClaim = !options.promptOnly && !options.dryRun && !options.newThread;
      const next = await service.next({ epicId: options.epicId, claim: shouldClaim });
      if (!next) {
        events.push({ type: "no-work", epicId: options.epicId, iterations: iteration - 1 });
        break;
      }

      if (isCompletedActiveRun(next)) {
        await finalizeCompletedWork(service, next, root, events, options, iteration);
        if (options.once) break;
        continue;
      }

      const fullPrompt = await generatePromptWithContext(next, root, { activeEscalationAvailable: activeEscalationAvailable(config, next.item) });
      if (options.promptOnly || options.dryRun) {
        events.push({ type: "prompt", iteration, work: next.item, prompt: fullPrompt });
        if (options.promptOnly || options.dryRun || options.once) break;
        continue;
      }

      if (options.newThread && next.activeRun) {
        await service.clearActiveRun();
        next.activeRun = null;
      }

      if (!shouldClaim) {
        await service.setActiveRun(next.item);
      }
      const sessionGroup = agentSessionGroupForAction(next.item.action);
      const tool = agentToolFor(config, next.item);
      let currentSession = options.newThread ? undefined : activeRunSession(next.activeRun, tool, sessionGroup);
      const prompt = currentSession ? await buildSessionPrompt(next, currentSession, root) : fullPrompt;
      const invocation = buildAgentInvocation(config, root, prompt, next.item, currentSession);
      const agentConfig = buildAgentRuntimeConfig(config, root, invocation);
      const runLog = logRuns ? await createRunLog(root, options.epicId, iteration, next, prompt, agentConfig.command, agentConfig) : null;
      if (runLog) {
        push(events, options, {
          type: "run-log",
          iteration,
          work: next.item,
          dir: runLog.dir,
          prompt: runLog.promptPath,
          events: runLog.eventsPath,
          agentConfig
        });
      }
      let contextOverflowAttempts = 0;
      try {
        const firstAttempt = await runAgentAttempt({
          config,
          root,
          prompt,
          next,
          service,
          events,
          options,
          iteration,
          runLog,
          resumedSession: currentSession,
          sessionGroup
        });
        currentSession = firstAttempt.session ?? currentSession;
      } catch (error) {
        if (!isContextOverflowError(error) || !config.agent.recovery.contextOverflow.enabled || contextOverflowAttempts >= config.agent.recovery.contextOverflow.maxAttempts) {
          throw error;
        }
        contextOverflowAttempts++;
        const overflowPrompt = await buildContextOverflowPrompt(next, root, runLog, error);
        const promptPath = await writeRecoveryPrompt(root, runLog, "context-overflow", overflowPrompt);
        push(events, options, {
          type: "agent-recovery",
          iteration,
          work: next.item,
          mode: "context-overflow",
          reason: contextOverflowMessage(error),
          prompt: promptPath
        });
        await runLog?.append({ type: "agent-recovery", mode: "context-overflow", reason: contextOverflowMessage(error), prompt: promptPath });
        await service.clearActiveRunAgentSession(sessionGroup);
        const overflowAttempt = await runAgentAttempt({
          config,
          root,
          prompt: overflowPrompt,
          next,
          service,
          events,
          options,
          iteration,
          runLog,
          resumedSession: undefined,
          sessionGroup
        });
        currentSession = overflowAttempt.session;
      }

      let completionError = await tryFinalizeCompletedWork(service, next, root, events, options, iteration);
      if (completionError && config.agent.recovery.retry.enabled) {
        const retryPrompt = buildRecoveryPrompt(next, fullPrompt, completionError.message, "retry", { includeOriginalPrompt: !currentSession });
        const promptPath = await writeRecoveryPrompt(root, runLog, "retry", retryPrompt);
        push(events, options, { type: "agent-recovery", iteration, work: next.item, mode: "retry", reason: completionError.message, prompt: promptPath });
        await runLog?.append({ type: "agent-recovery", mode: "retry", reason: completionError.message, prompt: promptPath });
        const retryAttempt = await runAgentAttempt({
          config,
          root,
          prompt: retryPrompt,
          next,
          service,
          events,
          options,
          iteration,
          runLog,
          resumedSession: currentSession,
          sessionGroup
        });
        currentSession = retryAttempt.session ?? currentSession;
        completionError = await tryFinalizeCompletedWork(service, next, root, events, options, iteration);
      }

      if (completionError && config.agent.recovery.escalation.enabled) {
        const escalationStage = escalationStageFor(config, next.item);
        const escalationTool = escalationStage.tool ?? config.agent.tool;
        const escalationSession = currentSession?.tool === escalationTool ? currentSession : undefined;
        const escalationPrompt = buildRecoveryPrompt(next, fullPrompt, completionError.message, "escalation", {
          includeOriginalPrompt: !escalationSession
        });
        const promptPath = await writeRecoveryPrompt(root, runLog, "escalation", escalationPrompt);
        push(events, options, {
          type: "agent-recovery",
          iteration,
          work: next.item,
          mode: "escalation",
          reason: completionError.message,
          prompt: promptPath
        });
        await runLog?.append({ type: "agent-recovery", mode: "escalation", reason: completionError.message, prompt: promptPath });
        const escalationAttempt = await runAgentAttempt({
          config,
          root,
          prompt: escalationPrompt,
          next,
          service,
          events,
          options,
          iteration,
          runLog,
          resumedSession: escalationSession,
          stageOverride: escalationStage,
          sessionGroup
        });
        currentSession = escalationAttempt.session ?? currentSession;
        completionError = await tryFinalizeCompletedWork(service, next, root, events, options, iteration);
      }

      if (completionError) throw completionError;

      if (options.once) break;
    }

    const iterations = events.filter((event) => event.type === "agent-complete").length;
    const status = events.some((event) => event.type === "no-work" && event.iterations === 0) ? "no-work" : "completed";
    if (notify) {
      await emitRunNotifications(config, root, options.epicId, status, iterations, undefined, events, options);
    }
    push(events, options, { type: "completed", iterations });
    return events;
  } catch (error) {
    if (notify) {
      const status: RunNotificationStatus = isAppError(error) && error.code === "agent_interrupted" ? "interrupted" : "failed";
      await emitRunNotifications(config, root, options.epicId, status, events.filter((event) => event.type === "agent-complete").length, error, events, options);
    }
    throw error;
  }
}

export async function activeEscalation(service: SdlcService, options: EscalateOptions): Promise<StartEvent[]> {
  const message = options.message.trim();
  if (!message) fail("missing_escalation_message", "Escalation message cannot be empty.");

  const events: StartEvent[] = [];
  const active = await service.getActiveRun();
  if (!active.activeRun) fail("no_active_run", "`sdlc escalate` requires an active SDLC run.");

  const root = await service.workspaceRoot();
  const { config } = await loadSdlcConfig(root);
  if (!config.agent.recovery.escalation.enabled) {
    fail("active_escalation_disabled", "Active escalation is disabled by agent.recovery.escalation.enabled=false.");
  }

  const next = await service.next({ epicId: active.activeRun.epicId });
  if (!next) fail("no_active_run", "`sdlc escalate` could not resolve the active SDLC work item.");

  const stage = escalationStageFor(config, next.item);
  const prompt = await generateActiveEscalationPrompt(next, root, message);
  const invocation = buildAgentInvocation(config, root, prompt, next.item, undefined, { stage });
  const agentConfig = buildAgentRuntimeConfig(config, root, invocation);
  const logRuns = options.logRuns === false ? false : config.agent.logRuns;
  const runLog = logRuns ? await createRunLog(root, active.activeRun.epicId, 1, next, prompt, agentConfig.command, agentConfig, "active-escalation") : null;
  if (runLog) {
    push(events, options, {
      type: "run-log",
      iteration: 1,
      work: next.item,
      dir: runLog.dir,
      prompt: runLog.promptPath,
      events: runLog.eventsPath,
      agentConfig
    });
  }

  await runAgentAttempt({
    config,
    root,
    prompt,
    next,
    service,
    events,
    options,
    iteration: 1,
    runLog,
    stageOverride: stage,
    sessionGroup: "escalation"
  });
  push(events, options, { type: "completed", iterations: 1 });
  return events;
}

async function emitRunNotifications(
  config: SdlcConfig,
  root: string,
  epicId: number,
  status: RunNotificationStatus,
  iterations: number,
  error: unknown,
  events: StartEvent[],
  options: { onProgress?: (event: StartEvent) => void }
): Promise<void> {
  const normalizedError = error
    ? isAppError(error)
      ? { code: error.code, message: error.message }
      : { code: "unexpected_error", message: error instanceof Error ? error.message : String(error) }
    : undefined;
  const results = await sendRunNotifications(config, {
    root,
    repo: path.basename(root),
    epicId,
    status,
    iterations,
    error: normalizedError
  });
  for (const result of results) {
    if (result.ok) {
      push(events, options, { type: "notification", channel: result.channel, name: result.name });
    } else {
      push(events, options, {
        type: "notification-failed",
        channel: result.channel,
        name: result.name,
        error: result.error ?? "Notification failed."
      });
    }
  }
}

type AgentStreamEvent =
  | { type: "agent-session"; session: AgentSession }
  | { type: "agent-output"; tool: AgentSession["tool"]; stream: "stdout" | "stderr"; line: string };

export type GitFileChange = {
  path: string;
  status: string;
};

export type AgentConfig = AgentRuntimeConfig;

type RunLog = {
  dir: string;
  promptPath: string;
  eventsPath: string;
  append: (event: unknown) => Promise<void>;
};

type AgentAttempt = {
  config: SdlcConfig;
  root: string;
  prompt: string;
  next: NextResult;
  service: SdlcService;
  events: StartEvent[];
  options: { onProgress?: (event: StartEvent) => void };
  iteration: number;
  runLog: RunLog | null;
  resumedSession?: AgentSession;
  stageOverride?: StageConfig;
  sessionGroup: AgentSessionGroup;
};

async function runAgentAttempt(attempt: AgentAttempt): Promise<{ session?: AgentSession }> {
  const invocation = buildAgentInvocation(
    attempt.config,
    attempt.root,
    attempt.prompt,
    attempt.next.item,
    attempt.resumedSession,
    attempt.stageOverride ? { stage: attempt.stageOverride } : undefined
  );
  const agentConfig = buildAgentRuntimeConfig(attempt.config, attempt.root, invocation);
  const beforeFiles = await gitFileChanges(attempt.root);
  push(attempt.events, attempt.options, {
    type: "agent-start",
    iteration: attempt.iteration,
    work: attempt.next.item,
    command: agentConfig.command,
    agentConfig,
    resumedSession: attempt.resumedSession
  });
  const result = await runAgent(invocation.command, attempt.root, invocation.stdin, invocation.tool, async (event) => {
    if (event.type === "agent-session" && event.session.sessionId !== attempt.resumedSession?.sessionId) {
      await attempt.service.setActiveRunAgentSession(event.session, attempt.sessionGroup);
    }
    await attempt.runLog?.append(event);
    if (event.type === "agent-output") {
      push(attempt.events, attempt.options, { ...event, iteration: attempt.iteration, work: attempt.next.item, agentConfig });
    } else {
      push(attempt.events, attempt.options, { ...event, iteration: attempt.iteration, work: attempt.next.item });
    }
  });
  if (result.session) {
    await attempt.service.setActiveRunAgentSession(result.session, attempt.sessionGroup);
  }
  push(attempt.events, attempt.options, {
    type: "agent-complete",
    iteration: attempt.iteration,
    work: attempt.next.item,
    tool: invocation.tool,
    exitCode: result.exitCode,
    agentConfig
  });
  await attempt.runLog?.append({ type: "agent-complete", exitCode: result.exitCode, signal: result.signal, session: result.session });
  const afterFiles = await gitFileChanges(attempt.root);
  const changed = changedSince(beforeFiles, afterFiles);
  if (changed.length > 0) {
    push(attempt.events, attempt.options, { type: "file-changes", iteration: attempt.iteration, work: attempt.next.item, files: changed });
    await attempt.runLog?.append({ type: "file-changes", files: changed });
  }
  if (result.signal === "SIGINT" || result.signal === "SIGTERM") {
    push(attempt.events, attempt.options, { type: "interrupted", iteration: attempt.iteration, work: attempt.next.item, session: result.session });
    throw new AppError("agent_interrupted", "Agent was interrupted. Re-run `sdlc start --epic <id>` to resume the saved active run.", {
      details: { session: result.session }
    });
  }
  if (result.exitCode !== 0) {
    throw new AppError("agent_failed", `${invocation.tool} exited with code ${result.exitCode}`, { details: result.output });
  }
  return { session: result.session };
}

async function runAgent(
  command: string[],
  cwd: string,
  stdin: string | undefined,
  tool: AgentSession["tool"],
  onEvent: (event: AgentStreamEvent) => void | Promise<void>
): Promise<{ exitCode: number; signal: NodeJS.Signals | null; output: string; session?: AgentSession }> {
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const output: string[] = [];
  const eventPromises: Array<Promise<void>> = [];
  const eventErrors: unknown[] = [];
  let session: AgentSession | undefined;
  const interrupt = () => {
    child.kill("SIGINT");
  };
  process.once("SIGINT", interrupt);

  const emitEvent = (event: AgentStreamEvent) => {
    const promise = Promise.resolve(onEvent(event)).catch((error: unknown) => {
      eventErrors.push(error);
    });
    eventPromises.push(promise);
  };

  const consume = (stream: NodeJS.ReadableStream, name: "stdout" | "stderr") => {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        output.push(line);
        emitEvent({ type: "agent-output", tool, stream: name, line });
        const parsedSession = parseAgentSession(tool, line);
        if (parsedSession && parsedSession.sessionId !== session?.sessionId) {
          session = parsedSession;
          emitEvent({ type: "agent-session", session: parsedSession });
        }
      }
    });
    stream.on("end", () => {
      if (!pending) return;
      output.push(pending);
      emitEvent({ type: "agent-output", tool, stream: name, line: pending });
      const parsedSession = parseAgentSession(tool, pending);
      if (parsedSession && parsedSession.sessionId !== session?.sessionId) {
        session = parsedSession;
        emitEvent({ type: "agent-session", session: parsedSession });
      }
    });
  };

  consume(child.stdout, "stdout");
  consume(child.stderr, "stderr");
  child.stdin.end(stdin);

  return new Promise((resolve, reject) => {
    child.on("error", (error) => {
      process.off("SIGINT", interrupt);
      reject(error);
    });
    child.on("close", async (code, signal) => {
      process.off("SIGINT", interrupt);
      try {
        await Promise.all(eventPromises);
        if (eventErrors.length > 0) throw eventErrors[0];
        resolve({ exitCode: code ?? 1, signal, output: output.join("\n"), session });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function push(events: StartEvent[], options: { onProgress?: (event: StartEvent) => void }, event: StartEvent): void {
  events.push(event);
  options.onProgress?.(event);
}

type CompletionExpectation = {
  clearActiveRun: boolean;
  commit: boolean;
};

async function assertExpectedCompletion(service: SdlcService, result: NextResult, root: string): Promise<CompletionExpectation> {
  if (result.item.action === "plan-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "in-progress") {
      fail("unexpected_agent_result", "Planning agent must leave the task in-progress.");
    }
    if (!result.context.files.task || !(await taskFileChanged(root, result.context.files.task))) {
      fail("unexpected_agent_result", "Planning agent must append an implementation plan to task.md.");
    }
    await service.markTaskPlanned(result.item.id);
    return { clearActiveRun: true, commit: false };
  }
  if (result.item.action === "implement-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "to-be-reviewed") {
      fail("unexpected_agent_result", "Implementation agent must move the task to to-be-reviewed.");
    }
    if (!result.context.files.task || !(await taskFileHasVerificationHandoff(root, result.context.files.task))) {
      fail("unexpected_agent_result", "Implementation agent must append a Verification Handoff to task.md.");
    }
    if (!(await service.isGitDirty(root))) {
      fail("unexpected_agent_result", "Implementation agent must leave uncommitted changes for review.");
    }
    return { clearActiveRun: false, commit: false };
  }
  if (result.item.action === "specify-story") {
    const status = await currentStoryStatus(service, result.item.id, result.item.epicId);
    if (status !== "in-progress") {
      fail("unexpected_agent_result", "Story specification agent must move the story to in-progress.");
    }
    return { clearActiveRun: true, commit: true };
  }
  if (result.item.action === "review-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "done" && status !== "change-requested") {
      fail("unexpected_agent_result", "Review agent must move the task to done or change-requested.");
    }
    return { clearActiveRun: status === "done", commit: status === "done" };
  }
  if (result.item.action === "address-review") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "addressed-feedback") {
      fail("unexpected_agent_result", "Change-request agent must move the task to addressed-feedback.");
    }
    if (!result.context.files.task || !(await taskFileHasVerificationHandoff(root, result.context.files.task))) {
      fail("unexpected_agent_result", "Change-request agent must append an addressed-feedback Verification Handoff to task.md.");
    }
    if (!(await service.isGitDirty(root))) {
      fail("unexpected_agent_result", "Change-request agent must leave uncommitted changes for addressed-feedback review.");
    }
    return { clearActiveRun: false, commit: false };
  }
  if (result.item.action === "review-addressed-feedback") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "done") {
      fail("unexpected_agent_result", "Addressed-feedback reviewer must move the task to done.");
    }
    return { clearActiveRun: true, commit: true };
  }
  return { clearActiveRun: false, commit: false };
}

async function finalizeCompletedWork(
  service: SdlcService,
  next: NextResult,
  root: string,
  events: StartEvent[],
  options: StartOptions,
  iteration: number
): Promise<void> {
  const completion = await assertExpectedCompletion(service, next, root);
  if (!completion.commit) {
    if (completion.clearActiveRun) {
      await service.clearActiveRun();
    }
    return;
  }
  if (completion.clearActiveRun) {
    await service.clearActiveRun();
  }

  const message = commitMessage(next);
  const committed = await commitIfDirty(root, message);
  if (committed) {
    push(events, options, { type: "git-commit", iteration, work: next.item, message });
  }
  if (await service.isGitDirty(root)) {
    fail("unexpected_agent_result", `${commitActionLabel(next)} commit did not leave the worktree clean.`);
  }
}

async function tryFinalizeCompletedWork(
  service: SdlcService,
  next: NextResult,
  root: string,
  events: StartEvent[],
  options: StartOptions,
  iteration: number
): Promise<AppError | null> {
  try {
    await finalizeCompletedWork(service, next, root, events, options, iteration);
    return null;
  } catch (error) {
    if (isAppError(error) && error.code === "unexpected_agent_result") return error;
    throw error;
  }
}

function escalationStageFor(config: SdlcConfig, item: NextResult["item"]): StageConfig {
  const { enabled: _enabled, ...escalation } = config.agent.recovery.escalation;
  return {
    ...stageConfigFor(config, item),
    ...escalation
  };
}

function activeEscalationAvailable(config: SdlcConfig, item: NextResult["item"]): boolean {
  if (!config.agent.recovery.escalation.enabled) return false;
  if (item.action !== "plan-task" && item.action !== "implement-task" && item.action !== "address-review") return false;
  const current = resolvedAgentProfile(config, stageConfigFor(config, item));
  const escalation = resolvedAgentProfile(config, escalationStageFor(config, item));
  return (
    current.tool !== escalation.tool ||
    current.reasoning !== escalation.reasoning ||
    current.model !== escalation.model ||
    current.agent !== escalation.agent
  );
}

function resolvedAgentProfile(config: SdlcConfig, stage: StageConfig): Required<Pick<AgentRuntimeConfig, "tool">> & {
  reasoning: string | null;
  model: string | null;
  agent: string | null;
} {
  return {
    tool: stage.tool ?? config.agent.tool,
    reasoning: stage.reasoning ?? null,
    model: stage.model ?? null,
    agent: stage.agent ?? null
  };
}

async function buildSessionPrompt(result: NextResult, session: AgentSession, root: string): Promise<string> {
  if (result.item.action === "address-review" || result.item.action === "review-addressed-feedback") {
    return buildTransitionPrompt(result, session, root);
  }
  return buildResumePrompt(result, session);
}

function buildResumePrompt(result: NextResult, session: AgentSession): string {
  return `Continue where you left off in the existing SDLC session ${session.tool}:${session.sessionId} for ${result.item.type} ${result.item.id} (${result.item.action}); do not replay the original prompt or context packet.\n`;
}

async function buildTransitionPrompt(result: NextResult, session: AgentSession, root: string): Promise<string> {
  const taskFile = result.context.files.task;
  const taskTail = taskFile ? await readMarkdownTail(root, taskFile, 120) : "No task file is attached to this work item.";
  const handoff =
    result.item.action === "address-review"
      ? "Review feedback has been appended to the task file. Address valid in-scope feedback from the notes below."
      : "Addressed-feedback notes have been appended to the task file. Re-review the addressed concerns from the notes below.";

  return `# SDLC Transition Prompt

Continue in the existing SDLC session ${session.tool}:${session.sessionId}. Do not replay the original prompt or context packet.

Work item: ${result.item.type} ${result.item.id}
Action: ${result.item.action}
Status: ${result.item.status}
Task file: ${taskFile ?? "none"}

${handoff}

## Latest Task Notes

${taskTail}

## Required Outcome

${completionContract(result)}

Stay within the original task scope. Inspect additional files only when the notes below are ambiguous or the fix/re-review requires exact code context.
`;
}

function buildRecoveryPrompt(
  result: NextResult,
  originalPrompt: string,
  reason: string,
  mode: "retry" | "escalation",
  options: { includeOriginalPrompt?: boolean } = {}
): string {
  const heading = mode === "retry" ? "SDLC Recovery Prompt" : "SDLC Escalation Prompt";
  const role =
    mode === "retry"
      ? "Resume the same agent session and correct only the missing SDLC completion contract."
      : "You are the escalation agent for a previous run that could not satisfy the SDLC completion contract.";
  const originalPromptSection = options.includeOriginalPrompt
    ? `## Original Prompt

${originalPrompt}
`
    : `## Original Prompt

The original full prompt and context packet are already present in this resumed agent session. Do not ask for or replay that whole prompt. Inspect only the files needed to satisfy the failed constraint.
`;
  return `# ${heading}

${role}

The previous agent command exited successfully, but \`sdlc start\` cannot advance this item yet.

## Failed Constraint

${reason}

## Work Item

- Type: ${result.item.type}
- ID: ${result.item.id}
- Action: ${result.item.action}
- Title: ${result.item.title}

## Required Outcome

${completionContract(result)}

Stay within the original task scope. If you discover unrelated work, create a new SDLC task instead of expanding this one. Do not undo valid work from the previous attempt.

${originalPromptSection}
`;
}

async function buildContextOverflowPrompt(result: NextResult, root: string, runLog: RunLog | null, error: unknown): Promise<string> {
  const taskTail = result.context.files.task ? await readMarkdownTail(root, result.context.files.task, 160) : "No task file is attached to this work item.";
  const storyTail = result.context.files.spec ? await readMarkdownTail(root, result.context.files.spec, 120) : "No story spec is attached to this work item.";
  const gitStatus = await gitText(root, ["status", "--short"], "(git status unavailable)");
  const gitDiffStat = await gitText(root, ["diff", "--stat"], "(git diff --stat unavailable)");
  const logLine = runLog ? `Previous run log: ${runLog.dir}` : "Previous run log: disabled";

  return `# SDLC Context Overflow Continuation

The previous agent session ran out of model context, so SDLC is starting a fresh thread for the same active work item. Continue from the repository state, task/story markdown, and uncommitted changes. Do not try to resume the exhausted session.

## Overflow Error

${contextOverflowMessage(error)}

## Work Item

- Type: ${result.item.type}
- ID: ${result.item.id}
- Action: ${result.item.action}
- Epic: ${result.item.epicId}
${result.item.type === "task" && result.item.storyId ? `- Story: ${result.item.storyId}` : ""}
- Status: ${result.item.status}
- Title: ${result.item.title}

## Context Files

- Epic requirements: ${result.context.files.requirements}
- Epic design: ${result.context.files.design}
${result.context.files.epicContext ? `- Epic shared context: ${result.context.files.epicContext}` : ""}
${result.context.files.spec ? `- Story spec: ${result.context.files.spec}` : ""}
${result.context.files.storyContext ? `- Story shared context: ${result.context.files.storyContext}` : ""}
${result.context.files.task ? `- Task: ${result.context.files.task}` : ""}
- ${logLine}

## Current Git Status

\`\`\`text
${gitStatus.trim() || "(clean)"}
\`\`\`

## Current Diff Summary

\`\`\`text
${gitDiffStat.trim() || "(no unstaged diff)"}
\`\`\`

## Latest Story Context

${storyTail}

## Latest Task Context

${taskTail}

## Required Outcome

${completionContract(result)}

Stay within the original item scope. Inspect files as needed, but avoid replaying broad history. Treat existing uncommitted changes as prior valid work unless you find a concrete issue.
`;
}

function completionContract(result: NextResult): string {
  if (result.item.action === "plan-task") {
    return "- Inspect relevant files and tests.\n- Append an implementation plan to task.md.\n- Do not implement code.\n- Leave the task in `in-progress`.\n- Leave planning changes uncommitted for the implementation stage.";
  }
  if (result.item.action === "implement-task") {
    return "- Complete the implementation work.\n- Run relevant verification.\n- Append a clearly labeled `Verification Handoff` to task.md with exact checks, pass/fail/skip status, important output, and unverified risks.\n- Move the task to `to-be-reviewed`.\n- Leave implementation changes uncommitted for the review agent.";
  }
  if (result.item.action === "specify-story") {
    return "- Write the story specification.\n- Create medium-or-larger implementation tasks.\n- Move the story to `in-progress`.\n- Leave changes for `sdlc start` to commit.";
  }
  if (result.item.action === "review-task") {
    return "- Review the uncommitted implementation changes.\n- Add review notes to the task markdown.\n- Move the task to `done` if approved, or `change-requested` if high-priority feedback remains.\n- Leave approved changes for `sdlc start` to commit.";
  }
  if (result.item.action === "address-review") {
    return "- Address or explicitly reject the review feedback in the task markdown.\n- Run relevant verification for the feedback changes.\n- Append an addressed-feedback `Verification Handoff` to task.md with exact checks, pass/fail/skip status, important output, and unverified risks.\n- Move the task to `addressed-feedback`.\n- Leave changes uncommitted for addressed-feedback review.";
  }
  if (result.item.action === "review-addressed-feedback") {
    return "- Re-review the addressed concerns.\n- If problems remain, fix them yourself within scope instead of starting another change-request loop.\n- Run relevant verification.\n- Move the task to `done`.\n- Leave changes for `sdlc start` to commit.";
  }
  return "- Satisfy the SDLC completion contract for this item.";
}

async function gitText(root: string, args: string[], fallback: string): Promise<string> {
  try {
    const result = await execa("git", args, { cwd: root });
    return result.stdout;
  } catch {
    return fallback;
  }
}

function isContextOverflowError(error: unknown): boolean {
  return contextOverflowPattern().test(contextOverflowMessage(error));
}

function contextOverflowMessage(error: unknown): string {
  if (isAppError(error)) {
    const details = typeof error.details === "string" ? error.details : JSON.stringify(error.details ?? "");
    return `${error.message}\n${details}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function contextOverflowPattern(): RegExp {
  return /ran out of room in the model'?s context window|context window|context length exceeded|maximum context length/i;
}

function isCompletedActiveRun(result: NextResult): boolean {
  if (!result.activeRun) return false;
  if (result.item.action === "plan-task") return Boolean(result.item.plannedAt);
  if (result.item.action === "specify-story") return result.item.status === "in-progress";
  if (result.item.action === "review-task") return result.item.status === "done";
  if (result.item.action === "address-review") return result.item.status === "addressed-feedback";
  if (result.item.action === "review-addressed-feedback") return result.item.status === "done";
  return false;
}

async function currentTaskStatus(service: SdlcService, taskId: number, epicId: number): Promise<string> {
  const tasks = await service.listTasks({ epicId });
  const task = tasks.find((candidate) => candidate.id === taskId);
  return task?.status ?? "missing";
}

async function currentStoryStatus(service: SdlcService, storyId: number, epicId: number): Promise<string> {
  const stories = await service.listStories({ epicId });
  const story = stories.find((candidate) => candidate.id === storyId);
  return story?.status ?? "missing";
}

async function commitIfDirty(root: string, message: string): Promise<boolean> {
  const status = await execa("git", ["status", "--porcelain"], { cwd: root });
  if (!status.stdout.trim()) return false;
  await execa("git", ["add", "."], { cwd: root });
  await execa("git", ["commit", "-m", message], { cwd: root });
  return true;
}

function commitMessage(result: NextResult): string {
  const title = firstLine(result.item.title);
  if (result.item.action === "specify-story") return `Specify story ${result.item.id}: ${title}`;
  if (result.item.action === "plan-task") return `Plan task ${result.item.id}: ${title}`;
  if (result.item.action === "review-task") return `Complete task ${result.item.id}: ${title}`;
  if (result.item.action === "address-review") return `Address review for task ${result.item.id}: ${title}`;
  if (result.item.action === "review-addressed-feedback") return `Complete addressed review for task ${result.item.id}: ${title}`;
  return `Update ${result.item.type} ${result.item.id}: ${title}`;
}

function commitActionLabel(result: NextResult): string {
  if (result.item.action === "specify-story") return "Story specification";
  if (result.item.action === "plan-task") return "Task planning";
  if (result.item.action === "review-task") return "Review approval";
  if (result.item.action === "address-review") return "Change-request resolution";
  if (result.item.action === "review-addressed-feedback") return "Addressed-feedback review";
  return "SDLC action";
}

function firstLine(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized || "Untitled";
}

async function createRunLog(
  root: string,
  epicId: number,
  iteration: number,
  next: NextResult,
  prompt: string,
  command: string[],
  agentConfig: AgentConfig,
  suffix?: string
): Promise<RunLog> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const action = suffix ?? next.item.action;
  const dir = path.join(
    root,
    ".sdlc",
    "runs",
    `${timestamp}-epic-${epicId}-iter-${iteration}-${next.item.type}-${next.item.id}-${action}`
  );
  await fs.mkdir(dir, { recursive: true });
  const promptPath = path.join(dir, "prompt.md");
  const commandPath = path.join(dir, "command.json");
  const eventsPath = path.join(dir, "events.jsonl");
  await fs.writeFile(promptPath, prompt, "utf8");
  await fs.writeFile(
    commandPath,
    `${JSON.stringify(
      {
        epicId,
        iteration,
        item: next.item,
        activeRun: next.activeRun,
        agentConfig,
        command,
        startedAt: new Date().toISOString()
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  await fs.writeFile(eventsPath, "", "utf8");
  return {
    dir: path.relative(root, dir).split(path.sep).join("/"),
    promptPath: path.relative(root, promptPath).split(path.sep).join("/"),
    eventsPath: path.relative(root, eventsPath).split(path.sep).join("/"),
    append: async (event: unknown) => {
      await fs.appendFile(eventsPath, `${JSON.stringify({ ts: new Date().toISOString(), ...asRecord(event) })}\n`, "utf8");
    }
  };
}

async function writeRecoveryPrompt(root: string, runLog: RunLog | null, mode: "retry" | "escalation" | "context-overflow", prompt: string): Promise<string | undefined> {
  if (!runLog) return undefined;
  const filePath = path.join(root, runLog.dir, `${mode}-prompt.md`);
  await fs.writeFile(filePath, prompt, "utf8");
  return path.relative(root, filePath).split(path.sep).join("/");
}

async function readMarkdownTail(root: string, relativePath: string, maxLines: number): Promise<string> {
  try {
    const content = await fs.readFile(resolveWorkspacePath(root, relativePath), "utf8");
    const lines = content.split(/\r?\n/);
    const startLine = Math.max(1, lines.length - maxLines + 1);
    const excerpt = lines.slice(-maxLines).join("\n").trimEnd();
    const endLine = lines.length;
    const fence = excerpt.includes("```") ? "````" : "```";
    return [`\`${relativePath} L${startLine}-${endLine}\``, "", `${fence}markdown`, excerpt, fence].join("\n");
  } catch (error) {
    return `Unable to read ${relativePath}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : { value };
}

async function gitFileChanges(root: string): Promise<GitFileChange[]> {
  try {
    const result = await execa("git", ["status", "--porcelain"], { cwd: root });
    return result.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const status = line.slice(0, 2).trim() || line.slice(0, 2);
        const filePath = line.slice(3).trim();
        return { status, path: filePath };
      });
  } catch {
    return [];
  }
}

async function taskFileChanged(root: string, taskFile: string): Promise<boolean> {
  const changes = await gitFileChanges(root);
  return changes.some((change) => change.path === taskFile);
}

async function taskFileHasVerificationHandoff(root: string, taskFile: string): Promise<boolean> {
  try {
    const content = await fs.readFile(path.join(root, taskFile), "utf8");
    return /verification\s+handoff/i.test(content);
  } catch {
    return false;
  }
}

function changedSince(before: GitFileChange[], after: GitFileChange[]): GitFileChange[] {
  const beforeKeys = new Set(before.map((change) => `${change.status}\0${change.path}`));
  return after.filter((change) => !beforeKeys.has(`${change.status}\0${change.path}`));
}
