import { promises as fs } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitStatus, jsonRun, readJson, run, tempRepo } from "./helpers.js";

describe("sdlc CLI", () => {
  it("shows help without an error payload", async () => {
    const cwd = await tempRepo();
    const result = await run(["--help"], cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: sdlc");
    expect(result.stderr).toBe("");
  });

  it("provides agent-oriented help in JSON and plain text", async () => {
    const cwd = await tempRepo();
    const jsonResult = await jsonRun<{ kind: string; commands: Array<{ command: string }> }>(["agent", "help"], cwd);
    const plainResult = await run(["agent", "help", "--plain"], cwd);

    expect(jsonResult.kind).toBe("agent-help");
    expect(jsonResult.commands.map((entry) => entry.command)).toContain("sdlc next --epic <id>");
    expect(plainResult.stdout).toContain("SDLC Agent Help");
    expect(plainResult.stdout).toContain("sdlc task note <task-id> <text>");
  });

  it("initializes a workspace with JSON output by default", async () => {
    const cwd = await tempRepo();
    const result = await jsonRun<{ dataFile: string }>(["init"], cwd);

    expect(result.dataFile).toBe(".sdlc/data.json");
    await expect(fs.stat(path.join(cwd, ".sdlc", "docs"))).resolves.toBeTruthy();
    await expect(readJson(path.join(cwd, ".sdlc", "data.json"))).resolves.toMatchObject({
      version: 1,
      nextIds: { epic: 1, story: 1, task: 1 },
      activeRun: null
    });
  });

  it("creates markdown-first epics, stories, and tasks", async () => {
    const cwd = await tempRepo();
    const epic = await jsonRun<{ id: number; files: { requirements: string; design: string } }>(["epic", "create", "Build CLI"], cwd);
    const story = await jsonRun<{ id: number; files: { spec: string } }>(
      ["story", "create", "--epic", "1", "--brief", "Use local files", "Persistence"],
      cwd
    );
    const task = await jsonRun<{ id: number; files: { task: string } }>(["task", "create", "--story", "1", "--body", "Implement it", "Write storage"], cwd);
    const epicTask = await jsonRun<{ files: { task: string } }>(["task", "create", "--epic", "1", "Audit design"], cwd);

    expect(epic.id).toBe(1);
    expect(story.id).toBe(1);
    expect(task.id).toBe(1);
    expect(epicTask.files.task).toBe(".sdlc/docs/epic-1/tasks/task-2.md");
    await expect(fs.readFile(path.join(cwd, epic.files.requirements), "utf8")).resolves.toBe("# Build CLI Requirements\n");
    await expect(fs.readFile(path.join(cwd, epic.files.design), "utf8")).resolves.toBe("# Build CLI Design\n");
    await expect(fs.readFile(path.join(cwd, story.files.spec), "utf8")).resolves.toBe("# Persistence\n\nUse local files\n");
    await expect(fs.readFile(path.join(cwd, task.files.task), "utf8")).resolves.toBe("# Write storage\n\nImplement it\n");
  });

  it("emits deterministic plain output with --plain", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    const result = await run(["--plain", "epic", "list"], cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("1  open  Build CLI Requirements");
  });

  it("appends task notes to task markdown without requiring sections", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Investigate"], cwd);
    await jsonRun(["task", "note", "1", "--author", "agent", "Found a path"], cwd);

    const content = await fs.readFile(path.join(cwd, ".sdlc/docs/epic-1/tasks/task-1.md"), "utf8");
    expect(content).toContain("# Investigate\n");
    expect(content).toContain("### Note - ");
    expect(content).toContain("Author: agent");
    expect(content).toContain("Found a path");
  });

  it("validates dependencies and blocks dependent work", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "First"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "--depends-on", "task:1", "Second"], cwd);

    const blocked = await jsonRun<Array<{ id: number }>>(["task", "list", "--blocked"], cwd);
    expect(blocked.map((task) => task.id)).toEqual([2]);

    await jsonRun(["task", "status", "1", "in-progress"], cwd);
    await jsonRun(["task", "status", "1", "to-be-reviewed"], cwd);
    await jsonRun(["task", "status", "1", "done"], cwd);
    const next = await jsonRun<{ item: { id: number } }>(["next", "--epic", "1"], cwd);
    expect(next.item.id).toBe(2);
  });

  it("prioritizes open stories before open tasks and can claim active work", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Open task"], cwd);
    await jsonRun(["story", "create", "--epic", "1", "Open story"], cwd);

    const next = await jsonRun<{ item: { type: string; id: number; action: string } }>(["next", "--epic", "1"], cwd);
    expect(next.item).toMatchObject({ type: "story", id: 1, action: "specify-story" });

    await jsonRun(["story", "edit", "1", "--status", "in-progress"], cwd);
    const claimed = await jsonRun<{ item: { type: string; status: string }; activeRun: { itemType: string; itemId: number } }>(
      ["next", "--epic", "1", "--claim"],
      cwd
    );
    expect(claimed.item).toMatchObject({ type: "task", status: "in-progress" });
    expect(claimed.activeRun).toMatchObject({ itemType: "task", itemId: 1 });
  });

  it("rejects dependency cycles", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "First"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "--depends-on", "task:1", "Second"], cwd);

    const result = await run(["task", "depends", "add", "1", "task:2"], cwd);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error.code).toBe("dependency_cycle");
  });

  it("reports validation errors for missing referenced docs", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await fs.rm(path.join(cwd, ".sdlc/docs/epic-1/design.md"));

    const result = await run(["validate"], cwd);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).valid).toBe(false);
    expect(JSON.parse(result.stdout).errors[0]).toContain("Referenced file does not exist");
  });

  it("does not leave generated tests dirty outside the temp repository", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    expect(await gitStatus(cwd)).toContain(".sdlc/");
  });

  it("discovers the workspace from a nested directory", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    const nested = path.join(cwd, "packages", "app");
    await fs.mkdir(nested, { recursive: true });

    const epics = await jsonRun<Array<{ id: number }>>(["epic", "list"], nested);
    expect(epics.map((epic) => epic.id)).toEqual([1]);
  });
});
