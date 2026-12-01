import type { AdfDocument } from "./adf.js";
import { AtlassianFieldError } from "./errors.js";
import { allowedValueLabels, listSettableJiraFields, matchJiraFields } from "./jira-fields.js";
import type {
  JiraEditMetaField,
  JiraFieldEdits,
  JiraIssue,
  JiraIssueEditMeta,
  JiraIssueTransitionInput,
  JiraIssueTransitionOutcome,
  JiraIssueTransitionPayload,
  JiraTransition,
  JiraTransitionSummary,
} from "./types.js";

/** The system field id, which is the same on every site. */
const RESOLUTION = "resolution";

/** The transition screen as an edit-metadata map, so field resolution and coercion are shared with `edit`. */
export function jiraTransitionScreen(transition: JiraTransition): JiraIssueEditMeta {
  return { fields: transition.fields ?? {} };
}

function resolutionField(transition: JiraTransition): JiraEditMetaField | undefined {
  return transition.fields?.[RESOLUTION];
}

export function summarizeJiraTransition(transition: JiraTransition): JiraTransitionSummary {
  const screen = transition.fields ?? {};
  const fields = listSettableJiraFields(jiraTransitionScreen(transition));
  const isRequired = (id: string) => screen[id]?.required === true;
  const category = transition.to.statusCategory?.name ?? transition.to.statusCategory?.key;
  return {
    id: transition.id,
    name: transition.name,
    to: { id: transition.to.id, name: transition.to.name, ...(category !== undefined ? { category } : {}) },
    hasScreen: transition.hasScreen ?? fields.length > 0,
    fields: fields.map((field) => ({
      ...field,
      required: isRequired(field.id),
      ...(field.id === RESOLUTION ? { allowedValues: allowedValueLabels(screen[field.id] ?? {}) } : {}),
    })),
    requiredFields: fields.filter((field) => isRequired(field.id)),
  };
}

function describeTransition(transition: JiraTransition): string {
  return transition.name === transition.to.name ? `${transition.id} ${transition.name}` : `${transition.id} ${transition.name} -> ${transition.to.name}`;
}

function availableList(transitions: readonly JiraTransition[]): Array<{ id: string; name: string; to: string }> {
  return transitions.map((transition) => ({ id: transition.id, name: transition.name, to: transition.to.name }));
}

/**
 * Picks the transition a caller asked for by transition id, transition name, or target status name,
 * matched case-insensitively, so `--to Done` works whether the workflow calls the move "Done",
 * "Close", or "Resolve". An id settles it outright; a name that fits more than one transition is
 * refused rather than guessed at. A miss or a tie fails with the transitions in the details.
 */
export function resolveJiraTransition(transitions: readonly JiraTransition[], input: string, issue: string): JiraTransition {
  const wanted = input.trim().toLowerCase();
  if (wanted.length === 0) throw new AtlassianFieldError("Provide a transition or target status to move the issue to", "transition_required");

  const byId = transitions.find((transition) => transition.id.toLowerCase() === wanted);
  if (byId !== undefined) return byId;

  const matches = transitions.filter((transition) => [transition.name, transition.to.name].some((name) => name.trim().toLowerCase() === wanted));
  if (matches.length === 1) return matches[0] as JiraTransition;

  if (matches.length > 1) {
    throw new AtlassianFieldError(
      `"${input}" matches more than one transition on ${issue}; use the transition id: ${matches.map(describeTransition).join("; ")}`,
      "ambiguous_transition",
      { transition: input, candidates: availableList(matches) }
    );
  }

  const available = transitions.length > 0 ? transitions.map(describeTransition).join("; ") : "none";
  throw new AtlassianFieldError(
    `"${input}" is not a transition available on ${issue} from its current status. Available: ${available}`,
    "transition_not_found",
    { transition: input, available: availableList(transitions) }
  );
}

function transitionRef(transition: JiraTransition): { id: string; name: string } {
  return { id: transition.id, name: transition.name };
}

function resolutionRequired(transition: JiraTransition, message: string): AtlassianFieldError {
  const allowedValues = allowedValueLabels(resolutionField(transition) ?? {});
  return new AtlassianFieldError(
    allowedValues.length > 0 ? `${message}; allowed values: ${allowedValues.join(", ")}` : message,
    "resolution_required",
    { field: RESOLUTION, transition: transitionRef(transition), allowedValues }
  );
}

/**
 * The field values a move sets, with the resolution shorthand folded in. Every field has to be on the
 * transition screen, since Jira rejects the whole move over one that is not; all the misses are
 * reported together, because each has to be set with an edit instead.
 */
export function jiraTransitionEdits(transition: JiraTransition, input: Pick<JiraIssueTransitionInput, "fields" | "resolution">, issue: string): JiraFieldEdits {
  const edits: Record<string, unknown> = { ...input.fields };
  if (input.resolution !== undefined) {
    if (input.resolution.trim().length === 0) throw resolutionRequired(transition, "The resolution is empty");
    if (RESOLUTION in edits) throw new AtlassianFieldError("resolution was given twice", "field_duplicated", { field: RESOLUTION });
    edits[RESOLUTION] = input.resolution;
  }

  const screen = jiraTransitionScreen(transition);
  const missing = Object.keys(edits).filter((name) => matchJiraFields(screen, name).length === 0);
  if (missing.length > 0) {
    const names = missing.map((name) => `"${name}"`).join(", ");
    const [are, them] = missing.length > 1 ? ["are", "them"] : ["is", "it"];
    const problem =
      Object.keys(screen.fields).length > 0
        ? `${names} ${are} not on the "${transition.name}" transition screen`
        : `The "${transition.name}" transition has no screen to take ${names}`;
    throw new AtlassianFieldError(
      `${problem}; edit the issue to set ${them}`,
      "field_not_on_screen",
      { issue, fields: missing, transition: transitionRef(transition), settableFields: listSettableJiraFields(screen) }
    );
  }
  return edits;
}

function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object") return String(value).trim().length === 0;
  const { id, name } = value as { id?: unknown; name?: unknown };
  return [id, name].every((part) => part === null || part === undefined || String(part).trim().length === 0);
}

/**
 * Refuses a move into a Done status that leaves the resolution unset when the screen takes one. The
 * planned value is checked rather than the input, so clearing the field does not count as setting it.
 * A screen without a resolution is let through, since the workflow may set one itself.
 */
export function requireJiraResolution(transition: JiraTransition, fields: Readonly<Record<string, unknown>>, issue: string): void {
  const category = transition.to.statusCategory?.key ?? transition.to.statusCategory?.name;
  if (category?.toLowerCase() !== "done" || resolutionField(transition) === undefined) return;
  if (isBlank(fields[RESOLUTION])) throw resolutionRequired(transition, `Moving ${issue} to "${transition.to.name}" needs a resolution`);
}

/** Refuses a comment on a transition without a screen: Jira accepts the move and drops the comment. */
export function requireJiraCommentScreen(transition: JiraTransition, issue: string): void {
  if (summarizeJiraTransition(transition).hasScreen) return;
  throw new AtlassianFieldError(
    `The "${transition.name}" transition has no screen, so Jira would drop a comment sent with it; move the issue without one, then add the comment`,
    "comment_not_on_screen",
    { issue, transition: transitionRef(transition) }
  );
}

/** The transition request body. Parts with nothing in them are left out. */
export function buildJiraTransitionPayload(
  transitionId: string,
  parts: { readonly fields?: Readonly<Record<string, unknown>>; readonly comment?: AdfDocument }
): JiraIssueTransitionPayload {
  const fields = parts.fields ?? {};
  return {
    transition: { id: transitionId },
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
    ...(parts.comment !== undefined ? { update: { comment: [{ add: { body: parts.comment } }] } } : {}),
  };
}

/** The issue fields that show what a move did. */
export const TRANSITION_OUTCOME_FIELDS = ["status", "resolution", "resolutiondate"] as const;

function nameOf(value: unknown): string | undefined {
  const name = typeof value === "object" && value !== null ? (value as { name?: unknown }).name : undefined;
  return typeof name === "string" ? name : undefined;
}

/** Reads a move's outcome off an issue fetched with `TRANSITION_OUTCOME_FIELDS`. */
export function jiraTransitionOutcome(issue: JiraIssue): JiraIssueTransitionOutcome {
  const { status, resolution, resolutiondate } = issue.fields ?? {};
  return {
    status: nameOf(status),
    statusCategory: nameOf((status as { statusCategory?: unknown } | null | undefined)?.statusCategory),
    resolution: nameOf(resolution) ?? null,
    resolutionDate: typeof resolutiondate === "string" ? resolutiondate : null,
  };
}
