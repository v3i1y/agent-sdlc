import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AppError, fail } from "./errors.js";
import { createInitialData, sdlcDataSchema, type SdlcData } from "./types.js";

export type Workspace = {
  root: string;
  sdlcDir: string;
  docsDir: string;
  dataPath: string;
  data: SdlcData;
};

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function findWorkspaceRoot(startDir: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, ".sdlc", "data.json");
    if (await pathExists(candidate)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function workspacePaths(root: string): Omit<Workspace, "data"> {
  const sdlcDir = path.join(root, ".sdlc");
  return {
    root,
    sdlcDir,
    docsDir: path.join(sdlcDir, "docs"),
    dataPath: path.join(sdlcDir, "data.json")
  };
}

export async function initWorkspace(root: string, options: { force?: boolean } = {}): Promise<Workspace> {
  const paths = workspacePaths(path.resolve(root));
  const exists = await pathExists(paths.dataPath);
  if (exists && !options.force) {
    fail("workspace_exists", `.sdlc/data.json already exists at ${paths.dataPath}`);
  }

  await fs.mkdir(paths.docsDir, { recursive: true });
  const data = createInitialData();
  await writeData(paths.root, data);
  return { ...paths, data };
}

export async function loadWorkspace(startDir: string): Promise<Workspace> {
  const root = await findWorkspaceRoot(startDir);
  if (!root) {
    fail("workspace_not_found", "No SDLC workspace found. Run `sdlc init` first.");
  }
  const paths = workspacePaths(root);
  let raw: string;
  try {
    raw = await fs.readFile(paths.dataPath, "utf8");
  } catch (error) {
    throw new AppError("data_unreadable", `Could not read ${paths.dataPath}`, { details: String(error) });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AppError("invalid_json", `${paths.dataPath} is not valid JSON`, { details: String(error) });
  }

  const result = sdlcDataSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError("invalid_schema", `${paths.dataPath} does not match the SDLC schema`, {
      details: result.error.flatten()
    });
  }

  return { ...paths, data: result.data as SdlcData };
}

export async function loadOrCreateWorkspace(startDir: string): Promise<Workspace> {
  const root = await findWorkspaceRoot(startDir);
  if (root) return loadWorkspace(root);
  return initWorkspace(startDir);
}

export async function withWorkspaceLock<T>(
  startDir: string,
  callback: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {}
): Promise<T> {
  const root = (await findWorkspaceRoot(startDir)) ?? path.resolve(startDir);
  const paths = workspacePaths(root);
  await fs.mkdir(paths.sdlcDir, { recursive: true });
  const lockDir = path.join(paths.sdlcDir, "lock");
  const token = await acquireLock(lockDir, options);
  try {
    return await callback();
  } finally {
    await releaseLock(lockDir, token);
  }
}

export async function writeData(root: string, data: SdlcData): Promise<void> {
  const paths = workspacePaths(root);
  await fs.mkdir(paths.sdlcDir, { recursive: true });
  const tempPath = `${paths.dataPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${stableStringifyData(data)}\n`, "utf8");
  await fs.rename(tempPath, paths.dataPath);
}

async function acquireLock(lockDir: string, options: { timeoutMs?: number; staleMs?: number }): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const staleMs = options.staleMs ?? 120_000;
  const started = Date.now();
  const token = randomUUID();
  while (true) {
    try {
      await fs.mkdir(lockDir);
      await fs.writeFile(
        path.join(lockDir, "owner.json"),
        `${JSON.stringify({ token, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)}\n`,
        "utf8"
      );
      return token;
    } catch (error) {
      if (!isFileExistsError(error)) throw error;
      if (await removeIfStale(lockDir, staleMs)) continue;
      if (Date.now() - started >= timeoutMs) {
        throw new AppError("workspace_locked", `Timed out waiting for SDLC workspace lock at ${lockDir}`);
      }
      await delay(50);
    }
  }
}

async function removeIfStale(lockDir: string, staleMs: number): Promise<boolean> {
  try {
    const stat = await fs.stat(lockDir);
    if (Date.now() - stat.mtimeMs < staleMs) return false;
    await fs.rm(lockDir, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return true;
    return false;
  }
}

async function releaseLock(lockDir: string, token: string): Promise<void> {
  try {
    const raw = await fs.readFile(path.join(lockDir, "owner.json"), "utf8");
    const owner = JSON.parse(raw) as { token?: string };
    if (owner.token !== token) return;
  } catch (error) {
    if (isNotFoundError(error)) return;
    return;
  }
  await fs.rm(lockDir, { recursive: true, force: true });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFileExistsError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "EEXIST");
}

function isNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export function stableStringifyData(data: SdlcData): string {
  const sorted: SdlcData = {
    version: data.version,
    nextIds: data.nextIds,
    epics: sortRecord(data.epics),
    stories: sortRecord(data.stories),
    tasks: sortRecord(data.tasks),
    activeRun: data.activeRun
  };
  return JSON.stringify(sorted, null, 2);
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => Number(left) - Number(right))
  );
}

export function toRelativePath(root: string, filePath: string): string {
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
  return path.relative(root, absolute).split(path.sep).join("/");
}

export function resolveWorkspacePath(root: string, relativePath: string): string {
  return path.resolve(root, relativePath);
}
