#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { agentHelp, agentHelpText } from "./agentHelp.js";
import { startLoop } from "./automation.js";
import { SdlcService } from "./domain.js";
import { AppError, isAppError } from "./errors.js";
import { errorJson, json, plain } from "./format.js";
import type { EpicStatus, StoryStatus, TaskStatus } from "./types.js";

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
    .action((title, options) =>
      emit(
        service.createTask(title, {
          epicId: options.epic ? numberArg(options.epic, "epic id") : undefined,
          storyId: options.story ? numberArg(options.story, "story id") : undefined,
          dependsOn: options.dependsOn,
          body: options.body,
          bodyFile: options.bodyFile,
          taskFile: options.taskFile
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
    .action((id, options) =>
      emit(service.editTask(numberArg(id, "task id"), { status: options.status as TaskStatus | undefined, taskFile: options.taskFile }))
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
    .option("--codex-cmd <command>")
    .option("--codex-arg <arg>", "Additional argument passed to Codex", collect, [])
    .option("--danger-bypass")
    .action((options) =>
      emit(
        startLoop(service, {
          epicId: numberArg(options.epic, "epic id"),
          once: Boolean(options.once),
          dryRun: Boolean(options.dryRun),
          promptOnly: Boolean(options.promptOnly),
          maxIterations: options.maxIterations ? numberArg(options.maxIterations, "max iterations") : undefined,
          codexCmd: options.codexCmd,
          codexArgs: options.codexArg,
          dangerBypass: Boolean(options.dangerBypass)
        })
      )
    );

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

function collect(value: string, previous: string[]): string[] {
  previous.push(value);
  return previous;
}

function numberArg(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AppError("invalid_argument", `${name} must be a positive integer.`);
  }
  return parsed;
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new AppError("missing_argument", message);
  return value;
}

const entrypoint = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (fileURLToPath(import.meta.url) === entrypoint) {
  const code = await runCli();
  process.exitCode = code;
}
