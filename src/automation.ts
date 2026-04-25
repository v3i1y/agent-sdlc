import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import {
  activeRunSession,
  buildAgentInvocation,
  buildAgentRuntimeConfig,
  parseAgentSession,
  type AgentRuntimeConfig,
  type AgentSession
} from "./agentProviders.js";
import { loadSdlcConfig } from "./config.js";
import { AppError, fail } from "./errors.js";
import { generatePrompt } from "./prompt.js";
import { SdlcService } from "./domain.js";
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

export type StartEvent =
  | { type: "no-work"; epicId: number; iterations: number }
  | { type: "prompt"; iteration: number; work: NextResult["item"]; prompt: string }
  | { type: "agent-start"; iteration: number; work: NextResult["item"]; command: string[]; agentConfig: AgentRuntimeConfig; resumedSession?: AgentSession }
  | { type: "run-log"; iteration: number; work: NextResult["item"]; dir: string; prompt: string; events: string; agentConfig: AgentRuntimeConfig }
  | { type: "agent-session"; iteration: number; work: NextResult["item"]; session: AgentSession }
  | { type: "agent-output"; iteration: number; work: NextResult["item"]; tool: AgentSession["tool"]; stream: "stdout" | "stderr"; line: string }
  | { type: "agent-complete"; iteration: number; work: NextResult["item"]; tool: AgentSession["tool"]; exitCode: number }
  | { type: "file-changes"; iteration: number; work: NextResult["item"]; files: GitFileChange[] }
  | { type: "git-commit"; iteration: number; work: NextResult["item"]; message: string }
  | { type: "interrupted"; iteration: number; work: NextResult["item"]; session?: AgentSession }
  | { type: "completed"; iterations: number };

export async function startLoop(service: SdlcService, options: StartOptions): Promise<StartEvent[]> {
  const events: StartEvent[] = [];
  const maxIterations = options.once ? 1 : options.maxIterations ?? 100;
  const root = await service.workspaceRoot();
  const { config } = await loadSdlcConfig(root);
  const logRuns = options.logRuns === false ? false : config.agent.logRuns;

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const shouldClaim = !options.promptOnly && !options.dryRun && !options.newThread;
    const next = await service.next({ epicId: options.epicId, claim: shouldClaim });
    if (!next) {
      events.push({ type: "no-work", epicId: options.epicId, iterations: iteration - 1 });
      break;
    }

    const prompt = generatePrompt(next);
    if (isCompletedActiveRun(next)) {
      await finalizeCompletedWork(service, next, root, events, options, iteration);
      if (options.once) break;
      continue;
    }

    if (options.promptOnly || options.dryRun) {
      events.push({ type: "prompt", iteration, work: next.item, prompt });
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
    const resumedSession = options.newThread ? undefined : activeRunSession(next.activeRun, config.agent.tool);
    const invocation = buildAgentInvocation(config, root, prompt, next.item, resumedSession);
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
    const beforeFiles = await gitFileChanges(root);
    push(events, options, { type: "agent-start", iteration, work: next.item, command: agentConfig.command, agentConfig, resumedSession });
    const result = await runAgent(invocation.command, root, invocation.stdin, config.agent.tool, (event) => {
      void runLog?.append(event);
      push(events, options, { ...event, iteration, work: next.item });
    });
    if (result.session) {
      await service.setActiveRunAgentSession(result.session);
    }
    push(events, options, { type: "agent-complete", iteration, work: next.item, tool: config.agent.tool, exitCode: result.exitCode });
    await runLog?.append({ type: "agent-complete", exitCode: result.exitCode, signal: result.signal, session: result.session });
    const afterFiles = await gitFileChanges(root);
    const changed = changedSince(beforeFiles, afterFiles);
    if (changed.length > 0) {
      push(events, options, { type: "file-changes", iteration, work: next.item, files: changed });
      await runLog?.append({ type: "file-changes", files: changed });
    }
    if (result.signal === "SIGINT" || result.signal === "SIGTERM") {
      push(events, options, { type: "interrupted", iteration, work: next.item, session: result.session });
      throw new AppError("agent_interrupted", "Agent was interrupted. Re-run `sdlc start --epic <id>` to resume the saved active run.", {
        details: { session: result.session }
      });
    }
    if (result.exitCode !== 0) {
      throw new AppError("agent_failed", `${config.agent.tool} exited with code ${result.exitCode}`, { details: result.output });
    }

    await finalizeCompletedWork(service, next, root, events, options, iteration);

    if (options.once) break;
  }

  push(events, options, { type: "completed", iterations: events.filter((event) => event.type === "agent-complete").length });
  return events;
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

async function runAgent(
  command: string[],
  cwd: string,
  stdin: string | undefined,
  tool: AgentSession["tool"],
  onEvent: (event: AgentStreamEvent) => void | Promise<void>
): Promise<{ exitCode: number; signal: NodeJS.Signals | null; output: string; session?: AgentSession }> {
  const child = spawn(command[0]!, command.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const output: string[] = [];
  let session: AgentSession | undefined;
  const interrupt = () => {
    child.kill("SIGINT");
  };
  process.once("SIGINT", interrupt);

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
        void onEvent({ type: "agent-output", tool, stream: name, line });
        const parsedSession = parseAgentSession(tool, line);
        if (parsedSession && parsedSession.sessionId !== session?.sessionId) {
          session = parsedSession;
          void onEvent({ type: "agent-session", session: parsedSession });
        }
      }
    });
    stream.on("end", () => {
      if (!pending) return;
      output.push(pending);
      void onEvent({ type: "agent-output", tool, stream: name, line: pending });
      const parsedSession = parseAgentSession(tool, pending);
      if (parsedSession && parsedSession.sessionId !== session?.sessionId) {
        session = parsedSession;
        void onEvent({ type: "agent-session", session: parsedSession });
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
    child.on("close", (code, signal) => {
      process.off("SIGINT", interrupt);
      resolve({ exitCode: code ?? 1, signal, output: output.join("\n"), session });
    });
  });
}

function push(events: StartEvent[], options: StartOptions, event: StartEvent): void {
  events.push(event);
  options.onProgress?.(event);
}

type CompletionExpectation = {
  clearActiveRun: boolean;
  commit: boolean;
};

async function assertExpectedCompletion(service: SdlcService, result: NextResult, root: string): Promise<CompletionExpectation> {
  if (result.item.action === "implement-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "to-be-reviewed") {
      fail("unexpected_agent_result", "Implementation agent must move the task to to-be-reviewed.");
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
    if (status !== "done") {
      fail("unexpected_agent_result", "Change-request agent must move the task to done.");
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
  if (completion.clearActiveRun) {
    await service.clearActiveRun();
  }
  if (!completion.commit) return;

  const message = commitMessage(next);
  const committed = await commitIfDirty(root, message);
  if (committed) {
    push(events, options, { type: "git-commit", iteration, work: next.item, message });
  }
  if (await service.isGitDirty(root)) {
    fail("unexpected_agent_result", `${commitActionLabel(next)} commit did not leave the worktree clean.`);
  }
}

function isCompletedActiveRun(result: NextResult): boolean {
  if (!result.activeRun) return false;
  if (result.item.action === "specify-story") return result.item.status === "in-progress";
  if (result.item.action === "review-task") return result.item.status === "done";
  if (result.item.action === "address-review") return result.item.status === "done";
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
  if (result.item.action === "review-task") return `Complete task ${result.item.id}: ${title}`;
  if (result.item.action === "address-review") return `Address review for task ${result.item.id}: ${title}`;
  return `Update ${result.item.type} ${result.item.id}: ${title}`;
}

function commitActionLabel(result: NextResult): string {
  if (result.item.action === "specify-story") return "Story specification";
  if (result.item.action === "review-task") return "Review approval";
  if (result.item.action === "address-review") return "Change-request resolution";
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
  agentConfig: AgentConfig
): Promise<RunLog> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(
    root,
    ".sdlc",
    "runs",
    `${timestamp}-epic-${epicId}-iter-${iteration}-${next.item.type}-${next.item.id}-${next.item.action}`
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

function changedSince(before: GitFileChange[], after: GitFileChange[]): GitFileChange[] {
  const beforeKeys = new Set(before.map((change) => `${change.status}\0${change.path}`));
  return after.filter((change) => !beforeKeys.has(`${change.status}\0${change.path}`));
}
