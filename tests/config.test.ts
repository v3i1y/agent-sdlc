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
    expect(loaded.config.agent.stages["plan-task"].reasoning).toBe("xhigh");
    expect(loaded.config.agent.stages["implement-task:high"]?.reasoning).toBe("high");
    expect(loaded.config.agent.stages).not.toHaveProperty("address-review");
    expect(loaded.config.agent.recovery.retry.enabled).toBe(true);
    expect(loaded.config.agent.recovery.escalation).toMatchObject({ enabled: true, reasoning: "xhigh" });
    expect(loaded.config.notifications).toEqual({ enabled: true, channels: [] });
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
      model: default/model
    implement-task:medium:
      reasoning: low
notifications:
  channels:
    - type: telegram
      name: home
      botTokenEnv: HOME_BOT_TOKEN
      chatIdEnv: HOME_CHAT_ID
`,
      "utf8"
    );
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  args:
    - --project
  stages:
    implement-task:high:
      reasoning: xhigh
      model: high/model
notifications:
  channels:
    - type: telegram
      name: project
      botToken: project-token
      chatId: 12345
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: home });

    expect(loaded.config.agent.tool).toBe("opencode");
    expect(loaded.config.agent.args).toEqual(["--project"]);
    expect(loaded.config.agent.stages["implement-task"].model).toBe("default/model");
    expect(loaded.config.agent.stages["implement-task:medium"]?.reasoning).toBe("low");
    expect(loaded.config.agent.stages["implement-task:high"]).toMatchObject({ reasoning: "xhigh", model: "high/model" });
    expect(loaded.config.notifications.channels).toEqual([
      {
        type: "telegram",
        name: "project",
        botToken: "project-token",
        chatId: "12345",
        apiBaseUrl: "https://api.telegram.org",
        timeoutMs: 10000,
        parseMode: null,
        disableNotification: false
      }
    ]);
  });

  it("normalizes legacy reasoningByComplexity into complexity stage overrides", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  stages:
    implement-task:
      reasoningByComplexity:
        low: low
        high: xhigh
    address-review:
      reasoning: high
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: await tempHome() });

    expect(loaded.config.agent.stages["implement-task:low"]?.reasoning).toBe("low");
    expect(loaded.config.agent.stages["implement-task:high"]?.reasoning).toBe("xhigh");
    expect(loaded.config.agent.stages).not.toHaveProperty("address-review");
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
    expect(loaded.config.agent.recovery.contextOverflow).toMatchObject({ enabled: true, maxAttempts: 1 });
    expect(loaded.config.agent.recovery.escalation).toMatchObject({
      enabled: true,
      tool: "opencode",
      reasoning: "high",
      model: "openrouter/example/model",
      agent: "build"
    });
  });

  it("loads context overflow recovery overrides", async () => {
    const cwd = await tempRepo();
    await jsonRun(["init"], cwd);
    await fs.writeFile(
      path.join(cwd, ".sdlcrc.yml"),
      `agent:
  recovery:
    contextOverflow:
      enabled: false
      maxAttempts: 0
`,
      "utf8"
    );

    const loaded = await loadSdlcConfig(cwd, { homeDir: await tempHome() });

    expect(loaded.config.agent.recovery.contextOverflow).toEqual({ enabled: false, maxAttempts: 0 });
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
