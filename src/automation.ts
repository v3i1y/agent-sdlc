import { execa } from "execa";
import { AppError, fail } from "./errors.js";
import { generatePrompt } from "./prompt.js";
import { SdlcService } from "./domain.js";
import type { NextResult, WorkAction } from "./types.js";

export type StartOptions = {
  epicId: number;
  once?: boolean;
  dryRun?: boolean;
  promptOnly?: boolean;
  maxIterations?: number;
  codexCmd?: string;
  codexArgs?: string[];
  dangerBypass?: boolean;
};

export type StartEvent =
  | { type: "no-work"; epicId: number; iterations: number }
  | { type: "prompt"; iteration: number; work: NextResult["item"]; prompt: string }
  | { type: "codex-start"; iteration: number; work: NextResult["item"]; command: string[] }
  | { type: "codex-complete"; iteration: number; work: NextResult["item"]; exitCode: number }
  | { type: "completed"; iterations: number };

export async function startLoop(service: SdlcService, options: StartOptions): Promise<StartEvent[]> {
  const events: StartEvent[] = [];
  const maxIterations = options.once ? 1 : options.maxIterations ?? 100;
  const root = await service.workspaceRoot();

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    const next = await service.next({ epicId: options.epicId });
    if (!next) {
      events.push({ type: "no-work", epicId: options.epicId, iterations: iteration - 1 });
      break;
    }

    const prompt = generatePrompt(next);
    if (options.promptOnly || options.dryRun) {
      events.push({ type: "prompt", iteration, work: next.item, prompt });
      if (options.promptOnly || options.dryRun || options.once) break;
      continue;
    }

    await service.setActiveRun(next.item);
    const command = buildCodexCommand(options, root);
    events.push({ type: "codex-start", iteration, work: next.item, command });
    const result = await execa(command[0]!, command.slice(1), {
      cwd: root,
      input: prompt,
      reject: false,
      all: true
    });
    events.push({ type: "codex-complete", iteration, work: next.item, exitCode: result.exitCode ?? 0 });
    if ((result.exitCode ?? 0) !== 0) {
      throw new AppError("codex_failed", `Codex exited with code ${result.exitCode ?? 1}`, { details: result.all });
    }

    await assertExpectedCompletion(service, next);
    if (next.item.action !== "implement-task") {
      await service.clearActiveRun();
    }

    if (options.once) break;
  }

  events.push({ type: "completed", iterations: events.filter((event) => event.type === "codex-complete").length });
  return events;
}

export function buildCodexCommand(options: Pick<StartOptions, "codexCmd" | "codexArgs" | "dangerBypass">, cwd: string): string[] {
  if (options.codexCmd) {
    return [...splitCommand(options.codexCmd), ...(options.codexArgs ?? [])];
  }
  const modeArgs = options.dangerBypass ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--full-auto"];
  return ["codex", "exec", ...modeArgs, "--json", "-C", cwd, "-", ...(options.codexArgs ?? [])];
}

async function assertExpectedCompletion(service: SdlcService, result: NextResult): Promise<void> {
  if (result.item.action === "implement-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "to-be-reviewed") {
      fail("unexpected_agent_result", "Implementation agent must move the task to to-be-reviewed.");
    }
    return;
  }
  if (result.item.action === "specify-story") {
    return;
  }
  if (result.item.action === "review-task") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "done" && status !== "change-requested") {
      fail("unexpected_agent_result", "Review agent must move the task to done or change-requested.");
    }
    return;
  }
  if (result.item.action === "address-review") {
    const status = await currentTaskStatus(service, result.item.id, result.item.epicId);
    if (status !== "done") {
      fail("unexpected_agent_result", "Change-request agent must move the task to done.");
    }
  }
}

async function currentTaskStatus(service: SdlcService, taskId: number, epicId: number): Promise<string> {
  const tasks = await service.listTasks({ epicId });
  const task = tasks.find((candidate) => candidate.id === taskId);
  return task?.status ?? "missing";
}

function splitCommand(command: string): string[] {
  const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) => part.replace(/^['"]|['"]$/g, "")) ?? [];
  if (parts.length === 0) fail("invalid_codex_command", "Codex command cannot be empty.");
  return parts;
}
