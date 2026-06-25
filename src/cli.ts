#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { Marked } from "marked";
import { markedTerminal } from "marked-terminal";
import { agentHelp, agentHelpText } from "./agentHelp.js";
import { activeEscalation, startLoop, type AgentConfig, type StartEvent } from "./automation.js";
import { loadSdlcConfig } from "./config.js";
import { SdlcService } from "./domain.js";
import { AppError, isAppError } from "./errors.js";
import { errorJson, json, plain } from "./format.js";
import type { EpicStatus, StoryStatus, TaskComplexity, TaskStatus } from "./types.js";

type CliIo = {
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

type HandlerResult = unknown | Promise<unknown>;

export async function runCli(argv: string[] = process.argv, io: CliIo = {}): Promise<number> {
  const writeOut = io.stdout ?? ((text) => process.stdout.write(text));
  const writeErr = io.stderr ?? ((text) => process.stderr.write(text));
  const service = new SdlcService({ cwd: io.cwd ?? process.cwd() });
  const program = new Command();

  program
    .name("sdlc")
    .description("Markdown-first SDLC tracker for humans and agents")
    .option("--plain", "Emit deterministic plain text instead of JSON")
    .exitOverride()
    .configureOutput({
      writeOut,
      writeErr
    });

  const emit = async (value: HandlerResult) => {
    const resolved = await value;
    writeOut(program.opts<{ plain?: boolean }>().plain ? plain(resolved) : json(resolved));
  };

  program.command("init").option("--force", "Overwrite existing data.json").action((options) => emit(service.init(options)));

  const config = program.command("config").description("Inspect resolved SDLC configuration");
  config.command("show").action(async () => {
    const root = await service.workspaceRoot();
    await emit(loadSdlcConfig(root));
  });

  const active = program.command("active").description("Inspect or clear active SDLC automation state");
  active.command("show").action(() => emit(service.getActiveRun()));
  active.command("abort").action(() => emit(service.clearActiveRun()));

  const context = program.command("context").description("Read or update shared SDLC context");
  context
    .command("show")
    .option("--epic <id>")
    .option("--story <id>")
    .action((options) =>
      emit(
        service.showContext({
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined
        })
      )
    );
  context
    .command("note [body]")
    .option("--epic <id>")
    .option("--story <id>")
    .option("--author <name>")
    .option("--file <path>")
    .action((body = "", options) =>
      emit(
        service.addContextNote({
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined,
          body,
          author: options.author,
          file: options.file
        })
      )
    );

  const agent = program.command("agent").description("Agent-oriented SDLC guidance");
  agent
    .command("help")
    .description("Show SDLC usage guidance for AI agents")
    .option("--plain", "Emit plain text for this command")
    .action((options) => {
      const help = agentHelp();
      if (options.plain || program.opts<{ plain?: boolean }>().plain) {
        writeOut(agentHelpText(help));
      } else {
        writeOut(json(help));
      }
    });

  const epic = program.command("epic");
  epic
    .command("create <title>")
    .option("--requirements-file <path>")
    .option("--design-file <path>")
    .action((title, options) => emit(service.createEpic(title, options)));
  epic.command("list").option("--status <status>").action((options) => emit(service.listEpics({ status: options.status as EpicStatus })));
  epic.command("show <id>").action((id) => emit(service.showEpic(numberArg(id, "epic id"))));
  epic
    .command("edit <id>")
    .option("--status <status>")
    .option("--requirements-file <path>")
    .option("--design-file <path>")
    .action((id, options) =>
      emit(
        service.editEpic(numberArg(id, "epic id"), {
          status: options.status as EpicStatus | undefined,
          requirementsFile: options.requirementsFile,
          designFile: options.designFile
        })
      )
    );

  const story = program.command("story");
  story
    .command("create <title>")
    .requiredOption("--epic <id>")
    .option("--depends-on <ref>", "Dependency ref", collect, [])
    .option("--brief <text>")
    .option("--brief-file <path>")
    .option("--spec-file <path>")
    .action((title, options) =>
      emit(
        service.createStory(title, {
          epicId: numberArg(options.epic, "epic id"),
          dependsOn: options.dependsOn,
          brief: options.brief,
          briefFile: options.briefFile,
          specFile: options.specFile
        })
      )
    );
  story
    .command("list")
    .option("--epic <id>")
    .option("--status <status>")
    .option("--ready")
    .option("--blocked")
    .action((options) =>
      emit(
        service.listStories({
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          status: options.status as StoryStatus | undefined,
          ready: Boolean(options.ready),
          blocked: Boolean(options.blocked)
        })
      )
    );
  story.command("show <id>").action((id) => emit(service.showStory(numberArg(id, "story id"))));
  story
    .command("edit <id>")
    .option("--status <status>")
    .option("--spec-file <path>")
    .action((id, options) =>
      emit(
        service.editStory(numberArg(id, "story id"), {
          status: options.status as StoryStatus | undefined,
          specFile: options.specFile
        })
      )
    );
  const storyDepends = story.command("depends");
  storyDepends.command("add <id> <ref>").action((id, ref) => emit(service.addDependency("story", numberArg(id, "story id"), ref)));
  storyDepends
    .command("remove <id> <ref>")
    .action((id, ref) => emit(service.removeDependency("story", numberArg(id, "story id"), ref)));

  program
    .command("next")
    .requiredOption("--epic <id>")
    .option("--claim")
    .action((options) => emit(service.next({ epicId: numberArg(options.epic, "epic id"), claim: Boolean(options.claim) })));

  const task = program.command("task");
  task
    .command("create <title>")
    .option("--epic <id>")
    .option("--story <id>")
    .option("--depends-on <ref>", "Dependency ref", collect, [])
    .option("--body <text>")
    .option("--body-file <path>")
    .option("--task-file <path>")
    .option("--complexity <complexity>", "Task complexity: low, medium, or high")
    .action((title, options) =>
      emit(
        service.createTask(title, {
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined,
          dependsOn: options.dependsOn,
          body: options.body,
          bodyFile: options.bodyFile,
          taskFile: options.taskFile,
          complexity: options.complexity as TaskComplexity | undefined
        })
      )
    );
  task
    .command("list")
    .option("--epic <id>")
    .option("--story <id>")
    .option("--status <status>")
    .option("--ready")
    .option("--blocked")
    .action((options) =>
      emit(
        service.listTasks({
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined,
          status: options.status as TaskStatus | undefined,
          ready: Boolean(options.ready),
          blocked: Boolean(options.blocked)
        })
      )
    );
  task.command("show <id>").action((id) => emit(service.showTask(numberArg(id, "task id"))));
  task
    .command("edit <id>")
    .option("--status <status>")
    .option("--task-file <path>")
    .option("--complexity <complexity>", "Task complexity: low, medium, or high")
    .action((id, options) =>
      emit(
        service.editTask(numberArg(id, "task id"), {
          status: options.status as TaskStatus | undefined,
          taskFile: options.taskFile,
          complexity: options.complexity as TaskComplexity | undefined
        })
      )
    );
  task
    .command("status <id> <status>")
    .option("--force")
    .action((id, status, options) => emit(service.setTaskStatus(numberArg(id, "task id"), status as TaskStatus, { force: Boolean(options.force) })));
  task
    .command("note <id> [body]")
    .option("--author <name>")
    .option("--file <path>")
    .action((id, body = "", options) => emit(service.addTaskNote(numberArg(id, "task id"), body, { author: options.author, file: options.file })));
  task
    .command("next")
    .option("--epic <id>")
    .option("--story <id>")
    .option("--claim")
    .action((options) =>
      emit(
        service.next({
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined,
          claim: Boolean(options.claim),
          taskOnly: true
        })
      )
    );
  const taskDepends = task.command("depends");
  taskDepends.command("add <id> <ref>").action((id, ref) => emit(service.addDependency("task", numberArg(id, "task id"), ref)));
  taskDepends
    .command("remove <id> <ref>")
    .action((id, ref) => emit(service.removeDependency("task", numberArg(id, "task id"), ref)));

  program.command("validate").action(async () => {
    const result = await service.validate();
    await emit(result);
    if (!result.valid) throw new AppError("validation_failed", "Workspace validation failed.");
  });

  program
    .command("start")
    .requiredOption("--epic <id>")
    .option("--once")
    .option("--dry-run")
    .option("--prompt-only")
    .option("--max-iterations <n>")
    .option("--new-thread", "Start a new agent session instead of resuming activeRun.agentSession")
    .option("--no-log-runs", "Disable writing .sdlc/runs prompt and event logs")
    .option("--events", "Emit the full start event stream as JSON")
    .action(async (options) => {
      const events = await startLoop(service, {
          epicId: numberArg(options.epic, "epic id"),
          once: Boolean(options.once),
          dryRun: Boolean(options.dryRun),
          promptOnly: Boolean(options.promptOnly),
          maxIterations: options.maxIterations ? numberArg(options.maxIterations, "max iterations") : undefined,
          newThread: Boolean(options.newThread),
          logRuns: options.logRuns,
          onProgress: (event) => writeErr(formatStartProgress(event, program.opts<{ plain?: boolean }>().plain))
        });
      if (options.events || options.promptOnly || options.dryRun) {
        await emit(options.events ? events : summarizeStartEvents(events));
      }
    });

  program
    .command("escalate")
    .description("Ask the configured escalation agent for help with the active SDLC run")
    .argument("<message...>", "Escalation request")
    .option("--no-log-runs", "Disable writing .sdlc/runs prompt and event logs")
    .option("--events", "Emit the full escalation event stream as JSON")
    .action(async (messageParts: string[], options) => {
      const events = await activeEscalation(service, {
        message: messageParts.join(" "),
        logRuns: options.logRuns,
        onProgress: (event) => writeErr(formatStartProgress(event, program.opts<{ plain?: boolean }>().plain))
      });
      if (options.events) {
        await emit(events);
      }
    });

  try {
    await program.parseAsync(argv);
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return 0;
      const appError = new AppError("cli_error", error.message, { exitCode: error.exitCode });
      writeErr(program.opts<{ plain?: boolean }>().plain ? `Error: ${appError.message}\n` : errorJson(appError));
      return error.exitCode;
    }
    const normalized = isAppError(error)
      ? error
      : new AppError("unexpected_error", error instanceof Error ? error.message : String(error));
    writeErr(program.opts<{ plain?: boolean }>().plain ? `Error: ${normalized.message}\n` : errorJson(normalized));
    return normalized.exitCode;
  }
}

function numberArg(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError("invalid_argument", `${name} must be a positive integer.`);
  }
  return parsed;
}

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new AppError("missing_argument", message);
  return value;
}

function summarizeStartEvents(events: StartEvent[]): StartSummary {
  const completed = [...events].reverse().find((event) => event.type === "completed");
  const noWork = [...events].reverse().find((event) => event.type === "no-work");
  const prompts = events
    .filter((event): event is Extract<StartEvent, { type: "prompt" }> => event.type === "prompt")
    .map((event) => ({ iteration: event.iteration, work: summarizeWork(event.work), prompt: event.prompt }));
  const runLogs = events
    .filter((event): event is Extract<StartEvent, { type: "run-log" }> => event.type === "run-log")
    .map((event) => ({
      iteration: event.iteration,
      work: summarizeWork(event.work),
      dir: event.dir,
      prompt: event.prompt,
      events: event.events,
      agentConfig: summarizeAgentConfig(event.agentConfig)
    }));
  const agentConfigs = events
    .filter((event): event is Extract<StartEvent, { type: "agent-start" }> => event.type === "agent-start")
    .map((event) => ({ iteration: event.iteration, work: summarizeWork(event.work), ...summarizeAgentConfig(event.agentConfig) }));
  const sessions = events
    .filter((event): event is Extract<StartEvent, { type: "agent-session" }> => event.type === "agent-session")
    .map((event) => ({ iteration: event.iteration, work: summarizeWork(event.work), ...event.session }));
  const commits = events
    .filter((event): event is Extract<StartEvent, { type: "git-commit" }> => event.type === "git-commit")
    .map((event) => ({ iteration: event.iteration, work: summarizeWork(event.work), message: event.message }));
  const fileChanges = events
    .filter((event): event is Extract<StartEvent, { type: "file-changes" }> => event.type === "file-changes")
    .map((event) => ({ iteration: event.iteration, work: summarizeWork(event.work), files: event.files }));

  const iterations = completed?.iterations ?? noWork?.iterations ?? events.filter((event) => event.type === "agent-complete").length;
  const didWork = iterations > 0 || commits.length > 0 || fileChanges.length > 0 || prompts.length > 0;
  return {
    status: didWork ? "completed" : "no-work",
    iterations,
    stopReason: noWork ? "no-work" : "max-iterations",
    runLogs,
    agentConfigs,
    sessions,
    commits,
    fileChanges,
    prompts
  };
}

type StartSummary = {
  status: "completed" | "no-work";
  iterations: number;
  stopReason: "no-work" | "max-iterations";
  runLogs: Array<{ iteration: number; work: WorkSummary; dir: string; prompt: string; events: string; agentConfig: AgentConfigSummary }>;
  agentConfigs: Array<{ iteration: number; work: WorkSummary } & AgentConfigSummary>;
  sessions: Array<{ iteration: number; work: WorkSummary; tool: string; sessionId: string }>;
  commits: Array<{ iteration: number; work: WorkSummary; message: string }>;
  fileChanges: Array<{ iteration: number; work: WorkSummary; files: Array<{ path: string; status: string }> }>;
  prompts: Array<{ iteration: number; work: WorkSummary; prompt: string }>;
};

type WorkSummary = {
  type: string;
  id: number;
  action: string;
  title: string;
};

type AgentConfigSummary = {
  tool: AgentConfig["tool"];
  commandSource: AgentConfig["commandSource"];
  executionMode: AgentConfig["executionMode"];
  reasoningEffort: AgentConfig["reasoningEffort"];
  reasoningEffortApplied: boolean;
  resumedSession?: AgentConfig["resumedSession"];
  commandPreview: string;
  model?: string;
  agent?: string;
};

function summarizeWork(work: StartEvent extends infer Event ? Event extends { work: infer Work } ? Work : never : never): WorkSummary {
  return {
    type: work.type,
    id: work.id,
    action: work.action,
    title: work.title
  };
}

function summarizeAgentConfig(config: AgentConfig): AgentConfigSummary {
  return {
    tool: config.tool,
    commandSource: config.commandSource,
    executionMode: config.executionMode,
    reasoningEffort: config.reasoningEffort,
    reasoningEffortApplied: config.reasoningEffortApplied,
    resumedSession: config.resumedSession,
    commandPreview: config.commandPreview,
    model: config.model,
    agent: config.agent
  };
}

function formatStartProgress(event: StartEvent, plainMode = false): string {
  const style = plainMode ? plainStyle : ansiStyle;
  if (event.type === "agent-start") {
    const resume = event.resumedSession ? ` resume=${event.resumedSession.sessionId}` : "";
    const start = formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.bold("start")} ${event.work.type} ${event.work.id} ${style.dim(`(${event.work.action})`)}${style.dim(resume)}`);
    const config = formatAgentConfig(event.work, event.agentConfig, style);
    return `${start}\n${config}`;
  }
  if (event.type === "agent-recovery") {
    const label = event.mode === "retry" ? "retrying same session" : event.mode === "context-overflow" ? "context window exhausted; starting compact continuation" : "escalating";
    const prompt = event.prompt ? ` prompt=${event.prompt}` : "";
    return `${formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.warn(label)} ${style.dim(event.reason)}${style.dim(prompt)}`)}\n`;
  }
  if (event.type === "run-log") return `${formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.dim("log")} ${style.path(event.dir)}`)}\n`;
  if (event.type === "agent-session") return `${formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.dim(`${event.session.tool} session`)} ${event.session.sessionId}`)}\n`;
  if (event.type === "agent-complete") {
    return `${formatWorkLine(event.work, style, `${formatAgentIdentity(event.agentConfig ?? event.tool, style)} ${style.dim("exited")} ${event.exitCode === 0 ? style.ok(String(event.exitCode)) : style.warn(String(event.exitCode))}`)}\n`;
  }
  if (event.type === "file-changes") return formatFileChanges(event.work, event.files, style);
  if (event.type === "git-commit") return `${formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.ok("committed")} ${style.quote(event.message)}`)}\n`;
  if (event.type === "interrupted") {
    return `${formatWorkLine(event.work, style, `${style.sdlc("sdlc")} ${style.warn("interrupted")} rerun start to resume${event.session ? ` session ${event.session.sessionId}` : ""}`)}\n`;
  }
  if (event.type === "completed") return `${style.sdlc("sdlc")} ${style.ok("completed")} ${event.iterations} iteration(s)\n`;
  if (event.type === "no-work") return `${style.sdlc("sdlc")} ${style.dim("no eligible work")} epic ${event.epicId}\n`;
  if (event.type === "notification") {
    const name = event.name ? ` ${event.name}` : "";
    return `${style.sdlc("sdlc")} ${style.dim("notified")} ${event.channel}${name}\n`;
  }
  if (event.type === "notification-failed") {
    const name = event.name ? ` ${event.name}` : "";
    return `${style.sdlc("sdlc")} ${style.warn("notification failed")} ${event.channel}${name}: ${style.dim(event.error)}\n`;
  }
  if (event.type === "agent-output") {
    const summary = summarizeAgentLine(event.tool, event.line, style);
    return summary ? `${formatWorkLine(event.work, style, `${formatAgentIdentity(event.agentConfig ?? event.tool, style)} ${summary}`)}\n` : "";
  }
  return "";
}

function formatAgentConfig(work: Workish, config: AgentConfig, style: ProgressStyle): string {
  const resume = config.resumedSession ? ` resume=${config.resumedSession.sessionId}` : "";
  const agent = config.agent ? ` agent=${config.agent}` : "";
  return `${formatWorkLine(work, style, `${style.sdlc("sdlc")} ${style.dim("agent config")} ${formatAgentIdentity(config, style)} mode=${config.executionMode} source=${config.commandSource}${agent}${resume} command=${style.path(config.commandPreview)}`)}\n`;
}

type Workish = StartEvent extends infer Event ? Event extends { work: infer Work } ? Work : never : never;

type AgentIdentity = string | Pick<AgentConfigSummary, "tool" | "model" | "reasoningEffort" | "reasoningEffortApplied">;

function formatAgentIdentity(agent: AgentIdentity, style: ProgressStyle): string {
  if (typeof agent === "string") return style.agentTool(`[${agent}]`);
  const model = agent.model ?? "default";
  const reasoning = agent.reasoningEffort ?? "none";
  const requested = agent.reasoningEffortApplied ? "" : " requested";
  return `${style.agentTool(`[${agent.tool}]`)} ${style.path(model)} ${style.dim(`[${reasoning}${requested}]`)}`;
}

function formatWorkLine(work: Workish, style: ProgressStyle, message: string): string {
  return `${style.dim(`[${work.type} ${work.id} ${workPhase(work)}]`)} ${message}`;
}

function workPhase(work: Workish): string {
  if (work.action === "plan-task") return "planning";
  if (work.action === "implement-task") return "coding";
  if (work.action === "review-task") return "review";
  if (work.action === "address-review") return "changes";
  if (work.action === "review-addressed-feedback") return "re-review";
  if (work.action === "specify-story") return "spec";
  return work.action;
}

function summarizeAgentLine(tool: string, line: string, style = ansiStyle): string {
  try {
    const parsed = JSON.parse(line) as AgentJsonEvent;
    if (tool === "opencode") return summarizeOpenCodeEvent(parsed, style);
    if (parsed.type === "thread.started") return "";
    if (parsed.type === "turn.started") return style.dim("turn started");
    if (parsed.type === "turn.completed") return style.ok("turn completed");
    if (parsed.type === "turn.failed") return `${style.warn("turn failed")}${parsed.error?.message ? `: ${parsed.error.message}` : ""}`;
    if (parsed.type === "error") return parsed.message ? `${style.warn("error")}: ${parsed.message}` : style.warn("error");
    if (parsed.type === "item.started") return summarizeItem("started", parsed.item ?? parsed.payload, style);
    if (parsed.type === "item.completed") return summarizeItem("completed", parsed.item ?? parsed.payload, style);
    if (parsed.type === "response_item") return summarizeItem("completed", parsed.payload, style);
    if (parsed.type === "event_msg") return summarizeEventMessage(parsed.payload, style);
    if (parsed.type) return style.dim(parsed.type);
  } catch {
    if (isCodexRolloutRecorderWarning(line)) {
      return "";
    }
    return style.muted(previewText(line, { maxLines: 4, maxChars: 800 }));
  }
  return "";
}

function summarizeOpenCodeEvent(parsed: AgentJsonEvent, style: ProgressStyle): string {
  if (parsed.type === "step_start") return style.dim("step started");
  if (parsed.type === "step_finish") {
    const tokens = parsed.part?.tokens ? ` ${singleLine(JSON.stringify(parsed.part.tokens))}` : "";
    return `${style.ok("step finished")}${tokens ? ` ${style.muted(tokens)}` : ""}`;
  }
  if (parsed.type === "text") {
    const text = parsed.part?.text ?? parsed.text ?? "";
    return text ? `${style.agent("agent")}${formatMarkdownBlock(text, style)}` : "";
  }
  if (parsed.type === "reasoning") {
    const text = parsed.part?.text ?? parsed.text ?? "";
    return `${style.reasoning("reasoning")}${text ? formatMarkdownBlock(text, style) : " (no visible summary emitted)"}`;
  }
  if (parsed.type === "tool_use") return summarizeOpenCodeToolUse(parsed.part, style);
  if (parsed.type === "tool" || parsed.type === "tool_start" || parsed.type === "tool_finish") {
    return summarizeItem(parsed.type === "tool_finish" ? "completed" : "started", parsed.part, style);
  }
  return parsed.type ? style.dim(parsed.type) : "";
}

function isCodexRolloutRecorderWarning(line: string): boolean {
  return /ERROR codex_core::session: failed to record rollout items: thread \S+ not found/.test(line);
}

function formatFileChanges(work: Workish, files: Array<{ path: string; status: string }>, style = ansiStyle): string {
  const visible = files.slice(0, 8);
  const lines = [formatWorkLine(work, style, `${style.sdlc("sdlc")} ${style.bold("files changed")} ${style.dim(`(${files.length})`)}`)];
  for (const file of visible) {
    lines.push(`  ${style.status(file.status.padEnd(2))} ${style.path(file.path)}`);
  }
  if (files.length > visible.length) lines.push(`  ${style.dim(`+${files.length - visible.length} more`)}`);
  return `${lines.join("\n")}\n`;
}

type ProgressStyle = {
  renderMarkdown: boolean;
  sdlc: (value: string) => string;
  agentTool: (value: string) => string;
  agent: (value: string) => string;
  reasoning: (value: string) => string;
  ok: (value: string) => string;
  warn: (value: string) => string;
  bold: (value: string) => string;
  dim: (value: string) => string;
  muted: (value: string) => string;
  path: (value: string) => string;
  status: (value: string) => string;
  quote: (value: string) => string;
};

const color = (code: number, value: string) => `\u001b[${code}m${value}\u001b[0m`;
const ansiStyle: ProgressStyle = {
  renderMarkdown: true,
  sdlc: (value) => color(2, color(36, value)),
  agentTool: (value) => color(2, color(35, value)),
  agent: (value) => color(1, color(32, value)),
  reasoning: (value) => color(1, color(34, value)),
  ok: (value) => color(2, color(32, value)),
  warn: (value) => color(2, color(31, value)),
  bold: (value) => color(2, color(1, value)),
  dim: (value) => color(2, value),
  muted: (value) => color(2, value),
  path: (value) => color(2, color(33, value)),
  status: (value) => color(2, color(36, value)),
  quote: (value) => color(2, color(33, `"${value}"`))
};
const plainStyle: ProgressStyle = {
  renderMarkdown: false,
  sdlc: identity,
  agentTool: identity,
  agent: identity,
  reasoning: identity,
  ok: identity,
  warn: identity,
  bold: identity,
  dim: identity,
  muted: identity,
  path: identity,
  status: identity,
  quote: (value) => `"${value}"`
};

function identity(value: string): string {
  return value;
}

type AgentJsonEvent = {
  type?: string;
  message?: string;
  error?: { message?: string };
  item?: AgentItem;
  payload?: AgentItem;
  text?: string;
  part?: AgentItem;
};

type AgentItem = {
  type?: string;
  status?: string;
  text?: string;
  message?: string;
  summary?: unknown;
  content?: unknown;
  encrypted_content?: string;
  name?: string;
  input?: string;
  arguments?: string;
  output?: string;
  call_id?: string;
  phase?: string;
  info?: unknown;
  cmd?: string;
  command?: string;
  stdout?: string;
  stderr?: string;
  tokens?: unknown;
  callID?: string;
  tool?: string;
  state?: OpenCodeToolState;
};

type OpenCodeToolState = {
  status?: string;
  input?: unknown;
  output?: string;
  title?: string;
  metadata?: {
    output?: string;
    description?: string;
    exit?: number;
    [key: string]: unknown;
  };
};

function summarizeItem(state: "started" | "completed", item: AgentItem | undefined, style: ProgressStyle): string {
  if (!item) return style.dim(`item ${state}`);
  switch (item.type) {
    case "agent_message":
    case "message":
      return `${style.agent("agent")}${formatMarkdownBlock(extractMessageText(item), style)}`;
    case "reasoning":
      return `${style.reasoning("reasoning")}${formatReasoning(item, style)}`;
    case "function_call":
      return state === "started" ? `${formatCommandLabel(item, style)}${formatToolInput(item.arguments, style)}` : "";
    case "function_call_output":
      return `${style.bold("command output")} ${style.dim(item.call_id ?? "")}${formatToolOutput(item.output, style)}`;
    case "custom_tool_call":
      return state === "started" ? `${formatCommandLabel(item, style)}${formatToolInput(item.input, style)}` : "";
    case "custom_tool_call_output":
      return `${style.bold("command output")} ${style.dim(item.call_id ?? "")}${formatToolOutput(item.output, style)}`;
    default:
      return summarizeGenericItem(state, item, style);
  }
}

function summarizeGenericItem(state: "started" | "completed", item: AgentItem, style: ProgressStyle): string {
  const command = item.cmd ?? item.command ?? item.input ?? item.arguments;
  const output = item.output ?? item.stdout ?? item.stderr;
  if (command && looksToolLike(item)) {
    if (state !== "started" && !output) return "";
    return `${formatCommandLabel(item, style)}${formatToolInput(command, style)}`;
  }
  if (output && looksToolLike(item)) {
    return `${style.bold("command output")} ${style.dim(item.call_id ?? item.name ?? item.type ?? "")}${formatToolOutput(output, style)}`;
  }
  return `${style.dim(item.type ?? "agent event")} ${style.muted(describeItem(item))}`;
}

function summarizeOpenCodeToolUse(item: AgentItem | undefined, style: ProgressStyle): string {
  if (!item) return style.dim("tool use");
  const toolName = item.tool ?? item.name ?? item.type ?? "tool";
  const state = item.state;
  const status = state?.status ? ` ${style.dim(state.status)}` : "";
  const title = state?.title ?? state?.metadata?.description ?? "";
  const input = formatOpenCodeToolInput(state?.input, style);
  const output = state?.output ?? state?.metadata?.output;
  const outputBlock = output ? `${style.bold("command output")} ${style.dim(item.callID ?? "")}${formatToolOutput(output, style)}` : "";
  const titleLine = title ? `\n${indentMuted(title, style)}` : "";
  const header = `${formatToolNameLabel(toolName, style)}${status}`;
  return outputBlock ? `${header}${titleLine}${input}\n${outputBlock}` : `${header}${titleLine}${input}`;
}

function looksToolLike(item: AgentItem): boolean {
  const type = item.type ?? "";
  return /tool|command|exec|function|shell|patch|output/i.test(type) || Boolean(item.name || item.call_id);
}

function formatCommandLabel(item: AgentItem, style: ProgressStyle): string {
  const name = item.name ?? item.type ?? "";
  if (!name || /^(command_execution|exec_command|shell|bash|zsh|sh|function_call|custom_tool_call)$/.test(name)) {
    return style.bold("running command");
  }
  return `${style.bold("running command")} ${style.path(name)}`;
}

function formatToolNameLabel(name: string, style: ProgressStyle): string {
  if (!name || /^(command_execution|exec_command|function_call|custom_tool_call)$/.test(name)) {
    return style.bold("running command");
  }
  return `${style.bold("running command")} ${style.path(name)}`;
}

function summarizeEventMessage(item: AgentItem | undefined, style: ProgressStyle): string {
  if (!item) return style.dim("event");
  if (item.type === "agent_message") return `${style.agent("agent")} ${item.phase ? style.dim(`[${item.phase}]`) : ""}${formatMarkdownBlock(item.message ?? "", style)}`;
  if (item.type === "token_count") return `${style.dim("tokens")} ${style.muted(singleLine(JSON.stringify(item.info ?? {})))}`;
  return summarizeItem("completed", item, style);
}

function extractMessageText(item: AgentItem): string {
  if (item.text) return item.text;
  if (item.message) return item.message;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
        return typeof part === "string" ? part : JSON.stringify(part);
      })
      .join("\n");
  }
  return item.content ? JSON.stringify(item.content, null, 2) : "";
}

function formatReasoning(item: AgentItem, style: ProgressStyle): string {
  const summary = reasoningSummaryText(item.summary);
  if (summary) return formatMarkdownBlock(summary, style);
  if (item.text) return formatMarkdownBlock(item.text, style);
  if (item.content) return formatMarkdownBlock(typeof item.content === "string" ? item.content : JSON.stringify(item.content, null, 2), style);
  if (item.encrypted_content) return " (encrypted; no visible summary emitted)";
  return " (no visible summary emitted)";
}

function reasoningSummaryText(summary: unknown): string {
  if (!summary) return "";
  if (typeof summary === "string") return summary;
  if (Array.isArray(summary)) {
    return summary
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && "text" in entry && typeof entry.text === "string") return entry.text;
        return JSON.stringify(entry);
      })
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(summary, null, 2);
}

function formatToolInput(input: string | undefined, style: ProgressStyle): string {
  if (!input) return "";
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    if (typeof parsed.cmd === "string") return `\n${indentMuted(previewText(parsed.cmd, { maxLines: 2, maxChars: 180 }), style)}`;
    if (typeof parsed.command === "string") return `\n${indentMuted(previewText(parsed.command, { maxLines: 2, maxChars: 180 }), style)}`;
    return `\n${indentMuted(previewText(JSON.stringify(parsed, null, 2), { maxLines: 4, maxChars: 240 }), style)}`;
  } catch {
    return `\n${indentMuted(previewText(input, { maxLines: 2, maxChars: 180 }), style)}`;
  }
}

function formatOpenCodeToolInput(input: unknown, style: ProgressStyle): string {
  if (!input) return "";
  if (typeof input === "string") return formatToolInput(input, style);
  if (typeof input !== "object") return formatMutedBlock(previewText(String(input), { maxLines: 2, maxChars: 180 }), style);
  const record = input as Record<string, unknown>;
  const command = firstString(record.command, record.cmd, record.pattern, record.filePath, record.path);
  if (command) return formatMutedBlock(previewText(command, { maxLines: 2, maxChars: 180 }), style);
  return formatMutedBlock(previewText(JSON.stringify(record, null, 2), { maxLines: 4, maxChars: 240 }), style);
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function formatToolOutput(output: string | undefined, style: ProgressStyle): string {
  if (!output) return "";
  return formatMutedBlock(previewText(output, { maxLines: 8, maxChars: 800 }), style);
}

function formatBlock(value: string): string {
  if (!value) return "";
  return `\n${indent(value)}`;
}

function formatMutedBlock(value: string, style: ProgressStyle): string {
  if (!value) return "";
  return `\n${indentMuted(value, style)}`;
}

function formatMarkdownBlock(value: string, style: ProgressStyle): string {
  if (!value) return "";
  if (!style.renderMarkdown) return formatBlock(value);
  return formatBlock(renderMarkdown(value));
}

const markdownRenderer = new Marked(
  markedTerminal({
    reflowText: false,
    width: process.stderr.columns || process.stdout.columns || 100,
    showSectionPrefix: false
  })
);

function renderMarkdown(value: string): string {
  try {
    const rendered = markdownRenderer.parse(value);
    return typeof rendered === "string" ? rendered.trimEnd() : value;
  } catch {
    return value;
  }
}

function previewText(value: string, options: { maxLines: number; maxChars: number }): string {
  const lines = value.split(/\r?\n/);
  const visibleLines = lines.slice(0, options.maxLines);
  let preview = visibleLines.join("\n");
  let truncated = lines.length > options.maxLines;
  if (preview.length > options.maxChars) {
    preview = preview.slice(0, options.maxChars).trimEnd();
    truncated = true;
  }
  if (!truncated) return preview;
  return `${preview}\n...`;
}

function indent(value: string): string {
  return value.split(/\r?\n/).map((line) => `  ${line}`).join("\n");
}

function indentMuted(value: string, style: ProgressStyle): string {
  return value
    .split(/\r?\n/)
    .map((line) => style.muted(`  ${line}`))
    .join("\n");
}

function describeItem(item: AgentItem): string {
  const type = item.type ?? "unknown";
  const details = Object.entries(item)
    .filter(([key]) => key !== "type" && key !== "encrypted_content")
    .map(([key, value]) => `${key}=${singleLine(previewText(typeof value === "string" ? value : JSON.stringify(value), { maxLines: 2, maxChars: 300 }))}`)
    .join(" ");
  return details ? `${type} ${previewText(details, { maxLines: 4, maxChars: 900 })}` : type;
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const entrypoint = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (fileURLToPath(import.meta.url) === entrypoint) {
  const code = await runCli();
  process.exitCode = code;
}
