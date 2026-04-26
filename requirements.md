# SDLC CLI Requirements

## Overview

`sdlc` is a command-line-first project and issue tracker designed for software teams and AI agents. It stores human-readable planning documents in Markdown and structured project state in `.sdlc/data.json`.

The tool should make it easy to decompose software work into a traditional software development lifecycle hierarchy:

```text
Epic -> Story -> Task
```

Epics describe broad initiatives, stories describe deliverable slices within an epic, and tasks describe the smallest units of executable work. Agents should be able to inspect the backlog, choose the next eligible story or task, update status, and leave enough context for humans or other agents to continue the work.

## Goals

- Provide a simple local-first project tracker that works inside any repository.
- Keep planning and design documents in Markdown so they are reviewable, searchable, and version-controlled.
- Keep IDs, relationships, statuses, and task metadata in a deterministic JSON file.
- Support both human CLI usage and AI-agent automation.
- Make task dependencies explicit so agents can safely identify unblocked work.
- Avoid requiring a hosted service, database, or background daemon.
- Preserve a clear audit trail through Git-friendly files.

## Non-Goals

- The initial version does not need a web UI.
- The initial version does not need authentication, users, teams, or permissions.
- The initial version does not need remote synchronization outside of normal Git workflows.
- The initial version does not need time tracking, sprint planning, or burndown charts.
- The initial version does not need integrations with external issue trackers.

## Core Concepts

### Workspace

An SDLC workspace is a repository or directory containing a `.sdlc` folder.

Expected layout:

```text
.sdlc/
  data.json
  docs/
    epic-<epic-id>/
      requirements.md
      design.md
      tasks/
        task-<task-id>.md
      stories/
        story-<story-id>/
          spec.md
          tasks/
            task-<task-id>.md
```

The CLI should discover the workspace by walking upward from the current directory until it finds `.sdlc/data.json`.

Markdown is the primary source of planning, design, and task execution context. The JSON file is an index and state file: it maps stable IDs to Markdown files and stores workflow metadata that needs to be queried quickly, such as statuses and dependencies.

### Epic

An epic is the highest-level grouping of work. It usually represents a product initiative, project milestone, or major technical investment.

Each epic owns:

- A requirements document describing desired behavior, constraints, and acceptance criteria.
- A design document describing the proposed technical approach.
- Zero or more stories.
- Zero or more tasks that may be directly attached to the epic.

### Story

A story describes a coherent feature, capability, or implementation slice within an epic. Stories are the level where high-level requirements are translated into implementation specifications.

Each story owns:

- A `spec.md` specification document.
- Zero or more tasks.
- Optional dependencies on other stories or tasks.
- A lifecycle status.

Stories are created early from the epic requirements and design with only a title and, optionally, a brief description. At this point, the story is intentionally underspecified and should not have tasks yet. An agent later expands the story by writing the full technical specification and creating implementation tasks.

### Task

A task is the smallest unit of planned work. Tasks are the primary work items that agents or humans pull from the backlog.

Tasks should be specific enough for an agent to understand:

- What needs to change.
- Where the relevant context is.
- How completion should be verified.
- Which dependencies must be satisfied first.

The full task description, acceptance criteria, verification instructions, notes, and review feedback should live in `task.md`.

## Data Model

The source of truth for rich project content is Markdown. The source of truth for structured workflow state is `.sdlc/data.json`.

The JSON file should stay intentionally small. It should store:

- Stable IDs.
- Parent-child relationships.
- File paths for epics, stories, and tasks.
- Status values.
- Dependency relationships.
- Timestamps and optional lightweight metadata.

The JSON file should not store long-form requirements, designs, specifications, task descriptions, acceptance criteria, verification instructions, or implementation notes.

### IDs

- IDs must be unique within each entity type.
- IDs should be stable after creation.
- IDs should be monotonically increasing integers.
- The JSON file should store next-ID counters so IDs do not need to be inferred from existing records.

### Root Schema

```typescript
type SdlcData = {
  version: 1;
  nextIds: {
    epic: number;
    story: number;
    task: number;
  };
  epics: Record<string, EpicRecord>;
  stories: Record<string, StoryRecord>;
  tasks: Record<string, TaskRecord>;
};
```

### Epic Schema

```typescript
type EpicRecord = {
  id: number;
  status: EpicStatus;
  files: {
    requirements: string;
    design: string;
  };
  createdAt: string;
  updatedAt: string;
};

type EpicStatus =
  | "open"
  | "in-progress"
  | "done"
  | "cancelled";
```

Notes:

- `files.requirements` and `files.design` are paths relative to the workspace root.
- The epic title should be read from the Markdown heading or front matter in `requirements.md`.
- `status` may be explicitly stored for epics, but the CLI should also be able to summarize progress from child stories and tasks.
- File and directory names may include generated slugs for readability, but numeric IDs remain authoritative.

### Story Schema

```typescript
type StoryRecord = {
  id: number;
  epicId: number;
  files: {
    spec: string;
  };
  dependsOn: DependencyRef[];
  status: StoryStatus;
  createdAt: string;
  updatedAt: string;
};

type StoryStatus =
  | "open"
  | "in-progress"
  | "done"
  | "cancelled";
```

Notes:

- `files.spec` is a path relative to the workspace root.
- The story title should be read from the Markdown heading or front matter in `spec.md`.
- `open` means the story has been identified but still needs a full technical specification and implementation tasks.
- `in-progress` means the story has been specified and has active or pending child tasks.
- `done` means all non-cancelled child tasks are done.
- If a story has no tasks, it should remain `open` unless explicitly cancelled.

### Task Schema

```typescript
type TaskRecord = {
  id: number;
  epicId: number;
  storyId?: number;
  status: TaskStatus;
  files: {
    task: string;
  };
  dependsOn: DependencyRef[];
  createdAt: string;
  updatedAt: string;
};

type TaskStatus =
  | "open"
  | "in-progress"
  | "to-be-reviewed"
  | "change-requested"
  | "addressed-feedback"
  | "done"
  | "cancelled";
```

Notes:

- `storyId` is optional so an epic can contain standalone tasks.
- `files.task` is a path relative to the workspace root.
- The task title should be read from the Markdown heading or front matter in `task.md`.
- `dependsOn` should include task dependencies directly attached to the task.
- A task also inherits dependency constraints from its parent story.
- A task is eligible to start only when all direct and inherited dependencies are complete.
- The task description, acceptance criteria, verification instructions, notes, and review feedback live in `task.md`.

### Dependency Schema

```typescript
type DependencyRef = {
  type: "story" | "task";
  id: number;
};
```

Rules:

- A story may depend on another story or task.
- A task may depend on another task or story.
- Dependencies must point to existing entities.
- Circular dependencies are invalid.
- A dependency is satisfied when the referenced entity has status `done`.
- Cancelled dependencies should not be considered satisfied unless the dependent item is also cancelled or the dependency is removed.

## Markdown Documents

Markdown files hold the rich human-readable context for the project. JSON records point to these files but should not duplicate their long-form content.

Generated Markdown documents should be minimal by default. The CLI should write only a top-level heading based on the title provided by the user, then leave the rest of the file blank so humans and agents can choose their own structure.

The initial implementation can parse the first `#` heading as the display title. A later implementation may support YAML front matter for stable metadata.

### Epic Requirements Template

Created at:

```text
.sdlc/docs/epic-<epic-id>/requirements.md
```

Initial contents:

```markdown
# <Epic Title> Requirements
```

### Epic Design Template

Created at:

```text
.sdlc/docs/epic-<epic-id>/design.md
```

Initial contents:

```markdown
# <Epic Title> Design
```

### Story Specification Template

Created at:

```text
.sdlc/docs/epic-<epic-id>/stories/story-<story-id>/spec.md
```

Initial contents:

```markdown
# <Story Title>
```

### Task Template

Created at:

```text
.sdlc/docs/epic-<epic-id>/stories/story-<story-id>/tasks/task-<task-id>.md
```

For epic-level tasks without a story, created at:

```text
.sdlc/docs/epic-<epic-id>/tasks/task-<task-id>.md
```

Initial contents:

```markdown
# <Task Title>
```

## CLI Requirements

### General Behavior

- All commands should operate relative to the discovered SDLC workspace.
- Commands that mutate state must update `.sdlc/data.json` atomically.
- Commands that create documents must not overwrite existing files unless `--force` is provided.
- Output should be plain text by default and suitable for terminal usage.
- Commands that list or inspect entities should support `--json` for agent consumption.
- Errors should be specific and actionable.

### Initialize Workspace

```bash
sdlc init
```

Creates:

```text
.sdlc/
  data.json
  docs/
```

Initial `.sdlc/data.json`:

```json
{
  "version": 1,
  "nextIds": {
    "epic": 1,
    "story": 1,
    "task": 1
  },
  "epics": {},
  "stories": {},
  "tasks": {}
}
```

Behavior:

- If `.sdlc/data.json` already exists, the command should fail unless `--force` is provided.
- `--force` should not delete existing docs.

### Create Epic

```bash
sdlc epic create "A title of the epic"
```

Creates:

- `.sdlc` folder if it does not already exist.
- `.sdlc/data.json` if it does not already exist.
- `.sdlc/docs/epic-<epic-id>/requirements.md`.
- `.sdlc/docs/epic-<epic-id>/design.md`.
- An epic record in `.sdlc/data.json`.

Example output:

```text
Created epic 1: A title of the epic
Requirements: .sdlc/docs/epic-1/requirements.md
Design: .sdlc/docs/epic-1/design.md
```

Options:

- `--requirements-file <path>`: Use an existing requirements file.
- `--design-file <path>`: Use an existing design file.
- `--json`: Print created epic as JSON.

### List Epics

```bash
sdlc epic list
```

Example output:

```text
ID  Status       Title
1   in-progress  Build task tracker CLI
2   open         Add GitHub integration
```

Options:

- `--status <status>`: Filter by status.
- `--json`: Print epics as JSON.

### Show Epic

```bash
sdlc epic show <epic-id>
```

Displays:

- Epic metadata.
- Requirements and design file paths.
- Story summary.
- Task summary.
- Blocked and ready task counts.

### Create Story

```bash
sdlc story create --epic <epic-id> "A feature to implement"
```

Creates:

- `.sdlc/docs/epic-<epic-id>/stories/story-<story-id>/spec.md`.
- A story record in `.sdlc/data.json`.

Example output:

```text
Created story 1: A feature to implement
Specification: .sdlc/docs/epic-1/stories/story-1/spec.md
```

Options:

- `--depends-on story:<id>`: Add a story dependency.
- `--depends-on task:<id>`: Add a task dependency.
- `--brief <text>`: Add a brief initial description after the title in `spec.md`.
- `--brief-file <path>`: Load the brief initial description from a file.
- `--spec-file <path>`: Use an existing story specification file.
- `--json`: Print created story as JSON.

Story creation should not create implementation tasks. The initial `spec.md` should contain only the title and optional brief description; the full technical specification is written later by the agent loop.

### List Stories

```bash
sdlc story list
sdlc story list --epic <epic-id>
```

Options:

- `--epic <epic-id>`: Filter by epic.
- `--status <status>`: Filter by status.
- `--ready`: Show stories whose dependencies are satisfied.
- `--blocked`: Show stories whose dependencies are not satisfied.
- `--json`: Print stories as JSON.

### Show Story

```bash
sdlc story show <story-id>
```

Displays:

- Story metadata.
- Specification file path.
- Dependencies.
- Child tasks.
- Derived progress.

### Get Next Work Item

```bash
sdlc next --epic <epic-id>
```

Returns the next eligible unit of work for the epic. The returned item may be an open story, an open task, a task ready for review, or a task with requested changes.

Work item types:

- `story`: An open story that needs a full technical specification and implementation tasks.
- `task`: A task that needs implementation, review, or change-request handling.

Default behavior:

- Work must belong to the requested epic.
- Dependencies must be satisfied before an item is eligible.
- Cancelled stories and tasks are not eligible.
- Tasks under cancelled stories are not eligible.
- If the worktree has uncommitted changes associated with a task in review, the next item should continue that task's review or change-request flow before starting unrelated work.

Options:

- `--epic <epic-id>`: Required. Limit selection to an epic.
- `--claim`: Mark the returned item as in progress when applicable.
- `--json`: Print the selected work item and context as JSON.

Example output:

```text
Next story 2: Add local persistence
Action: specify-story
Spec: .sdlc/docs/epic-1/stories/story-2/spec.md
```

### Create Task

```bash
sdlc task create --epic <epic-id> "Investigate deployment options"
sdlc task create --story <story-id> "Implement parser"
```

Creates:

- For epic-level tasks: `.sdlc/docs/epic-<epic-id>/tasks/task-<task-id>.md`.
- For story tasks: `.sdlc/docs/epic-<epic-id>/stories/story-<story-id>/tasks/task-<task-id>.md`.
- A task record in `.sdlc/data.json` that points to the task Markdown file.

Example output:

```text
Created task 1: Implement parser
Status: open
Task: .sdlc/docs/epic-1/stories/story-1/tasks/task-1.md
```

Epic-level task example output:

```text
Created task 2: Investigate deployment options
Status: open
Task: .sdlc/docs/epic-1/tasks/task-2.md
```

Options:

- `--epic <epic-id>`: Required unless `--story` is provided and the story implies the epic.
- `--story <story-id>`: Attach the task to a story.
- `--task-file <path>`: Use an existing task Markdown file.
- `--body <text>`: Add initial body content to the generated task Markdown file.
- `--body-file <path>`: Load initial task Markdown body from a file.
- `--depends-on story:<id>`: Add a story dependency.
- `--depends-on task:<id>`: Add a task dependency.
- `--json`: Print created task as JSON.

Validation:

- The referenced epic must exist.
- If provided, the referenced story must exist and belong to the referenced epic.
- A task must have either an `epicId` directly or a `storyId` that resolves to an epic.
- Dependencies must exist.
- Circular dependencies must be rejected.

### List Tasks

```bash
sdlc task list
sdlc task list --epic <epic-id>
sdlc task list --story <story-id>
```

Options:

- `--epic <epic-id>`: Filter by epic.
- `--story <story-id>`: Filter by story.
- `--status <status>`: Filter by status.
- `--ready`: Show tasks whose dependencies are satisfied.
- `--blocked`: Show tasks whose dependencies are not satisfied.
- `--json`: Print tasks as JSON.

Example output:

```text
ID  Status        Ready  Title
1   open          yes    Implement parser
2   open          no     Add persistence tests
3   in-progress   yes    Wire CLI commands
```

### Show Task

```bash
sdlc task show <task-id>
```

Displays:

- Task metadata.
- Task Markdown file path.
- Parent epic and story.
- Direct dependencies.
- Inherited story dependencies.
- The rendered or raw contents of `task.md`.

### Claim Next Task

```bash
sdlc task next
```

Returns the next eligible task from the backlog. This is a task-only convenience command; `sdlc next --epic <epic-id>` is the general agent command and may return stories or tasks.

Default behavior:

- Only tasks with status `open`, `to-be-reviewed`, `change-requested`, or `addressed-feedback` are eligible.
- Tasks must have all dependencies satisfied.
- Tasks under cancelled epics or stories are not eligible.
- The command should print enough context for an agent to begin work, including file paths for the epic requirements, epic design, task document, and story specification when the task belongs to a story.

Options:

- `--epic <epic-id>`: Limit selection to an epic.
- `--story <story-id>`: Limit selection to tasks under a story.
- `--claim`: Change the selected task status to `in-progress`.
- `--json`: Print selected task as JSON.

### Update Task Status

```bash
sdlc task status <task-id> <status>
```

Allowed transitions:

```text
open -> in-progress
open -> cancelled
in-progress -> to-be-reviewed
in-progress -> change-requested
in-progress -> cancelled
to-be-reviewed -> done
to-be-reviewed -> change-requested
change-requested -> in-progress
change-requested -> addressed-feedback
change-requested -> cancelled
addressed-feedback -> done
addressed-feedback -> cancelled
done -> change-requested
cancelled -> open
```

The CLI may allow `--force` for exceptional transitions, but normal usage should follow the transition table.

### Add Task Note

```bash
sdlc task note <task-id> "Implemented parser, tests still failing around nested lists."
```

Appends a timestamped note to the end of `task.md`.

Options:

- `--author <name>`: Set note author.
- `--file <path>`: Load note body from a file.

### Edit Entities

```bash
sdlc epic edit <epic-id> --status in-progress
sdlc story edit <story-id> --status in-progress
sdlc task edit <task-id> --status in-progress
```

Expected editable fields:

- Epic: `status`, requirements file path, design file path.
- Story: `status`, spec file path, dependencies.
- Task: `status`, task file path, dependencies.

Titles and rich content should be edited in Markdown files rather than duplicated in JSON.

### Dependency Commands

```bash
sdlc task depends add <task-id> task:<dependency-task-id>
sdlc task depends remove <task-id> task:<dependency-task-id>
sdlc story depends add <story-id> story:<dependency-story-id>
sdlc story depends remove <story-id> story:<dependency-story-id>
```

Behavior:

- Adding a dependency should validate that the target exists.
- Adding a dependency should reject circular dependency chains.
- Removing a missing dependency should produce a clear error.

### Validate Workspace

```bash
sdlc validate
```

Checks:

- `.sdlc/data.json` is valid JSON.
- The schema version is supported.
- Required fields are present.
- Referenced epics, stories, tasks, and docs exist.
- Story and task parent relationships are valid.
- Dependencies point to existing entities.
- Dependency graph has no cycles.
- Stored status values are valid.

Options:

- `--json`: Print machine-readable validation results.

### Start Agent Loop

```bash
sdlc start --epic <epic-id>
```

Starts an automated agentic coding loop for the selected epic.

The command should:

1. Poll the next eligible work item with `sdlc next --epic <epic-id> --json`.
2. Generate an agent prompt based on the item type, status, file paths, and required action.
3. Invoke the configured agent provider with that prompt.
4. Wait for the agent process to finish.
5. Validate that the work item moved to an expected next status.
6. Repeat until there is no eligible work left or an error requires human attention.

Options:

- `--once`: Run one work item and stop.
- `--dry-run`: Print what would run without invoking an agent.
- `--prompt-only`: Print the generated prompt for the next item.
- `--max-iterations <n>`: Stop after at most `n` work items.
- `--new-thread`: Start a new agent session instead of resuming saved active run session metadata.
- `--no-log-runs`: Disable `.sdlc/runs` prompt and event logs.
- `--json`: Print structured loop events.

Agent provider configuration is optional and lives in `.sdlcrc.yml` or `.sdlcrc.yaml`. The CLI starts with hard-coded defaults, applies `~/.sdlcrc.yml` or `~/.sdlcrc.yaml`, then applies the workspace-root config file. Supported providers are `codex` and `opencode`; Codex is the default. Configurable stages are `specify-story`, `plan-task`, `implement-task`, and `review-task`, so planning, coding, and review can use different tools, models, or agent profiles. `address-review` always uses the resolved `implement-task` stage, and `review-addressed-feedback` always uses the resolved `review-task` stage.

Task implementation and review stages can be overridden by complexity with stage keys such as `implement-task:low`, `implement-task:medium`, `implement-task:high`, `review-task:low`, `review-task:medium`, and `review-task:high`. A base stage key is the default for that stage; complexity keys are shallow overrides that can change any agent setting, including tool, model, agent profile, or reasoning.

```yaml
agent:
  stages:
    implement-task:
      tool: opencode
      model: openrouter/moonshotai/kimi-k2.6
      reasoning: null
    implement-task:high:
      tool: codex
      model: gpt-5.5
      reasoning: high
    review-task:
      tool: codex
      model: gpt-5.5
      reasoning: medium
```

### Run Completion Notifications

Long-running `sdlc start` runs should send a final update to every configured communication channel when the full run finishes, finds no work, is interrupted, or fails.

Notification configuration is optional and uses the same `.sdlcrc.yml` merge order as agent configuration. Defaults should keep notifications enabled with no channels configured, so fresh workspaces never attempt network calls unless the user adds channels.

For v1, Telegram is the only supported channel:

```yaml
notifications:
  enabled: true
  channels:
    - type: telegram
      name: personal
      botTokenEnv: TELEGRAM_BOT_TOKEN
      chatIdEnv: TELEGRAM_CHAT_ID
      # botToken and chatId may be configured directly instead.
      apiBaseUrl: https://api.telegram.org
      timeoutMs: 10000
      parseMode: null
      disableNotification: false
```

Notification behavior:

- Send one final message per channel with repository name, epic ID, run status, iteration count, and failure details when present.
- Fan out to all configured channels; one failed channel should not stop delivery to the others.
- Surface notification success or failure in the human progress stream without dumping a final JSON payload.
- Do not send notifications for `--dry-run` or `--prompt-only`.

### Active Escalation

```bash
sdlc escalate "help: I am trying to do ..., it fails with ..., and I tried ..."
```

Runs the configured escalation agent for the current `activeRun` without taking over the primary implementation/review session.

The command should:

- Require an active run.
- Use `agent.recovery.escalation` as the escalation profile.
- Generate a fresh escalation prompt with the active work item, bounded context packet, task/story/epic docs, and the caller's message.
- Tell the escalation agent to solve the focused blocker, stay in scope, avoid committing, and avoid changing SDLC status or clearing `activeRun`.
- Store the nested escalation session under `activeRun.agentSessions.escalation`.
- Stream progress with the same human-oriented UI as `sdlc start`.

When the effective implementation/planning agent differs from the escalation profile by tool, model, agent profile, or reasoning, generated task prompts should mention that blocked agents may call `sdlc escalate "<what failed and what was tried>"`.

## Agent Workflow Requirements

The CLI should support a reliable agent loop with distinct behavior for stories, open tasks, review tasks, and change-requested tasks.

### Initial Planning Workflow

Before `sdlc start` runs, the expected human and AI workflow is:

1. Human and AI collaborate on the epic `requirements.md`.
2. Human and AI collaborate on the epic `design.md`.
3. An agent uses the epic requirements and design to create a set of stories.
4. Each story starts as a title plus optional brief description in `spec.md`.
5. No story-level implementation tasks are created during this initial story discovery phase.

After this point, the workflow can be automated with `sdlc start --epic <epic-id>`.

### Open Story Workflow

When `sdlc next --epic <epic-id>` returns an open story, the generated agent prompt should instruct the agent to:

1. Use the generated context packet for the epic requirements, epic design, story `spec.md`, and shared context files.
2. Open referenced source files only when an excerpt is truncated, ambiguous, task-critical, or needs exact surrounding context.
3. Inspect relevant code and tests before rewriting the story spec.
4. Deeply analyze the technical work needed for the story.
5. Replace or extend `spec.md` with a fully fleshed out technical specification.
6. Include specification sections for goal, scope, current system context, requirements, technical approach, risks and edge cases, and verification.
7. Make the specification implementation-ready by naming expected behavior, data or API contracts, affected files or modules, and acceptance criteria.
8. Create implementation tasks under the story.
9. Give each task a clear goal, relevant files or context, acceptance criteria, verification guidance, and `low`, `medium`, or `high` complexity.
10. Size tasks as medium-or-larger coherent implementation chunks by default, while allowing a single task when the story is small enough to implement and review as one unit.
11. Use `high` complexity only for tasks that need cross-module design, substantial uncertainty, or careful sequencing.
12. Add dependencies between the new tasks when order matters.
13. Move the story to `in-progress`.
14. Commit the story specification, task Markdown files, and `.sdlc/data.json`.

The story expansion agent should not implement the tasks it creates.

### High-Complexity Task Planning Workflow

When the next item is a high-complexity open or in-progress task without a recorded plan, the generated agent prompt should instruct the agent to:

1. Use the generated context packet for the linked epic requirements, epic design, task document, story specification, and shared context.
2. Open referenced source files only when an excerpt is truncated, ambiguous, task-critical, or needs exact surrounding context.
3. Inspect relevant implementation files and tests before writing the plan.
4. Append an implementation plan to `task.md`.
5. Include approach summary, files likely to change, step-by-step execution plan, verification plan, and risks or assumptions.
6. Do not implement code in the planning stage.
7. Leave the task `in-progress` and leave planning changes uncommitted.

After the planning agent completes, `sdlc start` records the task as planned and selects the same task for the `implement-task` action. The planning action should be separately configurable from the implementation action.

### Open Task Workflow

When the next item is an open task that does not require planning, or an in-progress high-complexity task with a recorded plan, the generated agent prompt should instruct the agent to:

1. Inspect available work:

   ```bash
   sdlc next --epic <epic-id> --json
   ```

2. Claim the task or mark it in progress:

   ```bash
   sdlc task status <task-id> in-progress
   ```

3. Use the generated context packet for the linked epic requirements, epic design, task document, story specification, and shared context. Open referenced source files only when an excerpt is truncated, ambiguous, task-critical, or needs exact surrounding context.

4. If `task.md` includes an implementation plan, use it as guidance and adapt only when the codebase requires it.

5. Implement the task.

6. Run verification commands listed in `task.md`.

7. Add a note with implementation summary and a clearly labeled `Verification Handoff`. The handoff should list exact commands or checks run, pass/fail/skip status for each, important output or failure summaries, and any unverified areas or risks. If the implementation differs materially from the plan, explain why:

   ```bash
   sdlc task note <task-id> --file /tmp/task-note.md
   ```

8. Mark the task for review:

   ```bash
   sdlc task status <task-id> to-be-reviewed
   ```

9. Leave the implementation changes uncommitted for the review agent.

The implementation agent should keep scope narrow. If it discovers related work outside the task's scope, it should create a new task instead of silently expanding the current task.

### Review Task Workflow

When the next item is a `to-be-reviewed` task, the generated agent prompt should instruct the agent to:

1. Review the uncommitted work left by the previous implementation agent.
2. Use the generated context packet for the epic requirements, epic design, task document, story specification, and shared context. Open referenced source files only when more source context is needed.
3. Check whether the implementation satisfies the task.
4. Read the implementation agent's `Verification Handoff` in `task.md` and treat recorded passing checks as already performed.
5. Do not rerun verification that the implementation agent already recorded as passing unless the handoff is missing, stale, failed, incomplete, suspicious, or the reviewer changes code.
6. Run only targeted additional verification needed for review confidence or uncovered risk.
7. Append review notes to `task.md`, including whether the verification handoff was accepted or additional checks were run.
8. If there is high-priority feedback, move the task to `change-requested` and leave the work uncommitted.
9. If there is no high-priority feedback, move the task to `done` and commit the implementation, task Markdown update, and `.sdlc/data.json`.

Review agents should focus on correctness, regressions, missing tests, and scope control. Minor suggestions that do not block acceptance can be recorded as follow-up tasks instead of blocking the task.

### Change-Requested Task Workflow

When the next item is a `change-requested` task, the generated agent prompt should instruct the agent to:

1. Use the generated context packet and review feedback appended to `task.md`.
2. Apply the feedback when it is valid and in scope.
3. Reject feedback only when it is clearly incorrect, obsolete, contradictory, or outside the task's scope.
4. When rejecting feedback, append a short rationale to `task.md`.
5. Create follow-up tasks for valid but out-of-scope work.
6. Run appropriate verification for the feedback changes.
7. Add an addressed-feedback `Verification Handoff` to `task.md` with exact checks and any remaining risk.
8. Move the task to `addressed-feedback`.
9. Leave changes uncommitted for the addressed-feedback review stage.

The change-request agent should default to applying feedback. Rejection should be explicit and justified in the task document. `address-review` should resume the original implementation session when the configured tool matches, using a compact transition prompt with the latest task notes instead of replaying the full context packet.

`review-addressed-feedback` should resume the original review session when the configured tool matches, using a compact transition prompt with the addressed-feedback notes instead of replaying the full context packet.

## Prompt Generation Requirements

`sdlc start` should generate a role-specific prompt for each returned work item.

Every generated prompt should include:

- The workspace root.
- The epic ID and title.
- The selected work item type, ID, title, status, and required action.
- Paths to relevant Markdown files.
- A bounded context packet with excerpts from relevant Markdown files and line ranges for each excerpt.
- Task complexity when the selected work item is a task.
- Current dependency and blocked-by information.
- The expected status transition.
- The expected commit behavior.
- A scope-control instruction: do not expand the task beyond its stated scope; create new tasks for newly discovered work.
- An instruction to use relevant agent skills or local project conventions when applicable.
- An instruction to treat the context packet as the starting point and avoid mechanically re-reading files unless more source context is needed.
- An instruction to use `sdlc` commands for normal SDLC state inspection and mutation instead of reading or editing `.sdlc/data.json` directly, except when diagnosing validation or corruption issues.
- A reminder that CLI entity IDs are numeric, while path segments such as `story-8` or `task-12.md` are file names.
- When active escalation is available, an instruction that a genuinely blocked planning, implementation, or change-request agent may call `sdlc escalate`.
- Embedded `sdlc --plain agent help` output so command and workflow guidance is available without an extra tool call.

Required prompt actions:

- `specify-story`: For an open story. Write the full technical specification, create implementation-ready tasks with acceptance criteria and verification guidance using `sdlc task create --story <story-id> --complexity <low|medium|high> --body-file <file> <title>`, add ordering dependencies with `sdlc task depends add` when needed, run `sdlc validate`, update story status, and commit.
- `plan-task`: For a high-complexity open or in-progress task without a recorded plan. Append a concise implementation plan to `task.md`, do not implement code, and leave changes uncommitted for the implementation stage.
- `implement-task`: For an open task that does not need planning, or an in-progress task with a recorded plan. Implement the task, append implementation notes with a `Verification Handoff`, move it to `to-be-reviewed`, and leave changes uncommitted.
- `review-task`: For a `to-be-reviewed` task. Review uncommitted work, use the implementation verification handoff instead of rerunning already documented passing checks, append review notes, then either move to `change-requested` or move to `done` and commit.
- `address-review`: For a `change-requested` task. Apply or explicitly reject feedback, append rationale and an addressed-feedback verification handoff when needed, move to `addressed-feedback`, and leave changes uncommitted.
- `review-addressed-feedback`: For an `addressed-feedback` task. Re-review the addressed concerns, use the addressed-feedback handoff when adequate, fix remaining problems directly within scope instead of opening another change-request loop, then move the task to `done` and commit.

Example prompt header:

````text
You are running inside an SDLC-managed repository.

Work item: task 7
Action: implement-task
Epic: 1 - Build task tracker CLI
Story: 3 - Persistence layer
Status: open

Context files:
- Epic requirements: .sdlc/docs/epic-1/requirements.md
- Epic design: .sdlc/docs/epic-1/design.md
- Story spec: .sdlc/docs/epic-1/stories/story-3/spec.md
- Task: .sdlc/docs/epic-1/stories/story-3/tasks/task-7.md

## Context Packet

Use this packet as starting context. Do not re-read these files mechanically; open the referenced files only when the excerpt is truncated, ambiguous, task-critical, or you need exact surrounding context.

### Task
`.sdlc/docs/epic-1/stories/story-3/tasks/task-7.md L1-40`

```markdown
# Implement persistence
...
```

## Embedded SDLC Agent Help

SDLC Agent Help

Principles:
- Use the generated context packet as your starting point; open listed Markdown files when excerpts are truncated, ambiguous, task-critical, or need exact surrounding context.

Commands:
- sdlc next --epic <id>: Select the next eligible story or task for an epic.

Keep the implementation scoped to this task. If you find additional work, create a new SDLC task instead of expanding this one.
````

## Status Derivation

Story status should reflect both planning progress and child task progress.

Suggested derivation:

- `cancelled` if the story is explicitly cancelled.
- `open` if the story has no tasks and still needs full specification.
- `done` if all non-cancelled child tasks are `done`.
- `in-progress` if the story has one or more non-cancelled child tasks and not all are done.

Epic progress should be summarized from child stories and direct child tasks. The epic may also store an explicit status for planning purposes, but list and show commands should expose derived progress.

## Git and Worktree Requirements

The automated agent loop assumes it runs inside a Git repository.

- Story expansion work should be committed by the story agent.
- Open task implementation work should be left uncommitted for the review agent.
- Review approval should commit the implementation and SDLC metadata.
- Review rejection should leave changes uncommitted and move the task to `change-requested`.
- Change-request handling should leave changes uncommitted and move the task to `addressed-feedback`.
- Addressed-feedback review should commit after approving the addressed concerns or fixing remaining in-scope issues itself.
- The loop should avoid starting unrelated open stories or tasks while the worktree has uncommitted implementation changes.
- If uncommitted changes exist and no matching `to-be-reviewed`, `change-requested`, or `addressed-feedback` task can be identified, `sdlc start` should stop and ask for human intervention.
- Commits should include both code changes and relevant `.sdlc` file updates.

## File and JSON Write Safety

- Mutating commands must write `.sdlc/data.json` atomically by writing a temporary file and renaming it.
- The CLI should format JSON consistently with two-space indentation.
- The CLI should preserve stable ordering of object keys by numeric ID when writing records.
- The CLI should update `updatedAt` whenever an entity changes.
- The CLI should create parent directories before writing Markdown templates.
- The CLI should avoid overwriting manually edited Markdown files.

## Error Handling

Common errors should have clear messages:

- Workspace not found.
- Invalid or unreadable `.sdlc/data.json`.
- Unsupported schema version.
- Entity not found.
- Invalid status value.
- Invalid status transition.
- Dependency target not found.
- Circular dependency detected.
- Referenced document missing.
- File already exists.

For `--json` commands, errors should still be machine-readable when practical:

```json
{
  "error": {
    "code": "dependency_cycle",
    "message": "Adding task:4 as a dependency would create a cycle."
  }
}
```

## Output Requirements

Human-readable output should be compact and predictable.

Machine-readable output should:

- Be valid JSON.
- Include entity IDs.
- Include resolved file paths.
- Include titles parsed from Markdown headings when useful for display.
- Include readiness or blocked reasons where relevant.
- Avoid terminal formatting or ANSI color.

Example `sdlc next --epic 1 --json` output for an implementation task:

```json
{
  "item": {
    "type": "task",
    "action": "implement-task",
    "id": 3,
    "epicId": 1,
    "storyId": 2,
    "title": "Wire CLI commands",
    "status": "open",
    "ready": true,
    "blockedBy": []
  },
  "context": {
    "files": {
      "requirements": ".sdlc/docs/epic-1/requirements.md",
      "design": ".sdlc/docs/epic-1/design.md",
      "spec": ".sdlc/docs/epic-1/stories/story-2/spec.md",
      "task": ".sdlc/docs/epic-1/stories/story-2/tasks/task-3.md"
    }
  }
}
```

For epic-level tasks, `storyId` and `files.spec` should be omitted or set to `null` in JSON output.

Example `sdlc next --epic 1 --json` output for an open story:

```json
{
  "item": {
    "type": "story",
    "action": "specify-story",
    "id": 2,
    "epicId": 1,
    "title": "Add local persistence",
    "status": "open",
    "ready": true,
    "blockedBy": []
  },
  "context": {
    "files": {
      "requirements": ".sdlc/docs/epic-1/requirements.md",
      "design": ".sdlc/docs/epic-1/design.md",
      "spec": ".sdlc/docs/epic-1/stories/story-2/spec.md"
    }
  }
}
```

## Open Design Questions

- Should `sdlc epic create` implicitly initialize the workspace, or should users be required to run `sdlc init` first?
- Should story status be explicitly stored, derived after expansion, or both?
- Should tasks support priority, labels, assignee, or estimate in the first version?
- Should Markdown documents use YAML front matter, plain headings, or both for titles and lightweight metadata?
- Should IDs be globally unique across all entity types, or unique only within each entity type?
- Should `sdlc next --claim` support locking semantics for concurrent agents?
- How should `sdlc start` identify which task owns an existing dirty worktree if the previous agent exited unexpectedly?
- Should cancelled dependencies block downstream work, or should they be treated as intentionally skipped?

## Suggested Version 1 Scope

Version 1 should include:

- `sdlc init`
- `sdlc epic create/list/show`
- `sdlc story create/list/show`
- `sdlc task create/list/show/next/status/note`
- `sdlc next --epic <epic-id>`
- `sdlc start --epic <epic-id> --once`
- Basic dependency validation.
- Markdown template generation.
- JSON output for list, show, create, and next commands.
- `sdlc validate`

Version 1 can defer:

- Labels.
- Priorities.
- Assignees.
- Estimates.
- Remote synchronization.
- External issue tracker imports.
- Web UI.
- Advanced reporting.
- Fully unattended multi-iteration `sdlc start` without human stop conditions.
