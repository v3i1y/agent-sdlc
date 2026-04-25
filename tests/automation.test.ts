import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { commitAll, gitStatus, jsonRun, readJson, run, tempRepo } from "./helpers.js";

type StartEventLike = {
  type: string;
  dir?: string;
  prompt?: string;
  events?: string;
  mode?: string;
  work?: {
    action?: string;
  };
  agentConfig?: {
    reasoningEffort?: string;
    executionMode?: string;
    resumedSession?: { tool: string; sessionId: string };
  };
  files?: Array<{ path: string }>;
};

describe("sdlc start automation", () => {
  it("runs implementation and review agents with activeRun recovery", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<StartEventLike>>(
      ["start", "--epic", "1", "--events"],
      cwd
    );
    const data = await readJson<{ activeRun: unknown; tasks: Record<string, { status: string }> }>(path.join(cwd, ".sdlc/data.json"));
    const runLog = events.find((event) => event.type === "run-log");
    const fileChanges = events.find((event) => event.type === "file-changes");

    expect(events.at(-1)).toMatchObject({ type: "completed" });
    expect(runLog?.dir).toMatch(/^\.sdlc\/runs\//);
    await expect(fs.readFile(path.join(cwd, runLog!.prompt!), "utf8")).resolves.toContain("Action: implement-task");
    await expect(fs.readFile(path.join(cwd, runLog!.events!), "utf8")).resolves.toContain("\"type\":\"agent-output\"");
    await expect(fs.readFile(path.join(cwd, runLog!.dir, "command.json"), "utf8")).resolves.toContain('"agentConfig"');
    expect(runLog?.agentConfig).toMatchObject({ reasoningEffort: "medium", executionMode: "custom" });
    expect(events.find((event) => event.type === "agent-start")?.agentConfig).toMatchObject({ reasoningEffort: "medium", executionMode: "custom" });
    expect(fileChanges?.files?.some((file) => file.path === "implementation.txt")).toBe(true);
    expect(data.tasks["1"]?.status).toBe("done");
    expect(data.activeRun).toBeNull();
    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("Complete task 1: Implement feature");
  });

  it("runs open story expansion and commits created tasks", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["story", "create", "--epic", "1", "--brief", "Need persistence", "Persistence"], cwd);
    await commitAll(cwd);

    await jsonRun(["start", "--epic", "1", "--once", "--events"], cwd);
    const data = await readJson<{ activeRun: unknown; stories: Record<string, { status: string }>; tasks: Record<string, unknown> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(data.stories["1"]?.status).toBe("in-progress");
    expect(Object.keys(data.tasks)).toEqual(["1"]);
    expect(data.activeRun).toBeNull();
    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("Specify story 1: Persistence");
  });

  it("prints prompt-only output without invoking Codex", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);

    const summary = await jsonRun<{ prompts: Array<{ prompt: string }> }>(["start", "--epic", "1", "--prompt-only"], cwd);
    expect(summary.prompts[0]?.prompt).toContain("Action: implement-task");
    expect(summary.prompts[0]?.prompt).toContain("## Context Packet");
    expect(summary.prompts[0]?.prompt).toContain("### Task");
    expect(summary.prompts[0]?.prompt).toContain("Implement feature");
    expect(summary.prompts[0]?.prompt).toContain("Do not re-read these files mechanically");
    expect(summary.prompts[0]?.prompt).toContain("## Embedded SDLC Agent Help");
    expect(summary.prompts[0]?.prompt).toContain("SDLC Agent Help");
  });

  it("stores the agent session id for a resumable implementation run", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const result = await run(["start", "--epic", "1", "--once"], cwd);
    const data = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string }; codexThreadId?: string } | null; tasks: Record<string, { status: string }> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
    expect(data.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "fake-thread-1" });
    expect(data.activeRun?.codexThreadId).toBeUndefined();
  });

  it("retries the same agent session once when completion constraints are not met", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeConstraintCodex(cwd, "retry");
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--once", "--events"], cwd);
    const data = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string } } | null; tasks: Record<string, { status: string }> }>(
      path.join(cwd, ".sdlc/data.json")
    );
    const recoveries = events.filter((event) => event.type === "agent-recovery");
    const starts = events.filter((event) => event.type === "agent-start");

    expect(recoveries.map((event) => event.mode)).toEqual(["retry"]);
    expect(starts[1]?.agentConfig?.resumedSession).toEqual({ tool: "codex", sessionId: "fake-thread-1" });
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
    expect(data.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "fake-thread-1" });
  });

  it("escalates once after the same-session recovery still misses constraints", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeConstraintCodex(cwd, "escalation");
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--once", "--events"], cwd);
    const data = await readJson<{ tasks: Record<string, { status: string }> }>(path.join(cwd, ".sdlc/data.json"));
    const recoveries = events.filter((event) => event.type === "agent-recovery");
    const starts = events.filter((event) => event.type === "agent-start");

    expect(recoveries.map((event) => event.mode)).toEqual(["retry", "escalation"]);
    expect(starts.at(-1)?.agentConfig?.reasoningEffort).toBe("xhigh");
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
  });

  it("prints specific agent item details without truncating visible output", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const result = await run(["start", "--epic", "1", "--once"], cwd);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toContain("\"type\": \"agent-output\"");
    expect(result.stderr).toContain("reasoning");
    expect(result.stderr).toContain("agent config");
    expect(result.stderr).toContain("[task 1 coding]");
    expect(result.stderr).toContain("reasoning=medium");
    expect(result.stderr).toContain("tool=codex");
    expect(result.stderr).toContain("mode=custom");
    expect(result.stderr).toContain("checked the task");
    expect(result.stderr).toContain("END_REASONING_MESSAGE");
    expect(result.stderr).toContain("running command");
    expect(result.stderr).toContain("command output");
    expect(result.stderr).not.toContain("running command exec_command");
    expect(result.stderr).toContain("npm test -- --runInBand");
    expect(result.stderr).toContain("...");
    expect(result.stderr).not.toContain("truncated in terminal UI");
    expect(result.stderr).not.toContain("full output is in the run log");
    expect(result.stderr.match(/running command/g)?.length).toBe(1);
    expect(result.stderr).not.toContain("END_OF_HUGE_COMMAND");
    expect(result.stderr).not.toContain("END_OF_HUGE_TOOL_OUTPUT");
    expect(result.stderr).not.toContain("END_OF_UNKNOWN_TOOL_OUTPUT");
    expect(result.stderr).not.toContain("END_OF_RAW_OUTPUT");
    expect(result.stderr).toContain("agent");
    expect(result.stderr).toContain("Agent markdown");
    expect(result.stderr).toContain("This is a deliberately long visible agent message");
    expect(result.stderr).toContain("END_OF_LONG_MESSAGE");
    expect(result.stderr).not.toContain("failed to record rollout items");
  });

  it("commits when a review approves without an agent commit", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    await jsonRun(["start", "--epic", "1", "--events"], cwd);

    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("Complete task 1: Implement feature");
  });

  it("re-reviews addressed feedback and lets the reviewer fix remaining issues", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeFeedbackCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--events"], cwd);
    const data = await readJson<{ activeRun: unknown; tasks: Record<string, { status: string }> }>(path.join(cwd, ".sdlc/data.json"));
    const starts = events.filter((event) => event.type === "agent-start");

    expect(starts.map((event) => event.work?.action)).toEqual([
      "implement-task",
      "review-task",
      "address-review",
      "review-addressed-feedback"
    ]);
    expect(data.tasks["1"]?.status).toBe("done");
    expect(data.activeRun).toBeNull();
    expect(await fs.readFile(path.join(cwd, "implementation.txt"), "utf8")).toContain("reviewer final fix");
    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("Complete addressed review for task 1: Implement feature");
  });

  it("recovers and commits an already-approved active run left by an older crash", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    await fs.writeFile(path.join(cwd, "implementation.txt"), "implemented\n");
    const dataPath = path.join(cwd, ".sdlc/data.json");
    const data = await readJson<{
      activeRun: unknown;
      tasks: Record<string, { status: string; updatedAt: string }>;
    }>(dataPath);
    data.tasks["1"]!.status = "done";
    data.tasks["1"]!.updatedAt = "2026-01-01T00:00:00.000Z";
    data.activeRun = {
      itemType: "task",
      itemId: 1,
      action: "review-task",
      epicId: 1,
      codexThreadId: "old-thread",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\n");

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--events"], cwd);
    const recovered = await readJson<{ activeRun: unknown }>(dataPath);

    expect(events.at(-1)).toMatchObject({ type: "completed" });
    expect(events.filter((event) => event.type === "agent-session")).toEqual([]);
    expect(recovered.activeRun).toBeNull();
    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("Complete task 1: Implement feature");
  });

  it("resumes old codexThreadId active runs and rewrites generic agent session metadata", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const dataPath = path.join(cwd, ".sdlc/data.json");
    const data = await readJson<{ activeRun: unknown }>(dataPath);
    data.activeRun = {
      itemType: "task",
      itemId: 1,
      action: "implement-task",
      epicId: 1,
      codexThreadId: "old-thread",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\n");

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--once", "--events"], cwd);
    const rewritten = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string }; codexThreadId?: string } | null }>(
      dataPath
    );

    expect(events.find((event) => event.type === "agent-start")?.agentConfig?.resumedSession).toEqual({ tool: "codex", sessionId: "old-thread" });
    expect(rewritten.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "fake-thread-1" });
    expect(rewritten.activeRun?.codexThreadId).toBeUndefined();
  });

  it("runs OpenCode from .sdlcrc and renders visible JSON events", async () => {
    const cwd = await tempRepo();
    const fakeOpenCode = await writeFakeOpenCode(cwd);
    await writeSdlcConfig(cwd, "opencode", fakeOpenCode);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "--complexity", "high", "Implement feature"], cwd);
    await commitAll(cwd);

    const result = await run(["start", "--epic", "1", "--once"], cwd);
    const data = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string } } | null; tasks: Record<string, { status: string }> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("tool=opencode");
    expect(result.stderr).toContain("reasoning=high");
    expect(result.stderr).toContain("OpenCode visible reasoning");
    expect(result.stderr).toContain("OpenCode agent message");
    expect(result.stderr).toMatch(/running command.*bash/s);
    expect(result.stderr).toContain("Print from OpenCode tool");
    expect(result.stderr).toContain("echo opencode-tool");
    expect(result.stderr).toContain("command output");
    expect(result.stderr).toContain("opencode-tool");
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
    expect(data.activeRun?.agentSession).toEqual({ tool: "opencode", sessionId: "ses_fake_1" });
  });
});

async function writeSdlcConfig(cwd: string, tool: "codex" | "opencode", command: string): Promise<void> {
  await fs.writeFile(
    path.join(cwd, ".sdlcrc.yml"),
    `agent:
  tool: ${tool}
  command: ${JSON.stringify(command)}
  args: []
  danger: false
  logRuns: true
  stages:
    specify-story:
      tool: ${tool}
      reasoning: xhigh
      model: null
      agent: null
    implement-task:
      tool: ${tool}
      reasoning: ${tool === "opencode" ? "high" : "medium"}
      model: null
      agent: null
    review-task:
      tool: ${tool}
      reasoning: medium
      model: null
      agent: null
    address-review:
      tool: ${tool}
      reasoning: medium
      model: null
      agent: null
    review-addressed-feedback:
      tool: ${tool}
      reasoning: medium
      model: null
      agent: null
`,
    "utf8"
  );
}

async function writeFakeCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-codex.mjs");
  await fs.writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

const prompt = await new Promise((resolve) => {
  let value = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => value += chunk);
  process.stdin.on("end", () => resolve(value));
});

const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
const now = "2026-01-01T00:00:00.000Z";
const action = data.activeRun?.action ?? "";
const hugeCommand = "npm test -- --runInBand " + Array.from({ length: 80 }, (_, index) => "&& echo command-" + index).join(" ") + " END_OF_HUGE_COMMAND";
const hugeOutput = Array.from({ length: 80 }, (_, index) => "tool output line " + index).join("\\n") + "\\nEND_OF_HUGE_TOOL_OUTPUT";
const unknownToolOutput = Array.from({ length: 80 }, (_, index) => "unknown tool line " + index).join("\\n") + "\\nEND_OF_UNKNOWN_TOOL_OUTPUT";
const rawOutput = "raw command output " + "z".repeat(2000) + " END_OF_RAW_OUTPUT";
console.log(JSON.stringify({ type: "thread.started", thread_id: "fake-thread-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", summary: "**checked the task** " + "r".repeat(240) + " END_REASONING_MESSAGE" } }));
console.log(JSON.stringify({ type: "item.started", item: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: hugeCommand }) } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: hugeCommand }) } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "function_call_output", call_id: "call-test", output: hugeOutput } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "exec_command_output", stdout: unknownToolOutput } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "## Agent markdown\\n\\nThis is a deliberately long visible agent message " + "x".repeat(240) + " END_OF_LONG_MESSAGE" } }));
console.error(rawOutput);
console.error("2026-04-25T16:15:25.571471Z ERROR codex_core::session: failed to record rollout items: thread fake-thread-1 not found");

function writeData() {
  return fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}

if (prompt.includes("Action: specify-story") || action === "specify-story") {
  const story = data.stories["1"];
  story.status = "in-progress";
  story.updatedAt = now;
  const taskId = data.nextIds.task++;
  const taskPath = ".sdlc/docs/epic-1/stories/story-1/tasks/task-1.md";
  await fs.mkdir(path.dirname(path.join(process.cwd(), taskPath)), { recursive: true });
  await fs.writeFile(path.join(process.cwd(), taskPath), "# Implement persistence\\n");
  data.tasks[String(taskId)] = {
    id: taskId,
    epicId: 1,
    storyId: 1,
    status: "open",
    files: { task: taskPath },
    dependsOn: [],
    createdAt: now,
    updatedAt: now
  };
  await writeData();
} else if (prompt.includes("Action: implement-task") || action === "implement-task") {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented\\n");
  data.tasks["1"].status = "to-be-reviewed";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (prompt.includes("Action: review-task") || action === "review-task") {
  await fs.appendFile(path.join(process.cwd(), ".sdlc/docs/epic-1/tasks/task-1.md"), "\\nreview approved\\n");
  data.tasks["1"].status = "done";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (prompt.includes("Action: address-review") || action === "address-review") {
  data.tasks["1"].status = "addressed-feedback";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (prompt.includes("Action: review-addressed-feedback") || action === "review-addressed-feedback") {
  data.tasks["1"].status = "done";
  await writeData();
}

console.log(JSON.stringify({ ok: true }));
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function writeFakeConstraintCodex(cwd: string, repairOn: "retry" | "escalation" | "never"): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, `fake-constraint-${repairOn}.mjs`);
  await fs.writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

const prompt = await new Promise((resolve) => {
  let value = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => value += chunk);
  process.stdin.on("end", () => resolve(value));
});

const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
const now = "2026-01-01T00:00:00.000Z";
console.log(JSON.stringify({ type: "thread.started", thread_id: "fake-thread-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "constraint test agent" } }));

if (prompt.includes("Action: implement-task") || prompt.includes("SDLC Recovery Prompt") || prompt.includes("SDLC Escalation Prompt")) {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented after constraint test\\n");
  const shouldRepair =
    ${JSON.stringify(repairOn)} === "retry" && prompt.includes("SDLC Recovery Prompt") ||
    ${JSON.stringify(repairOn)} === "escalation" && prompt.includes("SDLC Escalation Prompt");
  if (shouldRepair) {
    data.tasks["1"].status = "to-be-reviewed";
    data.tasks["1"].updatedAt = now;
  }
  await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function writeFakeFeedbackCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-feedback-codex.mjs");
  await fs.writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

const prompt = await new Promise((resolve) => {
  let value = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => value += chunk);
  process.stdin.on("end", () => resolve(value));
});

const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
const now = "2026-01-01T00:00:00.000Z";
const action = prompt.match(/Action: ([a-z-]+)/)?.[1] ?? data.activeRun?.action ?? "";
console.log(JSON.stringify({ type: "thread.started", thread_id: "feedback-thread" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "feedback workflow " + action } }));

function writeData() {
  return fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}

if (action === "implement-task") {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented with review issue\\n");
  data.tasks["1"].status = "to-be-reviewed";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (action === "review-task") {
  await fs.appendFile(path.join(process.cwd(), ".sdlc/docs/epic-1/tasks/task-1.md"), "\\nReview: change requested. Fix the issue.\\n");
  data.tasks["1"].status = "change-requested";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (action === "address-review") {
  await fs.appendFile(path.join(process.cwd(), "implementation.txt"), "addressed original feedback\\n");
  await fs.appendFile(path.join(process.cwd(), ".sdlc/docs/epic-1/tasks/task-1.md"), "\\nAddressed feedback: original issue fixed.\\n");
  data.tasks["1"].status = "addressed-feedback";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (action === "review-addressed-feedback") {
  await fs.appendFile(path.join(process.cwd(), "implementation.txt"), "reviewer final fix\\n");
  await fs.appendFile(path.join(process.cwd(), ".sdlc/docs/epic-1/tasks/task-1.md"), "\\nAddressed-feedback review: fixed final issue and approved.\\n");
  data.tasks["1"].status = "done";
  data.tasks["1"].updatedAt = now;
  await writeData();
}
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function writeFakeOpenCode(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeOpenCode = path.join(binDir, "fake-opencode.mjs");
  await fs.writeFile(
    fakeOpenCode,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

const prompt = process.argv.at(-1) ?? "";
const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
const now = "2026-01-01T00:00:00.000Z";

console.log(JSON.stringify({ type: "step_start", sessionID: "ses_fake_1", part: { type: "step-start" } }));
console.log(JSON.stringify({ type: "reasoning", sessionID: "ses_fake_1", part: { type: "reasoning", text: "OpenCode visible reasoning" } }));
console.log(JSON.stringify({ type: "text", sessionID: "ses_fake_1", part: { type: "text", text: "## OpenCode agent message" } }));
console.log(JSON.stringify({
  type: "tool_use",
  sessionID: "ses_fake_1",
  part: {
    type: "tool",
    callID: "tool_fake_1",
    tool: "bash",
    state: {
      status: "completed",
      input: { command: "echo opencode-tool", description: "Print from OpenCode tool" },
      output: "opencode-tool\\n",
      title: "Print from OpenCode tool",
      metadata: { exit: 0, output: "opencode-tool\\n", description: "Print from OpenCode tool" }
    }
  }
}));

if (prompt.includes("Action: implement-task")) {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented by opencode\\n");
  data.tasks["1"].status = "to-be-reviewed";
  data.tasks["1"].updatedAt = now;
  await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}

console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_fake_1", part: { type: "step-finish", tokens: { total: 1 } } }));
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeOpenCode, 0o755);
  return fakeOpenCode;
}
