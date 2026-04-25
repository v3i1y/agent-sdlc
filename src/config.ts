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
  tool?: AgentTool | null;
  reasoning?: ReasoningEffort | null;
  reasoningByComplexity?: Partial<Record<TaskComplexity, ReasoningEffort>>;
  model?: string | null;
  agent?: string | null;
};

export type SdlcConfig = {
  agent: {
    tool: AgentTool;
    command: string | string[] | null;
    args: string[];
    danger: boolean;
    logRuns: boolean;
    recovery: {
      retry: {
        enabled: boolean;
      };
      escalation: StageConfig & {
        enabled: boolean;
      };
    };
    stages: Record<WorkAction, StageConfig>;
  };
};

export type LoadedSdlcConfig = {
  config: SdlcConfig;
  files: string[];
};

const stageConfigSchema = z
  .object({
    tool: z.enum(agentTools).nullable().optional(),
    reasoning: z.enum(reasoningEfforts).nullable().optional(),
    reasoningByComplexity: z
      .object({
        low: z.enum(reasoningEfforts).optional(),
        medium: z.enum(reasoningEfforts).optional(),
        high: z.enum(reasoningEfforts).optional()
      })
      .optional(),
    model: z.string().min(1).nullable().optional(),
    agent: z.string().min(1).nullable().optional()
  })
  .strict();

const inputStageConfigSchema = stageConfigSchema
  .extend({
    variant: z.string().min(1).nullable().optional()
  })
  .strict();

const recoveryEscalationSchema = stageConfigSchema
  .extend({
    enabled: z.boolean()
  })
  .strict();

const inputRecoveryEscalationSchema = inputStageConfigSchema
  .extend({
    enabled: z.boolean().optional()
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
        recovery: z
          .object({
            retry: z
              .object({
                enabled: z.boolean().optional()
              })
              .strict()
              .optional(),
            escalation: inputRecoveryEscalationSchema.optional()
          })
          .strict()
          .optional(),
        stages: z
          .object({
            "specify-story": inputStageConfigSchema.optional(),
            "implement-task": inputStageConfigSchema.optional(),
            "review-task": inputStageConfigSchema.optional(),
            "address-review": inputStageConfigSchema.optional(),
            "review-addressed-feedback": inputStageConfigSchema.optional()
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
    recovery: z.object({
      retry: z.object({
        enabled: z.boolean()
      }),
      escalation: recoveryEscalationSchema
    }),
    stages: z.object({
      "specify-story": stageConfigSchema,
      "implement-task": stageConfigSchema,
      "review-task": stageConfigSchema,
      "address-review": stageConfigSchema,
      "review-addressed-feedback": stageConfigSchema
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
    recovery: {
      retry: {
        enabled: true
      },
      escalation: {
        enabled: true,
        tool: null,
        reasoning: "xhigh",
        model: null,
        agent: null
      }
    },
    stages: {
      "specify-story": {
        tool: null,
        reasoning: "xhigh",
        model: null,
        agent: null
      },
      "implement-task": {
        tool: null,
        reasoningByComplexity: {
          low: "low",
          medium: "medium",
          high: "high"
        },
        model: null,
        agent: null
      },
      "review-task": {
        tool: null,
        reasoning: "medium",
        model: null,
        agent: null
      },
      "address-review": {
        tool: null,
        reasoningByComplexity: {
          low: "low",
          medium: "medium",
          high: "high"
        },
        model: null,
        agent: null
      },
      "review-addressed-feedback": {
        tool: null,
        reasoning: "medium",
        model: null,
        agent: null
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
  return normalizeLegacyVariants(result.data);
}

function normalizeLegacyVariants(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const cloned = clone(value);
  if (!isPlainObject(cloned.agent)) return cloned;
  const stages = isPlainObject(cloned.agent.stages) ? Object.values(cloned.agent.stages) : [];
  const recoveryEscalation =
    isPlainObject(cloned.agent.recovery) && isPlainObject(cloned.agent.recovery.escalation) ? [cloned.agent.recovery.escalation] : [];
  for (const stage of [...stages, ...recoveryEscalation]) {
    if (!isPlainObject(stage) || !("variant" in stage)) continue;
    const variant = typeof stage.variant === "string" ? stage.variant : null;
    if (!stage.reasoning && variant) {
      stage.reasoning = reasoningFromLegacyVariant(variant);
    }
    delete stage.variant;
  }
  return cloned;
}

function reasoningFromLegacyVariant(variant: string): ReasoningEffort {
  if (variant === "minimal") return "low";
  if (variant === "max") return "xhigh";
  if (reasoningEfforts.includes(variant as ReasoningEffort)) return variant as ReasoningEffort;
  return "medium";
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
