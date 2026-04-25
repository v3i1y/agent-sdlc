import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { commitAll, gitStatus, jsonRun, readJson, tempRepo } from "./helpers.js";

describe("sdlc start automation", () => {
  it("runs implementation and review agents with activeRun recovery", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);
    await commitAll(cwd);

    const events = await jsonRun<Array<{ type: string }>>(["start", "--epic", "1", "--codex-cmd", fakeCodex], cwd);
    const data = await readJson<{ activeRun: unknown; tasks: Record<string, { status: string }> }>(path.join(cwd, ".sdlc/data.json"));

    expect(events.some((event) => event.type === "codex-start")).toBe(true);
    expect(data.tasks["1"]?.status).toBe("done");
    expect(data.activeRun).toBeNull();
    expect(await gitStatus(cwd)).toBe("");
    const log = await execa("git", ["log", "--oneline"], { cwd });
    expect(log.stdout).toContain("fake review approve");
  });

  it("runs open story expansion and commits created tasks", async () => {
    const cwd = await tempRepo();
    const fakeCodex = await writeFakeCodex(cwd);
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["story", "create", "--epic", "1", "--brief", "Need persistence", "Persistence"], cwd);
    await commitAll(cwd);

    await jsonRun(["start", "--epic", "1", "--once", "--codex-cmd", fakeCodex], cwd);
    const data = await readJson<{ activeRun: unknown; stories: Record<string, { status: string }>; tasks: Record<string, unknown> }>(
      path.join(cwd, ".sdlc/data.json")
    );

    expect(data.stories["1"]?.status).toBe("in-progress");
    expect(Object.keys(data.tasks)).toEqual(["1"]);
    expect(data.activeRun).toBeNull();
    expect(await gitStatus(cwd)).toBe("");
  });

  it("prints prompt-only output without invoking Codex", async () => {
    const cwd = await tempRepo();
    await jsonRun(["epic", "create", "Build CLI"], cwd);
    await jsonRun(["task", "create", "--epic", "1", "Implement feature"], cwd);

    const events = await jsonRun<Array<{ type: string; prompt?: string }>>(["start", "--epic", "1", "--prompt-only"], cwd);
    expect(events[0]?.type).toBe("prompt");
    expect(events[0]?.prompt).toContain("Action: implement-task");
  });
});

async function writeFakeCodex(cwd: string): Promise<string> {
  const binDir = path.join(cwd, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "fake-codex.mjs");
  await fs.writeFile(
    fakeCodex,
    `#!/usr/bin/env node
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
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

function writeData() {
  return fs.writeFile(dataPath, JSON.stringify(data, null, 2) + "\\n");
}

function commit(message) {
  execFileSync("git", ["add", "."], { cwd: process.cwd() });
  execFileSync("git", ["commit", "-m", message], { cwd: process.cwd() });
}

if (prompt.includes("Action: specify-story")) {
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
  data.activeRun = null;
  await writeData();
  commit("fake specify story");
} else if (prompt.includes("Action: implement-task")) {
  await fs.writeFile(path.join(process.cwd(), "implementation.txt"), "implemented\\n");
  data.tasks["1"].status = "to-be-reviewed";
  data.tasks["1"].updatedAt = now;
  await writeData();
} else if (prompt.includes("Action: review-task")) {
  await fs.appendFile(path.join(process.cwd(), ".sdlc/docs/epic-1/tasks/task-1.md"), "\\nreview approved\\n");
  data.tasks["1"].status = "done";
  data.tasks["1"].updatedAt = now;
  data.activeRun = null;
  await writeData();
  commit("fake review approve");
} else if (prompt.includes("Action: address-review")) {
  data.tasks["1"].status = "done";
  data.activeRun = null;
  await writeData();
  commit("fake address review");
}

console.log(JSON.stringify({ ok: true }));
`,
    { mode: 0o755 }
  );
  await fs.chmod(fakeCodex, 0o755);
  return fakeCodex;
}
