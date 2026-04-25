import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AppError } from "./errors.js";
import type { TaskComplexity, WorkAction } from "./types.js";

export const agentTools = ["codex", "opencode"] as const;
export const reasoningEfforts = ["low", "medium", "high", "xhigh"] as const;

export type AgentTool = (typeof agentTools)[number];
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export type StageConfig = {
  reasoning?: ReasoningEffort | null;
  reasoningByComplexity?: Partial<Record<TaskComplexity, ReasoningEffort>>;
  model?: string | null;
  agent?: string | null;
  variant?: string | null;
};

export type SdlcConfig = {
  agent: {
    tool: AgentTool;
    command: string | string[] | null;
    args: string[];
    danger: boolean;
    logRuns: boolean;
    stages: Record<WorkAction, StageConfig>;
  };
};

export type LoadedSdlcConfig = {
  config: SdlcConfig;
  files: string[];
};

const stageConfigSchema = z
  .object({
    reasoning: z.enum(reasoningEfforts).nullable().optional(),
    reasoningByComplexity: z
      .object({
        low: z.enum(reasoningEfforts).optional(),
        medium: z.enum(reasoningEfforts).optional(),
        high: z.enum(reasoningEfforts).optional()
      })
      .optional(),
    model: z.string().min(1).nullable().optional(),
    agent: z.string().min(1).nullable().optional(),
    variant: z.string().min(1).nullable().optional()
  })
  .strict();

const partialConfigSchema = z
  .object({
    agent: z
      .object({
        tool: z.enum(agentTools).optional(),
        command: z.union([z.string().min(1), z.array(z.string().min(1))]).nullable().optional(),
        args: z.array(z.string()).optional(),
        danger: z.boolean().optional(),
        logRuns: z.boolean().optional(),
        stages: z
          .object({
            "specify-story": stageConfigSchema.optional(),
            "implement-task": stageConfigSchema.optional(),
            "review-task": stageConfigSchema.optional(),
            "address-review": stageConfigSchema.optional()
          })
          .strict()
          .optional()
      })
      .strict()
      .optional()
  })
  .strict();

const resolvedConfigSchema = z.object({
  agent: z.object({
    tool: z.enum(agentTools),
    command: z.union([z.string().min(1), z.array(z.string().min(1))]).nullable(),
    args: z.array(z.string()),
    danger: z.boolean(),
    logRuns: z.boolean(),
    stages: z.object({
      "specify-story": stageConfigSchema,
      "implement-task": stageConfigSchema,
      "review-task": stageConfigSchema,
      "address-review": stageConfigSchema
    })
  })
});

export const defaultSdlcConfig: SdlcConfig = {
  agent: {
    tool: "codex",
    command: null,
    args: [],
    danger: false,
    logRuns: true,
    stages: {
      "specify-story": {
        reasoning: "xhigh",
        model: null,
        agent: null,
        variant: null
      },
      "implement-task": {
        reasoningByComplexity: {
          low: "low",
          medium: "medium",
          high: "high"
        },
        model: null,
        agent: null,
        variant: null
      },
      "review-task": {
        reasoning: "medium",
        model: null,
        agent: null,
        variant: null
      },
      "address-review": {
        reasoningByComplexity: {
          low: "low",
          medium: "medium",
          high: "high"
        },
        model: null,
        agent: null,
        variant: null
      }
    }
  }
};

export async function loadSdlcConfig(workspaceRoot: string, options: { homeDir?: string } = {}): Promise<LoadedSdlcConfig> {
  const files = await findConfigFiles(workspaceRoot, options.homeDir ?? os.homedir());
  let merged: unknown = clone(defaultSdlcConfig);
  for (const file of files) {
    const parsed = await readConfigFile(file);
    merged = deepMerge(merged, parsed);
  }
  const result = resolvedConfigSchema.safeParse(merged);
  if (!result.success) {
    throw new AppError("invalid_config", "Resolved SDLC config is invalid.", { details: result.error.flatten() });
  }
  return { config: result.data, files };
}

export async function findConfigFiles(workspaceRoot: string, homeDir = os.homedir()): Promise<string[]> {
  const files: string[] = [];
  const homeConfig = await firstExistingConfig(homeDir);
  if (homeConfig) files.push(homeConfig);
  const projectConfig = await firstExistingConfig(workspaceRoot);
  if (projectConfig && projectConfig !== homeConfig) files.push(projectConfig);
  return files;
}

async function firstExistingConfig(dir: string): Promise<string | null> {
  for (const name of [".sdlcrc.yml", ".sdlcrc.yaml"]) {
    const candidate = path.join(dir, name);
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // Try the next supported spelling.
    }
  }
  return null;
}

async function readConfigFile(filePath: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    throw new AppError("config_unreadable", `Could not read ${filePath}`, { details: String(error) });
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw) ?? {};
  } catch (error) {
    throw new AppError("invalid_config", `${filePath} is not valid YAML`, { details: String(error) });
  }

  const result = partialConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new AppError("invalid_config", `${filePath} does not match the SDLC config schema`, { details: result.error.flatten() });
  }
  return result.data;
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return clone(override);
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (Array.isArray(value)) {
      merged[key] = [...value];
    } else if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = deepMerge(merged[key], value);
    } else {
      merged[key] = clone(value);
    }
  }
  return merged;
}

function clone<T>(value: T): T {
  if (Array.isArray(value)) return [...value] as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clone(entry)])) as T;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
