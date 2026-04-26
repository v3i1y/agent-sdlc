import { z } from "zod";
import { agentTools } from "./config.js";

export const epicStatuses = ["open", "in-progress", "done", "cancelled"] as const;
export const storyStatuses = ["open", "in-progress", "done", "cancelled"] as const;
export const taskStatuses = [
  "open",
  "in-progress",
  "to-be-reviewed",
  "change-requested",
  "addressed-feedback",
  "done",
  "cancelled"
] as const;

export const workActions = ["specify-story", "plan-task", "implement-task", "review-task", "address-review", "review-addressed-feedback"] as const;
export const taskComplexities = ["low", "medium", "high"] as const;
export const agentSessionGroups = ["specify", "plan", "implement", "review", "escalation"] as const;

export type EpicStatus = (typeof epicStatuses)[number];
export type StoryStatus = (typeof storyStatuses)[number];
export type TaskStatus = (typeof taskStatuses)[number];
export type WorkAction = (typeof workActions)[number];
export type TaskComplexity = (typeof taskComplexities)[number];
export type AgentSessionGroup = (typeof agentSessionGroups)[number];
export type TaskWorkAction = Exclude<WorkAction, "specify-story">;
export type EntityType = "story" | "task";

export type DependencyRef = {
  type: EntityType;
  id: number;
};

export type EpicRecord = {
  id: number;
  status: EpicStatus;
  files: {
    requirements: string;
    design: string;
    context?: string;
  };
  createdAt: string;
  updatedAt: string;
};

export type StoryRecord = {
  id: number;
  epicId: number;
  files: {
    spec: string;
    context?: string;
  };
  dependsOn: DependencyRef[];
  status: StoryStatus;
  createdAt: string;
  updatedAt: string;
};

export type TaskRecord = {
  id: number;
  epicId: number;
  storyId?: number;
  status: TaskStatus;
  complexity?: TaskComplexity;
  plannedAt?: string;
  files: {
    task: string;
  };
  dependsOn: DependencyRef[];
  createdAt: string;
  updatedAt: string;
};

export type ActiveRun = {
  itemType: EntityType;
  itemId: number;
  action: WorkAction;
  epicId: number;
  agentSession?: {
    tool: (typeof agentTools)[number];
    sessionId: string;
  };
  agentSessions?: Partial<
    Record<
      AgentSessionGroup,
      {
        tool: (typeof agentTools)[number];
        sessionId: string;
      }
    >
  >;
  codexThreadId?: string;
  startedAt: string;
  updatedAt: string;
};

export type SdlcData = {
  version: 1;
  nextIds: {
    epic: number;
    story: number;
    task: number;
  };
  epics: Record<string, EpicRecord>;
  stories: Record<string, StoryRecord>;
  tasks: Record<string, TaskRecord>;
  activeRun: ActiveRun | null;
};

const dependencySchema = z.object({
  type: z.enum(["story", "task"]),
  id: z.number().int().positive()
});

const activeRunSchema = z.object({
  itemType: z.enum(["story", "task"]),
  itemId: z.number().int().positive(),
  action: z.enum(workActions),
  epicId: z.number().int().positive(),
  agentSession: z
    .object({
      tool: z.enum(agentTools),
      sessionId: z.string().min(1)
    })
    .optional(),
  agentSessions: z
    .object({
      specify: z
        .object({
          tool: z.enum(agentTools),
          sessionId: z.string().min(1)
        })
        .optional(),
      plan: z
        .object({
          tool: z.enum(agentTools),
          sessionId: z.string().min(1)
        })
        .optional(),
      implement: z
        .object({
          tool: z.enum(agentTools),
          sessionId: z.string().min(1)
        })
        .optional(),
      review: z
        .object({
          tool: z.enum(agentTools),
          sessionId: z.string().min(1)
        })
        .optional(),
      escalation: z
        .object({
          tool: z.enum(agentTools),
          sessionId: z.string().min(1)
        })
        .optional()
    })
    .strict()
    .optional(),
  codexThreadId: z.string().optional(),
  startedAt: z.string(),
  updatedAt: z.string()
});

const epicSchema = z.object({
  id: z.number().int().positive(),
  status: z.enum(epicStatuses),
  files: z.object({
    requirements: z.string().min(1),
    design: z.string().min(1),
    context: z.string().min(1).optional()
  }),
  createdAt: z.string(),
  updatedAt: z.string()
});

const storySchema = z.object({
  id: z.number().int().positive(),
  epicId: z.number().int().positive(),
  files: z.object({
    spec: z.string().min(1),
    context: z.string().min(1).optional()
  }),
  dependsOn: z.array(dependencySchema).default([]),
  status: z.enum(storyStatuses),
  createdAt: z.string(),
  updatedAt: z.string()
});

const taskSchema = z.object({
  id: z.number().int().positive(),
  epicId: z.number().int().positive(),
  storyId: z.number().int().positive().optional(),
  status: z.enum(taskStatuses),
  complexity: z.enum(taskComplexities).optional(),
  plannedAt: z.string().optional(),
  files: z.object({
    task: z.string().min(1)
  }),
  dependsOn: z.array(dependencySchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string()
});

export const sdlcDataSchema = z.object({
  version: z.literal(1),
  nextIds: z.object({
    epic: z.number().int().positive(),
    story: z.number().int().positive(),
    task: z.number().int().positive()
  }),
  epics: z.record(epicSchema),
  stories: z.record(storySchema),
  tasks: z.record(taskSchema),
  activeRun: activeRunSchema.nullable().default(null)
});

export type WorkItem =
  | {
      type: "story";
      action: "specify-story";
      id: number;
      epicId: number;
      title: string;
      status: StoryStatus;
      ready: boolean;
      blockedBy: DependencyRef[];
    }
  | {
      type: "task";
      action: "plan-task" | "implement-task" | "review-task" | "address-review" | "review-addressed-feedback";
      id: number;
      epicId: number;
      storyId?: number;
      title: string;
      status: TaskStatus;
      complexity?: TaskComplexity;
      plannedAt?: string;
      ready: boolean;
      blockedBy: DependencyRef[];
    };

export type WorkContext = {
  files: {
    requirements: string;
    design: string;
    epicContext?: string;
    spec?: string;
    storyContext?: string;
    task?: string;
  };
};

export type NextResult = {
  item: WorkItem;
  context: WorkContext;
  activeRun: ActiveRun | null;
};

export function createInitialData(): SdlcData {
  return {
    version: 1,
    nextIds: {
      epic: 1,
      story: 1,
      task: 1
    },
    epics: {},
    stories: {},
    tasks: {},
    activeRun: null
  };
}

export const taskTransitions: Record<TaskStatus, TaskStatus[]> = {
  open: ["in-progress", "cancelled"],
  "in-progress": ["to-be-reviewed", "change-requested", "cancelled"],
  "to-be-reviewed": ["done", "change-requested"],
  "change-requested": ["in-progress", "addressed-feedback", "cancelled"],
  "addressed-feedback": ["done", "cancelled"],
  done: ["change-requested"],
  cancelled: ["open"]
};

export function actionForTaskStatus(status: TaskStatus): TaskWorkAction | null {
  if (status === "open" || status === "in-progress") return "implement-task";
  if (status === "to-be-reviewed") return "review-task";
  if (status === "change-requested") return "address-review";
  if (status === "addressed-feedback") return "review-addressed-feedback";
  return null;
}

export function actionForTask(task: { status: TaskStatus; complexity?: TaskComplexity; plannedAt?: string }): TaskWorkAction | null {
  if ((task.status === "open" || task.status === "in-progress") && task.complexity === "high" && !task.plannedAt) {
    return "plan-task";
  }
  return actionForTaskStatus(task.status);
}

export function agentSessionGroupForAction(action: WorkAction): AgentSessionGroup {
  if (action === "specify-story") return "specify";
  if (action === "plan-task") return "plan";
  if (action === "review-task" || action === "review-addressed-feedback") return "review";
  return "implement";
}
