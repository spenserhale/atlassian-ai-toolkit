/** Picking a board's current sprint from its dates rather than from its state alone. */
import type { JiraCurrentSprint, JiraSprint } from "./types.js";

function time(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function day(value: string | undefined): string {
  return value?.slice(0, 10) ?? "an unknown date";
}

/** Sprints without a start date sort last rather than masquerading as the oldest. */
function byStart(a: JiraSprint, b: JiraSprint): number {
  return (time(a.startDate) ?? Number.POSITIVE_INFINITY) - (time(b.startDate) ?? Number.POSITIVE_INFINITY);
}

function covers(sprint: JiraSprint, now: number): boolean {
  const start = time(sprint.startDate);
  const end = time(sprint.endDate);
  return start !== undefined && end !== undefined && start <= now && now <= end;
}

function label(sprint: JiraSprint): string {
  return `${sprint.name} (${sprint.id})`;
}

function othersWarning(picked: JiraSprint, others: readonly JiraSprint[], state: string): string[] {
  if (others.length === 0) return [];
  return [`${others.length + 1} ${state} sprints cover today; picked the earliest-started, ${label(picked)}. Others: ${others.map(label).join(", ")}`];
}

/**
 * The sprint a board is working in at `now`, from its active and future sprints:
 * 1. the earliest-started active sprint whose dates cover `now`;
 * 2. otherwise the earliest-started future sprint whose dates cover `now`, with a warning that it has
 *    not been started in Jira;
 * 3. otherwise the earliest-started active sprint, marked `expired` with a warning when it has ended,
 *    since Jira keeps a sprint active until someone closes it.
 * Undefined when the board has neither.
 */
export function selectCurrentJiraSprint(sprints: readonly JiraSprint[], now: Date, board: string | number): JiraCurrentSprint | undefined {
  const at = now.getTime();
  const active = sprints.filter((sprint) => sprint.state === "active").sort(byStart);
  const future = sprints.filter((sprint) => sprint.state === "future").sort(byStart);
  const expired = (sprint: JiraSprint) => {
    const end = time(sprint.endDate);
    return end !== undefined && end < at;
  };
  const result = (sprint: JiraSprint, warnings: string[]): JiraCurrentSprint => ({
    ...sprint,
    expired: expired(sprint),
    ...(warnings.length > 0 ? { warnings } : {}),
  });

  const [runningNow, ...otherRunning] = active.filter((sprint) => covers(sprint, at));
  if (runningNow !== undefined) return result(runningNow, othersWarning(runningNow, otherRunning, "active"));

  const [plannedNow, ...otherPlanned] = future.filter((sprint) => covers(sprint, at));
  if (plannedNow !== undefined) {
    return result(plannedNow, [
      `${label(plannedNow)} covers today but has not been started in Jira; no active sprint on board ${board} covers today`,
      ...othersWarning(plannedNow, otherPlanned, "future"),
    ]);
  }

  const oldest = active[0];
  if (oldest === undefined) return undefined;
  if (!expired(oldest)) return result(oldest, []);

  const next = future.find((sprint) => {
    const start = time(sprint.startDate);
    return start === undefined || start > at;
  });
  const nextNote = next === undefined
    ? ""
    : `; the next future sprint is ${label(next)}${next.startDate !== undefined ? `, starting ${day(next.startDate)}` : ""}`;
  return result(oldest, [`${label(oldest)} ended ${day(oldest.endDate)} but is still active; no sprint on board ${board} covers today${nextNote}`]);
}
