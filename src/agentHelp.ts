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
      "Use `sdlc` commands as the workflow API for normal state inspection and mutation; do not read or edit `.sdlc/data.json` directly unless you are debugging a validation or corruption issue.",
      "Entity IDs in commands are numeric, for example story `8` and task `12`; path names like `story-8` and `task-12.md` are file names, not CLI IDs.",
      "Keep work scoped to the selected story or task.",
      "Create a new task for newly discovered work instead of expanding the current task.",
      "When planning a story, create medium-sized implementation tasks and avoid tiny mechanical task splits.",
      "For high-complexity tasks, append a concise implementation plan to task.md before editing code.",
      "Append implementation notes, review feedback, and rejected-feedback rationale to task.md.",
      "Record cross-task discoveries in epic or story context so future agents do not rediscover them.",
      "Use `sdlc escalate` only when you are genuinely blocked after focused attempts and the generated prompt says active escalation is available.",
      "Leave commit-required workflow changes uncommitted; `sdlc start` validates and commits approved work.",
      "Leave unrelated user changes untouched."
    ],
    commands: [
      {
        command: "sdlc next --epic <id>",
        purpose: "Select the next eligible story or task for an epic."
      },
      {
        command: "sdlc story show <story-id>",
        purpose: "Show one story, its status, files, dependencies, readiness, and child tasks."
      },
      {
        command: "sdlc task list --story <story-id>",
        purpose: "List tasks under a story when you need to avoid duplicate task creation."
      },
      {
        command: "sdlc task show <task-id>",
        purpose: "Show one task, including status, dependencies, files, complexity, and readiness."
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
        command: "sdlc escalate <message>",
        purpose: "Ask the configured escalation agent for focused help with the active run; include what failed and what you already tried."
      },
      {
        command: "sdlc task create --story <story-id> --complexity <low|medium|high> --body-file <file> <title>",
        purpose: "Create a medium-sized focused implementation task under a story; capture the returned numeric id from JSON output."
      },
      {
        command: "sdlc task create --epic <epic-id> --complexity <low|medium|high> --body-file <file> <title>",
        purpose: "Create a focused task directly under an epic; capture the returned numeric id from JSON output."
      },
      {
        command: "sdlc task depends add <task-id> task:<dependency-task-id>",
        purpose: "Add an ordering dependency between tasks when one task must finish before another starts."
      },
      {
        command: "sdlc task depends add <task-id> story:<dependency-story-id>",
        purpose: "Block a task on a story dependency when needed."
      },
      {
        command: "sdlc story depends add <story-id> story:<dependency-story-id>",
        purpose: "Add an ordering dependency between stories."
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
          "Use numeric IDs in commands, for example `sdlc story show 8`; do not query `.sdlc/data.json` for routine story or task state.",
          "Use `sdlc story show <story-id>` and `sdlc task list --story <story-id>` if you need to check existing child tasks.",
          "Inspect relevant code and tests before rewriting spec.md.",
          "Expand spec.md into a full technical specification with Goal, Scope, Current System Context, Requirements, Technical Approach, Risks and Edge Cases, and Verification sections.",
          "Write each task body to a temporary Markdown file, then create it with `sdlc task create --story <story-id> --complexity <low|medium|high> --body-file <file> <title>`.",
          "Give each task a clear goal, relevant context, acceptance criteria, verification guidance, and complexity rating.",
          "Prefer one medium-or-larger coherent implementation task over several tiny mechanical tasks.",
          "Create only one task if the story is small enough to implement and review as one unit.",
          "Use `--complexity high` only for tasks with cross-module design, substantial uncertainty, or careful sequencing.",
          "Capture the returned task IDs and add dependencies with `sdlc task depends add <task-id> task:<dependency-task-id>` when ordering matters.",
          "Run `sdlc validate` after task creation and dependency updates.",
          "Mark the story in-progress and leave changes uncommitted for `sdlc start` to commit."
        ]
      },
      {
        action: "plan-task",
        steps: [
          "Runs before implementation for high-complexity tasks that do not have a recorded plan yet.",
          "Use the generated context packet, then inspect relevant files and tests.",
          "Append an implementation plan with `sdlc task note <task-id> --file <plan-file>`.",
          "Include approach summary, files likely to change, execution steps, verification plan, and risks or assumptions.",
          "Do not implement code during this stage.",
          "Leave planning changes uncommitted; `sdlc start` marks the task planned and runs implement-task next."
        ]
      },
      {
        action: "implement-task",
        steps: [
          "Use the generated context packet before deciding whether to open more SDLC files.",
          "Use any implementation plan in task.md as guidance and adapt only when the codebase requires it.",
          "Implement only the task scope.",
          "Run verification.",
          "Append notes with `sdlc task note`.",
          "Include a clearly labeled Verification Handoff with exact commands/checks run, pass/fail/skip status, output or failure summaries, and unverified risks.",
          "Append reusable findings with `sdlc context note --story <story-id> ...` or `sdlc context note --epic <epic-id> ...`.",
          "If active escalation is available and you are stuck, run `sdlc escalate \"<what failed and what you tried>\"` and then continue from the escalation result.",
          "Move the task to to-be-reviewed and leave changes uncommitted."
        ]
      },
      {
        action: "review-task",
        steps: [
          "Review uncommitted work for correctness, tests, regressions, and scope.",
          "Read the implementation Verification Handoff in task.md and avoid rerunning checks already recorded as passing unless the handoff is missing, stale, failed, incomplete, suspicious, or you make reviewer-side changes.",
          "Run only targeted additional verification needed for review confidence.",
          "Append review feedback to task.md.",
          "Move to change-requested for blocking feedback.",
          "Move to done when approving and leave changes uncommitted for `sdlc start` to commit."
        ]
      },
      {
        action: "address-review",
        steps: [
          "Read feedback in task.md.",
          "Use the same configured agent stage and saved session as implement-task when available.",
          "Apply valid in-scope feedback.",
          "Reject only clearly invalid or out-of-scope feedback and append rationale.",
          "Create follow-up tasks for valid out-of-scope work.",
          "If active escalation is available and a feedback fix is stuck, run `sdlc escalate \"<what failed and what you tried>\"` and then continue from the escalation result.",
          "Append an addressed-feedback Verification Handoff with exact checks and any remaining risk.",
          "Move to addressed-feedback and leave changes uncommitted for reviewer re-review."
        ]
      },
      {
        action: "review-addressed-feedback",
        steps: [
          "Re-review the addressed concerns and directly affected code.",
          "Use the same configured agent stage and saved session as review-task when available.",
          "Use the addressed-feedback Verification Handoff instead of rerunning already documented passing checks unless more confidence is needed.",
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
