import { z } from "zod";
import type { AdfDocument } from "./adf.js";

export const AtlassianConfigSchema = z.object({
  siteUrl: z.string().url("ATLASSIAN_SITE_URL must be a URL"),
  email: z.string().email("ATLASSIAN_EMAIL must be an email address"),
  apiToken: z.string().min(1, "ATLASSIAN_API_TOKEN is required"),
  // Story point field ids differ per site, so the id is configuration rather than a constant.
  storyPointsField: z.string().min(1).optional(),
  // Default board for board-scoped sprint commands, so callers can omit the board id.
  jiraBoardId: z.number().int().positive().optional(),
  // Default project for project-scoped commands, so callers can omit the project key.
  jiraProject: z.string().min(1).optional(),
});

export type AtlassianConfig = z.infer<typeof AtlassianConfigSchema>;

/** The site and optional settings, without credentials; an OAuth sign-in carries its own. */
export const AtlassianSettingsSchema = AtlassianConfigSchema.omit({ email: true, apiToken: true });

export type AtlassianSettings = z.infer<typeof AtlassianSettingsSchema>;

export const AtlassianErrorResponseSchema = z
  .object({
    errorMessages: z.array(z.string()).optional(),
    errors: z.record(z.string()).optional(),
    message: z.string().optional(),
    statusCode: z.number().optional(),
    // Atlassian's API gateway sends a numeric code (`{"code":401,"message":"Unauthorized"}`).
    code: z.union([z.string(), z.number()]).optional(),
    title: z.string().optional(),
  })
  .passthrough();

export type AtlassianErrorResponse = z.infer<typeof AtlassianErrorResponseSchema>;

export const JiraIssueSchema = z.object({
  id: z.string(),
  key: z.string(),
  self: z.string().optional(),
  fields: z.record(z.unknown()).optional(),
}).passthrough();

export type JiraIssue = z.infer<typeof JiraIssueSchema>;

export const JiraSearchPageSchema = z.object({
  nextPageToken: z.string().optional(),
  isLast: z.boolean().optional(),
  issues: z.array(JiraIssueSchema),
}).passthrough();

export type JiraSearchPage = z.infer<typeof JiraSearchPageSchema>;

export const JiraApproximateCountSchema = z.object({
  count: z.number(),
}).passthrough();

export type JiraApproximateCount = z.infer<typeof JiraApproximateCountSchema>;

export interface JiraSearchResult {
  readonly issues: JiraIssue[];
  /** Exact when `isLast`; otherwise Jira's approximate count for the query. */
  readonly total: number;
  /** False when the walk stopped at `limit` rather than exhausting the result set. */
  readonly isLast: boolean;
  /** Always 0. The enhanced search endpoint pages by token; reported for parity with sprint lists. */
  readonly startAt: number;
  readonly maxResults: number;
}

export interface JiraSearchOptions {
  readonly maxResults?: number;
  readonly fields?: readonly string[];
  readonly limit?: number;
}

export const JiraAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().optional(),
  created: z.string().optional(),
  content: z.string().optional(),
  self: z.string().optional(),
}).passthrough();

export type JiraAttachment = z.infer<typeof JiraAttachmentSchema>;

export const JiraAttachmentListSchema = z.array(JiraAttachmentSchema);

export const JiraSprintStateSchema = z.enum(["future", "active", "closed"]);

export type JiraSprintState = z.infer<typeof JiraSprintStateSchema>;

export const JiraSprintSchema = z.object({
  id: z.number(),
  self: z.string().optional(),
  state: JiraSprintStateSchema,
  name: z.string(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  completeDate: z.string().optional(),
  originBoardId: z.number().optional(),
  goal: z.string().optional(),
}).passthrough();

export type JiraSprint = z.infer<typeof JiraSprintSchema>;

export const JiraSprintListSchema = z.object({
  maxResults: z.number().optional(),
  startAt: z.number().optional(),
  total: z.number().optional(),
  isLast: z.boolean().optional(),
  values: z.array(JiraSprintSchema),
}).passthrough();

export type JiraSprintList = z.infer<typeof JiraSprintListSchema>;

export interface JiraSprintListOptions {
  /** One state, or several: Jira returns sprints in any of them. */
  readonly state?: JiraSprintState | readonly JiraSprintState[];
  readonly maxResults?: number;
}

export interface JiraCurrentSprintOptions {
  /** The moment the sprint's dates are checked against; defaults to now. */
  readonly now?: Date;
}

/**
 * The sprint a board is working in today. It is the active sprint whose dates cover today, otherwise
 * a future sprint whose dates cover today, otherwise the earliest-started active sprint.
 */
export type JiraCurrentSprint = JiraSprint & {
  /** True when the sprint's end date has passed. Jira keeps a sprint active until someone closes it. */
  readonly expired: boolean;
  /** Why the pick may not be the sprint the caller wants: expired, not started, or one of several. */
  readonly warnings?: readonly string[];
};

export const JiraSprintIssuePageSchema = z.object({
  startAt: z.number().optional(),
  maxResults: z.number().optional(),
  total: z.number().optional(),
  isLast: z.boolean().optional(),
  issues: z.array(JiraIssueSchema),
}).passthrough();

export type JiraSprintIssuePage = z.infer<typeof JiraSprintIssuePageSchema>;

export interface JiraSprintIssueList {
  readonly total: number;
  readonly issues: JiraIssue[];
}

export const DEFAULT_JIRA_STORY_POINTS_FIELD = "customfield_10105";

export interface JiraSprintPointsOptions {
  /** Story point field id; defaults to the configured field, then DEFAULT_JIRA_STORY_POINTS_FIELD. */
  readonly pointsField?: string;
}

export interface JiraSprintPoints {
  readonly field: string;
  readonly committed: number;
  readonly completed: number;
  readonly issueCount: number;
  /** Issues carrying no numeric estimate, so a low `committed` is visible rather than silent. */
  readonly unestimated: number;
}

export interface JiraSprintIssueListOptions {
  readonly maxResults?: number;
  readonly fields?: readonly string[];
}

export interface CreateJiraSprintInput {
  /** Resolved against the configured default board (`ATLASSIAN_JIRA_BOARD_ID`) when omitted. */
  readonly originBoardId?: number;
  readonly name: string;
  readonly startDate?: string;
  readonly endDate?: string;
  readonly goal?: string;
}

export interface UpdateJiraSprintInput {
  readonly name?: string;
  readonly state?: JiraSprintState;
  readonly startDate?: string;
  readonly endDate?: string;
  readonly goal?: string;
}

export type MoveJiraSprintIssuesInput =
  | { readonly issueKeys: readonly string[]; readonly targetSprintId: number }
  | { readonly issueKeys: readonly string[]; readonly target: "backlog" };

export interface JiraSprintIssueMoveBatchFailure {
  readonly batchIndex: number;
  readonly issueKeys: readonly string[];
  readonly error: string;
}

export interface JiraSprintIssueMoveResult {
  readonly batches: number;
  readonly moved: number;
  readonly failed: readonly JiraSprintIssueMoveBatchFailure[];
}

export const ConfluencePageSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  title: z.string().optional(),
  spaceId: z.string().optional(),
  parentId: z.string().nullish(),
  version: z.object({ number: z.number(), message: z.string().optional(), createdAt: z.string().optional() }).passthrough().optional(),
  body: z.record(z.object({ value: z.string().optional(), representation: z.string().optional() }).passthrough()).optional(),
  _links: z.object({ webui: z.string().optional(), base: z.string().optional(), tinyui: z.string().optional() }).passthrough().optional(),
}).passthrough();

export type ConfluencePage = z.infer<typeof ConfluencePageSchema>;

export const ConfluenceSpaceSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string().optional(),
  homepageId: z.string().nullish(),
}).passthrough();

export type ConfluenceSpace = z.infer<typeof ConfluenceSpaceSchema>;

export const ConfluenceSpaceListSchema = z.object({ results: z.array(ConfluenceSpaceSchema).default([]) }).passthrough();

export const ConfluenceAncestorListSchema = z.object({
  results: z.array(z.object({ id: z.string(), type: z.string().optional() }).passthrough()).default([]),
}).passthrough();

export const ConfluencePropertyListSchema = z.object({
  results: z.array(z.object({ key: z.string(), value: z.unknown() }).passthrough()).default([]),
}).passthrough();

export const ConfluenceSearchResultSchema = z.object({
  content: z
    .object({
      id: z.string(),
      type: z.string().optional(),
      status: z.string().optional(),
      title: z.string().optional(),
      space: z.object({ key: z.string().optional(), id: z.union([z.string(), z.number()]).optional() }).passthrough().optional(),
      version: z.object({ number: z.number().optional() }).passthrough().optional(),
      ancestors: z.array(z.object({ id: z.string(), title: z.string().optional() }).passthrough()).optional(),
      _links: z.object({ webui: z.string().optional() }).passthrough().optional(),
    })
    .passthrough()
    .optional(),
  title: z.string().optional(),
  excerpt: z.string().optional(),
  url: z.string().optional(),
  entityType: z.string().optional(),
  lastModified: z.string().optional(),
  resultGlobalContainer: z.object({ title: z.string().optional(), displayUrl: z.string().optional() }).passthrough().optional(),
}).passthrough();

export const ConfluenceSearchPageSchema = z.object({
  results: z.array(ConfluenceSearchResultSchema).default([]),
  totalSize: z.number().optional(),
  size: z.number().optional(),
  _links: z.object({ next: z.string().optional(), base: z.string().optional() }).passthrough().optional(),
}).passthrough();

export type ConfluenceBodyFormat = "markdown" | "storage" | "adf";

export interface ConfluenceSpaceRef {
  readonly id: string;
  readonly key?: string;
}

export interface ConfluencePageGetOptions {
  readonly format?: ConfluenceBodyFormat;
  readonly draft?: boolean;
  /** Return metadata only. */
  readonly meta?: boolean;
  /** Return headings and section sizes instead of the body. */
  readonly outline?: boolean;
  /** Return only these sections; each is a heading, a `Parent > Child` path, or a path with ` [n]`. */
  readonly sections?: readonly string[];
  /** Turn the size guard off. */
  readonly full?: boolean;
  /** Size guard threshold in body characters; defaults to 12,000. */
  readonly maxChars?: number;
}

export interface ConfluenceOutline {
  readonly intro: number;
  readonly sections: ReadonlyArray<{ readonly selector: string; readonly level: number; readonly title: string; readonly chars: number }>;
}

export interface ConfluencePageContent {
  readonly id: string;
  readonly title: string;
  readonly space: ConfluenceSpaceRef;
  readonly status: string;
  readonly version: number;
  readonly parentId?: string;
  readonly url?: string;
  readonly format: ConfluenceBodyFormat;
  /** Markdown or storage text, or an ADF document; absent with `meta`, `outline`, `sections`, or a tripped size guard. */
  readonly body?: unknown;
  /** Characters in the full body, in the requested format. */
  readonly bodyChars?: number;
  readonly lossy: ReadonlyArray<{ readonly kind: string; readonly count: number; readonly details?: readonly string[]; readonly dropped: boolean }>;
  readonly outline?: ConfluenceOutline;
  readonly sections?: ReadonlyArray<{ readonly selector: string; readonly chars: number; readonly body: unknown }>;
  /** Set when the size guard replaced the body with the outline. */
  readonly guard?: { readonly threshold: number; readonly hint: string };
}

export type ConfluenceSearchField = "id" | "title" | "space" | "type" | "modified" | "excerpt" | "url" | "version" | "ancestors" | "status";

export const CONFLUENCE_SEARCH_FIELDS: readonly ConfluenceSearchField[] = ["id", "title", "space", "type", "modified", "excerpt", "url", "version", "ancestors", "status"];
export const CONFLUENCE_SEARCH_DEFAULT_FIELDS: readonly ConfluenceSearchField[] = ["id", "title", "space", "type", "modified", "excerpt"];

export interface ConfluenceSearchOptions {
  readonly cql?: string;
  /** Shorthand: `siteSearch ~ "<text>"`, narrowed by `space` and `type`. */
  readonly text?: string;
  readonly space?: string;
  readonly type?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly fields?: readonly ConfluenceSearchField[];
  readonly excerpt?: "none" | "short" | "full";
}

export interface ConfluenceSearchHit {
  readonly id?: string;
  readonly title?: string;
  readonly space?: string;
  readonly type?: string;
  readonly modified?: string;
  readonly excerpt?: string;
  readonly url?: string;
  readonly version?: number;
  readonly ancestors?: ReadonlyArray<{ readonly id: string; readonly title?: string }>;
  readonly status?: string;
}

export interface ConfluenceSearchResult {
  readonly cql: string;
  readonly results: readonly ConfluenceSearchHit[];
  readonly count: number;
  readonly total?: number;
  readonly isLast: boolean;
  readonly nextCursor?: string;
}

export interface ConfluenceBodyInput {
  /** Markdown or storage text, or an ADF document (object or JSON string). */
  readonly value: unknown;
  readonly format?: ConfluenceBodyFormat;
}

export interface ConfluencePageCreateInput {
  readonly title: string;
  readonly parentId?: string;
  /** Space key or id; ignored in favour of the parent's space when `parentId` is set. */
  readonly space?: string;
  readonly body: ConfluenceBodyInput;
  readonly draft?: boolean;
  readonly labels?: readonly string[];
}

export interface ConfluencePageCreateResult {
  readonly status: "created" | "dry_run" | "created_with_errors";
  readonly id?: string;
  readonly title: string;
  readonly version?: number;
  readonly pageStatus: string;
  readonly url?: string;
  readonly space: ConfluenceSpaceRef;
  readonly parent?: { readonly id: string; readonly title?: string; readonly ancestors: ReadonlyArray<{ readonly id: string; readonly title?: string }> };
  readonly format: ConfluenceBodyFormat;
  readonly bodyChars: number;
  readonly labels?: readonly string[];
  readonly failedLabels?: readonly string[];
  readonly labelError?: string;
}

export type ConfluenceEditOperation =
  | { readonly kind: "replaceSection"; readonly section: string; readonly body: ConfluenceBodyInput }
  | { readonly kind: "append"; readonly body: ConfluenceBodyInput }
  | { readonly kind: "prepend"; readonly body: ConfluenceBodyInput }
  | { readonly kind: "findReplace"; readonly find: string; readonly replace: string; readonly all?: boolean }
  | { readonly kind: "replaceBody"; readonly body: ConfluenceBodyInput };

export interface ConfluencePageEditInput {
  readonly operation?: ConfluenceEditOperation;
  readonly title?: string;
}

export interface ConfluencePageEditOptions {
  readonly dryRun?: boolean;
  /** The version the caller read; the edit fails with `version_conflict` if the page moved on. */
  readonly expectVersion?: number;
  /** Write even when markdown would replace content it cannot carry. */
  readonly allowLossy?: boolean;
  readonly message?: string;
}

export interface ConfluencePageEditResult {
  readonly status: "updated" | "dry_run";
  readonly id: string;
  readonly title: string;
  /** The version written, or that would be written on a dry run. */
  readonly version: number;
  readonly previousVersion: number;
  readonly url?: string;
  readonly operation: string;
  readonly section?: string;
  readonly matches?: number;
  /** Body size in markdown characters before and after (storage characters for a storage replace). */
  readonly chars?: { readonly before: number; readonly after: number };
  /** Content the edit replaces that markdown could not carry; only present with `allowLossy`. */
  readonly lossy?: ReadonlyArray<{ readonly kind: string; readonly count: number }>;
  readonly draft?: "exists";
  readonly retried?: boolean;
}

export const ConfluenceAttachmentSchema = z.object({
  id: z.string(),
  type: z.string().optional(),
  status: z.string().optional(),
  title: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  extensions: z.record(z.unknown()).optional(),
  version: z.record(z.unknown()).optional(),
  _links: z.record(z.unknown()).optional(),
}).passthrough();

export type ConfluenceAttachment = z.infer<typeof ConfluenceAttachmentSchema>;

export const ConfluenceAttachmentUploadResultSchema = z.object({
  results: z.array(ConfluenceAttachmentSchema),
  start: z.number().optional(),
  limit: z.number().optional(),
  size: z.number().optional(),
  _links: z.record(z.unknown()).optional(),
}).passthrough();

export type ConfluenceAttachmentUploadResult = z.infer<typeof ConfluenceAttachmentUploadResultSchema>;

export interface ConfluenceAttachmentUploadInput {
  readonly file: Blob;
  readonly filename: string;
  readonly comment?: string;
  readonly minorEdit?: boolean;
  readonly createOnly?: boolean;
}

export const JiraFieldSchemaSchema = z.object({
  type: z.string().optional(),
  items: z.string().optional(),
  custom: z.string().optional(),
  customId: z.number().optional(),
  system: z.string().optional(),
}).passthrough();

export type JiraFieldSchema = z.infer<typeof JiraFieldSchemaSchema>;

export const JiraEditMetaFieldSchema = z.object({
  required: z.boolean().optional(),
  name: z.string().optional(),
  key: z.string().optional(),
  fieldId: z.string().optional(),
  operations: z.array(z.string()).optional(),
  schema: JiraFieldSchemaSchema.optional(),
  allowedValues: z.array(z.unknown()).optional(),
  // Create metadata reports whether Jira fills the field itself when it is left out.
  hasDefaultValue: z.boolean().optional(),
}).passthrough();

export type JiraEditMetaField = z.infer<typeof JiraEditMetaFieldSchema>;

export const JiraIssueEditMetaSchema = z.object({
  fields: z.record(JiraEditMetaFieldSchema).default({}),
}).passthrough();

export type JiraIssueEditMeta = z.infer<typeof JiraIssueEditMetaSchema>;

/** A field the issue's edit screen accepts, as reported back when a requested field is rejected. */
export interface JiraSettableField {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
}

/** A required create-screen field the payload does not set, with its options when it publishes any. */
export interface JiraRequiredFieldGap extends JiraSettableField {
  readonly allowedValues?: readonly string[];
}

/** One requested edit after its field was resolved and its value coerced to the API shape. */
export interface JiraResolvedFieldEdit {
  /** The field id or display name the caller asked for. */
  readonly input: string;
  readonly fieldId: string;
  readonly name?: string;
  readonly type?: string;
  readonly value: unknown;
}

export interface JiraIssueEditPlan {
  /** The `fields` object that would be sent to Jira. */
  readonly fields: Record<string, unknown>;
  readonly resolved: readonly JiraResolvedFieldEdit[];
}

/** Raw field edits keyed by field id or display name; values are coerced against the edit metadata. */
export type JiraFieldEdits = Readonly<Record<string, unknown>>;

export interface JiraIssueFieldEdits {
  readonly key: string;
  readonly fields: JiraFieldEdits;
}

export interface JiraIssueEditOptions {
  /** Resolve and validate the payload without sending it. */
  readonly dryRun?: boolean;
  /** Jira notifies watchers by default; pass false to edit quietly. */
  readonly notifyUsers?: boolean;
}

export interface JiraIssueEditResult extends JiraIssueEditPlan {
  readonly key: string;
  readonly status: "updated" | "dry_run";
}

export interface JiraIssueEditFailure {
  readonly key: string;
  readonly status: "error";
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export type JiraIssueEditEntry = JiraIssueEditResult | JiraIssueEditFailure;

export interface JiraIssueEditBatchResult {
  readonly updated: number;
  readonly failed: number;
  readonly results: readonly JiraIssueEditEntry[];
}

/** A workflow status as a transition reports its target. */
export const JiraTransitionStatusSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  statusCategory: z.object({ key: z.string().optional(), name: z.string().optional() }).passthrough().optional(),
}).passthrough();

export type JiraTransitionStatus = z.infer<typeof JiraTransitionStatusSchema>;

/**
 * One transition available from an issue's current status. `fields` is present when the request
 * expands `transitions.fields`, and has the same per-field shape as `editmeta`: it is the
 * transition screen, so it is empty for a transition without one.
 */
export const JiraTransitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  to: JiraTransitionStatusSchema,
  hasScreen: z.boolean().optional(),
  isAvailable: z.boolean().optional(),
  isConditional: z.boolean().optional(),
  fields: z.record(JiraEditMetaFieldSchema).optional(),
}).passthrough();

export type JiraTransition = z.infer<typeof JiraTransitionSchema>;

export const JiraTransitionListSchema = z.object({
  transitions: z.array(JiraTransitionSchema).default([]),
}).passthrough();

export type JiraTransitionList = z.infer<typeof JiraTransitionListSchema>;

export interface JiraTransitionField extends JiraSettableField {
  readonly required: boolean;
  /** Listed for the resolution field only; other fields can publish hundreds. */
  readonly allowedValues?: readonly string[];
}

/** A transition as reported back to callers: enough to choose one and see what its screen takes. */
export interface JiraTransitionSummary {
  readonly id: string;
  readonly name: string;
  readonly to: { readonly id?: string; readonly name: string; readonly category?: string };
  /** False when the move takes no fields and no comment. */
  readonly hasScreen: boolean;
  /** Fields on the transition screen; only these can be set during the move. */
  readonly fields: readonly JiraTransitionField[];
  /** Screen fields Jira marks required. Some may already hold a value on the issue. */
  readonly requiredFields: readonly JiraSettableField[];
}

export interface JiraIssueTransitionInput {
  /** Transition id, transition name, or target status name; names match case-insensitively. */
  readonly to: string;
  /** Resolution name. Required to move into a Done status when the transition screen takes one. */
  readonly resolution?: string;
  /** Transition screen field values keyed by field id or display name. */
  readonly fields?: JiraFieldEdits;
  /** Comment to post in the same request. Needs a transition with a screen. */
  readonly comment?: JiraCommentInput;
}

export interface JiraIssueTransitionOptions {
  /** Resolve and validate the transition and its fields without moving the issue. */
  readonly dryRun?: boolean;
}

/** The transition request body. */
export interface JiraIssueTransitionPayload {
  readonly transition: { readonly id: string };
  readonly fields?: Readonly<Record<string, unknown>>;
  readonly update?: { readonly comment: ReadonlyArray<{ readonly add: { readonly body: AdfDocument } }> };
}

/** The issue as Jira reports it after a move. */
export interface JiraIssueTransitionOutcome {
  readonly status?: string;
  readonly statusCategory?: string;
  /** Null when the issue is unresolved. */
  readonly resolution: string | null;
  readonly resolutionDate: string | null;
}

export interface JiraIssueTransitionResult extends JiraIssueEditPlan {
  readonly key: string;
  /** `transitioned_with_errors` means the issue moved but the comment sent with it is not on the issue. */
  readonly status: "transitioned" | "transitioned_with_errors" | "dry_run";
  readonly transition: JiraTransitionSummary;
  /** What would be sent; only on a dry run. */
  readonly payload?: JiraIssueTransitionPayload;
  /** Re-read after the move. Absent on a dry run, or when the re-read failed and `warnings` says so. */
  readonly issue?: JiraIssueTransitionOutcome;
  /** The comment sent with the move, once found on the issue. */
  readonly comment?: { readonly id: string; readonly created?: string; readonly url: string };
  readonly commentError?: string;
  /** What could not be confirmed, or looks wrong, after the move. The move itself went through. */
  readonly warnings?: readonly string[];
}

/** The group or role a comment is restricted to. */
export const JiraCommentVisibilitySchema = z.object({
  type: z.string().optional(),
  value: z.string().optional(),
  identifier: z.string().nullish(),
}).passthrough();

export type JiraCommentVisibility = z.infer<typeof JiraCommentVisibilitySchema>;

export const JiraCommentSchema = z.object({
  id: z.string(),
  self: z.string().optional(),
  author: z.object({ accountId: z.string().optional(), displayName: z.string().optional() }).passthrough().nullish(),
  /** An ADF document. */
  body: z.unknown(),
  created: z.string().optional(),
  updated: z.string().optional(),
  visibility: JiraCommentVisibilitySchema.nullish(),
  /** The comment this one replies to. */
  parentId: z.union([z.string(), z.number()]).nullish(),
}).passthrough();

export type JiraComment = z.infer<typeof JiraCommentSchema>;

export const JiraCommentPageSchema = z.object({
  startAt: z.number().optional(),
  maxResults: z.number().optional(),
  total: z.number().optional(),
  comments: z.array(JiraCommentSchema).default([]),
}).passthrough();

export type JiraCommentPage = z.infer<typeof JiraCommentPageSchema>;

export interface JiraCommentList {
  readonly total: number;
  readonly comments: readonly JiraComment[];
}

/** `plain` skips markdown parsing, so every character stays as typed. */
export type JiraCommentFormat = "markdown" | "plain";

export interface JiraCommentInput {
  readonly body: string;
  /** Defaults to markdown. */
  readonly format?: JiraCommentFormat;
}

/** The request body of a comment write. */
export interface JiraCommentPayload {
  readonly body: AdfDocument;
  readonly visibility?: JiraCommentVisibility;
}

export interface JiraCommentWriteOptions {
  /** Report what would be sent or deleted without doing it. */
  readonly dryRun?: boolean;
}

export interface JiraCommentWriteResult {
  /** The issue key or id the caller passed. */
  readonly issue: string;
  readonly status: "created" | "updated" | "dry_run";
  /** Absent on an add dry run, which has no comment yet. */
  readonly id?: string;
  readonly created?: string;
  readonly updated?: string;
  /** Opens the issue at this comment. */
  readonly url?: string;
  /** What would be sent; only on a dry run. */
  readonly payload?: JiraCommentPayload;
}

export interface JiraCommentDeleteResult {
  /** The issue key or id the caller passed. */
  readonly issue: string;
  readonly status: "deleted" | "dry_run";
  /** The comment that was, or would be, deleted. */
  readonly comment: JiraCommentSummary;
}

/** A comment as listed to a person: enough to pick one by. */
export interface JiraCommentSummary {
  readonly id: string;
  readonly author: string;
  readonly created?: string;
  /** The start of the visible text, on one line. */
  readonly preview: string;
}

export const JiraCreateMetaIssueTypeSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  subtask: z.boolean().optional(),
}).passthrough();

export type JiraCreateMetaIssueType = z.infer<typeof JiraCreateMetaIssueTypeSchema>;

/**
 * Atlassian's own spec keys this page `issueTypes` (and `createMetaIssueType` on the write side),
 * while some responses key it `values`. Reading one key only yields a silently empty issue type
 * list, so every accepted key is normalised onto `values`.
 */
export const JiraCreateMetaIssueTypePageSchema = z
  .object({
    startAt: z.number().optional(),
    maxResults: z.number().optional(),
    total: z.number().optional(),
    values: z.array(JiraCreateMetaIssueTypeSchema).optional(),
    issueTypes: z.array(JiraCreateMetaIssueTypeSchema).optional(),
    createMetaIssueType: z.array(JiraCreateMetaIssueTypeSchema).optional(),
  })
  .passthrough()
  .transform((page) => ({ ...page, values: page.values ?? page.issueTypes ?? page.createMetaIssueType ?? [] }));

export type JiraCreateMetaIssueTypePage = z.infer<typeof JiraCreateMetaIssueTypePageSchema>;

/** A create screen field. Same shape as an edit meta field, keyed by `fieldId` instead of a map key. */
export const JiraCreateMetaFieldSchema = JiraEditMetaFieldSchema;

/** Keyed `fields` in Atlassian's spec, `results` in its write schema, `values` in some responses. */
export const JiraCreateMetaFieldPageSchema = z
  .object({
    startAt: z.number().optional(),
    maxResults: z.number().optional(),
    total: z.number().optional(),
    values: z.array(JiraCreateMetaFieldSchema).optional(),
    fields: z.array(JiraCreateMetaFieldSchema).optional(),
    results: z.array(JiraCreateMetaFieldSchema).optional(),
  })
  .passthrough()
  .transform((page) => ({ ...page, values: page.values ?? page.fields ?? page.results ?? [] }));

export type JiraCreateMetaFieldPage = z.infer<typeof JiraCreateMetaFieldPageSchema>;

export const JiraCreatedIssueSchema = z.object({
  id: z.string(),
  key: z.string(),
  self: z.string().optional(),
}).passthrough();

export type JiraCreatedIssue = z.infer<typeof JiraCreatedIssueSchema>;

export const JiraUserSchema = z.object({
  accountId: z.string(),
  displayName: z.string().optional(),
  emailAddress: z.string().optional(),
  active: z.boolean().optional(),
  accountType: z.string().optional(),
  timeZone: z.string().optional(),
}).passthrough();

export type JiraUser = z.infer<typeof JiraUserSchema>;

export const JiraUserListSchema = z.array(JiraUserSchema);

/** One issue to create. `summary`, `description`, and `parent` are shorthands for the same fields. */
export interface JiraIssueCreateInput {
  /** Project key or id; resolved against ATLASSIAN_JIRA_PROJECT when omitted. */
  readonly project?: string;
  /** Issue type display name or id, resolved against the project's create metadata. */
  readonly issueType: string;
  readonly summary?: string;
  /** Markdown; converted to ADF because Jira's v3 API rejects a plain string here. */
  readonly description?: string;
  /** Parent issue key, for a sub-task or for placing an issue under an epic. */
  readonly parent?: string;
  /** Any other field, keyed by field id or display name, coerced against the create screen. */
  readonly fields?: JiraFieldEdits;
}

export interface JiraIssueCreateOptions {
  /** Resolve and validate the create payload without sending it. */
  readonly dryRun?: boolean;
}

export interface JiraIssueCreateIssueType {
  readonly id: string;
  readonly name: string;
  readonly subtask?: boolean;
}

export interface JiraIssueCreatePlan extends JiraIssueEditPlan {
  readonly project: string;
  readonly issueType: JiraIssueCreateIssueType;
}

export interface JiraIssueCreateResult extends JiraIssueCreatePlan {
  readonly status: "created" | "dry_run";
  readonly key?: string;
  readonly id?: string;
  /** Browse URL of the created issue, so the key can be handed straight to a human. */
  readonly url?: string;
}

export interface JiraIssueCreateFailure {
  readonly status: "error";
  /** Position in the requested batch, so a failure maps back to its input record. */
  readonly index: number;
  readonly project?: string;
  readonly issueType?: string;
  readonly summary?: string;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export type JiraIssueCreateEntry = (JiraIssueCreateResult & { readonly index: number }) | JiraIssueCreateFailure;

export interface JiraIssueCreateBatchResult {
  readonly created: number;
  readonly failed: number;
  readonly results: readonly JiraIssueCreateEntry[];
}

/** The signed-in user, as `whoami` reports it. */
export interface JiraCurrentUser {
  readonly accountId: string;
  readonly displayName?: string;
  readonly emailAddress?: string;
  readonly timeZone?: string;
  readonly accountType?: string;
  readonly active?: boolean;
  /** The Atlassian site the credentials belong to. */
  readonly site: string;
}

export const JiraIssueLinkTypeSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** How the link reads from the other issue, such as "is blocked by". */
  inward: z.string(),
  /** How the link reads from the issue that holds the outward side, such as "blocks". */
  outward: z.string(),
  self: z.string().optional(),
}).passthrough();

export type JiraIssueLinkType = z.infer<typeof JiraIssueLinkTypeSchema>;

export const JiraIssueLinkTypeListSchema = z.object({
  issueLinkTypes: z.array(JiraIssueLinkTypeSchema),
}).passthrough();

export const JiraLinkedIssueSchema = z.object({
  id: z.string().optional(),
  key: z.string(),
  fields: z.record(z.unknown()).optional(),
}).passthrough();

export type JiraLinkedIssue = z.infer<typeof JiraLinkedIssueSchema>;

/**
 * One issue link. On an issue's `issuelinks` field only the other issue is present: `outwardIssue`
 * when this issue holds the outward side ("this blocks that"), `inwardIssue` otherwise. The
 * standalone `/issueLink/<id>` resource carries both.
 */
export const JiraIssueLinkSchema = z.object({
  id: z.string(),
  type: JiraIssueLinkTypeSchema,
  inwardIssue: JiraLinkedIssueSchema.optional(),
  outwardIssue: JiraLinkedIssueSchema.optional(),
}).passthrough();

export type JiraIssueLink = z.infer<typeof JiraIssueLinkSchema>;

export type JiraIssueLinkDirection = "outward" | "inward";

/** A link as read from one issue: how that issue relates to the other one. */
export interface JiraIssueLinkSummary {
  readonly id: string;
  /** The link type's name, such as "Blocks". */
  readonly type: string;
  readonly direction: JiraIssueLinkDirection;
  /** The phrase for this direction, such as "blocks" or "is blocked by". */
  readonly relation: string;
  /** The other issue. */
  readonly issue: { readonly key: string; readonly summary?: string; readonly status?: string };
}

export interface JiraIssueLinkList {
  readonly issue: string;
  readonly total: number;
  readonly links: readonly JiraIssueLinkSummary[];
}

/** Links `issue` to `target` so that it reads "<issue> <relation> <target>". */
export interface JiraIssueLinkInput {
  readonly issue: string;
  /** A link type name ("Blocks"), or either of its phrases ("blocks", "is blocked by"), any case. */
  readonly relation: string;
  readonly target: string;
}

export interface JiraIssueLinkWriteOptions {
  readonly dryRun?: boolean;
}

/** The body of `POST /rest/api/3/issueLink`: `inwardIssue` <outward phrase> `outwardIssue`. */
export interface JiraIssueLinkPayload {
  readonly type: { readonly id: string };
  readonly inwardIssue: { readonly key: string };
  readonly outwardIssue: { readonly key: string };
}

export interface JiraIssueLinkWriteResult {
  /** `exists` means the same link was already there, so nothing was sent. */
  readonly status: "dry_run" | "created" | "exists";
  readonly issue: string;
  readonly target: string;
  readonly type: { readonly id: string; readonly name: string; readonly inward: string; readonly outward: string };
  readonly direction: JiraIssueLinkDirection;
  readonly relation: string;
  /** The link in words, such as "DMP-2700 relates to DMP-2636". */
  readonly sentence: string;
  /** The new or existing link's id; absent on a dry run, or when the re-read failed and `warnings` says so. */
  readonly id?: string;
  /** What would be or was sent. */
  readonly payload?: JiraIssueLinkPayload;
  readonly warnings?: readonly string[];
}

export interface JiraIssueLinkDeleteResult {
  readonly status: "dry_run" | "deleted";
  readonly id: string;
  readonly type: string;
  /** The link in words, as read from its outward side. */
  readonly sentence: string;
  readonly inwardIssue: string;
  readonly outwardIssue: string;
}
