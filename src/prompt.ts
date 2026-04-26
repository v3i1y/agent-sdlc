import { promises as fs } from "node:fs";
import { agentHelpText } from "./agentHelp.js";
import type { NextResult } from "./types.js";
import { resolveWorkspacePath } from "./storage.js";

export type PromptContextEntry = {
  label: string;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  truncated: boolean;
  error?: string;
};

export type PromptOptions = {
  contextPacket?: PromptContextEntry[];
  activeEscalationAvailable?: boolean;
};

type PromptContextSpec = {
  label: string;
  path: string;
  maxLines: number;
};

export async function generatePromptWithContext(result: NextResult, root: string, options: Omit<PromptOptions, "contextPacket"> = {}): Promise<string> {
  const contextPacket = await buildPromptContextPacket(result, root);
  return generatePrompt(result, { ...options, contextPacket });
}

export async function generateActiveEscalationPrompt(result: NextResult, root: string, request: string): Promise<string> {
  const contextPacket = await buildPromptContextPacket(result, root);
  const { item, context } = result;
  return `${[
    "# SDLC Active Escalation",
    "",
    "You are the escalation agent for an active SDLC run. Another agent is blocked and asked for focused help.",
    "",
    `Work item: ${item.type} ${item.id}`,
    `Action: ${item.action}`,
    `Epic: ${item.epicId}`,
    item.type === "task" && item.storyId ? `Story: ${item.storyId}` : undefined,
    `Status: ${item.status}`,
    item.type === "task" ? `Complexity: ${item.complexity ?? "medium"}` : undefined,
    "",
    "Context files:",
    `- Epic requirements: ${context.files.requirements}`,
    `- Epic design: ${context.files.design}`,
    context.files.epicContext ? `- Epic shared context: ${context.files.epicContext}` : undefined,
    context.files.spec ? `- Story spec: ${context.files.spec}` : undefined,
    context.files.storyContext ? `- Story shared context: ${context.files.storyContext}` : undefined,
    context.files.task ? `- Task: ${context.files.task}` : undefined,
    "",
    contextPacketSection(contextPacket),
    "",
    "## Escalation Request",
    "",
    request.trim(),
    "",
    "## Instructions",
    "",
    "- Solve the specific blocker described in the escalation request.",
    "- You may inspect files, edit code/docs, and run focused verification if needed.",
    "- Stay within the active work item scope.",
    "- Do not move SDLC task/story status, clear activeRun, or commit changes; leave final workflow handoff to the calling agent.",
    "- If the request reveals unrelated work, create or recommend a follow-up SDLC task instead of expanding this one.",
    "- End with a concise summary of what you changed, what you verified, and what the calling agent should do next."
  ]
    .filter(Boolean)
    .join("\n")}\n`;
}

export async function buildPromptContextPacket(result: NextResult, root: string): Promise<PromptContextEntry[]> {
  const specs = contextSpecs(result);
  return Promise.all(specs.map((spec) => readPromptContextEntry(root, spec)));
}

export function generatePrompt(result: NextResult, options: PromptOptions = {}): string {
  const { item, context } = result;
  const lines = [
    "You are running inside an SDLC-managed repository.",
    "",
    `Work item: ${item.type} ${item.id}`,
    `Action: ${item.action}`,
    `Epic: ${item.epicId}`,
    item.type === "task" && item.storyId ? `Story: ${item.storyId}` : undefined,
    `Status: ${item.status}`,
    item.type === "task" ? `Complexity: ${item.complexity ?? "medium"}` : undefined,
    item.type === "task" && item.plannedAt ? `Planned: ${item.plannedAt}` : undefined,
    "",
    "Context files:",
    `- Epic requirements: ${context.files.requirements}`,
    `- Epic design: ${context.files.design}`,
    context.files.epicContext ? `- Epic shared context: ${context.files.epicContext}` : undefined,
    context.files.spec ? `- Story spec: ${context.files.spec}` : undefined,
    context.files.storyContext ? `- Story shared context: ${context.files.storyContext}` : undefined,
    context.files.task ? `- Task: ${context.files.task}` : undefined,
    "",
    contextPacketSection(options.contextPacket),
    options.contextPacket?.length ? "" : undefined,
    "Rules:",
    "- Keep the work scoped to this item.",
    "- If you find valid additional work, create a new SDLC task instead of expanding this one.",
    "- Prefer medium-sized tasks that deliver coherent implementation chunks; avoid splitting work into tiny mechanical steps.",
    "- Use relevant agent skills, repo conventions, and existing tests when applicable.",
    activeEscalationRule(item, options.activeEscalationAvailable),
    "- Add durable discoveries that future related tasks need with `sdlc context note`.",
    "- Use `sdlc` commands for normal SDLC state inspection and mutation. Do not read or edit `.sdlc/data.json` directly unless you are diagnosing validation/corruption problems.",
    "- Treat story/task/epic IDs as numeric in CLI commands; path segments like `story-8` or `task-12.md` are file names, not CLI IDs.",
    "- SDLC command and workflow guidance is embedded below; run `sdlc --plain agent help` only if you need to confirm CLI behavior.",
    "- Preserve unrelated user changes.",
    "",
    embeddedAgentHelpSection(),
    "",
    actionInstructions(item, Boolean(options.contextPacket?.length))
  ];
  return `${lines.filter(Boolean).join("\n")}\n`;
}

function activeEscalationRule(item: NextResult["item"], available: boolean | undefined): string | undefined {
  if (!available) return undefined;
  if (item.action !== "plan-task" && item.action !== "implement-task" && item.action !== "address-review") return undefined;
  return '- If you are genuinely blocked after focused attempts, run `sdlc escalate "<what you are trying, what failed, and what you tried>"` to ask the configured escalation agent for help.';
}

function actionInstructions(item: NextResult["item"], hasContextPacket: boolean): string {
  switch (item.action) {
    case "specify-story":
      return specifyStoryInstructions(hasContextPacket);
    case "plan-task":
      return planTaskInstructions(hasContextPacket);
    case "implement-task":
      return implementTaskInstructions(item, hasContextPacket);
    case "review-task":
      return [
        "Task:",
        contextStep(
          hasContextPacket,
          "Review the task context from the packet.",
          "Review the uncommitted work for this task and read the task context files when needed."
        ),
        "2. Read the implementation agent's Verification Handoff in task.md and treat successful recorded checks as already performed.",
        "3. Focus on code review: correctness, regressions, tests, and scope control.",
        "4. Do not rerun verification that the implementation agent already recorded as passing unless the handoff is missing, stale, failed, incomplete, suspicious, or you make reviewer-side changes.",
        "5. Run only targeted additional verification needed for review confidence or uncovered risk.",
        "6. Append review notes to task.md, including whether you accepted the implementation verification handoff or ran additional checks.",
        "7. If high-priority feedback exists, move the task to change-requested and leave work uncommitted.",
        "8. If no high-priority feedback exists, move the task to done.",
        "9. Leave changes uncommitted; sdlc will clear activeRun and commit only when approving."
      ].join("\n");
    case "address-review":
      return [
        "Task:",
        contextStep(
          hasContextPacket,
          "Review the context packet and feedback appended to task.md.",
          "Read review feedback appended to task.md."
        ),
        "2. Apply valid in-scope feedback.",
        "3. Reject feedback only if clearly incorrect, obsolete, contradictory, or out of scope.",
        "4. Append a short rationale to task.md for any rejected feedback.",
        "5. Create follow-up tasks for valid out-of-scope work.",
        "6. Run relevant verification for the feedback changes.",
        "7. Append an addressed-feedback Verification Handoff to task.md with exact commands/checks, pass/fail/skip status, and any unverified risk.",
        "8. Move the task to addressed-feedback.",
        "9. Leave changes uncommitted for the addressed-feedback review stage.",
        "10. Leave activeRun set so the reviewer can recover ownership."
      ].join("\n");
    case "review-addressed-feedback":
      return [
        "Task:",
        contextStep(
          hasContextPacket,
          "Review the context packet, prior review feedback, and addressed-feedback notes in task.md.",
          "Read the original review feedback and addressed-feedback notes appended to task.md."
        ),
        "2. Re-review only the addressed concerns and any directly affected code.",
        "3. Read the addressed-feedback Verification Handoff in task.md and avoid rerunning checks already recorded as passing unless the handoff is missing, stale, failed, incomplete, suspicious, or you make reviewer-side changes.",
        "4. If the feedback was fully addressed, append an approval note to task.md.",
        "5. If problems remain, fix them yourself within the current task scope instead of moving the task back to change-requested.",
        "6. Create follow-up tasks for valid out-of-scope work.",
        "7. Run relevant verification after any reviewer fixes or when the handoff is insufficient.",
        "8. Append reviewer notes and verification results to task.md.",
        "9. Move the task to done.",
        "10. Leave changes uncommitted; sdlc will clear activeRun and commit after validating the result."
      ].join("\n");
  }
}

function planTaskInstructions(hasContextPacket: boolean): string {
  const firstStep = contextStep(
    hasContextPacket,
    "Use the context packet as your starting point for the epic requirements, epic design, task document, story spec, and shared context.",
    "Read the epic requirements, epic design, task document, story spec, and shared context files when present."
  );
  return [
    "Task:",
    firstStep,
    "2. Inspect relevant implementation files and tests before writing the plan.",
    "3. Append an implementation plan to task.md with `sdlc task note <task-id> --file <plan-file>`.",
    "4. The plan should include: approach summary, files likely to change, step-by-step execution plan, verification plan, and risks or assumptions.",
    "5. Keep the plan concise but detailed enough that another implementation agent could execute it.",
    "6. Do not implement code in this planning stage.",
    "7. Leave the task in-progress.",
    "8. Leave planning changes uncommitted; sdlc will mark the task as planned and run the implementation stage next."
  ].join("\n");
}

function specifyStoryInstructions(hasContextPacket: boolean): string {
  const firstStep = contextStep(
    hasContextPacket,
    "Use the context packet as your starting point for the epic requirements, epic design, story spec, and shared context.",
    "Read the epic requirements, epic design, story spec, and shared context files when present."
  );
  return [
    "Task:",
    firstStep,
    "2. Use numeric IDs with the CLI, for example `sdlc story show <story-id>`; do not inspect `.sdlc/data.json` for routine story/task state.",
    "3. If you need current child task state, run `sdlc story show <story-id>` or `sdlc task list --story <story-id>`.",
    "4. Inspect relevant code and tests before rewriting the story spec.",
    "5. Expand the story spec into a complete technical specification with these sections: Goal, Scope, Current System Context, Requirements, Technical Approach, Risks and Edge Cases, and Verification.",
    "6. Make the specification implementation-ready: name expected behavior, data or API contracts, affected files or modules, and acceptance criteria.",
    "7. Create implementation tasks under the story with focused task.md files.",
    "8. For each task, write the body to a temporary Markdown file and run `sdlc task create --story <story-id> --complexity <low|medium|high> --body-file <file> <title>`.",
    "9. Each task body should include a clear goal, relevant files or context, acceptance criteria, and verification guidance.",
    "10. Size tasks as medium-or-larger coherent chunks of implementation work; do not create tiny tasks for obvious substeps.",
    "11. It is fine to create only one task when the story is small enough to implement and review as one unit.",
    "12. Use high complexity only for tasks that need cross-module design, substantial uncertainty, or careful sequencing.",
    "13. Capture returned task IDs from CLI output and add dependencies with `sdlc task depends add <task-id> task:<dependency-task-id>` when ordering matters.",
    "14. Run `sdlc validate` after creating tasks and dependencies.",
    "15. Move the story to in-progress with `sdlc story edit <story-id> --status in-progress`.",
    "16. Leave changes uncommitted; sdlc will clear activeRun and commit after validating the result.",
    "Do not implement the tasks you create."
  ].join("\n");
}

function implementTaskInstructions(item: NextResult["item"], hasContextPacket: boolean): string {
  if (item.type !== "task") {
    throw new Error("implement-task action requires a task item");
  }

  const firstStep = contextStep(
    hasContextPacket,
    "Use the context packet as your starting point for the epic requirements, epic design, task document, story spec, and shared context.",
    "Read the epic requirements, epic design, task document, story spec, and shared context files when present."
  );
  const steps = [
    firstStep,
    "2. If task.md includes an implementation plan, use it as guidance and adapt only when the codebase requires it.",
    "3. Implement only this task.",
    "4. Run relevant verification.",
    "5. Append implementation notes to task.md with `sdlc task note`.",
    "6. Include a clearly labeled `Verification Handoff` with exact commands/checks run, pass/fail/skip status for each, important output or failure summaries, and any unverified areas or risks.",
    "7. If the implementation differs materially from an existing plan, explain why in the implementation notes.",
    "8. Move the task to to-be-reviewed.",
    "9. Leave implementation changes uncommitted for the review agent.",
    "10. Leave activeRun set so the review agent can recover ownership."
  ];

  return ["Task:", ...steps].join("\n");
}

function contextStep(hasContextPacket: boolean, packetInstruction: string, fallbackInstruction: string): string {
  if (!hasContextPacket) {
    return `1. ${fallbackInstruction}`;
  }
  return `1. ${packetInstruction} Open referenced source files only when an excerpt is truncated, ambiguous, task-critical, or you need exact surrounding context.`;
}

function contextPacketSection(entries: PromptContextEntry[] | undefined): string | undefined {
  if (!entries?.length) return undefined;
  const rendered = entries.flatMap((entry) => renderContextEntry(entry));
  return [
    "## Context Packet",
    "",
    "Use this packet as starting context. Do not re-read these files mechanically; open the referenced files only when the excerpt is truncated, ambiguous, task-critical, or you need exact surrounding context.",
    "",
    ...rendered
  ].join("\n");
}

function embeddedAgentHelpSection(): string {
  return ["## Embedded SDLC Agent Help", "", agentHelpText().trimEnd()].join("\n");
}

function renderContextEntry(entry: PromptContextEntry): string[] {
  const location = entry.error
    ? entry.path
    : entry.totalLines === 0
      ? `${entry.path} empty file`
      : `${entry.path} L${entry.startLine}-${entry.endLine}`;
  const header = [`### ${entry.label}`, `\`${location}\``, ""];
  if (entry.error) {
    return [...header, `Unable to read this file: ${entry.error}`, ""];
  }
  const fence = codeFenceFor(entry.content);
  return [
    ...header,
    `${fence}markdown`,
    entry.content,
    fence,
    ...(entry.truncated ? [`Excerpt truncated after line ${entry.endLine} of ${entry.totalLines}. Open the file if omitted content could affect the work.`] : []),
    ""
  ];
}

function contextSpecs(result: NextResult): PromptContextSpec[] {
  const files = result.context.files;
  return [
    { label: "Epic Requirements", path: files.requirements, maxLines: 200 },
    { label: "Epic Design", path: files.design, maxLines: 200 },
    files.epicContext ? { label: "Epic Shared Context", path: files.epicContext, maxLines: 120 } : undefined,
    files.spec ? { label: "Story Spec", path: files.spec, maxLines: 220 } : undefined,
    files.storyContext ? { label: "Story Shared Context", path: files.storyContext, maxLines: 120 } : undefined,
    files.task ? { label: "Task", path: files.task, maxLines: 260 } : undefined
  ].filter((spec): spec is PromptContextSpec => Boolean(spec));
}

async function readPromptContextEntry(root: string, spec: PromptContextSpec): Promise<PromptContextEntry> {
  try {
    const raw = await fs.readFile(resolveWorkspacePath(root, spec.path), "utf8");
    const lines = splitLines(raw);
    const excerpt = lines.slice(0, spec.maxLines);
    return {
      label: spec.label,
      path: spec.path,
      startLine: lines.length > 0 ? 1 : 0,
      endLine: excerpt.length,
      totalLines: lines.length,
      content: excerpt.join("\n"),
      truncated: lines.length > excerpt.length
    };
  } catch (error) {
    return {
      label: spec.label,
      path: spec.path,
      startLine: 0,
      endLine: 0,
      totalLines: 0,
      content: "",
      truncated: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function splitLines(value: string): string[] {
  const withoutFinalNewline = value.endsWith("\n") ? value.slice(0, -1) : value;
  if (!withoutFinalNewline) return [];
  return withoutFinalNewline.split(/\r?\n/);
}

function codeFenceFor(value: string): string {
  const runs = value.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}
