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
      "Use the generated context packet as your starting point; open listed Markdown files when excerpts are truncated, ambiguous, task-critical, or need exact surrounding context.",
      "Keep work scoped to the selected story or task.",
      "Create a new task for newly discovered work instead of expanding the current task.",
      "When planning a story, create medium-sized implementation tasks and avoid tiny mechanical task splits.",
      "For high-complexity tasks, append a concise implementation plan to task.md before editing code.",
      "Append implementation notes, review feedback, and rejected-feedback rationale to task.md.",
      "Record cross-task discoveries in epic or story context so future agents do not rediscover them.",
      "Leave commit-required workflow changes uncommitted; `sdlc start` validates and commits approved work.",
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
        purpose: "Move a task through open, in-progress, to-be-reviewed, change-requested, addressed-feedback, done, or cancelled."
      },
      {
        command: "sdlc task note <task-id> <text>",
        purpose: "Append a timestamped note to task.md."
      },
      {
        command: "sdlc context note --epic <epic-id> <text>",
        purpose: "Append durable context that applies across an epic."
      },
      {
        command: "sdlc context note --story <story-id> <text>",
        purpose: "Append durable context that applies across tasks in one story."
      },
      {
        command: "sdlc task create --story <story-id> <title>",
        purpose: "Create a medium-sized focused implementation task under a story; include --complexity low|medium|high."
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
          "Use the generated context packet for epic requirements, epic design, story spec, and shared context.",
          "Inspect relevant code and tests before rewriting spec.md.",
          "Expand spec.md into a full technical specification with Goal, Scope, Current System Context, Requirements, Technical Approach, Risks and Edge Cases, and Verification sections.",
          "Create implementation tasks with `sdlc task create --story <story-id> ...`.",
          "Give each task a clear goal, relevant context, acceptance criteria, verification guidance, and complexity rating.",
          "Prefer one medium-or-larger coherent implementation task over several tiny mechanical tasks.",
          "Create only one task if the story is small enough to implement and review as one unit.",
          "Use `--complexity high` only for tasks with cross-module design, substantial uncertainty, or careful sequencing.",
          "Add dependencies when needed.",
          "Mark the story in-progress and leave changes uncommitted for `sdlc start` to commit."
        ]
      },
      {
        action: "implement-task",
        steps: [
          "Use the generated context packet before deciding whether to open more SDLC files.",
          "For high-complexity tasks, inspect relevant files and tests, then append an implementation plan with `sdlc task note <task-id> --file <plan-file>` before editing code.",
          "Implement only the task scope.",
          "Run verification.",
          "Append notes with `sdlc task note`.",
          "Append reusable findings with `sdlc context note --story <story-id> ...` or `sdlc context note --epic <epic-id> ...`.",
          "Move the task to to-be-reviewed and leave changes uncommitted."
        ]
      },
      {
        action: "review-task",
        steps: [
          "Review uncommitted work for correctness, tests, regressions, and scope.",
          "Append review feedback to task.md.",
          "Move to change-requested for blocking feedback.",
          "Move to done when approving and leave changes uncommitted for `sdlc start` to commit."
        ]
      },
      {
        action: "address-review",
        steps: [
          "Read feedback in task.md.",
          "Apply valid in-scope feedback.",
          "Reject only clearly invalid or out-of-scope feedback and append rationale.",
          "Create follow-up tasks for valid out-of-scope work.",
          "Move to addressed-feedback and leave changes uncommitted for reviewer re-review."
        ]
      },
      {
        action: "review-addressed-feedback",
        steps: [
          "Re-review the addressed concerns and directly affected code.",
          "Append review notes to task.md.",
          "If problems remain, fix them yourself within the current task scope instead of starting another change-request loop.",
          "Create follow-up tasks for valid out-of-scope work.",
          "Run verification after any reviewer fixes.",
          "Move to done and leave changes uncommitted for `sdlc start` to commit."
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
