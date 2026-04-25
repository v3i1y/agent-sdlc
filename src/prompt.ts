import type { NextResult, WorkAction } from "./types.js";

export function generatePrompt(result: NextResult): string {
  const { item, context } = result;
  const lines = [
    "You are running inside an SDLC-managed repository.",
    "",
    `Work item: ${item.type} ${item.id}`,
    `Action: ${item.action}`,
    `Epic: ${item.epicId}`,
    item.type === "task" && item.storyId ? `Story: ${item.storyId}` : undefined,
    `Status: ${item.status}`,
    "",
    "Context files:",
    `- Epic requirements: ${context.files.requirements}`,
    `- Epic design: ${context.files.design}`,
    context.files.spec ? `- Story spec: ${context.files.spec}` : undefined,
    context.files.task ? `- Task: ${context.files.task}` : undefined,
    "",
    "Rules:",
    "- Keep the work scoped to this item.",
    "- If you find valid additional work, create a new SDLC task instead of expanding this one.",
    "- Use relevant Codex skills, repo conventions, and existing tests when applicable.",
    "- For SDLC command guidance, run `sdlc --plain agent help`.",
    "- Preserve unrelated user changes.",
    "",
    "Useful SDLC commands:",
    "- `sdlc next --epic <id>`: inspect the next eligible story or task.",
    "- `sdlc task status <task-id> <status>`: update task workflow state.",
    "- `sdlc task note <task-id> <text>`: append implementation or review notes to task.md.",
    "- `sdlc task create --story <story-id> <title>`: create follow-up work under a story.",
    "- `sdlc task create --epic <epic-id> <title>`: create follow-up work directly under an epic.",
    "- `sdlc validate`: verify SDLC metadata and document references.",
    "",
    actionInstructions(item.action)
  ];
  return `${lines.filter(Boolean).join("\n")}\n`;
}

function actionInstructions(action: WorkAction): string {
  switch (action) {
    case "specify-story":
      return [
        "Task:",
        "1. Read the epic requirements, epic design, and story spec.",
        "2. Deeply analyze the technical work needed for this story.",
        "3. Expand the story spec into a complete technical specification.",
        "4. Create implementation tasks under the story with focused task.md files.",
        "5. Add dependencies between new tasks when ordering matters.",
        "6. Move the story to in-progress.",
        "7. Clear activeRun in .sdlc/data.json before committing.",
        "8. Commit the story specification, task Markdown files, and .sdlc/data.json.",
        "Do not implement the tasks you create."
      ].join("\n");
    case "implement-task":
      return [
        "Task:",
        "1. Read the epic requirements, epic design, task document, and story spec when present.",
        "2. Implement only this task.",
        "3. Run relevant verification.",
        "4. Append implementation notes and verification results to task.md with sdlc task note.",
        "5. Move the task to to-be-reviewed.",
        "6. Leave implementation changes uncommitted for the review agent.",
        "7. Leave activeRun set so the review agent can recover ownership."
      ].join("\n");
    case "review-task":
      return [
        "Task:",
        "1. Review the uncommitted work for this task.",
        "2. Focus on correctness, regressions, tests, and scope control.",
        "3. Append review notes to task.md.",
        "4. If high-priority feedback exists, move the task to change-requested and leave work uncommitted.",
        "5. If no high-priority feedback exists, move the task to done.",
        "6. For approval, clear activeRun in .sdlc/data.json before committing.",
        "7. Commit the implementation, task Markdown update, and .sdlc/data.json only when approving."
      ].join("\n");
    case "address-review":
      return [
        "Task:",
        "1. Read review feedback appended to task.md.",
        "2. Apply valid in-scope feedback.",
        "3. Reject feedback only if clearly incorrect, obsolete, contradictory, or out of scope.",
        "4. Append a short rationale to task.md for any rejected feedback.",
        "5. Create follow-up tasks for valid out-of-scope work.",
        "6. Run relevant verification.",
        "7. Move the task to done.",
        "8. Clear activeRun in .sdlc/data.json before committing.",
        "9. Commit the final implementation, task Markdown update, and .sdlc/data.json."
      ].join("\n");
  }
}
