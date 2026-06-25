import { promises as fs } from "node:fs";
import path from "node:path";
import { execa } from "execa";
import type { AgentSession } from "./agentProviders.js";
import { assertFound, fail } from "./errors.js";
import { appendMarkdownNote, appendTaskNote, heading, headingWithBody, parseMarkdownTitle, readOptionalFile, writeNewMarkdown } from "./markdown.js";
import {
  actionForTask,
  agentSessionGroupForAction,
  createInitialData,
  epicStatuses,
  storyStatuses,
  taskComplexities,
  taskStatuses,
  taskTransitions,
  type ActiveRun,
  type AgentSessionGroup,
  type DependencyRef,
  type EntityType,
  type EpicRecord,
  type EpicStatus,
  type NextResult,
  type SdlcData,
  type StoryRecord,
  type StoryStatus,
  type TaskComplexity,
  type TaskWorkAction,
  type TaskRecord,
  type TaskStatus,
  type WorkAction,
  type WorkContext,
  type WorkItem
} from "./types.js";
import {
  initWorkspace,
  loadOrCreateWorkspace,
  loadWorkspace,
  pathExists,
  resolveWorkspacePath,
  toRelativePath,
  withWorkspaceLock,
  writeData,
  type Workspace
} from "./storage.js";

export type OutputMode = "json" | "plain";

export class SdlcService {
  readonly cwd: string;
  readonly now: () => Date;

  constructor(options: { cwd?: string; now?: () => Date } = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.now = options.now ?? (() => new Date());
  }

  async init(options: { force?: boolean } = {}) {
    return this.withMutation(async () => {
      const workspace = await initWorkspace(this.cwd, options);
      return { workspace: ".sdlc", dataFile: ".sdlc/data.json", docs: ".sdlc/docs", data: workspace.data };
    });
  }

  async workspaceRoot(): Promise<string> {
    return (await loadWorkspace(this.cwd)).root;
  }

  async createEpic(title: string, options: { requirementsFile?: string; designFile?: string } = {}) {
    return this.withMutation(async () => {
    const workspace = await loadOrCreateWorkspace(this.cwd);
    const id = workspace.data.nextIds.epic++;
    const now = this.timestamp();
    const epicDir = `.sdlc/docs/epic-${id}`;
    const requirements = options.requirementsFile
      ? await this.existingRelativePath(workspace.root, options.requirementsFile)
      : `${epicDir}/requirements.md`;
    const design = options.designFile
      ? await this.existingRelativePath(workspace.root, options.designFile)
      : `${epicDir}/design.md`;
    const context = `${epicDir}/context.md`;

    if (!options.requirementsFile) {
      await writeNewMarkdown(resolveWorkspacePath(workspace.root, requirements), heading(`${title} Requirements`));
    }
    if (!options.designFile) {
      await writeNewMarkdown(resolveWorkspacePath(workspace.root, design), heading(`${title} Design`));
    }
    await writeNewMarkdown(resolveWorkspacePath(workspace.root, context), heading(`${title} Context`));

    const record: EpicRecord = {
      id,
      status: "open",
      files: { requirements, design, context },
      createdAt: now,
      updatedAt: now
    };
    workspace.data.epics[String(id)] = record;
    await writeData(workspace.root, workspace.data);
    return this.presentEpic(workspace.root, record);
    });
  }

  async listEpics(options: { status?: EpicStatus } = {}) {
    const workspace = await loadWorkspace(this.cwd);
    const epics = Object.values(workspace.data.epics)
      .filter((epic) => !options.status || epic.status === options.status)
      .sort(byId);
    return Promise.all(epics.map((epic) => this.presentEpic(workspace.root, epic)));
  }

  async showEpic(id: number) {
    const workspace = await loadWorkspace(this.cwd);
    const epic = this.getEpic(workspace.data, id);
    const stories = Object.values(workspace.data.stories).filter((story) => story.epicId === id);
    const tasks = Object.values(workspace.data.tasks).filter((task) => task.epicId === id);
    const readyTasks = await Promise.all(tasks.map((task) => this.blockedBy(workspace.data, { type: "task", id: task.id })));
    return {
      ...(await this.presentEpic(workspace.root, epic)),
      stories: stories.length,
      tasks: tasks.length,
      readyTasks: readyTasks.filter((blocked) => blocked.length === 0).length,
      blockedTasks: readyTasks.filter((blocked) => blocked.length > 0).length
    };
  }

  async editEpic(id: number, options: { status?: EpicStatus; requirementsFile?: string; designFile?: string }) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const epic = this.getEpic(workspace.data, id);
    if (options.status) assertStatus(options.status, epicStatuses, "invalid_epic_status");
    if (options.status) epic.status = options.status;
    if (options.requirementsFile) epic.files.requirements = await this.existingRelativePath(workspace.root, options.requirementsFile);
    if (options.designFile) epic.files.design = await this.existingRelativePath(workspace.root, options.designFile);
    epic.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return this.presentEpic(workspace.root, epic);
    });
  }

  async createStory(
    title: string,
    options: {
      epicId: number;
      dependsOn?: string[];
      brief?: string;
      briefFile?: string;
      specFile?: string;
    }
  ) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    this.getEpic(workspace.data, options.epicId);
    const id = workspace.data.nextIds.story++;
    const now = this.timestamp();
    const dependsOn = this.parseRefs(options.dependsOn ?? []);
    const spec = options.specFile
      ? await this.existingRelativePath(workspace.root, options.specFile)
      : `.sdlc/docs/epic-${options.epicId}/stories/story-${id}/spec.md`;
    const context = `.sdlc/docs/epic-${options.epicId}/stories/story-${id}/context.md`;

    if (!options.specFile) {
      const brief = options.briefFile ? await fs.readFile(options.briefFile, "utf8") : options.brief;
      await writeNewMarkdown(resolveWorkspacePath(workspace.root, spec), headingWithBody(title, brief));
    }
    await writeNewMarkdown(resolveWorkspacePath(workspace.root, context), heading(`${title} Context`));

    const record: StoryRecord = {
      id,
      epicId: options.epicId,
      files: { spec, context },
      dependsOn,
      status: "open",
      createdAt: now,
      updatedAt: now
    };
    workspace.data.stories[String(id)] = record;
    this.validateRefsExist(workspace.data, dependsOn);
    this.assertNoDependencyCycle(workspace.data);
    await writeData(workspace.root, workspace.data);
    return this.presentStory(workspace.root, workspace.data, record);
    });
  }

  async listStories(options: { epicId?: number; status?: StoryStatus; ready?: boolean; blocked?: boolean } = {}) {
    const workspace = await loadWorkspace(this.cwd);
    const stories = Object.values(workspace.data.stories)
      .filter((story) => !options.epicId || story.epicId === options.epicId)
      .filter((story) => !options.status || story.status === options.status)
      .sort(byId);
    const presented = await Promise.all(stories.map((story) => this.presentStory(workspace.root, workspace.data, story)));
    return presented.filter((story) => {
      if (options.ready) return story.ready;
      if (options.blocked) return !story.ready;
      return true;
    });
  }

  async showStory(id: number) {
    const workspace = await loadWorkspace(this.cwd);
    const story = this.getStory(workspace.data, id);
    const tasks = Object.values(workspace.data.tasks).filter((task) => task.storyId === id);
    return {
      ...(await this.presentStory(workspace.root, workspace.data, story)),
      tasks: await Promise.all(tasks.sort(byId).map((task) => this.presentTask(workspace.root, workspace.data, task)))
    };
  }

  async editStory(id: number, options: { status?: StoryStatus; specFile?: string }) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const story = this.getStory(workspace.data, id);
    if (options.status) assertStatus(options.status, storyStatuses, "invalid_story_status");
    if (options.status) story.status = options.status;
    if (options.specFile) story.files.spec = await this.existingRelativePath(workspace.root, options.specFile);
    story.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return this.presentStory(workspace.root, workspace.data, story);
    });
  }

  async createTask(
    title: string,
    options: {
      epicId?: number;
      storyId?: number;
      dependsOn?: string[];
      body?: string;
      bodyFile?: string;
      taskFile?: string;
      complexity?: TaskComplexity;
    }
  ) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    let epicId = options.epicId;
    if (options.storyId) {
      const story = this.getStory(workspace.data, options.storyId);
      if (epicId && epicId !== story.epicId) {
        fail("story_epic_mismatch", `Story ${story.id} does not belong to epic ${epicId}.`);
      }
      epicId = story.epicId;
    }
    if (!epicId) fail("missing_epic", "Task requires --epic or --story.");
    this.getEpic(workspace.data, epicId);

    const id = workspace.data.nextIds.task++;
    const now = this.timestamp();
    const dependsOn = this.parseRefs(options.dependsOn ?? []);
    const complexity = options.complexity ?? "medium";
    assertStatus(complexity, taskComplexities, "invalid_task_complexity");
    const taskPath = options.taskFile
      ? await this.existingRelativePath(workspace.root, options.taskFile)
      : options.storyId
        ? `.sdlc/docs/epic-${epicId}/stories/story-${options.storyId}/tasks/task-${id}.md`
        : `.sdlc/docs/epic-${epicId}/tasks/task-${id}.md`;

    if (!options.taskFile) {
      const body = options.bodyFile ? await fs.readFile(options.bodyFile, "utf8") : options.body;
      await writeNewMarkdown(resolveWorkspacePath(workspace.root, taskPath), headingWithBody(title, body));
    }

    const record: TaskRecord = {
      id,
      epicId,
      storyId: options.storyId,
      status: "open",
      complexity,
      files: { task: taskPath },
      dependsOn,
      createdAt: now,
      updatedAt: now
    };
    workspace.data.tasks[String(id)] = record;
    this.validateRefsExist(workspace.data, dependsOn);
    this.assertNoDependencyCycle(workspace.data);
    await writeData(workspace.root, workspace.data);
    return this.presentTask(workspace.root, workspace.data, record);
    });
  }

  async listTasks(options: { epicId?: number; storyId?: number; status?: TaskStatus; ready?: boolean; blocked?: boolean } = {}) {
    const workspace = await loadWorkspace(this.cwd);
    const tasks = Object.values(workspace.data.tasks)
      .filter((task) => !options.epicId || task.epicId === options.epicId)
      .filter((task) => !options.storyId || task.storyId === options.storyId)
      .filter((task) => !options.status || task.status === options.status)
      .sort(byId);
    const presented = await Promise.all(tasks.map((task) => this.presentTask(workspace.root, workspace.data, task)));
    return presented.filter((task) => {
      if (options.ready) return task.ready;
      if (options.blocked) return !task.ready;
      return true;
    });
  }

  async showTask(id: number) {
    const workspace = await loadWorkspace(this.cwd);
    const task = this.getTask(workspace.data, id);
    const presented = await this.presentTask(workspace.root, workspace.data, task);
    const content = await fs.readFile(resolveWorkspacePath(workspace.root, task.files.task), "utf8");
    return { ...presented, content };
  }

  async editTask(id: number, options: { status?: TaskStatus; taskFile?: string; complexity?: TaskComplexity }) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const task = this.getTask(workspace.data, id);
    if (options.status) assertStatus(options.status, taskStatuses, "invalid_task_status");
    if (options.complexity) assertStatus(options.complexity, taskComplexities, "invalid_task_complexity");
    if (options.status) task.status = options.status;
    if (options.complexity) task.complexity = options.complexity;
    if (options.taskFile) task.files.task = await this.existingRelativePath(workspace.root, options.taskFile);
    task.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return this.presentTask(workspace.root, workspace.data, task);
    });
  }

  async setTaskStatus(id: number, status: TaskStatus, options: { force?: boolean } = {}) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const task = this.getTask(workspace.data, id);
    assertStatus(status, taskStatuses, "invalid_task_status");
    if (!options.force && !taskTransitions[task.status].includes(status)) {
      fail("invalid_status_transition", `Cannot move task ${id} from ${task.status} to ${status}.`);
    }
    task.status = status;
    task.updatedAt = this.timestamp();
    await this.updateDerivedStoryStatus(workspace.data, task.storyId);
    await writeData(workspace.root, workspace.data);
    return this.presentTask(workspace.root, workspace.data, task);
    });
  }

  async addTaskNote(id: number, body: string, options: { author?: string; file?: string } = {}) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const task = this.getTask(workspace.data, id);
    const note = options.file ? await fs.readFile(options.file, "utf8") : body;
    await appendTaskNote(workspace.root, task.files.task, note, { author: options.author, now: this.now() });
    task.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return this.presentTask(workspace.root, workspace.data, task);
    });
  }

  async markTaskPlanned(id: number) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const task = this.getTask(workspace.data, id);
    if (task.status !== "open" && task.status !== "in-progress") {
      fail("invalid_task_status", `Task ${id} cannot be marked planned from status ${task.status}.`);
    }
    const now = this.timestamp();
    task.status = "in-progress";
    task.plannedAt = task.plannedAt ?? now;
    task.updatedAt = now;
    await this.updateDerivedStoryStatus(workspace.data, task.storyId);
    await writeData(workspace.root, workspace.data);
    return this.presentTask(workspace.root, workspace.data, task);
    });
  }

  async showContext(options: { epicId?: number; storyId?: number }) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const target = this.contextTarget(workspace, options);
    await this.ensureContextFile(workspace.root, target.path, `${target.label} Context`);
    await writeData(workspace.root, workspace.data);
    const content = await fs.readFile(resolveWorkspacePath(workspace.root, target.path), "utf8");
    return { type: target.type, id: target.id, file: target.path, content };
    });
  }

  async addContextNote(options: { epicId?: number; storyId?: number; body: string; author?: string; file?: string }) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const target = this.contextTarget(workspace, options);
    await this.ensureContextFile(workspace.root, target.path, `${target.label} Context`);
    const note = options.file ? await fs.readFile(options.file, "utf8") : options.body;
    await appendMarkdownNote(workspace.root, target.path, note, { author: options.author, now: this.now(), heading: "Context" });
    target.record.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return { type: target.type, id: target.id, file: target.path };
    });
  }

  async addDependency(type: EntityType, id: number, refText: string) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const ref = this.parseRef(refText);
    this.validateRefsExist(workspace.data, [ref]);
    const record = type === "story" ? this.getStory(workspace.data, id) : this.getTask(workspace.data, id);
    if (!record.dependsOn.some((existing) => sameRef(existing, ref))) {
      record.dependsOn.push(ref);
    }
    record.updatedAt = this.timestamp();
    this.assertNoDependencyCycle(workspace.data);
    await writeData(workspace.root, workspace.data);
    return type === "story"
      ? this.presentStory(workspace.root, workspace.data, record as StoryRecord)
      : this.presentTask(workspace.root, workspace.data, record as TaskRecord);
    });
  }

  async removeDependency(type: EntityType, id: number, refText: string) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    const ref = this.parseRef(refText);
    const record = type === "story" ? this.getStory(workspace.data, id) : this.getTask(workspace.data, id);
    const before = record.dependsOn.length;
    record.dependsOn = record.dependsOn.filter((existing) => !sameRef(existing, ref));
    if (record.dependsOn.length === before) {
      fail("dependency_not_found", `${ref.type}:${ref.id} is not a dependency of ${type}:${id}.`);
    }
    record.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return type === "story"
      ? this.presentStory(workspace.root, workspace.data, record as StoryRecord)
      : this.presentTask(workspace.root, workspace.data, record as TaskRecord);
    });
  }

  async next(options: { epicId?: number; storyId?: number; claim?: boolean; taskOnly?: boolean } = {}) {
    if (options.claim) return this.withMutation(() => this.nextUnlocked(options));
    return this.nextUnlocked(options);
  }

  private async nextUnlocked(options: { epicId?: number; storyId?: number; claim?: boolean; taskOnly?: boolean } = {}) {
    const workspace = await loadWorkspace(this.cwd);
    const epicId = options.epicId ?? (options.storyId ? this.getStory(workspace.data, options.storyId).epicId : undefined);
    if (!epicId) fail("missing_epic", "Next requires --epic or --story.");
    const result = await this.selectNext(workspace, epicId, { taskOnly: options.taskOnly, storyId: options.storyId });
    if (!result) return null;
    if (options.claim) {
      await this.claim(workspace, result.item);
      if (result.item.type === "task" && result.item.status === "open") {
        result.item.status = "in-progress";
        if (result.item.action !== "plan-task") result.item.action = "implement-task";
      }
      result.activeRun = workspace.data.activeRun;
      await writeData(workspace.root, workspace.data);
    }
    return result;
  }

  async validate() {
    const errors: string[] = [];
    let workspace: Workspace;
    try {
      workspace = await loadWorkspace(this.cwd);
    } catch (error) {
      return { valid: false, errors: [error instanceof Error ? error.message : String(error)] };
    }

    for (const [key, epic] of Object.entries(workspace.data.epics)) {
      if (Number(key) !== epic.id) errors.push(`Epic key ${key} does not match id ${epic.id}.`);
      await this.validateFile(workspace.root, epic.files.requirements, errors);
      await this.validateFile(workspace.root, epic.files.design, errors);
      if (epic.files.context) await this.validateFile(workspace.root, epic.files.context, errors);
    }
    for (const [key, story] of Object.entries(workspace.data.stories)) {
      if (Number(key) !== story.id) errors.push(`Story key ${key} does not match id ${story.id}.`);
      if (!workspace.data.epics[String(story.epicId)]) errors.push(`Story ${story.id} references missing epic ${story.epicId}.`);
      await this.validateFile(workspace.root, story.files.spec, errors);
      if (story.files.context) await this.validateFile(workspace.root, story.files.context, errors);
      for (const ref of story.dependsOn) {
        if (!this.refExists(workspace.data, ref)) errors.push(`Story ${story.id} references missing dependency ${ref.type}:${ref.id}.`);
      }
    }
    for (const [key, task] of Object.entries(workspace.data.tasks)) {
      if (Number(key) !== task.id) errors.push(`Task key ${key} does not match id ${task.id}.`);
      if (!workspace.data.epics[String(task.epicId)]) errors.push(`Task ${task.id} references missing epic ${task.epicId}.`);
      if (task.storyId) {
        const story = workspace.data.stories[String(task.storyId)];
        if (!story) errors.push(`Task ${task.id} references missing story ${task.storyId}.`);
        if (story && story.epicId !== task.epicId) errors.push(`Task ${task.id} story ${task.storyId} belongs to a different epic.`);
      }
      await this.validateFile(workspace.root, task.files.task, errors);
      for (const ref of task.dependsOn) {
        if (!this.refExists(workspace.data, ref)) errors.push(`Task ${task.id} references missing dependency ${ref.type}:${ref.id}.`);
      }
    }

    try {
      this.assertNoDependencyCycle(workspace.data);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }

    return { valid: errors.length === 0, errors };
  }

  async setActiveRun(item: WorkItem) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    await this.claim(workspace, item);
    await writeData(workspace.root, workspace.data);
    return workspace.data.activeRun;
    });
  }

  async setActiveRunAgentSession(session: AgentSession, group?: AgentSessionGroup) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    if (!workspace.data.activeRun) return null;
    const targetGroup = group ?? agentSessionGroupForAction(workspace.data.activeRun.action);
    workspace.data.activeRun.agentSessions = {
      ...workspace.data.activeRun.agentSessions,
      [targetGroup]: session
    };
    if (targetGroup === agentSessionGroupForAction(workspace.data.activeRun.action)) {
      workspace.data.activeRun.agentSession = session;
    }
    delete workspace.data.activeRun.codexThreadId;
    workspace.data.activeRun.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return workspace.data.activeRun;
    });
  }

  async setActiveRunCodexThread(threadId: string) {
    return this.setActiveRunAgentSession({ tool: "codex", sessionId: threadId });
  }

  async clearActiveRunAgentSession(group: AgentSessionGroup) {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    if (!workspace.data.activeRun) return null;
    const sessions = { ...workspace.data.activeRun.agentSessions };
    delete sessions[group];
    workspace.data.activeRun.agentSessions = sessions;
    if (group === agentSessionGroupForAction(workspace.data.activeRun.action)) {
      delete workspace.data.activeRun.agentSession;
    }
    delete workspace.data.activeRun.codexThreadId;
    workspace.data.activeRun.updatedAt = this.timestamp();
    await writeData(workspace.root, workspace.data);
    return workspace.data.activeRun;
    });
  }

  async clearActiveRun() {
    return this.withMutation(async () => {
    const workspace = await loadWorkspace(this.cwd);
    workspace.data.activeRun = null;
    await writeData(workspace.root, workspace.data);
    return { activeRun: null };
    });
  }

  async getActiveRun() {
    const workspace = await loadWorkspace(this.cwd);
    return { activeRun: workspace.data.activeRun };
  }

  async isGitDirty(root: string): Promise<boolean> {
    try {
      const result = await execa("git", ["status", "--porcelain"], { cwd: root });
      return result.stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  private async withMutation<T>(callback: () => Promise<T>): Promise<T> {
    return withWorkspaceLock(this.cwd, callback);
  }

  async selectNext(workspace: Workspace, epicId: number, options: { taskOnly?: boolean; storyId?: number } = {}): Promise<NextResult | null> {
    this.getEpic(workspace.data, epicId);
    if (workspace.data.activeRun) {
      if (workspace.data.activeRun.epicId !== epicId) {
        fail("active_run_conflict", `Active run belongs to epic ${workspace.data.activeRun.epicId}.`);
      }
      const item = await this.itemFromActiveRun(workspace, workspace.data.activeRun);
      if (options.taskOnly && item.type !== "task") return null;
      return { item, context: this.contextFor(workspace.data, item), activeRun: workspace.data.activeRun };
    }

    const dirty = await this.isGitDirty(workspace.root);
    if (dirty) {
      const reviewTask = await this.firstReadyTask(workspace, epicId, ["to-be-reviewed", "change-requested", "addressed-feedback"], {
        storyId: options.storyId
      });
      if (reviewTask) return reviewTask;
    }

    const inProgressTask = await this.firstReadyTask(workspace, epicId, ["in-progress"], { storyId: options.storyId });
    if (inProgressTask) return inProgressTask;

    if (!options.taskOnly && !options.storyId) {
      const expandedStoryTask = await this.firstReadyTask(workspace, epicId, ["open"], {
        taskFilter: (task) => Boolean(task.storyId && workspace.data.stories[String(task.storyId)]?.status === "in-progress")
      });
      if (expandedStoryTask) return expandedStoryTask;
    }

    if (!options.taskOnly) {
      const story = await this.firstReadyStory(workspace, epicId);
      if (story) return story;
    }

    const openTask = await this.firstReadyTask(workspace, epicId, ["open"], { storyId: options.storyId });
    if (openTask) return openTask;

    return this.firstReadyTask(workspace, epicId, ["to-be-reviewed", "change-requested", "addressed-feedback"], { storyId: options.storyId });
  }

  private async firstReadyStory(workspace: Workspace, epicId: number): Promise<NextResult | null> {
    for (const story of Object.values(workspace.data.stories).filter((candidate) => candidate.epicId === epicId && candidate.status === "open").sort(byId)) {
      const blockedBy = await this.blockedBy(workspace.data, { type: "story", id: story.id });
      if (blockedBy.length === 0) {
        const item: WorkItem = {
          type: "story",
          action: "specify-story",
          id: story.id,
          epicId,
          title: await parseMarkdownTitle(workspace.root, story.files.spec, `Story ${story.id}`),
          status: story.status,
          ready: true,
          blockedBy
        };
        return { item, context: this.contextFor(workspace.data, item), activeRun: null };
      }
    }
    return null;
  }

  private async firstReadyTask(
    workspace: Workspace,
    epicId: number,
    statuses: TaskStatus[],
    options: { storyId?: number; taskFilter?: (task: TaskRecord) => boolean } = {}
  ): Promise<NextResult | null> {
    for (const task of Object.values(workspace.data.tasks)
      .filter(
        (candidate) =>
          candidate.epicId === epicId &&
          (!options.storyId || candidate.storyId === options.storyId) &&
          statuses.includes(candidate.status) &&
          (!options.taskFilter || options.taskFilter(candidate))
      )
      .sort(byId)) {
      const blockedBy = await this.blockedBy(workspace.data, { type: "task", id: task.id });
      if (blockedBy.length === 0 && !this.hasCancelledParent(workspace.data, task)) {
        const action = actionForTask(task);
        if (!action) continue;
        const item: WorkItem = {
          type: "task",
          action,
          id: task.id,
          epicId,
          storyId: task.storyId,
          title: await parseMarkdownTitle(workspace.root, task.files.task, `Task ${task.id}`),
          status: task.status,
          complexity: task.complexity ?? "medium",
          plannedAt: task.plannedAt,
          ready: true,
          blockedBy
        };
        return { item, context: this.contextFor(workspace.data, item), activeRun: null };
      }
    }
    return null;
  }

  private async itemFromActiveRun(workspace: Workspace, activeRun: ActiveRun): Promise<WorkItem> {
    if (activeRun.itemType === "story") {
      const story = this.getStory(workspace.data, activeRun.itemId);
      return {
        type: "story",
        action: "specify-story",
        id: story.id,
        epicId: story.epicId,
        title: await parseMarkdownTitle(workspace.root, story.files.spec, `Story ${story.id}`),
        status: story.status,
        ready: true,
        blockedBy: []
      };
    }
    const task = this.getTask(workspace.data, activeRun.itemId);
    const action = activeRun.action === "plan-task" ? "plan-task" : actionForTask(task) ?? completedActiveTaskAction(task.status, activeRun.action);
    if (!action) fail("invalid_active_run", `Active run action ${activeRun.action} does not match task ${task.id}.`);
    return {
      type: "task",
      action,
      id: task.id,
      epicId: task.epicId,
      storyId: task.storyId,
      title: await parseMarkdownTitle(workspace.root, task.files.task, `Task ${task.id}`),
      status: task.status,
      complexity: task.complexity ?? "medium",
      plannedAt: task.plannedAt,
      ready: true,
      blockedBy: []
    };
  }

  private async claim(workspace: Workspace, item: WorkItem): Promise<void> {
    const now = this.timestamp();
    const previous = workspace.data.activeRun;
    const previousSessions = sessionsFromActiveRun(previous);
    const currentGroup = agentSessionGroupForAction(item.action);
    const currentSession = previousSessions[currentGroup];
    workspace.data.activeRun = {
      itemType: item.type,
      itemId: item.id,
      action: item.action,
      epicId: item.epicId,
      startedAt: previous?.startedAt ?? now,
      updatedAt: now
    };
    if (Object.keys(previousSessions).length > 0) workspace.data.activeRun.agentSessions = previousSessions;
    if (currentSession) workspace.data.activeRun.agentSession = currentSession;
    if (item.type === "task" && item.status === "open") {
      const task = this.getTask(workspace.data, item.id);
      task.status = "in-progress";
      task.updatedAt = now;
    }
  }

  private async updateDerivedStoryStatus(data: SdlcData, storyId?: number): Promise<void> {
    if (!storyId) return;
    const story = data.stories[String(storyId)];
    if (!story || story.status === "cancelled") return;
    const tasks = Object.values(data.tasks).filter((task) => task.storyId === storyId && task.status !== "cancelled");
    if (tasks.length === 0) {
      story.status = "open";
    } else if (tasks.every((task) => task.status === "done")) {
      story.status = "done";
    } else {
      story.status = "in-progress";
    }
    story.updatedAt = this.timestamp();
  }

  private contextFor(data: SdlcData, item: WorkItem): WorkContext {
    const epic = this.getEpic(data, item.epicId);
    const files: WorkContext["files"] = {
      requirements: epic.files.requirements,
      design: epic.files.design,
      epicContext: epic.files.context
    };
    if (item.type === "story") {
      const story = this.getStory(data, item.id);
      files.spec = story.files.spec;
      files.storyContext = story.files.context;
    } else {
      const task = this.getTask(data, item.id);
      files.task = task.files.task;
      if (task.storyId) {
        const story = this.getStory(data, task.storyId);
        files.spec = story.files.spec;
        files.storyContext = story.files.context;
      }
    }
    return { files };
  }

  private contextTarget(workspace: Workspace, options: { epicId?: number; storyId?: number }) {
    if (options.storyId) {
      const story = this.getStory(workspace.data, options.storyId);
      const context = story.files.context ?? `.sdlc/docs/epic-${story.epicId}/stories/story-${story.id}/context.md`;
      story.files.context = context;
      return { type: "story" as const, id: story.id, path: context, record: story, label: `Story ${story.id}` };
    }
    if (!options.epicId) fail("missing_context_target", "Context requires --epic or --story.");
    const epic = this.getEpic(workspace.data, options.epicId);
    const context = epic.files.context ?? `.sdlc/docs/epic-${epic.id}/context.md`;
    epic.files.context = context;
    return { type: "epic" as const, id: epic.id, path: context, record: epic, label: `Epic ${epic.id}` };
  }

  private async ensureContextFile(root: string, relativePath: string, title: string): Promise<void> {
    if (await pathExists(resolveWorkspacePath(root, relativePath))) return;
    await writeNewMarkdown(resolveWorkspacePath(root, relativePath), heading(title));
  }

  private async presentEpic(root: string, epic: EpicRecord) {
    return {
      id: epic.id,
      title: await parseMarkdownTitle(root, epic.files.requirements, `Epic ${epic.id}`),
      status: epic.status,
      files: epic.files,
      createdAt: epic.createdAt,
      updatedAt: epic.updatedAt
    };
  }

  private async presentStory(root: string, data: SdlcData, story: StoryRecord) {
    const blockedBy = await this.blockedBy(data, { type: "story", id: story.id });
    return {
      id: story.id,
      epicId: story.epicId,
      title: await parseMarkdownTitle(root, story.files.spec, `Story ${story.id}`),
      status: story.status,
      files: story.files,
      dependsOn: story.dependsOn,
      ready: blockedBy.length === 0,
      blockedBy,
      createdAt: story.createdAt,
      updatedAt: story.updatedAt
    };
  }

  private async presentTask(root: string, data: SdlcData, task: TaskRecord) {
    const blockedBy = await this.blockedBy(data, { type: "task", id: task.id });
    return {
      id: task.id,
      epicId: task.epicId,
      storyId: task.storyId,
      title: await parseMarkdownTitle(root, task.files.task, `Task ${task.id}`),
      status: task.status,
      complexity: task.complexity ?? "medium",
      plannedAt: task.plannedAt,
      planned: Boolean(task.plannedAt),
      files: task.files,
      dependsOn: task.dependsOn,
      ready: blockedBy.length === 0 && !this.hasCancelledParent(data, task),
      blockedBy,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };
  }

  private async blockedBy(data: SdlcData, node: DependencyRef): Promise<DependencyRef[]> {
    const refs = node.type === "story" ? this.getStory(data, node.id).dependsOn : this.taskDependenciesWithInherited(data, this.getTask(data, node.id));
    return refs.filter((ref) => !this.isDependencySatisfied(data, ref));
  }

  private taskDependenciesWithInherited(data: SdlcData, task: TaskRecord): DependencyRef[] {
    const refs = [...task.dependsOn];
    if (task.storyId) refs.push(...this.getStory(data, task.storyId).dependsOn);
    return refs;
  }

  private isDependencySatisfied(data: SdlcData, ref: DependencyRef): boolean {
    if (ref.type === "story") return data.stories[String(ref.id)]?.status === "done";
    return data.tasks[String(ref.id)]?.status === "done";
  }

  private hasCancelledParent(data: SdlcData, task: TaskRecord): boolean {
    if (data.epics[String(task.epicId)]?.status === "cancelled") return true;
    if (task.storyId && data.stories[String(task.storyId)]?.status === "cancelled") return true;
    return false;
  }

  private parseRefs(values: string[]): DependencyRef[] {
    return values.map((value) => this.parseRef(value));
  }

  private parseRef(value: string): DependencyRef {
    const match = /^(story|task):(\d+)$/.exec(value);
    if (!match) fail("invalid_dependency", `Dependency must look like story:<id> or task:<id>: ${value}`);
    return { type: match[1] as EntityType, id: Number(match[2]) };
  }

  private validateRefsExist(data: SdlcData, refs: DependencyRef[]): void {
    for (const ref of refs) {
      if (!this.refExists(data, ref)) fail("dependency_not_found", `Dependency not found: ${ref.type}:${ref.id}`);
    }
  }

  private refExists(data: SdlcData, ref: DependencyRef): boolean {
    return ref.type === "story" ? Boolean(data.stories[String(ref.id)]) : Boolean(data.tasks[String(ref.id)]);
  }

  private assertNoDependencyCycle(data: SdlcData): void {
    const graph = new Map<string, string[]>();
    for (const story of Object.values(data.stories)) graph.set(nodeKey({ type: "story", id: story.id }), story.dependsOn.map(nodeKey));
    for (const task of Object.values(data.tasks)) graph.set(nodeKey({ type: "task", id: task.id }), task.dependsOn.map(nodeKey));

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (node: string, pathStack: string[]) => {
      if (visiting.has(node)) {
        fail("dependency_cycle", `Dependency cycle detected: ${[...pathStack, node].join(" -> ")}`);
      }
      if (visited.has(node)) return;
      visiting.add(node);
      for (const next of graph.get(node) ?? []) {
        if (graph.has(next)) visit(next, [...pathStack, node]);
      }
      visiting.delete(node);
      visited.add(node);
    };

    for (const node of graph.keys()) visit(node, []);
  }

  private getEpic(data: SdlcData, id: number): EpicRecord {
    return assertFound(data.epics[String(id)], "epic_not_found", `Epic not found: ${id}`);
  }

  private getStory(data: SdlcData, id: number): StoryRecord {
    return assertFound(data.stories[String(id)], "story_not_found", `Story not found: ${id}`);
  }

  private getTask(data: SdlcData, id: number): TaskRecord {
    return assertFound(data.tasks[String(id)], "task_not_found", `Task not found: ${id}`);
  }

  private async existingRelativePath(root: string, requestedPath: string): Promise<string> {
    const relative = toRelativePath(root, requestedPath);
    if (!(await pathExists(resolveWorkspacePath(root, relative)))) {
      fail("file_not_found", `File does not exist: ${requestedPath}`);
    }
    return relative;
  }

  private async validateFile(root: string, relativePath: string, errors: string[]): Promise<void> {
    if (!(await pathExists(path.resolve(root, relativePath)))) errors.push(`Referenced file does not exist: ${relativePath}.`);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function byId<T extends { id: number }>(left: T, right: T): number {
  return left.id - right.id;
}

function completedActiveTaskAction(status: TaskStatus, action: WorkAction): TaskWorkAction | null {
  if (status === "in-progress" && action === "plan-task") return action;
  if (status === "done" && (action === "review-task" || action === "address-review" || action === "review-addressed-feedback")) return action;
  return null;
}

function sessionsFromActiveRun(activeRun: ActiveRun | null | undefined): Partial<Record<AgentSessionGroup, AgentSession>> {
  if (!activeRun) return {};
  const sessions: Partial<Record<AgentSessionGroup, AgentSession>> = { ...activeRun.agentSessions };
  const legacySession = activeRun.agentSession ?? (activeRun.codexThreadId ? { tool: "codex" as const, sessionId: activeRun.codexThreadId } : undefined);
  if (legacySession) {
    sessions[agentSessionGroupForAction(activeRun.action)] ??= legacySession;
  }
  return sessions;
}

function sameRef(left: DependencyRef, right: DependencyRef): boolean {
  return left.type === right.type && left.id === right.id;
}

function nodeKey(ref: DependencyRef): string {
  return `${ref.type}:${ref.id}`;
}

function assertStatus<T extends string>(status: string, allowed: readonly T[], code: string): asserts status is T {
  if (!allowed.includes(status as T)) fail(code, `Invalid status: ${status}`);
}

export function emptyDataForTests(): SdlcData {
  return createInitialData();
}
