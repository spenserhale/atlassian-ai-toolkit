import { buildCommand, buildRouteMap } from "@stricli/core";
import {
  AtlassianAuthError,
  AtlassianClient,
  AtlassianConfigError,
  AtlassianError,
  AtlassianNotFoundError,
  AtlassianRateLimitError,
  JIRA_SPRINT_ISSUE_MOVE_LIMIT,
  loadConfig,
} from "@atlassian-ai-toolkit/sdk";
import { errorPayload, exitCodeFor } from "../errors.js";
import type {
  JiraCurrentSprint,
  JiraIssue,
  JiraSprint,
  JiraSprintIssueMoveResult,
  JiraSprintPoints,
  JiraSprintState,
  MoveJiraSprintIssuesInput,
  UpdateJiraSprintInput,
} from "@atlassian-ai-toolkit/sdk";

const sprintStates = ["future", "active", "closed"] as const;

interface JsonFlag {
  readonly json: boolean;
}

interface PointsFlags extends JsonFlag {
  readonly points: boolean;
  readonly "points-field"?: string;
}

interface IssuesFlags extends JsonFlag {
  readonly fields?: string;
}

interface ListFlags extends JsonFlag {
  readonly board?: string;
  readonly state?: string;
}

interface CreateFlags extends JsonFlag {
  readonly board?: string;
  readonly name: string;
  readonly goal?: string;
  readonly "start-date"?: string;
  readonly "end-date"?: string;
}

interface EditFlags extends JsonFlag {
  readonly name?: string;
  readonly goal?: string;
  readonly "start-date"?: string;
  readonly "end-date"?: string;
  readonly state?: string;
}

interface CloseFlags extends PointsFlags {
  readonly confirm?: string;
  readonly "dry-run": boolean;
  readonly force: boolean;
  readonly issues?: string;
  readonly "move-to-backlog": boolean;
  readonly "move-to-sprint"?: string;
}

interface DeleteFlags extends JsonFlag {
  readonly confirm?: string;
  readonly force: boolean;
}

interface RolloverFlags extends JsonFlag {
  readonly confirm?: string;
  readonly "dry-run": boolean;
  readonly force: boolean;
  readonly issues: string;
  readonly "move-to-backlog": boolean;
  readonly "move-to-sprint"?: string;
}

async function getClient(): Promise<AtlassianClient> {
  return new AtlassianClient(await loadConfig());
}

function parseNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer (got: "${value}")`);
  return parsed;
}

function parseState(value: string | undefined): JiraSprintState | undefined {
  if (value === undefined) return undefined;
  if (sprintStates.includes(value as JiraSprintState)) return value as JiraSprintState;
  throw new Error(`--state must be one of: ${sprintStates.join(", ")} (got: "${value}")`);
}

/** Takes one state or a comma-separated list, such as `active,future`. */
function parseStates(value: string | undefined): JiraSprintState[] | undefined {
  if (value === undefined) return undefined;
  const states = value.split(",").map((state) => state.trim()).filter(Boolean);
  if (states.length === 0) throw new Error(`--state must list at least one of: ${sprintStates.join(", ")}`);
  for (const state of states) {
    if (!sprintStates.includes(state as JiraSprintState)) {
      throw new Error(`--state must be one or more of: ${sprintStates.join(", ")}, comma-separated (got: "${state}")`);
    }
  }
  return [...new Set(states as JiraSprintState[])];
}

function parseEditableState(value: string | undefined): JiraSprintState | undefined {
  const state = parseState(value);
  if (state === "closed") throw new Error('Use "jira sprint close" to close a sprint so confirmation safeguards are applied');
  return state;
}

function parseFields(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const fields = value.split(",").map((field) => field.trim()).filter(Boolean);
  if (fields.length === 0) throw new Error("--fields must list at least one field, for example: --fields key,summary,status");
  return fields;
}

/** The rollup costs a full pass over the sprint, so it only runs when --points asks for it. */
async function rollupPoints(client: AtlassianClient, sprintId: string | number, flags: PointsFlags): Promise<JiraSprintPoints | undefined> {
  if (!flags.points) return undefined;
  return client.getJiraSprintPoints(sprintId, { pointsField: flags["points-field"] });
}

function formatPoints(points: JiraSprintPoints | undefined): string[] {
  if (points === undefined) return [];
  return [
    `points_committed: ${points.committed}`,
    `points_completed: ${points.completed}`,
    `points_field: ${points.field}`,
    `unestimated_issues: ${points.unestimated}`,
  ];
}

function parseIssues(value: string | undefined): string[] {
  const issues = value?.split(",").map((issue) => issue.trim()).filter(Boolean) ?? [];
  if (issues.length === 0) throw new Error("--issues must include at least one issue key, for example: --issues PROJ-1,PROJ-2");
  return issues;
}

function buildMoveInput(flags: Pick<CloseFlags, "issues" | "move-to-backlog" | "move-to-sprint">): MoveJiraSprintIssuesInput | undefined {
  const hasSprintTarget = flags["move-to-sprint"] !== undefined;
  if (hasSprintTarget && flags["move-to-backlog"]) throw new Error("Use only one rollover target: --move-to-sprint or --move-to-backlog");
  if (flags.issues !== undefined && !hasSprintTarget && !flags["move-to-backlog"]) throw new Error("--issues requires a rollover target: --move-to-sprint or --move-to-backlog");
  if (!hasSprintTarget && !flags["move-to-backlog"]) return undefined;

  const issueKeys = parseIssues(flags.issues);
  if (flags["move-to-backlog"]) return { issueKeys, target: "backlog" };
  return { issueKeys, targetSprintId: parseNumber(flags["move-to-sprint"] ?? "", "--move-to-sprint") };
}

/** Confirms a --move-to-sprint target exists so dry-run previews don't echo back an invalid sprint id. */
async function validateRolloverTarget(client: AtlassianClient, moveInput: MoveJiraSprintIssuesInput | undefined): Promise<void> {
  if (!moveInput || !("targetSprintId" in moveInput)) return;
  try {
    await client.getJiraSprint(moveInput.targetSprintId);
  } catch (err) {
    if (err instanceof AtlassianNotFoundError) throw new Error(`--move-to-sprint target ${moveInput.targetSprintId} does not exist`);
    throw err;
  }
}

function formatSprint(sprint: Pick<JiraSprint, "id" | "name" | "state" | "goal" | "startDate" | "endDate">): string {
  const lines = [`id: ${sprint.id}`, `name: ${sprint.name}`, `state: ${sprint.state}`];
  if (sprint.startDate) lines.push(`start: ${sprint.startDate}`);
  if (sprint.endDate) lines.push(`end: ${sprint.endDate}`);
  if (sprint.goal) lines.push(`goal: ${sprint.goal}`);
  return lines.join("\n");
}

function formatCurrent(sprint: JiraCurrentSprint): string[] {
  return [formatSprint(sprint), `expired: ${sprint.expired}`, ...(sprint.warnings ?? []).map((warning) => `warning: ${warning}`)];
}

/** Dates are trimmed to the day for a one-line listing. */
function formatListedSprint(sprint: JiraSprint): string {
  const dates = sprint.startDate || sprint.endDate ? `, ${sprint.startDate?.slice(0, 10) ?? "?"} to ${sprint.endDate?.slice(0, 10) ?? "?"}` : "";
  return `- ${sprint.id}: ${sprint.name} (${sprint.state}${dates})`;
}

function formatIssue(issue: JiraIssue): string {
  const summary = typeof issue.fields?.summary === "string" ? issue.fields.summary : "";
  const status = issue.fields?.status;
  const statusName = typeof status === "object" && status !== null && typeof (status as { name?: unknown }).name === "string"
    ? ` (${(status as { name: string }).name})`
    : "";
  return `- ${issue.key}: ${summary}${statusName}`;
}

function printResult(value: unknown, json: boolean, text: string): void {
  console.log(json ? JSON.stringify(value, null, 2) : text);
}

function planBatches(issueKeys: readonly string[]): number {
  return Math.ceil(issueKeys.length / JIRA_SPRINT_ISSUE_MOVE_LIMIT);
}

function errorCode(err: unknown): string {
  if (err instanceof AtlassianConfigError) return "config_error";
  if (err instanceof AtlassianAuthError) return "auth_error";
  if (err instanceof AtlassianNotFoundError) return "not_found";
  if (err instanceof AtlassianRateLimitError) return "rate_limited";
  if (err instanceof AtlassianError) return "upstream_error";
  return "usage_error";
}

function handleError(err: unknown, json: boolean): never {
  const message = err instanceof Error ? err.message : String(err);
  const hint = errorPayload(err).hint as string | undefined;
  if (json) {
    console.log(JSON.stringify({ status: "error", code: errorCode(err), message, ...(hint ? { hint } : {}) }, null, 2));
  } else {
    console.error(`error: ${message}`);
    if (hint) console.error(`hint: ${hint}`);
  }
  process.exit(exitCodeFor(err));
}

/** Fails the process reporting how much of a rollover landed, without closing the sprint. */
function reportMoveFailure(json: boolean, sprintLabel: Record<string, unknown>, moveResult: JiraSprintIssueMoveResult, totalRequested: number): never {
  const message = `Rollover failed after moving ${moveResult.moved} of ${totalRequested} issues.`;
  const hint = "Re-run the same command — issue moves are idempotent, so already-moved issues are unaffected.";
  const result = {
    status: "error",
    code: "sprint_move_failed",
    ...sprintLabel,
    batches: moveResult.batches,
    moved: moveResult.moved,
    failed: moveResult.failed,
    message,
    hint,
  };
  printResult(result, json, `status: error\ncode: sprint_move_failed\n${message}\n${hint}`);
  process.exit(1);
}

const getCommand = buildCommand({
  docs: { brief: "Get a Jira sprint by ID" },
  parameters: {
    flags: {
      points: { kind: "boolean", brief: "Include a committed/completed story point rollup", default: false },
      "points-field": { kind: "parsed", parse: String, brief: "Story point field id; defaults to ATLASSIAN_STORY_POINTS_FIELD or customfield_10105", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: PointsFlags, sprintId: string) {
    try {
      const client = await getClient();
      const sprint = await client.getJiraSprint(sprintId);
      const points = await rollupPoints(client, sprint.id, flags);
      printResult(
        points === undefined ? sprint : { ...sprint, points },
        flags.json,
        [formatSprint(sprint), ...formatPoints(points)].join("\n")
      );
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const currentCommand = buildCommand({
  docs: {
    brief: "Get the sprint a board is working in today, judged by its dates",
    fullDescription: [
      "Picks the active sprint whose dates cover today, then a future sprint whose dates cover today, then the",
      "earliest-started active sprint. Jira keeps a sprint active until someone closes it, so the last pick may",
      "have ended: the output then says expired: true and prints a warning. A warning also says when the pick",
      "has not been started in Jira, or is one of several sprints covering today.",
    ].join("\n"),
  },
  parameters: {
    flags: {
      points: { kind: "boolean", brief: "Include a committed/completed story point rollup", default: false },
      "points-field": { kind: "parsed", parse: String, brief: "Story point field id; defaults to ATLASSIAN_STORY_POINTS_FIELD or customfield_10105", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Board ID; defaults to ATLASSIAN_JIRA_BOARD_ID", parse: String, optional: true }],
    },
  },
  async func(this: void, flags: PointsFlags, boardId: string | undefined) {
    try {
      const client = await getClient();
      const sprint = await client.getCurrentJiraSprint(boardId === undefined ? undefined : parseNumber(boardId, "board-id"));
      const points = await rollupPoints(client, sprint.id, flags);
      printResult(
        points === undefined ? sprint : { ...sprint, points },
        flags.json,
        [...formatCurrent(sprint), ...formatPoints(points)].join("\n")
      );
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const listCommand = buildCommand({
  docs: { brief: "List Jira sprints for a board" },
  parameters: {
    flags: {
      board: { kind: "parsed", parse: String, brief: "Board ID; defaults to ATLASSIAN_JIRA_BOARD_ID", optional: true },
      state: { kind: "parsed", parse: String, brief: "Filter by state: future, active, closed, or several comma-separated (active,future)", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
  },
  async func(this: void, flags: ListFlags) {
    try {
      const result = await (await getClient()).listJiraSprints(flags.board === undefined ? undefined : parseNumber(flags.board, "--board"), {
        state: parseStates(flags.state),
      });
      const text = [`sprints[${result.values.length}]:`, ...result.values.map(formatListedSprint)].join("\n");
      printResult(result, flags.json, text);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const issuesCommand = buildCommand({
  docs: { brief: "List issues in a Jira sprint" },
  parameters: {
    flags: {
      fields: { kind: "parsed", parse: String, brief: "Comma-separated fields to return, for example: key,summary,status,customfield_10105", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: IssuesFlags, sprintId: string) {
    try {
      const result = await (await getClient()).listJiraSprintIssues(sprintId, { fields: parseFields(flags.fields) });
      const text = [`issues[${result.issues.length}]:`, ...result.issues.map(formatIssue)].join("\n");
      printResult(result, flags.json, text);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const createCommand = buildCommand({
  docs: { brief: "Create a future Jira sprint" },
  parameters: {
    flags: {
      board: { kind: "parsed", parse: String, brief: "Origin board ID; defaults to ATLASSIAN_JIRA_BOARD_ID", optional: true },
      name: { kind: "parsed", parse: String, brief: "Sprint name" },
      goal: { kind: "parsed", parse: String, brief: "Sprint goal", optional: true },
      "start-date": { kind: "parsed", parse: String, brief: "Sprint start date", optional: true },
      "end-date": { kind: "parsed", parse: String, brief: "Sprint end date", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
  },
  async func(this: void, flags: CreateFlags) {
    try {
      const sprint = await (await getClient()).createJiraSprint({
        originBoardId: flags.board === undefined ? undefined : parseNumber(flags.board, "--board"),
        name: flags.name,
        goal: flags.goal,
        startDate: flags["start-date"],
        endDate: flags["end-date"],
      });
      printResult({ status: "created", sprint }, flags.json, `status: created\n${formatSprint(sprint)}`);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const editCommand = buildCommand({
  docs: { brief: "Edit a Jira sprint" },
  parameters: {
    flags: {
      name: { kind: "parsed", parse: String, brief: "Sprint name", optional: true },
      goal: { kind: "parsed", parse: String, brief: "Sprint goal", optional: true },
      "start-date": { kind: "parsed", parse: String, brief: "Sprint start date", optional: true },
      "end-date": { kind: "parsed", parse: String, brief: "Sprint end date", optional: true },
      state: { kind: "parsed", parse: String, brief: "Sprint state: future or active; use close to close a sprint", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: EditFlags, sprintId: string) {
    try {
      const input: UpdateJiraSprintInput = {
        name: flags.name,
        goal: flags.goal,
        startDate: flags["start-date"],
        endDate: flags["end-date"],
        state: parseEditableState(flags.state),
      };
      if (Object.values(input).every((value) => value === undefined)) throw new Error("Provide at least one field to edit");

      const sprint = await (await getClient()).updateJiraSprint(sprintId, input);
      printResult({ status: "updated", sprint }, flags.json, `status: updated\n${formatSprint(sprint)}`);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const closeCommand = buildCommand({
  docs: { brief: "Close a Jira sprint; previews unless --force is set" },
  parameters: {
    flags: {
      confirm: { kind: "parsed", parse: String, brief: "Sprint ID required with --force", optional: true },
      "dry-run": { kind: "boolean", brief: "Show what would change without changing it", default: false },
      force: { kind: "boolean", brief: "Required to close the sprint", default: false },
      issues: { kind: "parsed", parse: String, brief: "Comma-separated issue keys to roll over before closing", optional: true },
      "move-to-backlog": { kind: "boolean", brief: "Move listed issues to the backlog before closing", default: false },
      "move-to-sprint": { kind: "parsed", parse: String, brief: "Move listed issues to another sprint before closing", optional: true },
      points: { kind: "boolean", brief: "Include a committed/completed story point rollup", default: false },
      "points-field": { kind: "parsed", parse: String, brief: "Story point field id; defaults to ATLASSIAN_STORY_POINTS_FIELD or customfield_10105", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: CloseFlags, sprintId: string) {
    try {
      const client = await getClient();
      const moveInput = buildMoveInput(flags);
      await validateRolloverTarget(client, moveInput);
      const sprint = await client.getJiraSprint(sprintId);
      // Rolled up before any rollover move, so committed describes the sprint as committed rather
      // than the remainder left after unfinished work moves out.
      const points = await rollupPoints(client, sprint.id, flags);
      const batches = moveInput ? planBatches(moveInput.issueKeys) : 0;
      const preview = {
        status: "dry_run",
        wouldClose: { id: sprint.id, name: sprint.name, state: sprint.state },
        rollover: moveInput,
        batches,
        issueCount: moveInput?.issueKeys.length ?? 0,
        points,
        hint: `Pass --force --confirm ${sprint.id} to close this Jira sprint.`,
      };

      if (flags["dry-run"] || !flags.force) {
        printResult(
          preview,
          flags.json,
          [`status: dry_run`, `would_close: ${sprint.id}`, `batches: ${batches}`, ...formatPoints(points), `hint: ${preview.hint}`].join("\n")
        );
        return;
      }

      if (flags.confirm !== String(sprint.id)) {
        const result = {
          status: "confirmation_required",
          sprint: { id: sprint.id, name: sprint.name, state: sprint.state },
          hint: `Re-run with --force --confirm ${sprint.id} to close this Jira sprint.`,
        };
        printResult(result, flags.json, `status: confirmation_required\nsprint: ${sprint.id}\nhint: ${result.hint}`);
        process.exit(2);
      }

      let moveResult: JiraSprintIssueMoveResult | undefined;
      if (moveInput) {
        moveResult = await client.moveJiraSprintIssues(moveInput);
        if (moveResult.failed.length > 0) {
          reportMoveFailure(flags.json, { sprint: { id: sprint.id, name: sprint.name, state: sprint.state } }, moveResult, moveInput.issueKeys.length);
        }
      }

      const closed = await client.updateJiraSprint(sprint.id, { state: "closed" });
      printResult(
        { status: "closed", sprint: closed, rollover: moveInput, batches: moveResult?.batches ?? 0, moved: moveResult?.moved ?? 0, failed: [], points },
        flags.json,
        [`status: closed`, formatSprint(closed), ...formatPoints(points)].join("\n")
      );
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const rolloverCommand = buildCommand({
  docs: { brief: "Move Jira sprint issues to another sprint or the backlog" },
  parameters: {
    flags: {
      confirm: { kind: "parsed", parse: String, brief: "Sprint ID required with --force", optional: true },
      "dry-run": { kind: "boolean", brief: "Show what would change without changing it", default: false },
      force: { kind: "boolean", brief: "Required to move issues", default: false },
      issues: { kind: "parsed", parse: String, brief: "Comma-separated issue keys to move" },
      "move-to-backlog": { kind: "boolean", brief: "Move issues to the backlog", default: false },
      "move-to-sprint": { kind: "parsed", parse: String, brief: "Move issues to another sprint", optional: true },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Source sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: RolloverFlags, sprintId: string) {
    try {
      const client = await getClient();
      const moveInput = buildMoveInput(flags);
      if (!moveInput) throw new Error("Provide one rollover target: --move-to-sprint or --move-to-backlog");
      await validateRolloverTarget(client, moveInput);
      const sprint = await client.getJiraSprint(sprintId);
      const batches = planBatches(moveInput.issueKeys);

      const preview = {
        status: "dry_run",
        sourceSprint: { id: sprint.id, name: sprint.name, state: sprint.state },
        rollover: moveInput,
        batches,
        issueCount: moveInput.issueKeys.length,
        hint: `Pass --force --confirm ${sprint.id} to move these Jira issues.`,
      };

      if (flags["dry-run"] || !flags.force) {
        printResult(preview, flags.json, `status: dry_run\nsource_sprint: ${sprint.id}\nbatches: ${batches}\nhint: ${preview.hint}`);
        return;
      }

      if (flags.confirm !== String(sprint.id)) {
        const result = {
          status: "confirmation_required",
          sprint: { id: sprint.id, name: sprint.name, state: sprint.state },
          hint: `Re-run with --force --confirm ${sprint.id} to move these Jira issues.`,
        };
        printResult(result, flags.json, `status: confirmation_required\nsprint: ${sprint.id}\nhint: ${result.hint}`);
        process.exit(2);
      }

      const moveResult = await client.moveJiraSprintIssues(moveInput);
      if (moveResult.failed.length > 0) {
        reportMoveFailure(flags.json, { sourceSprint: { id: sprint.id, name: sprint.name } }, moveResult, moveInput.issueKeys.length);
      }

      printResult(
        { status: "moved", sourceSprint: { id: sprint.id, name: sprint.name }, rollover: moveInput, batches: moveResult.batches, moved: moveResult.moved, failed: [] },
        flags.json,
        `status: moved\nsource_sprint: ${sprint.id}`
      );
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

const deleteCommand = buildCommand({
  docs: { brief: "Permanently delete a Jira sprint; previews unless --force is set" },
  parameters: {
    flags: {
      confirm: { kind: "parsed", parse: String, brief: "Sprint ID required with --force", optional: true },
      force: { kind: "boolean", brief: "Required to delete the sprint", default: false },
      json: { kind: "boolean", brief: "Output as JSON", default: false },
    },
    positional: {
      kind: "tuple",
      parameters: [{ brief: "Sprint ID", parse: String }],
    },
  },
  async func(this: void, flags: DeleteFlags, sprintId: string) {
    try {
      const client = await getClient();
      const sprint = await client.getJiraSprint(sprintId);
      const sprintLabel = { id: sprint.id, name: sprint.name, state: sprint.state };

      if (!flags.force) {
        // Counted only for the preview, so the caller can see what Jira will move to the backlog.
        const { issues } = await client.listJiraSprintIssues(sprint.id, { fields: ["status"] });
        const preview = {
          status: "dry_run",
          wouldDelete: sprintLabel,
          issueCount: issues.length,
          hint: `Pass --force --confirm ${sprint.id} to permanently delete this Jira sprint. Its open issues move to the backlog.`,
        };
        printResult(
          preview,
          flags.json,
          [`status: dry_run`, `would_delete: ${sprint.id} (${sprint.name}, ${sprint.state})`, `issue_count: ${issues.length}`, `hint: ${preview.hint}`].join("\n")
        );
        return;
      }

      if (flags.confirm !== String(sprint.id)) {
        const result = {
          status: "confirmation_required",
          sprint: sprintLabel,
          hint: `Re-run with --force --confirm ${sprint.id} to permanently delete this Jira sprint.`,
        };
        printResult(result, flags.json, `status: confirmation_required\nsprint: ${sprint.id}\nhint: ${result.hint}`);
        process.exit(2);
      }

      await client.deleteJiraSprint(sprint.id);
      printResult({ status: "deleted", sprint: sprintLabel }, flags.json, `status: deleted\n${formatSprint(sprint)}`);
    } catch (err) {
      handleError(err, flags.json);
    }
  },
});

export const jiraSprintRoutes = buildRouteMap({
  routes: {
    get: getCommand,
    current: currentCommand,
    list: listCommand,
    issues: issuesCommand,
    create: createCommand,
    edit: editCommand,
    close: closeCommand,
    rollover: rolloverCommand,
    delete: deleteCommand,
  },
  docs: {
    brief: "Manage Jira sprints",
  },
});
