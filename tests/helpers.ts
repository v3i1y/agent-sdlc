import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { runCli } from "../src/cli.js";

export async function tempRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sdlc-test-"));
  await execa("git", ["init"], { cwd: dir });
  await execa("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execa("git", ["config", "user.name", "Test User"], { cwd: dir });
  return dir;
}

export async function run(args: string[], cwd: string) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(["node", "sdlc", ...args], {
    cwd,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    }
  });
  return { exitCode, stdout, stderr };
}

export async function jsonRun<T = unknown>(args: string[], cwd: string): Promise<T> {
  const result = await run(args, cwd);
  if (result.exitCode !== 0) {
    throw new Error(`Command failed: sdlc ${args.join(" ")}\nstdout=${result.stdout}\nstderr=${result.stderr}`);
  }
  return JSON.parse(result.stdout) as T;
}

export async function readJson<T = unknown>(filePath: string): Promise<T> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
}

export async function commitAll(cwd: string, message = "initial"): Promise<void> {
  await execa("git", ["add", "."], { cwd });
  await execa("git", ["commit", "-m", message], { cwd });
}

export async function gitStatus(cwd: string): Promise<string> {
  const result = await execa("git", ["status", "--porcelain"], { cwd });
  return result.stdout.trim();
}
