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
};

type PromptContextSpec = {
  label: string;
  path: string;
  maxLines: number;
};

export async function generatePromptWithContext(result: NextResult, root: string): Promise<string> {
  const contextPacket = await buildPromptContextPacket(result, root);
  return generatePrompt(result, { contextPacket });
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
    "- Add durable discoveries that future related tasks need with `sdlc context note`.",
    "- SDLC command and workflow guidance is embedded below; run `sdlc --plain agent help` only if you need to confirm CLI behavior.",
    "- Preserve unrelated user changes.",
    "",
    embeddedAgentHelpSection(),
    "",
    actionInstructions(item, Boolean(options.contextPacket?.length))
  ];
  return `${lines.filter(Boolean).join("\n")}\n`;
}

function actionInstructions(item: NextResult["item"], hasContextPacket: boolean): string {
  switch (item.action) {
    case "specify-story":
      return specifyStoryInstructions(hasContextPacket);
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
        "2. Focus on correctness, regressions, tests, and scope control.",
        "3. Append review notes to task.md.",
        "4. If high-priority feedback exists, move the task to change-requested and leave work uncommitted.",
        "5. If no high-priority feedback exists, move the task to done.",
        "6. Leave changes uncommitted; sdlc will clear activeRun and commit only when approving."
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
        "6. Run relevant verification.",
        "7. Move the task to addressed-feedback.",
        "8. Leave changes uncommitted for the addressed-feedback review stage.",
        "9. Leave activeRun set so the reviewer can recover ownership."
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
        "3. If the feedback was fully addressed, append an approval note to task.md.",
        "4. If problems remain, fix them yourself within the current task scope instead of moving the task back to change-requested.",
        "5. Create follow-up tasks for valid out-of-scope work.",
        "6. Run relevant verification after any reviewer fixes.",
        "7. Append reviewer notes and verification results to task.md.",
        "8. Move the task to done.",
        "9. Leave changes uncommitted; sdlc will clear activeRun and commit after validating the result."
      ].join("\n");
  }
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
    "2. Inspect relevant code and tests before rewriting the story spec.",
    "3. Expand the story spec into a complete technical specification with these sections: Goal, Scope, Current System Context, Requirements, Technical Approach, Risks and Edge Cases, and Verification.",
    "4. Make the specification implementation-ready: name expected behavior, data or API contracts, affected files or modules, and acceptance criteria.",
    "5. Create implementation tasks under the story with focused task.md files.",
    "6. Each task should include a clear goal, relevant files or context, acceptance criteria, and verification guidance.",
    "7. Size tasks as medium-or-larger coherent chunks of implementation work; do not create tiny tasks for obvious substeps.",
    "8. It is fine to create only one task when the story is small enough to implement and review as one unit.",
    "9. Assign each task a complexity rating with `--complexity low|medium|high`; use high only for tasks that need cross-module design, substantial uncertainty, or careful sequencing.",
    "10. Add dependencies between new tasks when ordering matters.",
    "11. Move the story to in-progress.",
    "12. Leave changes uncommitted; sdlc will clear activeRun and commit after validating the result.",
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
  const isHighComplexity = item.complexity === "high";
  const steps = isHighComplexity
    ? [
        firstStep,
        "2. Before editing code, inspect relevant files and tests.",
        "3. Append an implementation plan to task.md with `sdlc task note <task-id> --file <plan-file>`.",
        "4. The plan should include: approach summary, files likely to change, step-by-step execution plan, verification plan, and risks or assumptions.",
        "5. Keep the plan concise but detailed enough that another agent could execute it.",
        "6. Implement only this task.",
        "7. Run relevant verification.",
        "8. Append implementation notes and verification results to task.md with sdlc task note.",
        "9. If the implementation differs materially from the plan, explain why in the implementation notes.",
        "10. Move the task to to-be-reviewed.",
        "11. Leave implementation changes uncommitted for the review agent.",
        "12. Leave activeRun set so the review agent can recover ownership."
      ]
    : [
        firstStep,
        "2. Implement only this task.",
        "3. Run relevant verification.",
        "4. Append implementation notes and verification results to task.md with sdlc task note.",
        "5. Move the task to to-be-reviewed.",
        "6. Leave implementation changes uncommitted for the review agent.",
        "7. Leave activeRun set so the review agent can recover ownership."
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
