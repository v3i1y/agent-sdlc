export type AgentHelp = {
  kind: "agent-help";
  summary: string;
  principles: string[];
  commands: Array<{
    command: string;
    purpose: string;
  }>;
  workflows: Array<{
    action: string;
    steps: string[];
  }>;
};

export function agentHelp(): AgentHelp {
  return {
    kind: "agent-help",
    summary: "Use SDLC as the source of truth for work selection, status updates, task notes, and follow-up task creation.",
    principles: [
      "Read the Markdown files listed by `sdlc next --epic <id>` before changing code.",
      "Keep work scoped to the selected story or task.",
      "Create a new task for newly discovered work instead of expanding the current task.",
      "Append implementation notes, review feedback, and rejected-feedback rationale to task.md.",
      "Leave unrelated user changes untouched."
    ],
    commands: [
      {
        command: "sdlc next --epic <id>",
        purpose: "Select the next eligible story or task for an epic."
      },
      {
        command: "sdlc next --epic <id> --claim",
        purpose: "Claim the selected item and persist activeRun ownership."
      },
      {
        command: "sdlc task status <task-id> <status>",
        purpose: "Move a task through open, in-progress, to-be-reviewed, change-requested, done, or cancelled."
      },
      {
        command: "sdlc task note <task-id> <text>",
        purpose: "Append a timestamped note to task.md."
      },
      {
        command: "sdlc task create --story <story-id> <title>",
        purpose: "Create a focused implementation task under a story."
      },
      {
        command: "sdlc task create --epic <epic-id> <title>",
        purpose: "Create a focused task directly under an epic."
      },
      {
        command: "sdlc story edit <story-id> --status in-progress",
        purpose: "Mark a specified story as expanded and ready for task execution."
      },
      {
        command: "sdlc validate",
        purpose: "Check data.json, file references, parent links, statuses, and dependency graph health."
      },
      {
        command: "sdlc --plain agent help",
        purpose: "Show this agent-oriented command guide as plain text."
      }
    ],
    workflows: [
      {
        action: "specify-story",
        steps: [
          "Read epic requirements, epic design, and story spec.",
          "Expand spec.md into a full technical specification.",
          "Create implementation tasks with `sdlc task create --story <story-id> ...`.",
          "Add dependencies when needed.",
          "Mark the story in-progress and clear activeRun before committing."
        ]
      },
      {
        action: "implement-task",
        steps: [
          "Read all context files from `sdlc next`.",
          "Implement only the task scope.",
          "Run verification.",
          "Append notes with `sdlc task note`.",
          "Move the task to to-be-reviewed and leave changes uncommitted."
        ]
      },
      {
        action: "review-task",
        steps: [
          "Review uncommitted work for correctness, tests, regressions, and scope.",
          "Append review feedback to task.md.",
          "Move to change-requested for blocking feedback.",
          "Move to done, clear activeRun, and commit when approving."
        ]
      },
      {
        action: "address-review",
        steps: [
          "Read feedback in task.md.",
          "Apply valid in-scope feedback.",
          "Reject only clearly invalid or out-of-scope feedback and append rationale.",
          "Create follow-up tasks for valid out-of-scope work.",
          "Move to done, clear activeRun, and commit."
        ]
      }
    ]
  };
}

export function agentHelpText(help: AgentHelp = agentHelp()): string {
  const commandLines = help.commands.map((entry) => `- ${entry.command}: ${entry.purpose}`);
  const workflowLines = help.workflows.flatMap((workflow) => [
    "",
    `${workflow.action}:`,
    ...workflow.steps.map((step) => `- ${step}`)
  ]);
  return [
    "SDLC Agent Help",
    "",
    help.summary,
    "",
    "Principles:",
    ...help.principles.map((principle) => `- ${principle}`),
    "",
    "Commands:",
    ...commandLines,
    "",
    "Workflows:",
    ...workflowLines
  ].join("\n") + "\n";
}
