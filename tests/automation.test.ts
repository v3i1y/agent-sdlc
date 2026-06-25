import { promises as fs } from "node:fs";
import http from "node:http";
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
  channel?: string;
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

  it("sends a Telegram notification when the full start run completes", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    const telegram = await startFakeTelegram();
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await fs.appendFile(
      path.join(cwd, ".sdlcrc.yml"),
      `notifications:
  channels:
    - type: telegram
      name: primary
      botToken: test-token
      chatId: chat-1
      apiBaseUrl: ${telegram.url}
`,
      "utf8"
    );
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    try {
      const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--events"], cwd);

      expect(events.find((event) => event.type === "notification")).toMatchObject({ channel: "telegram" });
      expect(telegram.requests).toHaveLength(1);
      expect(telegram.requests[0]?.url).toBe("/bottest-token/sendMessage");
      expect(telegram.requests[0]?.body).toMatchObject({ chat_id: "chat-1", disable_notification: false });
      expect(telegram.requests[0]?.body.text).toContain("SDLC run completed");
      expect(telegram.requests[0]?.body.text).toContain("repo: " + path.basename(cwd));
      expect(telegram.requests[0]?.body.text).toContain("epic: 1");
    } finally {
      await telegram.close();
    }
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

  it("runs a separate planning stage before high-complexity implementation", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "--complexity", "high", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<StartEventLike>>(["start", "--epic", "1", "--once", "--events"], cwd);
    const data = await readJson<{
      activeRun: unknown;
      tasks: Record<string, { status: string; plannedAt?: string }>;
    }>(path.join(cwd, ".sdlc/data.json"));
    const task = await fs.readFile(path.join(cwd, ".sdlc/docs/epic-1/tasks/task-1.md"), "utf8");

    expect(events.find((event) => event.type === "agent-start")?.work?.action).toBe("plan-task");
    expect(events.find((event) => event.type === "agent-start")?.agentConfig?.reasoningEffort).toBe("xhigh");
    expect(data.tasks["1"]?.status).toBe("in-progress");
    expect(data.tasks["1"]?.plannedAt).toBeTruthy();
    expect(data.activeRun).toBeNull();
    expect(task).toContain("Implementation plan from fake agent");
    expect(await gitStatus(cwd)).toContain(".sdlc/docs/epic-1/tasks/task-1.md");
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

  it("persists streamed agent session id before the agent process exits", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeSessionProbeCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const result = await run(["start", "--epic", "1", "--once"], cwd);
    const data = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string } } | null; tasks: Record<string, { status: string }> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("session observed before exit");
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
    expect(data.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "probe-thread" });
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
    await expect(fs.readFile(path.join(cwd, recoveries[0]!.prompt!), "utf8")).resolves.toContain(
      "already present in this resumed agent session"
    );
    await expect(fs.readFile(path.join(cwd, recoveries[0]!.prompt!), "utf8")).resolves.not.toContain("## Context Packet");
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

  it("starts a fresh compact continuation thread after context window overflow", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeContextOverflowCodex(cwd);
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

    expect(recoveries.map((event) => event.mode)).toEqual(["context-overflow"]);
    expect(starts).toHaveLength(2);
    expect(starts[0]?.agentConfig?.resumedSession).toBeUndefined();
    expect(starts[1]?.agentConfig?.resumedSession).toBeUndefined();
    await expect(fs.readFile(path.join(cwd, recoveries[0]!.prompt!), "utf8")).resolves.toContain("# SDLC Context Overflow Continuation");
    await expect(fs.readFile(path.join(cwd, recoveries[0]!.prompt!), "utf8")).resolves.toContain("Do not try to resume the exhausted session.");
    await expect(fs.readFile(path.join(cwd, ".overflow-continuation-prompt.md"), "utf8")).resolves.toContain("SDLC Context Overflow Continuation");
    expect(data.tasks["1"]?.status).toBe("to-be-reviewed");
    expect(data.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "fresh-thread" });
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
    expect(result.stderr).toContain("[codex]");
    expect(result.stderr).toContain("default");
    expect(result.stderr).toContain("[medium requested]");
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
    expect(result.stderr.match(/running command/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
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
	    const runLogs = events.filter((event) => event.type === "run-log");
	    const prompts = await Promise.all(runLogs.map((event) => fs.readFile(path.join(cwd, event.prompt!), "utf8")));

	    expect(starts.map((event) => event.work?.action)).toEqual([
	      "implement-task",
	      "review-task",
	      "address-review",
	      "review-addressed-feedback"
	    ]);
	    expect(starts[0]?.agentConfig?.resumedSession).toBeUndefined();
	    expect(starts[1]?.agentConfig?.resumedSession).toBeUndefined();
	    expect(starts[2]?.agentConfig?.resumedSession).toEqual({ tool: "codex", sessionId: "feedback-thread" });
	    expect(starts[3]?.agentConfig?.resumedSession).toEqual({ tool: "codex", sessionId: "feedback-thread" });
	    expect(prompts[1]).toContain("Action: review-task");
	    expect(prompts[1]).toContain("## Context Packet");
	    expect(prompts[2]).toContain("# SDLC Transition Prompt");
	    expect(prompts[2]).toContain("Action: address-review");
	    expect(prompts[2]).toContain("Review: change requested. Fix the issue.");
	    expect(prompts[2]).not.toContain("## Context Packet");
	    expect(prompts[3]).toContain("Action: review-addressed-feedback");
	    expect(prompts[3]).toContain("Addressed feedback: original issue fixed.");
	    expect(prompts[3]).not.toContain("## Context Packet");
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
    const runLog = events.find((event) => event.type === "run-log");

    expect(events.find((event) => event.type === "agent-start")?.agentConfig?.resumedSession).toEqual({ tool: "codex", sessionId: "old-thread" });
    await expect(fs.readFile(path.join(cwd, runLog!.prompt!), "utf8")).resolves.toBe(
      "Continue where you left off in the existing SDLC session codex:old-thread for task 1 (implement-task); do not replay the original prompt or context packet.\n"
    );
    await expect(fs.readFile(path.join(cwd, runLog!.prompt!), "utf8")).resolves.not.toContain("## Context Packet");
    await expect(fs.readFile(path.join(cwd, runLog!.prompt!), "utf8")).resolves.not.toContain("## Embedded SDLC Agent Help");
    expect(rewritten.activeRun?.agentSession).toEqual({ tool: "codex", sessionId: "fake-thread-1" });
    expect(rewritten.activeRun?.codexThreadId).toBeUndefined();
  });

  it("runs OpenCode from .sdlcrc and renders visible JSON events", async () => {
    const cwd = await tempRepo();
    const fakeOpenCode = await writeFakeOpenCode(cwd);
    await writeSdlcConfig(cwd, "opencode", fakeOpenCode);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const result = await run(["start", "--epic", "1", "--once"], cwd);
    const data = await readJson<{ activeRun: { agentSession?: { tool: string; sessionId: string } } | null; tasks: Record<string, { status: string }> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("[opencode]");
    expect(result.stderr).toContain("default");
    expect(result.stderr).toContain("[high requested]");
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

  it("runs active escalation against the current active run without taking over the primary session", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeActiveEscalationCodex(cwd);
    await writeSdlcConfig(cwd, "codex", fakeCodex);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);
    await jsonRun(["next", "--epic", "1", "--claim"], cwd);

    const events = await jsonRun<Array<StartEventLike>>(
      ["escalate", "help!: tests keep failing after retries", "--events"],
      cwd
    );
    const data = await readJson<{
      activeRun: {
        agentSession?: { tool: string; sessionId: string };
        agentSessions?: { escalation?: { tool: string; sessionId: string } };
      } | null;
      tasks: Record<string, { status: string }>;
    }>(path.join(cwd, ".sdlc/data.json"));
    const runLog = events.find((event) => event.type === "run-log");
    const prompt = await fs.readFile(path.join(cwd, runLog!.prompt!), "utf8");

    expect(events.at(-1)).toMatchObject({ type: "completed" });
    expect(runLog?.dir).toContain("active-escalation");
    expect(prompt).toContain("# SDLC Active Escalation");
    expect(prompt).toContain("help!: tests keep failing after retries");
    expect(prompt).toContain("## Context Packet");
    expect(prompt).toContain("Do not move SDLC task/story status");
    expect(data.tasks["1"]?.status).toBe("in-progress");
    expect(data.activeRun?.agentSession).toBeUndefined();
    expect(data.activeRun?.agentSessions?.escalation).toEqual({ tool: "codex", sessionId: "escalation-thread" });
    await expect(fs.readFile(path.join(cwd, "escalated.txt"), "utf8")).resolves.toContain("escalation helped");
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
    plan-task:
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
} else if (prompt.includes("Action: plan-task") || action === "plan-task") {
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Note - 2026-01-01T00:00:00.000Z\\n\\nImplementation plan from fake agent.\\n");
} else if (prompt.includes("Action: implement-task") || action === "implement-task") {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented\\n");
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake implementation verification\\n");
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
const now = "2026-01-01T00:00:00.000Z";
console.log(JSON.stringify({ type: "thread.started", thread_id: "fake-thread-1" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "constraint test agent" } }));

async function waitForSession() {
  for (let index = 0; index < 80; index++) {
    const current = JSON.parse(await fs.readFile(dataPath, "utf8"));
    if (current.activeRun?.agentSession?.sessionId === "fake-thread-1") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

if (prompt.includes("Action: implement-task") || prompt.includes("SDLC Recovery Prompt") || prompt.includes("SDLC Escalation Prompt")) {
  await waitForSession();
  const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented after constraint test\\n");
  const shouldRepair =
    ${JSON.stringify(repairOn)} === "retry" && prompt.includes("SDLC Recovery Prompt") ||
    ${JSON.stringify(repairOn)} === "escalation" && prompt.includes("SDLC Escalation Prompt");
  if (shouldRepair) {
    await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake recovery verification\\n");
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

async function writeFakeContextOverflowCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-context-overflow-codex.mjs");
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

const markerPath = path.join(process.cwd(), ".overflow-count");
const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
let count = 0;
try {
  count = Number(await fs.readFile(markerPath, "utf8"));
} catch {
  count = 0;
}
await fs.writeFile(markerPath, String(count + 1), "utf8");

if (count === 0) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "exhausted-thread" }));
  console.error("Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.");
  process.exit(1);
}

console.log(JSON.stringify({ type: "thread.started", thread_id: "fresh-thread" }));
await fs.writeFile(path.join(process.cwd(), ".overflow-continuation-prompt.md"), prompt);
if (!prompt.includes("# SDLC Context Overflow Continuation")) {
  console.error("expected compact continuation prompt");
  process.exit(2);
}

async function waitForFreshSession() {
  for (let index = 0; index < 80; index++) {
    const current = JSON.parse(await fs.readFile(dataPath, "utf8"));
    if (current.activeRun?.agentSession?.sessionId === "fresh-thread") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

await waitForFreshSession();
const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented after context overflow\\n");
await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake overflow continuation verification\\n");
data.tasks["1"].status = "to-be-reviewed";
data.tasks["1"].updatedAt = "2026-01-01T00:00:00.000Z";
await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "continued after context overflow" } }));
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function writeFakeSessionProbeCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-session-probe-codex.mjs");
  await fs.writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import path from "node:path";

await new Promise((resolve) => {
  process.stdin.resume();
  process.stdin.on("end", resolve);
});

const dataPath = path.join(process.cwd(), ".sdlc", "data.json");
console.log(JSON.stringify({ type: "thread.started", thread_id: "probe-thread" }));

let observed = false;
for (let index = 0; index < 80; index++) {
  const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
  if (data.activeRun?.agentSession?.tool === "codex" && data.activeRun?.agentSession?.sessionId === "probe-thread") {
    observed = true;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
}

if (!observed) {
  console.error("session was not persisted before exit");
  process.exit(42);
}

const data = JSON.parse(await fs.readFile(dataPath, "utf8"));
await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented after session probe\\n");
await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake session probe verification\\n");
data.tasks["1"].status = "to-be-reviewed";
data.tasks["1"].updatedAt = "2026-01-01T00:00:00.000Z";
await fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "session observed before exit" } }));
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

async function waitForSession() {
  for (let index = 0; index < 80; index++) {
    const current = JSON.parse(await fs.readFile(dataPath, "utf8"));
    if (current.activeRun?.agentSession?.sessionId === "feedback-thread") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function writeData() {
  return fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}

await waitForSession();

if (action === "implement-task") {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented with review issue\\n");
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake implementation verification\\n");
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
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake addressed-feedback verification\\n");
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

if (prompt.includes("Action: plan-task")) {
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Note - 2026-01-01T00:00:00.000Z\\n\\nImplementation plan from fake opencode.\\n");
} else if (prompt.includes("Action: implement-task")) {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented by opencode\\n");
  await fs.appendFile(path.join(process.cwd(), data.tasks["1"].files.task), "\\n### Verification Handoff\\n\\n- pass: fake opencode verification\\n");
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

async function writeFakeActiveEscalationCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-active-escalation-codex.mjs");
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

await fs.writeFile(path.join(process.cwd(), ".active-escalation-prompt.md"), prompt);
console.log(JSON.stringify({ type: "thread.started", thread_id: "escalation-thread" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "active escalation handled" } }));

if (prompt.includes("# SDLC Active Escalation")) {
  await fs.writeFile(path.join(process.cwd(), "escalated.txt"), "escalation helped\\n");
}
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function startFakeTelegram(): Promise<{
  url: string;
  requests: Array<{ url: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
    });
    request.on("end", () => {
      requests.push({ url: request.url ?? "", body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake Telegram server did not bind to a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}
