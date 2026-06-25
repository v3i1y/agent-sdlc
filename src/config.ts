import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { AppError } from "./errors.js";
import type { TaskComplexity } from "./types.js";

export const agentTools = ["codex", "opencode"] as const;
export const reasoningEfforts = ["low", "medium", "high", "xhigh"] as const;

export type AgentTool = (typeof agentTools)[number];
export type ReasoningEffort = (typeof reasoningEfforts)[number];

export type StageConfig = {
  tool?: AgentTool | null;
  reasoning?: ReasoningEffort | null;
  model?: string | null;
  agent?: string | null;
};

export type BaseStageKey = "specify-story" | "plan-task" | "implement-task" | "review-task";
export type ComplexityStageKey = `${"implement-task" | "review-task"}:${TaskComplexity}`;
export type ConfigurableStageKey = BaseStageKey | ComplexityStageKey;
export type StageConfigMap = Record<BaseStageKey, StageConfig> & Partial<Record<ComplexityStageKey, StageConfig>>;

export type TelegramNotificationChannel = {
  type: "telegram";
  name?: string | null;
  botToken?: string | null;
  botTokenEnv?: string | null;
  chatId?: string | number | null;
  chatIdEnv?: string | null;
  apiBaseUrl: string;
  timeoutMs: number;
  parseMode?: "HTML" | "MarkdownV2" | null;
  disableNotification: boolean;
};

export type NotificationChannel = TelegramNotificationChannel;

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
      contextOverflow: {
        enabled: boolean;
        maxAttempts: number;
      };
      escalation: StageConfig & {
        enabled: boolean;
      };
    };
    stages: StageConfigMap;
  };
  notifications: {
    enabled: boolean;
    channels: NotificationChannel[];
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
    model: z.string().min(1).nullable().optional(),
    agent: z.string().min(1).nullable().optional()
  })
  .strict();

const legacyReasoningByComplexitySchema = z
  .object({
    low: z.enum(reasoningEfforts).optional(),
    medium: z.enum(reasoningEfforts).optional(),
    high: z.enum(reasoningEfforts).optional()
  })
  .optional();

const inputStageConfigSchema = stageConfigSchema
  .extend({
    variant: z.string().min(1).nullable().optional(),
    reasoningByComplexity: legacyReasoningByComplexitySchema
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

const inputTelegramNotificationChannelSchema = z
  .object({
    type: z.literal("telegram"),
    name: z.string().min(1).nullable().optional(),
    botToken: z.string().min(1).nullable().optional(),
    botTokenEnv: z.string().min(1).nullable().optional(),
    chatId: z.union([z.string().min(1), z.number().int()]).nullable().optional(),
    chatIdEnv: z.string().min(1).nullable().optional(),
    apiBaseUrl: z.string().url().optional(),
    timeoutMs: z.number().int().positive().optional(),
    parseMode: z.enum(["HTML", "MarkdownV2"]).nullable().optional(),
    disableNotification: z.boolean().optional()
  })
  .strict();

const resolvedTelegramNotificationChannelSchema = z
  .object({
    type: z.literal("telegram"),
    name: z.string().min(1).nullable().optional(),
    botToken: z.string().min(1).nullable().optional(),
    botTokenEnv: z.string().min(1).nullable().optional(),
    chatId: z.union([z.string().min(1), z.number().int()]).nullable().optional(),
    chatIdEnv: z.string().min(1).nullable().optional(),
    apiBaseUrl: z.string().url(),
    timeoutMs: z.number().int().positive(),
    parseMode: z.enum(["HTML", "MarkdownV2"]).nullable().optional(),
    disableNotification: z.boolean()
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
            contextOverflow: z
              .object({
                enabled: z.boolean().optional(),
                maxAttempts: z.number().int().min(0).optional()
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
            "plan-task": inputStageConfigSchema.optional(),
            "implement-task": inputStageConfigSchema.optional(),
            "implement-task:low": inputStageConfigSchema.optional(),
            "implement-task:medium": inputStageConfigSchema.optional(),
            "implement-task:high": inputStageConfigSchema.optional(),
            "review-task": inputStageConfigSchema.optional(),
            "review-task:low": inputStageConfigSchema.optional(),
            "review-task:medium": inputStageConfigSchema.optional(),
            "review-task:high": inputStageConfigSchema.optional(),
            // Deprecated: these actions intentionally share implement/review stage config.
            "address-review": inputStageConfigSchema.optional(),
            "review-addressed-feedback": inputStageConfigSchema.optional()
          })
          .strict()
          .optional()
      })
      .strict()
      .optional(),
    notifications: z
      .object({
        enabled: z.boolean().optional(),
        channels: z.array(inputTelegramNotificationChannelSchema).optional()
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
      contextOverflow: z.object({
        enabled: z.boolean(),
        maxAttempts: z.number().int().min(0)
      }),
      escalation: recoveryEscalationSchema
    }),
    stages: z.object({
      "specify-story": stageConfigSchema,
      "plan-task": stageConfigSchema,
      "implement-task": stageConfigSchema,
      "implement-task:low": stageConfigSchema.optional(),
      "implement-task:medium": stageConfigSchema.optional(),
      "implement-task:high": stageConfigSchema.optional(),
      "review-task": stageConfigSchema,
      "review-task:low": stageConfigSchema.optional(),
      "review-task:medium": stageConfigSchema.optional(),
      "review-task:high": stageConfigSchema.optional()
    })
  }),
  notifications: z.object({
    enabled: z.boolean(),
    channels: z.array(resolvedTelegramNotificationChannelSchema)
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
      contextOverflow: {
        enabled: true,
        maxAttempts: 1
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
      "plan-task": {
        tool: null,
        reasoning: "xhigh",
        model: null,
        agent: null
      },
      "implement-task": {
        tool: null,
        reasoning: "medium",
        model: null,
        agent: null
      },
      "implement-task:low": {
        reasoning: "low"
      },
      "implement-task:medium": {
        reasoning: "medium"
      },
      "implement-task:high": {
        reasoning: "high"
      },
      "review-task": {
        tool: null,
        reasoning: "medium",
        model: null,
        agent: null
      },
      "review-task:low": {
        reasoning: "medium"
      },
      "review-task:medium": {
        reasoning: "medium"
      },
      "review-task:high": {
        reasoning: "medium"
      }
    }
  },
  notifications: {
    enabled: true,
    channels: []
  }
};

export async function loadSdlcConfig(workspaceRoot: string, options: { homeDir?: string } = {}): Promise<LoadedSdlcConfig> {
  const files = await findConfigFiles(workspaceRoot, options.homeDir ?? os.homedir());
  let merged: unknown = clone(defaultSdlcConfig);
  for (const file of files) {
    const parsed = await readConfigFile(file);
    resetInheritedComplexityStages(merged, parsed);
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
  return normalizeInputConfig(result.data);
}

function normalizeInputConfig(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const cloned = clone(value);
  if (isPlainObject(cloned.agent)) {
    const stages = isPlainObject(cloned.agent.stages) ? cloned.agent.stages : null;
    const recoveryEscalation =
      isPlainObject(cloned.agent.recovery) && isPlainObject(cloned.agent.recovery.escalation) ? [cloned.agent.recovery.escalation] : [];
    if (stages) {
      normalizeLegacyComplexityStages(stages, "implement-task");
      normalizeLegacyComplexityStages(stages, "review-task");
      delete stages["address-review"];
      delete stages["review-addressed-feedback"];
    }
    for (const stage of [...(stages ? Object.values(stages) : []), ...recoveryEscalation]) {
      normalizeStageAliases(stage);
    }
  }
  if (isPlainObject(cloned.notifications) && Array.isArray(cloned.notifications.channels)) {
    cloned.notifications.channels = cloned.notifications.channels.map(normalizeNotificationChannel);
  }
  return cloned;
}

function normalizeNotificationChannel(channel: unknown): unknown {
  if (!isPlainObject(channel) || channel.type !== "telegram") return channel;
  return {
    apiBaseUrl: "https://api.telegram.org",
    timeoutMs: 10000,
    parseMode: null,
    disableNotification: false,
    ...channel,
    chatId: typeof channel.chatId === "number" ? String(channel.chatId) : channel.chatId
  };
}

function normalizeStageAliases(stage: unknown): void {
  if (!isPlainObject(stage)) return;
  if ("variant" in stage) {
    const variant = typeof stage.variant === "string" ? stage.variant : null;
    if (!stage.reasoning && variant) {
      stage.reasoning = reasoningFromLegacyVariant(variant);
    }
    delete stage.variant;
  }
  delete stage.reasoningByComplexity;
}

function normalizeLegacyComplexityStages(stages: Record<string, unknown>, stageKey: "implement-task" | "review-task"): void {
  const stage = stages[stageKey];
  if (!isPlainObject(stage) || !isPlainObject(stage.reasoningByComplexity)) return;
  for (const complexity of ["low", "medium", "high"] as const) {
    const reasoning = stage.reasoningByComplexity[complexity];
    if (typeof reasoning !== "string") continue;
    const complexityKey = `${stageKey}:${complexity}`;
    const existing = isPlainObject(stages[complexityKey]) ? stages[complexityKey] : {};
    stages[complexityKey] = deepMerge({ reasoning }, existing);
  }
}

function resetInheritedComplexityStages(base: unknown, override: unknown): void {
  if (!isPlainObject(base) || !isPlainObject(override)) return;
  const baseAgent = base.agent;
  const overrideAgent = override.agent;
  if (!isPlainObject(baseAgent) || !isPlainObject(overrideAgent)) return;
  const baseStages = baseAgent.stages;
  const overrideStages = overrideAgent.stages;
  if (!isPlainObject(baseStages) || !isPlainObject(overrideStages)) return;
  for (const stageKey of ["implement-task", "review-task"] as const) {
    if (!(stageKey in overrideStages)) continue;
    for (const complexity of ["low", "medium", "high"] as const) {
      const complexityKey = `${stageKey}:${complexity}`;
      if (!(complexityKey in overrideStages)) delete baseStages[complexityKey];
    }
  }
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
