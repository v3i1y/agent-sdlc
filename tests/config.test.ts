import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findConfigFiles, loadSdlcConfig } from "../src/config.js";
import { jsonRun, tempRepo } from "./helpers.js";

describe("sdlc config", () => {
  it("loads defaults when no config files exist", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);

    const loaded = await loadSdlcConfig(cwd, { homeDir: await tempHome() });

    expect(loaded.files).toEqual([]);
    expect(loaded.config.agent.tool).toBe("codex");
    expect(loaded.config.agent.stages["specify-story"].reasoning).toBe("xhigh");
    expect(loaded.config.agent.recovery.retry.enabled).toBe(true);
    expect(loaded.config.agent.recovery.escalation).toMatchObject({ enabled: true, reasoning: "xhigh" });
  });

  it("applies home config before project config and replaces arrays", async () => {
    const cwd = await tempRepo();
    const home = await tempHome();
    await jsonRun(["init"], cwd);
    await fs.writeFile(
      path.join(home, ".sdlcrc.yml"),
      `agent:
  tool: opencode
  args:
    - --home
  stages:
    implement-task:
      reasoningByComplexity:
        medium: low
`,
      "utf8"
    );
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  args:
    - --project
  stages:
    implement-task:
      reasoningByComplexity:
        high: xhigh
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: home });

    expect(loaded.config.agent.tool).toBe("opencode");
    expect(loaded.config.agent.args).toEqual(["--project"]);
    expect(loaded.config.agent.stages["implement-task"].reasoningByComplexity).toMatchObject({
      low: "low",
      medium: "low",
      high: "xhigh"
    });
  });

  it("loads recovery escalation overrides", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  recovery:
    retry:
      enabled: false
    escalation:
      tool: opencode
      reasoning: high
      model: openrouter/example/model
      agent: build
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: await tempHome() });

    expect(loaded.config.agent.recovery.retry.enabled).toBe(false);
    expect(loaded.config.agent.recovery.escalation).toMatchObject({
      enabled: true,
      tool: "opencode",
      reasoning: "high",
      model: "openrouter/example/model",
      agent: "build"
    });
  });

  it("prefers .yml over .yaml at the same level", async () => {
    const cwd = await tempRepo();
    const home = await tempHome();
    await jsonRun(["init"], cwd);
    await fs.writeFile(path.join(cwd, ".sdlcrc.yaml"), "agent:\n  tool: opencode\n", "utf8");
    await fs.writeFile(path.join(cwd, ".sdlcrc.yml"), "agent:\n  tool: codex\n", "utf8");

    const files = await findConfigFiles(cwd, home);
    const loaded = await loadSdlcConfig(cwd, { homeDir: home });

    expect(files).toEqual([path.join(cwd, ".sdlcrc.yml")]);
    expect(loaded.config.agent.tool).toBe("codex");
  });

  it("prints resolved project config from the CLI", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(path.join(cwd, ".sdlcrc.yml"), "agent:\n  tool: opencode\n", "utf8");

    const shown = await jsonRun<{ config: { agent: { tool: string } }; files: string[] }>(["config", "show"], cwd);

    expect(shown.config.agent.tool).toBe("opencode");
    expect(shown.files).toContain(path.join(cwd, ".sdlcrc.yml"));
  });

  it("accepts legacy variant as a reasoning alias and omits it from resolved config", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  stages:
    specify-story:
      variant: max
    review-task:
      variant: minimal
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: await tempHome() });

    expect(loaded.config.agent.stages["specify-story"].reasoning).toBe("xhigh");
    expect(loaded.config.agent.stages["review-task"].reasoning).toBe("low");
    expect(loaded.config.agent.stages["specify-story"]).not.toHaveProperty("variant");
  });

  it("rejects invalid config keys", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(path.join(cwd, ".sdlcrc.yml"), "agent:\n  unknown: true\n", "utf8");

    await expect(loadSdlcConfig(cwd, { homeDir: await tempHome() })).rejects.toMatchObject({ code: "invalid_config" });
  });
});

async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "sdlc-home-"));
}
