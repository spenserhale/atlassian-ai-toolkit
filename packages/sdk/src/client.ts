import {
  AtlassianConfigSchema,
  AtlassianErrorResponseSchema,
  AtlassianSettingsSchema,
  DEFAULT_JIRA_STORY_POINTS_FIELD,
  JiraApproximateCountSchema,
  JiraCreateMetaFieldPageSchema,
  JiraCreateMetaIssueTypePageSchema,
  JiraCreatedIssueSchema,
  JiraIssueEditMetaSchema,
  JiraIssueLinkSchema,
  JiraIssueLinkTypeListSchema,
  JiraUserListSchema,
  JiraUserSchema,
  ConfluenceAttachmentUploadResultSchema,
  ConfluencePageSchema,
  JiraAttachmentListSchema,
  JiraCommentPageSchema,
  JiraCommentSchema,
  JiraIssueSchema,
  JiraSearchPageSchema,
  JiraSprintIssuePageSchema,
  JiraSprintListSchema,
  JiraSprintSchema,
  JiraTransitionListSchema,
  ConfluenceAncestorListSchema,
  ConfluencePropertyListSchema,
  ConfluenceSearchPageSchema,
  ConfluenceSpaceListSchema,
  ConfluenceSpaceSchema,
  CONFLUENCE_SEARCH_DEFAULT_FIELDS,
} from "./types.js";
import type {
  AtlassianConfig,
  AtlassianErrorResponse,
  AtlassianSettings,
  ConfluenceAttachmentUploadInput,
  JiraCreateMetaIssueType,
  JiraEditMetaField,
  JiraIssueCreateBatchResult,
  JiraIssueCreateEntry,
  JiraIssueCreateInput,
  JiraIssueCreateOptions,
  JiraIssueCreateResult,
  JiraCurrentSprint,
  JiraCurrentSprintOptions,
  JiraCurrentUser,
  JiraIssueLink,
  JiraIssueLinkDeleteResult,
  JiraIssueLinkInput,
  JiraIssueLinkList,
  JiraIssueLinkType,
  JiraIssueLinkWriteOptions,
  JiraIssueLinkWriteResult,
  JiraUser,
  ConfluenceAttachmentUploadResult,
  ConfluencePage,
  CreateJiraSprintInput,
  JiraAttachment,
  JiraComment,
  JiraCommentDeleteResult,
  JiraCommentInput,
  JiraCommentList,
  JiraCommentWriteOptions,
  JiraCommentWriteResult,
  JiraFieldEdits,
  JiraIssue,
  JiraIssueEditBatchResult,
  JiraIssueEditEntry,
  JiraIssueEditMeta,
  JiraIssueEditOptions,
  JiraIssueEditResult,
  JiraIssueFieldEdits,
  JiraIssueTransitionInput,
  JiraIssueTransitionOptions,
  JiraIssueTransitionResult,
  JiraSearchOptions,
  JiraSearchResult,
  JiraSprint,
  JiraSprintIssueList,
  JiraSprintIssueListOptions,
  JiraSprintIssueMoveResult,
  JiraSprintList,
  JiraSprintListOptions,
  JiraSprintPoints,
  JiraSprintPointsOptions,
  JiraTransition,
  JiraTransitionSummary,
  MoveJiraSprintIssuesInput,
  UpdateJiraSprintInput,
  ConfluencePageContent,
  ConfluencePageCreateInput,
  ConfluencePageCreateResult,
  ConfluencePageEditInput,
  ConfluencePageEditOptions,
  ConfluencePageEditResult,
  ConfluencePageGetOptions,
  ConfluenceSearchOptions,
  ConfluenceSearchResult,
  ConfluenceSpace,
  ConfluenceSpaceRef,
} from "./types.js";
import { guessContentType } from "./content-type.js";
import { ATLASSIAN_API_GATEWAY, type AccessTokenProvider } from "./oauth.js";
import type { AdfDocument } from "./adf.js";
import { adfLossyIn, adfOutline, adfToMarkdown, findAdfSection, formatLossy } from "./adf-markdown.js";
import type { ConfluenceLossyItem } from "./adf-markdown.js";
import { appendAdfBlocks, findReplaceAdf, lossyReplaced, prependAdfBlocks, replaceAdfSection } from "./confluence-edit.js";
import {
  CONFLUENCE_SIZE_GUARD,
  buildConfluenceCql,
  cqlEscape,
  cursorFrom,
  parseAdfValue,
  prepareConfluenceBody,
  searchHit,
  translateConfluenceCreateError,
} from "./confluence-support.js";
import { buildJiraCommentPayload, jiraCommentText, previewJiraComment, summarizeJiraComment } from "./jira-comments.js";
import { isJiraUserField, listMissingRequiredJiraFields, planJiraIssueFieldEdits, resolveJiraField } from "./jira-fields.js";
import { buildJiraIssueLinkPayload, jiraIssueLinkSentence, resolveJiraLinkRelation, summarizeJiraIssueLink } from "./jira-links.js";
import { selectCurrentJiraSprint } from "./jira-sprints.js";
import {
  buildJiraTransitionPayload,
  jiraTransitionEdits,
  jiraTransitionOutcome,
  jiraTransitionScreen,
  requireJiraCommentScreen,
  requireJiraResolution,
  resolveJiraTransition,
  summarizeJiraTransition,
  TRANSITION_OUTCOME_FIELDS,
} from "./jira-transitions.js";
import {
  AtlassianAuthError,
  AtlassianError,
  AtlassianFieldError,
  AtlassianNotFoundError,
  AtlassianRateLimitError,
} from "./errors.js";

type QueryValue = string | number | boolean | undefined;

/** Jira's agile API rejects sprint issue moves with more than this many issue keys in one request. */
export const JIRA_SPRINT_ISSUE_MOVE_LIMIT = 50;

interface RequestOptions {
  readonly body?: BodyInit | unknown;
  readonly headers?: Record<string, string>;
  readonly query?: Record<string, QueryValue>;
}

function requireNonEmpty(value: string, label: string): string {
  if (value.trim().length === 0) throw new Error(`${label} is required`);
  return value;
}

/** One file to upload. `data` is raw bytes or text; `contentType` defaults to a guess from `filename`. */
export interface JiraAttachmentUpload {
  readonly filename: string;
  readonly data: Blob | ArrayBuffer | Uint8Array | string;
  readonly contentType?: string;
}

function toBlobPart(data: ArrayBuffer | Uint8Array | string): BlobPart {
  if (typeof data === "string" || data instanceof ArrayBuffer) return data;
  // Blob rejects views backed by a SharedArrayBuffer. Re-view the same bytes when it is a plain
  // ArrayBuffer (no copy), and fall back to copying only for shared memory.
  return data.buffer instanceof ArrayBuffer
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

function toBlob(file: JiraAttachmentUpload): Blob {
  if (file.data instanceof Blob) return file.data;
  return new Blob([toBlobPart(file.data)], { type: file.contentType ?? guessContentType(file.filename) });
}

/** Per-key batch codes, in the snake_case shape the CLI and MCP report errors in. */
function editFailureCode(err: unknown): string {
  if (err instanceof AtlassianFieldError) return err.code;
  if (err instanceof AtlassianAuthError) return "auth_error";
  if (err instanceof AtlassianNotFoundError) return "not_found";
  if (err instanceof AtlassianRateLimitError) return "rate_limited";
  if (err instanceof AtlassianError) return "upstream_error";
  return "unknown_error";
}


/**
 * Jira account ids are opaque, but Atlassian Cloud issues two shapes: a 24-character hex id, and a
 * `<prefix>:<uuid>` id. Matching those rather than any string with a colon keeps a display name that
 * happens to contain one from being sent as an account id.
 */
function looksLikeAccountId(value: string): boolean {
  return /^[0-9a-f]{24}$/i.test(value) || /^[a-z0-9]+:[0-9a-f-]{36}$/i.test(value);
}

/** Names for the signed-in user in a user field. `currentUser()` is what JQL calls it. */
const CURRENT_USER_ALIASES = new Set(["me", "@me", "currentuser()"]);

/** True when a user-field value means the signed-in user rather than someone to search for. */
export function isCurrentUserAlias(value: string): boolean {
  return CURRENT_USER_ALIASES.has(value.trim().toLowerCase());
}

/** Link ids, like comment ids, are numbers; anything else, such as `..`, could point a request at another resource. */
function linkPath(linkId: string): string {
  if (!/^\d+$/.test(linkId)) {
    throw new AtlassianFieldError(`"${linkId}" is not a link id; a link id is a number`, "invalid_link_id", { linkId });
  }
  return `/rest/api/3/issueLink/${linkId}`;
}

/** Jira's 404 for an issue does not say which one, which matters when a call reads two. */
async function namedNotFound<T>(read: Promise<T>, issue: string): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof AtlassianNotFoundError) throw new AtlassianNotFoundError(`${issue} does not exist, or this account cannot see it`);
    throw err;
  }
}

function sameKey(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/** Jira often leaves `errorMessages` empty and names the problem only in the field error map. */
function responseMessage(data: AtlassianErrorResponse): string | undefined {
  const fieldErrors = Object.entries(data.errors ?? {}).map(([field, text]) => `${field}: ${text}`);
  const candidates = [data.message, data.title, data.errorMessages?.join("; "), fieldErrors.join("; ")];
  return candidates.find((text) => text !== undefined && text.length > 0);
}

function jiraFieldErrors(err: unknown): Record<string, string> | undefined {
  if (!(err instanceof AtlassianError) || err.statusCode !== 400) return undefined;
  const details = err.details;
  if (typeof details !== "object" || details === null) return undefined;
  const errors = (details as { errors?: unknown }).errors;
  if (typeof errors !== "object" || errors === null) return undefined;
  return errors as Record<string, string>;
}

/**
 * Re-codes Jira's 400 on create into the case the caller can act on. Jira answers a bad parent, a
 * missing required field, and a bad value with the same status, so the field error map is the only
 * thing that separates them.
 */
function translateCreateError(err: unknown, action: "create" | "transition" = "create"): unknown {
  const errors = jiraFieldErrors(err);
  if (errors === undefined || Object.keys(errors).length === 0) return err;

  const parent = errors.parent;
  if (action === "create" && parent !== undefined) return new AtlassianFieldError(parent, "invalid_parent", { errors });

  // Jira words this as "Field 'x' is required" on some fields and "You must specify ..." on others.
  const required = Object.entries(errors).filter(([, text]) => /is required|must specify/i.test(String(text)));
  if (required.length > 0) {
    return new AtlassianFieldError(
      `Jira rejected the ${action}: ${required.map(([, text]) => text).join("; ")}`,
      "missing_required_field",
      { requiredFields: required.map(([id]) => ({ id })), errors }
    );
  }

  return new AtlassianFieldError(
    `Jira rejected the ${action}: ${Object.entries(errors).map(([id, text]) => `${id}: ${text}`).join("; ")}`,
    "invalid_field_value",
    { errors }
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** How far back to look for the comment a move posted, past any an automation rule added after it. */
const RECENT_COMMENTS = 20;

/** How long cached create metadata stays good. */
const CREATE_META_TTL_MS = 10 * 60 * 1000;

interface CacheEntry<T> {
  readonly value: T;
  readonly expires: number;
}

function cacheRead<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expires <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function cacheWrite<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): T {
  cache.set(key, { value, expires: Date.now() + CREATE_META_TTL_MS });
  return value;
}

/** Jira takes a project by key or by id, and a numeric key is never valid. */
function projectRef(project: string): Record<string, string> {
  return /^\d+$/.test(project) ? { id: project } : { key: project };
}

/** Jira allows fractional points, and repeated float addition drifts. */
function roundPoints(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Jira's agile API takes several sprint states as one comma-separated value. */
function sprintStateQuery(state: JiraSprintListOptions["state"]): string | undefined {
  if (state === undefined) return undefined;
  if (typeof state === "string") return state;
  const states = [...new Set(state)];
  return states.length > 0 ? states.join(",") : undefined;
}

function isDoneIssue(issue: JiraIssue): boolean {
  const status = issue.fields?.status;
  if (typeof status !== "object" || status === null) return false;
  const category = (status as { statusCategory?: unknown }).statusCategory;
  if (typeof category !== "object" || category === null) return false;
  return (category as { key?: unknown }).key === "done";
}

/**
 * An OAuth sign-in: requests go through Atlassian's API gateway to the site with this cloud id, with a
 * bearer token from `tokens`.
 */
export interface AtlassianOAuthAuth {
  cloudId: string;
  tokens: AccessTokenProvider;
}

type ClientSettings = Omit<Partial<AtlassianConfig>, "siteUrl" | "email" | "apiToken"> & { siteUrl: string };

/**
 * Basic auth with an email and API token, or an OAuth sign-in. `siteUrl` is still needed with OAuth,
 * for the links the client builds (`/browse/KEY`, Confluence page links).
 */
export type AtlassianClientOptions = ClientSettings &
  ({ email: string; apiToken: string; oauth?: undefined } | { oauth: AtlassianOAuthAuth; email?: string; apiToken?: string });

/** Atlassian's answer when an OAuth token lacks a scope the endpoint needs. */
function isScopeMismatch(text: string): boolean {
  return /scope does not match/i.test(text);
}

/**
 * The OAuth gateway's own 404, sent when it has nowhere to route `/ex/{product}/{cloudId}` (the site
 * lacks the product). Its body names that route; a 404 from Jira or Confluence has their own body.
 */
function isGatewayRoutingMiss(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const route = (raw as { path?: unknown }).path;
  return typeof route === "string" && route.startsWith("/ex/");
}

export class AtlassianClient {
  private readonly config: AtlassianSettings;
  private readonly basic: { email: string; apiToken: string } | undefined;
  private readonly oauth: AtlassianOAuthAuth | undefined;
  /**
   * A create needs two metadata lookups before it writes anything, so a batch into one project pays
   * for them once. The entries expire because an MCP server holds one client for hours and a create
   * screen can change under it; a CLI run never lives long enough to reach the timeout.
   */
  private readonly issueTypeCache = new Map<string, CacheEntry<JiraCreateMetaIssueType[]>>();
  private readonly createMetaCache = new Map<string, CacheEntry<JiraIssueEditMeta>>();
  private readonly spaceCache = new Map<string, ConfluenceSpace>();
  /** Credentials name one user for the client's whole life, so `me` costs one lookup. */
  private currentUser: Promise<JiraUser> | undefined;

  constructor(options: AtlassianClientOptions) {
    if (options.oauth !== undefined) {
      this.config = AtlassianSettingsSchema.parse(options);
      this.oauth = { cloudId: options.oauth.cloudId, tokens: options.oauth.tokens };
      this.basic = undefined;
    } else {
      const config = AtlassianConfigSchema.parse(options);
      this.config = AtlassianSettingsSchema.parse(config);
      this.basic = { email: config.email, apiToken: config.apiToken };
      this.oauth = undefined;
    }
  }

  /** `/rest/...` goes to Jira and `/wiki/...` to Confluence; with OAuth both go through the API gateway. */
  private buildUrl(path: string, query?: Record<string, QueryValue>): string {
    let url: URL;
    if (this.oauth === undefined) {
      url = new URL(path, this.config.siteUrl);
    } else {
      const product = path.startsWith("/wiki/") ? "confluence" : "jira";
      url = new URL(`${ATLASSIAN_API_GATEWAY}/ex/${product}/${encodeURIComponent(this.oauth.cloudId)}${path}`);
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  private async authHeader(forceRefresh: boolean): Promise<string> {
    if (this.oauth !== undefined) return `Bearer ${await this.oauth.tokens.getAccessToken({ forceRefresh })}`;
    const basic = this.basic as { email: string; apiToken: string };
    return `Basic ${Buffer.from(`${basic.email}:${basic.apiToken}`).toString("base64")}`;
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}, retried = false): Promise<T> {
    const isFormData = opts.body instanceof FormData;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: await this.authHeader(retried),
      // Atlassian rejects multipart uploads without this XSRF opt-out header. Content-Type is
      // left unset for them so fetch can add the multipart boundary itself.
      ...(isFormData ? { "X-Atlassian-Token": "no-check" } : {}),
      ...opts.headers,
    };
    if (opts.body !== undefined && !isFormData) headers["Content-Type"] = "application/json";

    const res = await fetch(this.buildUrl(path, opts.query), {
      method,
      headers,
      body: isFormData ? opts.body : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });

    // An OAuth access token can be revoked or expire early. Refresh once and retry, unless Atlassian
    // said the token lacks a scope, which a new token from the same grant would not fix.
    if (res.status === 401 && this.oauth !== undefined && !retried && !isScopeMismatch(await res.clone().text())) {
      return this.request<T>(method, path, opts, true);
    }
    if (!res.ok) await this.throwForResponse(res, path);
    if (res.status === 204) return undefined as T;

    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  private async throwForResponse(res: Response, path: string): Promise<never> {
    const raw = await res.json().catch(() => null);
    const parsed = AtlassianErrorResponseSchema.safeParse(raw);
    const message = (parsed.success ? responseMessage(parsed.data) : undefined) ?? `HTTP ${res.status}`;
    const code = parsed.success ? String(parsed.data.code ?? res.status) : "UNKNOWN";

    if (res.status === 401 && this.oauth !== undefined && isScopeMismatch(message)) {
      throw new AtlassianAuthError(
        `The OAuth sign-in lacks a scope this request needs (Atlassian: ${message})`,
        401,
        "oauth_scope_missing",
        { path: path.split("?")[0] }
      );
    }
    if (res.status === 401 || res.status === 403) throw new AtlassianAuthError(message, res.status);
    if (res.status === 404 && this.oauth !== undefined && isGatewayRoutingMiss(raw)) {
      const product = path.startsWith("/wiki/") ? "Confluence" : "Jira";
      throw new AtlassianAuthError(
        `${product} is not available on ${this.config.siteUrl} through this OAuth sign-in; the site may not have ${product}`,
        404,
        "oauth_product_unavailable",
        { product, path: path.split("?")[0] }
      );
    }
    if (res.status === 404) throw new AtlassianNotFoundError(message);
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After")) || undefined;
      throw new AtlassianRateLimitError(message, retryAfter);
    }
    throw new AtlassianError(message, code, res.status, raw);
  }

  /** Gets an issue with every field, or with only the `fields` named. */
  async getJiraIssue(issueIdOrKey: string, opts: { fields?: readonly string[] } = {}): Promise<JiraIssue> {
    const data = await this.request<unknown>("GET", `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`, {
      query: { fields: opts.fields?.join(",") },
    });
    return JiraIssueSchema.parse(data);
  }

  async deleteJiraIssue(issueIdOrKey: string, opts: { deleteSubtasks?: boolean } = {}): Promise<void> {
    await this.request<void>("DELETE", `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`, {
      query: { deleteSubtasks: opts.deleteSubtasks },
    });
  }

  /**
   * Jira's enhanced search pages by token and reports no total of its own. This is the only source
   * for one, and the count is approximate by name.
   */
  async countJiraIssues(jql: string): Promise<number> {
    const query = requireNonEmpty(jql, "jql");
    const data = await this.request<unknown>("POST", "/rest/api/3/search/approximate-count", { body: { jql: query } });
    return JiraApproximateCountSchema.parse(data).count;
  }

  /**
   * Runs a JQL search, walking every page unless `limit` stops it early. `isLast` reports whether
   * the walk saw the whole result set, so a truncated answer is detectable rather than inferred;
   * `total` is exact when it did and Jira's approximate count when it did not.
   */
  async searchJiraIssues(jql: string, opts: JiraSearchOptions = {}): Promise<JiraSearchResult> {
    const query = requireNonEmpty(jql, "jql");
    const maxResults = opts.maxResults ?? 100;
    const fields = opts.fields !== undefined && opts.fields.length > 0 ? [...opts.fields] : ["*navigable"];
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    let exhausted = false;

    for (;;) {
      const data = await this.request<unknown>("POST", "/rest/api/3/search/jql", {
        body: { jql: query, maxResults, fields, nextPageToken },
      });
      const page = JiraSearchPageSchema.parse(data);
      issues.push(...page.issues);
      nextPageToken = page.nextPageToken;
      if (nextPageToken === undefined || page.isLast === true || page.issues.length === 0) {
        exhausted = true;
        break;
      }
      if (opts.limit !== undefined && issues.length >= opts.limit) break;
    }

    const limited = opts.limit !== undefined ? issues.slice(0, opts.limit) : issues;
    const isLast = exhausted && limited.length === issues.length;
    return {
      issues: limited,
      total: isLast ? limited.length : await this.countJiraIssues(query),
      isLast,
      startAt: 0,
      maxResults,
    };
  }

  async getJiraIssueEditMeta(issueIdOrKey: string): Promise<JiraIssueEditMeta> {
    const data = await this.request<unknown>("GET", `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/editmeta`);
    return JiraIssueEditMetaSchema.parse(data);
  }

  /**
   * Sets fields on one issue. Field ids or display names are resolved against the issue's edit
   * screen and values are coerced to the shape each field's schema requires, so callers do not have
   * to know that a single-select wants `{value}` while a number wants a bare number.
   * `dryRun` returns the resolved body without sending it.
   */
  async editJiraIssue(issueIdOrKey: string, edits: JiraFieldEdits, opts: JiraIssueEditOptions = {}): Promise<JiraIssueEditResult> {
    const meta = await this.getJiraIssueEditMeta(issueIdOrKey);
    const plan = planJiraIssueFieldEdits(meta, await this.resolveUserFieldValues(meta, edits));

    if (opts.dryRun === true) return { key: issueIdOrKey, status: "dry_run", ...plan };

    await this.request<void>("PUT", `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`, {
      body: { fields: plan.fields },
      query: { notifyUsers: opts.notifyUsers },
    });
    return { key: issueIdOrKey, status: "updated", ...plan };
  }

  /**
   * Applies field edits across several issues, reporting per key and continuing past failures so one
   * issue type that cannot take a field does not strand the rest of a batch of audit corrections.
   */
  async editJiraIssues(edits: readonly JiraIssueFieldEdits[], opts: JiraIssueEditOptions = {}): Promise<JiraIssueEditBatchResult> {
    if (edits.length === 0) throw new AtlassianFieldError("Provide at least one issue to edit", "field_required");

    const results: JiraIssueEditEntry[] = [];
    for (const edit of edits) {
      try {
        results.push(await this.editJiraIssue(edit.key, edit.fields, opts));
      } catch (err) {
        results.push({
          key: edit.key,
          status: "error",
          code: editFailureCode(err),
          message: err instanceof Error ? err.message : String(err),
          details: err instanceof AtlassianError ? err.details : undefined,
        });
      }
    }

    return {
      updated: results.filter((result) => result.status !== "error").length,
      failed: results.filter((result) => result.status === "error").length,
      results,
    };
  }

  /** Raw transitions from the issue's current status, with each transition screen's fields expanded. */
  private async fetchJiraTransitions(issueIdOrKey: string): Promise<JiraTransition[]> {
    const key = requireNonEmpty(issueIdOrKey, "issueIdOrKey");
    const data = await this.request<unknown>("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      query: { expand: "transitions.fields" },
    });
    return JiraTransitionListSchema.parse(data).transitions;
  }

  /** The transitions available from the issue's current status, with each one's target status and screen fields. */
  async listJiraIssueTransitions(issueIdOrKey: string): Promise<JiraTransitionSummary[]> {
    return (await this.fetchJiraTransitions(issueIdOrKey)).map(summarizeJiraTransition);
  }

  /**
   * Moves an issue through a workflow transition. `to` names the transition by id, name, or target
   * status. Fields resolve against the transition screen with the same id/name resolution and value
   * coercion as `editJiraIssue`; only screen fields can be set during a move. A move into a Done
   * status needs a resolution when the screen takes one, and a `comment` goes in the same request.
   * Afterwards the issue is re-read, so the result reports the status and resolution Jira holds.
   * `dryRun` returns the chosen transition and the full payload without moving the issue.
   */
  async transitionJiraIssue(
    issueIdOrKey: string,
    input: JiraIssueTransitionInput,
    opts: JiraIssueTransitionOptions = {}
  ): Promise<JiraIssueTransitionResult> {
    const comment = input.comment === undefined ? undefined : buildJiraCommentPayload(input.comment).body;
    const transition = resolveJiraTransition(await this.fetchJiraTransitions(issueIdOrKey), input.to, issueIdOrKey);
    const edits = jiraTransitionEdits(transition, input, issueIdOrKey);
    if (comment !== undefined) requireJiraCommentScreen(transition, issueIdOrKey);

    let plan: Pick<JiraIssueTransitionResult, "fields" | "resolved"> = { fields: {}, resolved: [] };
    if (Object.keys(edits).length > 0) {
      const screen = jiraTransitionScreen(transition);
      plan = planJiraIssueFieldEdits(screen, await this.resolveUserFieldValues(screen, edits), `the "${transition.name}" transition screen`);
    }
    requireJiraResolution(transition, plan.fields, issueIdOrKey);

    const payload = buildJiraTransitionPayload(transition.id, { fields: plan.fields, comment });
    const base = { key: issueIdOrKey, transition: summarizeJiraTransition(transition), ...plan };
    if (opts.dryRun === true) return { ...base, status: "dry_run", payload };

    try {
      await this.request<void>("POST", `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`, { body: payload });
    } catch (err) {
      throw translateCreateError(err, "transition");
    }
    return { ...base, ...(await this.confirmTransition(issueIdOrKey, comment)) };
  }

  /**
   * Reads back what a move did. The move has gone through by now, so a read that fails is a warning,
   * not an error that would invite a retry. A comment Jira did not keep is an error in the result,
   * since Jira reports the move as a plain success either way.
   */
  private async confirmTransition(
    issueIdOrKey: string,
    comment: AdfDocument | undefined
  ): Promise<Pick<JiraIssueTransitionResult, "status" | "issue" | "comment" | "commentError" | "warnings">> {
    const [issue, posted] = await Promise.allSettled([
      this.getJiraIssue(issueIdOrKey, { fields: TRANSITION_OUTCOME_FIELDS }),
      comment === undefined ? undefined : this.findRecentComment(issueIdOrKey, comment),
    ]);

    const warnings: string[] = [];
    const outcome = issue.status === "fulfilled" ? jiraTransitionOutcome(issue.value) : undefined;
    if (issue.status === "rejected") {
      warnings.push(`The issue moved but could not be re-read (${errorMessage(issue.reason)})`);
    } else if (outcome?.resolution === null && isDoneIssue(issue.value)) {
      warnings.push(`${issueIdOrKey} is now "${outcome.status}", a Done status, with no resolution`);
    }
    if (posted.status === "rejected") {
      warnings.push(`The comment could not be confirmed (${errorMessage(posted.reason)})`);
    }
    const found = posted.status === "fulfilled" ? posted.value : undefined;
    const isMissing = comment !== undefined && posted.status === "fulfilled" && found === undefined;

    return {
      status: isMissing ? "transitioned_with_errors" : "transitioned",
      ...(outcome !== undefined ? { issue: outcome } : {}),
      ...(found !== undefined ? { comment: { id: found.id, created: found.created, url: this.commentUrl(issueIdOrKey, found.id) } } : {}),
      ...(isMissing ? { commentError: "The issue moved, but the comment sent with it is not among its newest comments" } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  /** The newest comment with this text. A transition answers 204 with no body, so its comment has to be looked up. */
  private async findRecentComment(issueIdOrKey: string, body: AdfDocument): Promise<JiraComment | undefined> {
    const text = jiraCommentText(body);
    const data = await this.request<unknown>("GET", this.commentPath(issueIdOrKey), { query: { orderBy: "-created", maxResults: RECENT_COMMENTS } });
    return JiraCommentPageSchema.parse(data).comments.find((comment) => jiraCommentText(comment.body) === text);
  }

  private commentPath(issueIdOrKey: string, commentId?: string): string {
    const path = `/rest/api/3/issue/${encodeURIComponent(requireNonEmpty(issueIdOrKey, "issueIdOrKey"))}/comment`;
    if (commentId === undefined) return path;
    // Anything but a number, such as `..`, could point a write at another resource.
    if (!/^\d+$/.test(commentId)) {
      throw new AtlassianFieldError(`"${commentId}" is not a comment id; a comment id is a number`, "invalid_comment_id", { commentId });
    }
    return `${path}/${commentId}`;
  }

  private commentUrl(issueIdOrKey: string, commentId: string): string {
    const url = new URL(this.browseUrl(issueIdOrKey));
    url.searchParams.set("focusedCommentId", commentId);
    return url.toString();
  }

  /** Reads only what a write reports, since failing on the rest after Jira took the write would invite a duplicate. */
  private writtenComment(issueIdOrKey: string, data: unknown): Pick<JiraCommentWriteResult, "id" | "created" | "updated" | "url"> {
    const { id, created, updated } = JiraCommentSchema.pick({ id: true, created: true, updated: true }).parse(data);
    return { id, created, updated, url: this.commentUrl(issueIdOrKey, id) };
  }

  /** Every comment on an issue the caller may see, oldest first. */
  async listJiraComments(issueIdOrKey: string): Promise<JiraCommentList> {
    const path = this.commentPath(issueIdOrKey);
    const maxResults = 100;
    const comments: JiraComment[] = [];
    for (;;) {
      const data = await this.request<unknown>("GET", path, { query: { startAt: comments.length, maxResults, orderBy: "created" } });
      const page = JiraCommentPageSchema.parse(data);
      comments.push(...page.comments);
      const isLast = page.total === undefined ? page.comments.length < maxResults : comments.length >= page.total;
      // An empty page ends the walk even when `total` counts comments this caller is not shown.
      if (isLast || page.comments.length === 0) break;
    }
    return { total: comments.length, comments };
  }

  async getJiraComment(issueIdOrKey: string, commentId: string): Promise<JiraComment> {
    return JiraCommentSchema.parse(await this.request<unknown>("GET", this.commentPath(issueIdOrKey, commentId)));
  }

  /** Adds a comment. A `dryRun` makes no request: the payload depends only on the input. */
  async addJiraComment(issueIdOrKey: string, input: JiraCommentInput, opts: JiraCommentWriteOptions = {}): Promise<JiraCommentWriteResult> {
    if (opts.dryRun === true) return previewJiraComment(issueIdOrKey, input);
    const data = await this.request<unknown>("POST", this.commentPath(issueIdOrKey), { body: buildJiraCommentPayload(input) });
    return { issue: issueIdOrKey, status: "created", ...this.writtenComment(issueIdOrKey, data) };
  }

  /** Replaces a comment's text, keeping who can see it. A `dryRun` reads the comment but writes nothing. */
  async editJiraComment(issueIdOrKey: string, commentId: string, input: JiraCommentInput, opts: JiraCommentWriteOptions = {}): Promise<JiraCommentWriteResult> {
    const payload = buildJiraCommentPayload(input, await this.getJiraComment(issueIdOrKey, commentId));
    if (opts.dryRun === true) return { issue: issueIdOrKey, status: "dry_run", id: commentId, payload };
    const data = await this.request<unknown>("PUT", this.commentPath(issueIdOrKey, commentId), { body: payload });
    return { issue: issueIdOrKey, status: "updated", ...this.writtenComment(issueIdOrKey, data) };
  }

  /** Permanently deletes a comment, after reading it so the result says what went. A `dryRun` only reads it. */
  async deleteJiraComment(issueIdOrKey: string, commentId: string, opts: JiraCommentWriteOptions = {}): Promise<JiraCommentDeleteResult> {
    const comment = summarizeJiraComment(await this.getJiraComment(issueIdOrKey, commentId));
    if (opts.dryRun === true) return { issue: issueIdOrKey, status: "dry_run", comment };
    await this.request<void>("DELETE", this.commentPath(issueIdOrKey, commentId));
    return { issue: issueIdOrKey, status: "deleted", comment };
  }

  /** Project key or id for a project-scoped call, falling back to the configured default. */
  private resolveProject(project?: string): string {
    const resolved = project?.trim() !== undefined && project.trim().length > 0 ? project.trim() : this.config.jiraProject;
    if (resolved === undefined) throw new Error("project is required; pass a project key or set ATLASSIAN_JIRA_PROJECT");
    return resolved;
  }

  private browseUrl(key: string): string {
    return new URL(`/browse/${encodeURIComponent(key)}`, this.config.siteUrl).toString();
  }

  /** Issue types on a project's create screen, cached per client. */
  async listJiraIssueTypes(projectIdOrKey?: string): Promise<JiraCreateMetaIssueType[]> {
    const project = this.resolveProject(projectIdOrKey);
    const cached = cacheRead(this.issueTypeCache, project);
    if (cached !== undefined) return cached;

    const path = `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`;
    const values: JiraCreateMetaIssueType[] = [];
    const maxResults = 50;
    let startAt = 0;
    for (;;) {
      const data = await this.request<unknown>("GET", path, { query: { startAt, maxResults } });
      const page = JiraCreateMetaIssueTypePageSchema.parse(data);
      values.push(...page.values);
      // A short page is the last page; without this a server that ignores startAt would loop. The
      // page's own maxResults wins, since Jira may cap the page below what was asked for.
      if (page.values.length < (page.maxResults ?? maxResults)) break;
      if (page.total !== undefined && values.length >= page.total) break;
      startAt += page.values.length;
    }

    return cacheWrite(this.issueTypeCache, project, values);
  }

  /** Resolves an issue type by id or display name, reporting the project's real types on a miss. */
  async resolveJiraIssueType(projectIdOrKey: string | undefined, issueType: string): Promise<JiraCreateMetaIssueType> {
    const project = this.resolveProject(projectIdOrKey);
    const types = await this.listJiraIssueTypes(project);
    const wanted = issueType.trim().toLowerCase();
    const match = types.find((type) => type.id === issueType.trim()) ?? types.find((type) => type.name.trim().toLowerCase() === wanted);
    if (match !== undefined) return match;

    throw new AtlassianFieldError(`"${issueType}" is not an issue type in ${project}`, "invalid_issue_type", {
      project,
      issueTypes: types.map((type) => ({ id: type.id, name: type.name, subtask: type.subtask })),
    });
  }

  /**
   * The create screen for one issue type, in the same shape `editmeta` reports, so field resolution
   * and value coercion are the same code on create as on edit.
   */
  async getJiraCreateMeta(projectIdOrKey: string | undefined, issueTypeId: string): Promise<JiraIssueEditMeta> {
    const project = this.resolveProject(projectIdOrKey);
    const cacheKey = `${project}:${issueTypeId}`;
    const cached = cacheRead(this.createMetaCache, cacheKey);
    if (cached !== undefined) return cached;

    const path = `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes/${encodeURIComponent(issueTypeId)}`;
    const fields: Record<string, JiraEditMetaField> = {};
    const maxResults = 50;
    let startAt = 0;
    let seen = 0;
    for (;;) {
      const data = await this.request<unknown>("GET", path, { query: { startAt, maxResults } });
      const page = JiraCreateMetaFieldPageSchema.parse(data);
      for (const field of page.values) {
        const id = field.fieldId ?? field.key;
        if (id !== undefined) fields[id] = field;
      }
      seen += page.values.length;
      if (page.values.length < (page.maxResults ?? maxResults)) break;
      if (page.total !== undefined && seen >= page.total) break;
      startAt += page.values.length;
    }

    return cacheWrite(this.createMetaCache, cacheKey, JiraIssueEditMetaSchema.parse({ fields }));
  }

  /** The user the credentials belong to, looked up once per client. */
  async getCurrentJiraUser(): Promise<JiraUser> {
    this.currentUser ??= this.request<unknown>("GET", "/rest/api/3/myself").then((data) => JiraUserSchema.parse(data));
    try {
      return await this.currentUser;
    } catch (err) {
      // A failed lookup is not remembered, so the next call tries again.
      this.currentUser = undefined;
      throw err;
    }
  }

  /** Who the credentials sign in as, with the site, for `whoami`. */
  async whoami(): Promise<JiraCurrentUser> {
    const user = await this.getCurrentJiraUser();
    return {
      accountId: user.accountId,
      ...(user.displayName !== undefined ? { displayName: user.displayName } : {}),
      ...(user.emailAddress !== undefined ? { emailAddress: user.emailAddress } : {}),
      ...(user.timeZone !== undefined ? { timeZone: user.timeZone } : {}),
      ...(user.accountType !== undefined ? { accountType: user.accountType } : {}),
      ...(user.active !== undefined ? { active: user.active } : {}),
      site: this.config.siteUrl,
    };
  }

  async searchJiraUsers(query: string): Promise<JiraUser[]> {
    const data = await this.request<unknown>("GET", "/rest/api/3/user/search", {
      query: { query: requireNonEmpty(query, "query"), maxResults: 50 },
    });
    return JiraUserListSchema.parse(data);
  }

  /**
   * Turns an email address or display name into the account id Jira wants, so a caller does not
   * have to look one up first. An account id is passed straight through, and `me` (or `@me`, or
   * `currentUser()`) is the signed-in user.
   */
  async resolveJiraAccountId(input: string): Promise<string> {
    const query = input.trim();
    if (looksLikeAccountId(query)) return query;
    if (isCurrentUserAlias(query)) return (await this.getCurrentJiraUser()).accountId;

    const users = (await this.searchJiraUsers(query)).filter((user) => user.active !== false);
    const wanted = query.toLowerCase();
    const byEmail = users.filter((user) => user.emailAddress?.trim().toLowerCase() === wanted);
    const byName = users.filter((user) => user.displayName?.trim().toLowerCase() === wanted);
    const candidates = byEmail.length > 0 ? byEmail : byName.length > 0 ? byName : users;

    const first = candidates[0];
    if (first === undefined) throw new AtlassianFieldError(`No Jira user matches "${input}"`, "user_not_found", { query: input });
    if (candidates.length > 1) {
      throw new AtlassianFieldError(`"${input}" matches ${candidates.length} Jira users; pass the account id`, "user_ambiguous", {
        query: input,
        candidates: candidates.map((user) => ({ accountId: user.accountId, displayName: user.displayName, emailAddress: user.emailAddress })),
      });
    }
    return first.accountId;
  }

  /**
   * Rewrites user-field values that are emails or display names into account ids before planning.
   * Fields that cannot be resolved are left alone so planning reports the real error for them.
   */
  private async resolveUserFieldValues(meta: JiraIssueEditMeta, edits: JiraFieldEdits): Promise<JiraFieldEdits> {
    const resolved: Record<string, unknown> = { ...edits };

    for (const [input, raw] of Object.entries(edits)) {
      if (typeof raw !== "string" || raw.trim().length === 0 || raw.startsWith("json:")) continue;

      let field: JiraEditMetaField;
      try {
        field = resolveJiraField(meta, input).field;
      } catch {
        continue;
      }
      if (!isJiraUserField(field)) continue;

      if (field.schema?.type === "array") {
        const names = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
        const accountIds: string[] = [];
        for (const name of names) accountIds.push(await this.resolveJiraAccountId(name));
        resolved[input] = accountIds;
        continue;
      }
      resolved[input] = await this.resolveJiraAccountId(raw);
    }

    return resolved;
  }

  /**
   * Creates one issue. The issue type and every field are resolved against the project's create
   * screen first, so a value that cannot work is rejected with the allowed options before the write
   * rather than as a bare Jira 400 afterwards. `dryRun` returns the full resolved payload unsent.
   */
  async createJiraIssue(input: JiraIssueCreateInput, opts: JiraIssueCreateOptions = {}): Promise<JiraIssueCreateResult> {
    const project = this.resolveProject(input.project);
    const issueType = await this.resolveJiraIssueType(project, input.issueType);
    const meta = await this.getJiraCreateMeta(project, issueType.id);

    const requested: Record<string, unknown> = { ...input.fields };
    // The shorthands are the same fields under fixed names, so a collision is reported rather than
    // silently resolved in favour of one of them.
    for (const [name, value] of [["summary", input.summary], ["description", input.description], ["parent", input.parent]] as const) {
      if (value === undefined) continue;
      if (name in requested) throw new AtlassianFieldError(`${name} was given twice`, "field_duplicated", { field: name });
      requested[name] = value;
    }

    const plan = Object.keys(requested).length === 0
      ? { fields: {}, resolved: [] }
      : planJiraIssueFieldEdits(meta, await this.resolveUserFieldValues(meta, requested), `${issueType.name} in ${project}`);

    // project and issuetype are set from the resolved project and issue type, so a caller field
    // that would be overwritten by them is an error instead of a value that is quietly dropped.
    for (const reserved of ["project", "issuetype"]) {
      if (reserved in plan.fields) {
        throw new AtlassianFieldError(
          `${reserved} is set from the issue's project and type, not as a field`,
          "field_not_settable",
          { field: reserved, project, issueType: { id: issueType.id, name: issueType.name } }
        );
      }
    }

    const missing = listMissingRequiredJiraFields(meta, Object.keys(plan.fields));
    if (missing.length > 0) {
      throw new AtlassianFieldError(
        `${issueType.name} in ${project} requires ${missing.map((field) => field.name ?? field.id).join(", ")}`,
        "missing_required_field",
        { project, issueType: { id: issueType.id, name: issueType.name }, requiredFields: missing }
      );
    }

    // One payload for both paths, so a dry run prints exactly the body the create would send.
    const base = {
      project,
      issueType: { id: issueType.id, name: issueType.name, subtask: issueType.subtask },
      resolved: plan.resolved,
      fields: { ...plan.fields, project: projectRef(project), issuetype: { id: issueType.id } },
    };
    if (opts.dryRun === true) return { ...base, status: "dry_run" };

    const created = await this.postJiraIssue(base.fields);
    return { ...base, status: "created", key: created.key, id: created.id, url: this.browseUrl(created.key) };
  }

  private async postJiraIssue(fields: Record<string, unknown>) {
    try {
      const data = await this.request<unknown>("POST", "/rest/api/3/issue", { body: { fields } });
      return JiraCreatedIssueSchema.parse(data);
    } catch (err) {
      throw translateCreateError(err);
    }
  }

  /**
   * Creates several issues, reporting per record and continuing past failures, so one bad record in
   * a reviewed batch does not strand the rest. Metadata lookups are shared across the batch.
   */
  async createJiraIssues(inputs: readonly JiraIssueCreateInput[], opts: JiraIssueCreateOptions = {}): Promise<JiraIssueCreateBatchResult> {
    if (inputs.length === 0) throw new AtlassianFieldError("Provide at least one issue to create", "field_required");

    const results: JiraIssueCreateEntry[] = [];
    for (const [index, input] of inputs.entries()) {
      try {
        results.push({ index, ...(await this.createJiraIssue(input, opts)) });
      } catch (err) {
        results.push({
          status: "error",
          index,
          project: input.project ?? this.config.jiraProject,
          issueType: input.issueType,
          summary: input.summary ?? (typeof input.fields?.summary === "string" ? input.fields.summary : undefined),
          code: editFailureCode(err),
          message: err instanceof Error ? err.message : String(err),
          details: err instanceof AtlassianError ? err.details : undefined,
        });
      }
    }

    return {
      created: results.filter((result) => result.status !== "error").length,
      failed: results.filter((result) => result.status === "error").length,
      results,
    };
  }

  /** The site's issue link types, each with its outward and inward phrase. */
  async listJiraIssueLinkTypes(): Promise<JiraIssueLinkType[]> {
    const data = await this.request<unknown>("GET", "/rest/api/3/issueLinkType");
    return JiraIssueLinkTypeListSchema.parse(data).issueLinkTypes;
  }

  /** The raw links on an issue. Fails with not found when the issue does not exist. */
  private async fetchJiraIssueLinks(issueIdOrKey: string): Promise<JiraIssueLink[]> {
    const issue = await this.getJiraIssue(requireNonEmpty(issueIdOrKey, "issueIdOrKey"), { fields: ["issuelinks"] });
    const links = issue.fields?.issuelinks;
    return Array.isArray(links) ? links.map((link) => JiraIssueLinkSchema.parse(link)) : [];
  }

  /** Every link on an issue, each as read from that issue: "blocks DMP-2", "is blocked by DMP-3". */
  async listJiraIssueLinks(issueIdOrKey: string): Promise<JiraIssueLinkList> {
    const links = (await this.fetchJiraIssueLinks(issueIdOrKey)).map(summarizeJiraIssueLink);
    return { issue: issueIdOrKey, total: links.length, links };
  }

  /**
   * Links two issues so the link reads "<issue> <relation> <target>". The relation is a link type
   * name or either of its phrases, matched case-insensitively, so "is blocked by" links the other way
   * round from "blocks". Both issues are read first, and a link that is already there is reported as
   * `exists` without sending anything, so a retry does not fail. Jira answers a create with no body,
   * so the issue is re-read for the new link's id. `dryRun` reads but writes nothing.
   */
  async addJiraIssueLink(input: JiraIssueLinkInput, opts: JiraIssueLinkWriteOptions = {}): Promise<JiraIssueLinkWriteResult> {
    // Jira keys are upper case; normalising them keeps the sentence and payload in the form Jira prints.
    const issue = requireNonEmpty(input.issue, "issue").trim().toUpperCase();
    const target = requireNonEmpty(input.target, "target").trim().toUpperCase();
    if (sameKey(issue, target)) {
      throw new AtlassianFieldError(`An issue cannot be linked to itself (${issue})`, "invalid_link_target", { issue, target });
    }

    const [types, existing] = await Promise.all([this.listJiraIssueLinkTypes(), namedNotFound(this.fetchJiraIssueLinks(issue), issue)]);
    const relation = resolveJiraLinkRelation(types, input.relation);
    // Read so a missing target fails here, naming it, rather than inside Jira's create.
    await namedNotFound(this.getJiraIssue(target, { fields: ["summary"] }), target);

    const findLink = (links: readonly JiraIssueLink[]) =>
      links.find((link) => {
        const summary = summarizeJiraIssueLink(link);
        return link.type.id === relation.type.id && summary.direction === relation.direction && sameKey(summary.issue.key, target);
      });
    const payload = buildJiraIssueLinkPayload(relation.type.id, issue, relation.direction, target);
    const base = {
      issue,
      target,
      type: { id: relation.type.id, name: relation.type.name, inward: relation.type.inward, outward: relation.type.outward },
      direction: relation.direction,
      relation: relation.relation,
      sentence: `${issue} ${relation.relation} ${target}`,
    };

    const already = findLink(existing);
    if (already !== undefined) return { ...base, status: "exists", id: already.id };
    if (opts.dryRun === true) return { ...base, status: "dry_run", payload };

    await this.request<void>("POST", "/rest/api/3/issueLink", { body: payload });
    try {
      const created = findLink(await this.fetchJiraIssueLinks(issue));
      if (created !== undefined) return { ...base, status: "created", id: created.id, payload };
      return { ...base, status: "created", payload, warnings: [`The link was created but is not yet among ${issue}'s links, so its id is unknown`] };
    } catch (err) {
      // The link went in, so a failed read is a warning rather than an error that would invite a retry.
      return { ...base, status: "created", payload, warnings: [`The link was created but ${issue} could not be re-read for its id (${errorMessage(err)})`] };
    }
  }

  /** Removes a link between two issues, after reading it so the result says what went. A `dryRun` only reads it. */
  async deleteJiraIssueLink(linkId: string, opts: JiraIssueLinkWriteOptions = {}): Promise<JiraIssueLinkDeleteResult> {
    const path = linkPath(linkId.trim());
    const link = JiraIssueLinkSchema.parse(await this.request<unknown>("GET", path));
    const described = {
      id: link.id,
      type: link.type.name,
      sentence: jiraIssueLinkSentence(link),
      inwardIssue: link.inwardIssue?.key ?? "unknown",
      outwardIssue: link.outwardIssue?.key ?? "unknown",
    };
    if (opts.dryRun === true) return { status: "dry_run", ...described };
    await this.request<void>("DELETE", path);
    return { status: "deleted", ...described };
  }

  async getJiraSprint(sprintId: string | number): Promise<JiraSprint> {
    const data = await this.request<unknown>("GET", `/rest/agile/1.0/sprint/${encodeURIComponent(String(sprintId))}`);
    return JiraSprintSchema.parse(data);
  }

  async listJiraSprints(boardId?: string | number, opts: JiraSprintListOptions = {}): Promise<JiraSprintList> {
    const path = `/rest/agile/1.0/board/${encodeURIComponent(String(this.resolveBoardId(boardId)))}/sprint`;
    const maxResults = opts.maxResults ?? 50;
    const values: JiraSprint[] = [];
    let startAt = 0;
    let total: number | undefined;

    for (;;) {
      const data = await this.request<unknown>("GET", path, {
        query: { state: sprintStateQuery(opts.state), startAt, maxResults },
      });
      const page = JiraSprintListSchema.parse(data);
      values.push(...page.values);
      total = page.total;
      // Jira's agile endpoints are expected to send isLast, but fall back to a short-page check
      // in case a board's sprint list ever omits it, so this can't loop forever.
      if (page.isLast === true || page.values.length === 0 || page.values.length < maxResults) break;
      if (total !== undefined && values.length >= total) break;
      startAt += page.values.length;
    }

    return { values, total: total ?? values.length, isLast: true, startAt: 0, maxResults };
  }

  /**
   * Resolves a board-scoped argument against the configured default board, so callers can omit the
   * board id once `ATLASSIAN_JIRA_BOARD_ID` (or the constructor config) names one.
   */
  private resolveBoardId(boardId: string | number | undefined): string | number {
    const board = boardId ?? this.config.jiraBoardId;
    if (board === undefined) throw new Error("boardId is required; pass a board id or set ATLASSIAN_JIRA_BOARD_ID");
    return board;
  }

  /**
   * Returns the sprint a board is working in today, judged by its dates rather than its state alone:
   * Jira keeps a sprint active until someone closes it, so the earliest-started active sprint can be
   * one that ended weeks ago. Picks the active sprint whose dates cover today, then a future sprint
   * whose dates cover today, then the earliest-started active sprint; `expired` and `warnings` say
   * when the pick is stale, not started, or one of several. Throws when the board has neither an
   * active sprint nor a future one covering today.
   */
  async getCurrentJiraSprint(boardId?: string | number, opts: JiraCurrentSprintOptions = {}): Promise<JiraCurrentSprint> {
    const board = this.resolveBoardId(boardId);
    const list = await this.listJiraSprints(board, { state: ["active", "future"] });
    const current = selectCurrentJiraSprint(list.values, opts.now ?? new Date(), board);
    if (current === undefined) {
      throw new AtlassianError(`Board ${board} has no active sprint`, "NO_ACTIVE_SPRINT", 404);
    }
    return current;
  }

  async listJiraSprintIssues(sprintId: string | number, opts: JiraSprintIssueListOptions = {}): Promise<JiraSprintIssueList> {
    const path = `/rest/agile/1.0/sprint/${encodeURIComponent(String(sprintId))}/issue`;
    const maxResults = opts.maxResults ?? 50;
    const fields = opts.fields !== undefined && opts.fields.length > 0 ? opts.fields.join(",") : undefined;
    const issues: JiraIssue[] = [];
    let startAt = 0;
    let total: number | undefined;

    for (;;) {
      const data = await this.request<unknown>("GET", path, {
        query: { startAt, maxResults, fields },
      });
      const page = JiraSprintIssuePageSchema.parse(data);
      issues.push(...page.issues);
      total = page.total;
      if (page.isLast === true || page.issues.length === 0) break;
      if (total !== undefined && issues.length >= total) break;
      startAt += page.issues.length;
    }

    return { total: total ?? issues.length, issues };
  }

  /**
   * Sums story points across a sprint, splitting completed from committed by status category so
   * site-specific workflow status names do not have to be configured. Costs one paginated pass over
   * the sprint, requesting only the points field and status.
   */
  async getJiraSprintPoints(sprintId: string | number, opts: JiraSprintPointsOptions = {}): Promise<JiraSprintPoints> {
    const field = opts.pointsField ?? this.config.storyPointsField ?? DEFAULT_JIRA_STORY_POINTS_FIELD;
    const list = await this.listJiraSprintIssues(sprintId, { fields: [field, "status"] });

    let committed = 0;
    let completed = 0;
    let unestimated = 0;
    for (const issue of list.issues) {
      const points = issue.fields?.[field];
      if (typeof points !== "number" || !Number.isFinite(points)) {
        unestimated += 1;
        continue;
      }
      committed += points;
      if (isDoneIssue(issue)) completed += points;
    }

    return {
      field,
      committed: roundPoints(committed),
      completed: roundPoints(completed),
      issueCount: list.issues.length,
      unestimated,
    };
  }

  async createJiraSprint(input: CreateJiraSprintInput): Promise<JiraSprint> {
    const data = await this.request<unknown>("POST", "/rest/agile/1.0/sprint", {
      body: { ...input, originBoardId: Number(this.resolveBoardId(input.originBoardId)) },
    });
    return JiraSprintSchema.parse(data);
  }

  async updateJiraSprint(sprintId: string | number, input: UpdateJiraSprintInput): Promise<JiraSprint> {
    const data = await this.request<unknown>("POST", `/rest/agile/1.0/sprint/${encodeURIComponent(String(sprintId))}`, { body: input });
    return JiraSprintSchema.parse(data);
  }

  /** Permanently deletes a sprint. Jira moves the sprint's open issues to the backlog. */
  async deleteJiraSprint(sprintId: string | number): Promise<void> {
    await this.request<void>("DELETE", `/rest/agile/1.0/sprint/${encodeURIComponent(String(sprintId))}`);
  }

  /**
   * Moves issues into a sprint or the backlog, chunking into batches of at most
   * JIRA_SPRINT_ISSUE_MOVE_LIMIT since Jira's agile API rejects larger requests outright.
   * Stops at the first failing batch rather than pressing on, since the move is a set operation
   * and re-submitting the full issueKeys list after a partial failure is safe.
   */
  async moveJiraSprintIssues(input: MoveJiraSprintIssuesInput): Promise<JiraSprintIssueMoveResult> {
    const path = "targetSprintId" in input
      ? `/rest/agile/1.0/sprint/${encodeURIComponent(String(input.targetSprintId))}/issue`
      : "/rest/agile/1.0/backlog/issue";

    const batches: string[][] = [];
    for (let i = 0; i < input.issueKeys.length; i += JIRA_SPRINT_ISSUE_MOVE_LIMIT) {
      batches.push(input.issueKeys.slice(i, i + JIRA_SPRINT_ISSUE_MOVE_LIMIT));
    }

    let moved = 0;
    const failed: JiraSprintIssueMoveResult["failed"][number][] = [];
    for (const [batchIndex, issueKeys] of batches.entries()) {
      try {
        await this.request<void>("POST", path, { body: { issues: issueKeys } });
        moved += issueKeys.length;
      } catch (err) {
        failed.push({ batchIndex, issueKeys, error: err instanceof Error ? err.message : String(err) });
        break;
      }
    }

    return { batches: batches.length, moved, failed };
  }

  async addJiraAttachments(
    issueIdOrKey: string,
    files: readonly JiraAttachmentUpload[]
  ): Promise<JiraAttachment[]> {
    if (files.length === 0) {
      throw new AtlassianError("At least one file is required to upload an attachment", "NO_FILES", 400, null);
    }

    const body = new FormData();
    for (const file of files) body.append("file", toBlob(file), file.filename);

    const data = await this.request<unknown>(
      "POST",
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/attachments`,
      { body }
    );
    return JiraAttachmentListSchema.parse(data);
  }

  async getConfluencePage(pageId: string): Promise<ConfluencePage> {
    const data = await this.request<unknown>("GET", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}`);
    return ConfluencePageSchema.parse(data);
  }

  async deleteConfluencePage(pageId: string, opts: { purge?: boolean } = {}): Promise<void> {
    await this.request<void>("DELETE", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}`, {
      query: { purge: opts.purge },
    });
  }

  async uploadConfluenceAttachment(pageId: string, input: ConfluenceAttachmentUploadInput): Promise<ConfluenceAttachmentUploadResult> {
    const validPageId = requireNonEmpty(pageId, "pageId");
    const filename = requireNonEmpty(input.filename, "filename");
    const body = new FormData();
    body.set("file", input.file, filename);
    body.set("minorEdit", String(input.minorEdit ?? true));
    if (input.comment !== undefined) body.set("comment", input.comment);

    const data = await this.request<unknown>(
      input.createOnly ? "POST" : "PUT",
      `/wiki/rest/api/content/${encodeURIComponent(validPageId)}/child/attachment`,
      {
        body,
        headers: { "X-Atlassian-Token": "nocheck" },
      }
    );
    return ConfluenceAttachmentUploadResultSchema.parse(data);
  }

  // -------------------------------------------------------------------------------------------
  // Confluence pages

  private confluencePageUrl(page: ConfluencePage): string | undefined {
    const webui = page._links?.webui;
    if (webui === undefined) return undefined;
    const base = page._links?.base ?? new URL("/wiki", this.config.siteUrl).toString();
    return `${base.replace(/\/$/, "")}${webui}`;
  }

  private async readConfluencePage(pageId: string, opts: { bodyFormat?: "storage" | "atlas_doc_format"; draft?: boolean } = {}): Promise<ConfluencePage> {
    const data = await this.request<unknown>("GET", `/wiki/api/v2/pages/${encodeURIComponent(requireNonEmpty(pageId, "pageId"))}`, {
      query: { "body-format": opts.bodyFormat, "get-draft": opts.draft === true ? true : undefined },
    });
    return ConfluencePageSchema.parse(data);
  }

  private async getConfluenceSpaceById(spaceId: string): Promise<ConfluenceSpace> {
    const cached = this.spaceCache.get(spaceId);
    if (cached !== undefined) return cached;
    const space = ConfluenceSpaceSchema.parse(await this.request<unknown>("GET", `/wiki/api/v2/spaces/${encodeURIComponent(spaceId)}`));
    this.spaceCache.set(space.id, space);
    return space;
  }

  /** The space key for display; a lookup failure leaves it out rather than failing the read. */
  private async confluenceSpaceRef(spaceId: string | undefined): Promise<ConfluenceSpaceRef> {
    if (spaceId === undefined) return { id: "" };
    try {
      return { id: spaceId, key: (await this.getConfluenceSpaceById(spaceId)).key };
    } catch {
      return { id: spaceId };
    }
  }

  /** Resolves a space key or numeric id. Fails with `space_not_found` when it matches no visible space. */
  private async resolveConfluenceSpace(input: string): Promise<ConfluenceSpace> {
    const wanted = requireNonEmpty(input, "space");
    if (/^\d+$/.test(wanted)) {
      try {
        return await this.getConfluenceSpaceById(wanted);
      } catch (err) {
        if (err instanceof AtlassianNotFoundError) throw new AtlassianFieldError(`Space ${wanted} does not exist or is not visible to you`, "space_not_found", { space: wanted });
        throw err;
      }
    }
    const list = ConfluenceSpaceListSchema.parse(await this.request<unknown>("GET", "/wiki/api/v2/spaces", { query: { keys: wanted } }));
    const space = list.results.find((candidate) => candidate.key.toLowerCase() === wanted.toLowerCase());
    if (space === undefined) throw new AtlassianFieldError(`Space ${wanted} does not exist or is not visible to you`, "space_not_found", { space: wanted });
    this.spaceCache.set(space.id, space);
    return space;
  }

  /**
   * Reads a page with its body. Markdown (the default) is converted from ADF, with placeholders and
   * a `lossy` report for content markdown cannot carry. Over `maxChars` (12,000) the body is replaced
   * by the outline unless `full` is set. `sections` returns only the named sections.
   */
  async getConfluencePageContent(pageId: string, opts: ConfluencePageGetOptions = {}): Promise<ConfluencePageContent> {
    const format = opts.format ?? "markdown";
    if (format === "storage" && (opts.outline === true || (opts.sections?.length ?? 0) > 0)) {
      throw new AtlassianFieldError("Sections and the outline need --format markdown or adf; storage is returned whole", "invalid_request");
    }
    const page = await this.readConfluencePage(pageId, {
      bodyFormat: opts.meta === true ? undefined : format === "storage" ? "storage" : "atlas_doc_format",
      draft: opts.draft,
    });
    const base = {
      id: page.id,
      title: page.title ?? "",
      space: await this.confluenceSpaceRef(page.spaceId),
      status: page.status ?? "current",
      version: page.version?.number ?? 0,
      ...(page.parentId ? { parentId: page.parentId } : {}),
      ...(this.confluencePageUrl(page) !== undefined ? { url: this.confluencePageUrl(page) } : {}),
      format,
    };
    if (opts.meta === true) return { ...base, lossy: [] };

    if (format === "storage") {
      const storage = page.body?.storage?.value ?? "";
      return { ...base, body: storage, bodyChars: storage.length, lossy: [] };
    }

    const doc = parseAdfValue(page.body?.atlas_doc_format?.value);
    const converted = adfToMarkdown(doc);
    const bodyChars = format === "markdown" ? converted.markdown.length : JSON.stringify(doc).length;
    const result = { ...base, bodyChars, lossy: converted.lossy };

    if ((opts.sections?.length ?? 0) > 0) {
      const sections = (opts.sections ?? []).map((selector) => {
        const section = findAdfSection(doc, selector);
        const nodes = section.container.slice(section.start, section.end);
        const body = format === "markdown" ? adfToMarkdown(nodes).markdown : nodes;
        return { selector: section.selector, chars: format === "markdown" ? String(body).length : JSON.stringify(body).length, body };
      });
      return { ...result, sections };
    }
    if (opts.outline === true) return { ...result, outline: adfOutline(doc) };

    const threshold = opts.maxChars ?? CONFLUENCE_SIZE_GUARD;
    if (opts.full !== true && bodyChars > threshold) {
      return {
        ...result,
        outline: adfOutline(doc),
        guard: { threshold, hint: `body is ${bodyChars.toLocaleString("en-US")} chars; use --section "<heading>" or --full` },
      };
    }
    return { ...result, body: format === "markdown" ? converted.markdown : doc };
  }

  /**
   * CQL search over v1 `/rest/api/search`. `text` is a shorthand for `siteSearch ~ "..."` narrowed by
   * `space` and `type` (default `page`). Pages by cursor; `isLast` is false when more results exist.
   */
  async searchConfluence(opts: ConfluenceSearchOptions): Promise<ConfluenceSearchResult> {
    const cql = buildConfluenceCql(opts);
    const fields = opts.fields !== undefined && opts.fields.length > 0 ? opts.fields : CONFLUENCE_SEARCH_DEFAULT_FIELDS;
    const excerptMode = opts.excerpt ?? "short";
    const expand = ["content.space", ...(fields.includes("version") ? ["content.version"] : []), ...(fields.includes("ancestors") ? ["content.ancestors"] : [])];

    let data: unknown;
    try {
      data = await this.request<unknown>("GET", "/wiki/rest/api/search", {
        query: {
          cql,
          limit: opts.limit ?? 10,
          cursor: opts.cursor,
          excerpt: excerptMode === "none" ? "none" : "highlight",
          expand: expand.join(","),
        },
      });
    } catch (err) {
      if (err instanceof AtlassianError && err.statusCode === 400) throw new AtlassianFieldError(`Confluence rejected the CQL: ${err.message}`, "invalid_cql", { cql });
      throw err;
    }

    const page = ConfluenceSearchPageSchema.parse(data);
    const base = (page._links?.base ?? new URL("/wiki", this.config.siteUrl).toString()).replace(/\/$/, "");
    const results = page.results.map((hit) => searchHit(hit, fields, excerptMode, base));
    const nextCursor = cursorFrom(page._links?.next);
    return {
      cql,
      results,
      count: results.length,
      ...(page.totalSize !== undefined ? { total: page.totalSize } : {}),
      isLast: nextCursor === undefined,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  private async confluenceTitleExists(spaceKey: string, title: string): Promise<{ id?: string; url?: string } | undefined> {
    const found = await this.searchConfluence({
      cql: `space = "${cqlEscape(spaceKey)}" AND type = page AND title = "${cqlEscape(title)}"`,
      limit: 5,
      fields: ["id", "title", "url"],
      excerpt: "none",
    });
    const hit = found.results.find((result) => result.title?.trim().toLowerCase() === title.trim().toLowerCase());
    return hit === undefined ? undefined : { id: hit.id, url: hit.url };
  }

  private async confluenceAncestors(pageId: string): Promise<Array<{ id: string; title?: string }>> {
    const data = await this.request<unknown>("GET", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/ancestors`, { query: { limit: 10 } });
    const ancestors = ConfluenceAncestorListSchema.parse(data).results.filter((ancestor) => ancestor.type === undefined || ancestor.type === "page");
    const out: Array<{ id: string; title?: string }> = [];
    for (const ancestor of ancestors.slice(-10)) {
      try {
        out.push({ id: ancestor.id, title: (await this.readConfluencePage(ancestor.id)).title });
      } catch {
        out.push({ id: ancestor.id });
      }
    }
    return out;
  }

  /**
   * Creates a page under a parent (whose space it takes) or at the top of a space. A duplicate title
   * in the space is caught before the write. `dryRun` resolves placement and the body without writing.
   */
  async createConfluencePage(input: ConfluencePageCreateInput, opts: { dryRun?: boolean } = {}): Promise<ConfluencePageCreateResult> {
    const title = requireNonEmpty(input.title ?? "", "title").trim();
    const body = prepareConfluenceBody(input.body);

    let space: ConfluenceSpace;
    let parent: { id: string; title?: string } | undefined;
    if (input.parentId !== undefined && input.parentId.trim().length > 0) {
      let parentPage: ConfluencePage;
      try {
        parentPage = await this.readConfluencePage(input.parentId.trim());
      } catch (err) {
        if (err instanceof AtlassianNotFoundError) {
          throw new AtlassianFieldError(`Parent page ${input.parentId} is missing or not visible to you`, "parent_not_found", { parentId: input.parentId });
        }
        throw err;
      }
      if (parentPage.spaceId === undefined) throw new AtlassianFieldError(`Parent page ${input.parentId} reports no space`, "parent_not_found", { parentId: input.parentId });
      space = await this.getConfluenceSpaceById(parentPage.spaceId);
      parent = { id: parentPage.id, title: parentPage.title };
    } else if (input.space !== undefined && input.space.trim().length > 0) {
      space = await this.resolveConfluenceSpace(input.space);
    } else {
      throw new AtlassianFieldError("Provide a parent page or a space", "invalid_request");
    }

    const existing = await this.confluenceTitleExists(space.key, title);
    if (existing !== undefined) {
      throw new AtlassianFieldError(`A page titled "${title}" already exists in space ${space.key}`, "title_exists", { title, space: space.key, ...existing });
    }

    const plan = {
      title,
      pageStatus: input.draft === true ? "draft" : "current",
      space: { id: space.id, key: space.key },
      format: body.format,
      bodyChars: body.chars,
      ...(input.labels !== undefined && input.labels.length > 0 ? { labels: [...input.labels] } : {}),
    };

    if (opts.dryRun === true) {
      return {
        status: "dry_run",
        ...plan,
        ...(parent !== undefined ? { parent: { ...parent, ancestors: await this.confluenceAncestors(parent.id) } } : {}),
      };
    }

    let created: ConfluencePage;
    try {
      created = ConfluencePageSchema.parse(
        await this.request<unknown>("POST", "/wiki/api/v2/pages", {
          body: {
            spaceId: space.id,
            status: plan.pageStatus,
            title,
            ...(parent !== undefined ? { parentId: parent.id } : {}),
            body: { representation: body.representation, value: body.value },
          },
        })
      );
    } catch (err) {
      throw translateConfluenceCreateError(err, title, space.key);
    }

    const result: ConfluencePageCreateResult = {
      status: "created",
      ...plan,
      id: created.id,
      version: created.version?.number ?? 1,
      pageStatus: created.status ?? plan.pageStatus,
      ...(this.confluencePageUrl(created) !== undefined ? { url: this.confluencePageUrl(created) } : {}),
      ...(parent !== undefined ? { parent: { ...parent, ancestors: [] } } : {}),
    };

    if (input.labels !== undefined && input.labels.length > 0) {
      try {
        await this.request<unknown>("POST", `/wiki/rest/api/content/${encodeURIComponent(created.id)}/label`, {
          body: input.labels.map((name) => ({ prefix: "global", name })),
        });
      } catch (err) {
        // The page exists; reporting it with the failed labels stops a caller from creating it twice.
        return { ...result, status: "created_with_errors", failedLabels: [...input.labels], labelError: err instanceof Error ? err.message : String(err) };
      }
    }
    return result;
  }

  /** True when an unpublished draft exists. A failure to check counts as no draft. */
  private async confluenceDraftExists(pageId: string): Promise<boolean> {
    try {
      return (await this.readConfluencePage(pageId, { draft: true })).status === "draft";
    } catch {
      return false;
    }
  }

  /** New-editor pages carry the `editor` content property set to `v2`. */
  private async assertConfluenceNewEditor(pageId: string): Promise<void> {
    const data = await this.request<unknown>("GET", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/properties`, { query: { key: "editor" } });
    const property = ConfluencePropertyListSchema.parse(data).results.find((entry) => entry.key === "editor");
    if (property?.value !== "v2") {
      throw new AtlassianFieldError(
        `Page ${pageId} uses the legacy editor; an ADF write would convert it. Replace the whole body with --format storage instead`,
        "legacy_editor_page",
        { pageId, editor: property?.value ?? null }
      );
    }
  }

  /**
   * Edits a page. Targeted operations change only the affected ADF nodes; a whole-body replace needs
   * `expectVersion`. A stale version fails with `version_conflict`; a markdown write that would drop
   * content markdown cannot carry fails with `lossy_replace` unless `allowLossy` is set.
   */
  async editConfluencePage(pageId: string, input: ConfluencePageEditInput, opts: ConfluencePageEditOptions = {}): Promise<ConfluencePageEditResult> {
    const operation = input.operation;
    const title = input.title?.trim();
    if (operation === undefined && (title === undefined || title.length === 0)) {
      throw new AtlassianFieldError("Provide an edit: a section, append, prepend, find and replace, a body, or a title", "invalid_request");
    }
    if (operation?.kind === "replaceBody" && opts.expectVersion === undefined) {
      throw new AtlassianFieldError("Replacing the whole body requires the version you read (--expect-version)", "expect_version_required");
    }
    const bodyOf = operation !== undefined && "body" in operation ? operation.body : undefined;
    if (operation !== undefined && operation.kind !== "replaceBody" && bodyOf?.format === "storage") {
      throw new AtlassianFieldError("Targeted edits take a markdown or ADF body; storage is accepted only for a whole-body replace", "invalid_request");
    }

    if (operation === undefined && opts.expectVersion === undefined && opts.message === undefined) {
      return this.renameConfluencePage(pageId, title as string, opts);
    }
    return this.applyConfluenceEdit(pageId, input, opts, false);
  }

  private async renameConfluencePage(pageId: string, title: string, opts: ConfluencePageEditOptions): Promise<ConfluencePageEditResult> {
    const page = await this.readConfluencePage(pageId);
    const draft = await this.confluenceDraftExists(pageId);
    const current = page.version?.number ?? 0;
    const base = {
      id: page.id,
      title,
      previousVersion: current,
      operation: "title",
      ...(draft ? { draft: "exists" as const } : {}),
    };
    if (opts.dryRun === true) return { ...base, status: "dry_run", version: current + 1, url: this.confluencePageUrl(page) };

    const data = await this.request<unknown>("PUT", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}/title`, { body: { status: page.status ?? "current", title } });
    const updated = data === undefined ? page : ConfluencePageSchema.parse(data);
    return { ...base, status: "updated", version: updated.version?.number ?? current + 1, url: this.confluencePageUrl(updated) ?? this.confluencePageUrl(page) };
  }

  private async applyConfluenceEdit(pageId: string, input: ConfluencePageEditInput, opts: ConfluencePageEditOptions, retried: boolean): Promise<ConfluencePageEditResult> {
    const operation = input.operation;
    const storageReplace = operation?.kind === "replaceBody" && operation.body.format === "storage";
    const page = await this.readConfluencePage(pageId, { bodyFormat: storageReplace ? "storage" : "atlas_doc_format" });
    const current = page.version?.number ?? 0;
    if (opts.expectVersion !== undefined && opts.expectVersion !== current) {
      throw new AtlassianFieldError(`Page ${pageId} is at version ${current}, not ${opts.expectVersion}; re-read it before editing`, "version_conflict", {
        expected: opts.expectVersion,
        current,
      });
    }
    if (!storageReplace) await this.assertConfluenceNewEditor(pageId);
    const draft = await this.confluenceDraftExists(pageId);

    let representation: "atlas_doc_format" | "storage" = "atlas_doc_format";
    let value: string;
    let chars: { before: number; after: number };
    let section: string | undefined;
    let matches: number | undefined;
    let lossy: ConfluenceLossyItem[] = [];

    if (storageReplace && operation?.kind === "replaceBody") {
      const body = prepareConfluenceBody(operation.body);
      representation = "storage";
      value = body.value;
      chars = { before: (page.body?.storage?.value ?? "").length, after: body.value.length };
    } else {
      const doc = parseAdfValue(page.body?.atlas_doc_format?.value);
      let next: AdfDocument = doc;
      switch (operation?.kind) {
        case undefined:
          break;
        case "replaceSection": {
          const replaced = replaceAdfSection(doc, operation.section, prepareConfluenceBody(operation.body).blocks);
          next = replaced.doc;
          section = replaced.selector;
          lossy = lossyReplaced(replaced.removed);
          break;
        }
        case "append":
          next = appendAdfBlocks(doc, prepareConfluenceBody(operation.body).blocks);
          break;
        case "prepend":
          next = prependAdfBlocks(doc, prepareConfluenceBody(operation.body).blocks);
          break;
        case "findReplace": {
          const replaced = findReplaceAdf(doc, operation.find, operation.replace, operation.all === true);
          next = replaced.doc;
          matches = replaced.matches;
          break;
        }
        case "replaceBody": {
          const body = prepareConfluenceBody(operation.body);
          next = body.doc as AdfDocument;
          if (body.format === "markdown") lossy = adfLossyIn(doc);
          break;
        }
      }
      if (lossy.length > 0 && opts.allowLossy !== true) {
        throw new AtlassianFieldError(
          `This edit would remove content markdown cannot carry: ${formatLossy(lossy)}. Edit around it, or pass --allow-lossy`,
          "lossy_replace",
          { lost: lossy.map((item) => ({ kind: item.kind, count: item.count, ...(item.details ? { details: item.details } : {}) })) }
        );
      }
      value = JSON.stringify(next);
      chars = { before: adfToMarkdown(doc).markdown.length, after: adfToMarkdown(next).markdown.length };
    }

    const title = input.title?.trim() || page.title || "";
    const result = {
      id: page.id,
      title,
      previousVersion: current,
      operation: operation?.kind ?? "title",
      chars,
      ...(section !== undefined ? { section } : {}),
      ...(matches !== undefined ? { matches } : {}),
      ...(lossy.length > 0 ? { lossy: lossy.map((item) => ({ kind: item.kind, count: item.count })) } : {}),
      ...(draft ? { draft: "exists" as const } : {}),
      ...(retried ? { retried: true } : {}),
    };
    if (opts.dryRun === true) return { ...result, status: "dry_run", version: current + 1, url: this.confluencePageUrl(page) };

    let data: unknown;
    try {
      data = await this.request<unknown>("PUT", `/wiki/api/v2/pages/${encodeURIComponent(pageId)}`, {
        body: {
          id: page.id,
          status: page.status ?? "current",
          title,
          body: { representation, value },
          version: { number: current + 1, ...(opts.message !== undefined ? { message: opts.message } : {}) },
        },
      });
    } catch (err) {
      const failure = await this.classifyConfluenceWriteFailure(pageId, current, err);
      const retryable = operation === undefined || operation.kind === "append" || operation.kind === "prepend" || operation.kind === "findReplace";
      if (failure.code === "version_conflict" && !retried && opts.expectVersion === undefined && retryable) {
        return this.applyConfluenceEdit(pageId, input, opts, true);
      }
      throw failure;
    }
    const updated = data === undefined ? undefined : ConfluencePageSchema.safeParse(data);
    const written = updated?.success === true ? updated.data : undefined;
    return {
      ...result,
      status: "updated",
      version: written?.version?.number ?? current + 1,
      url: (written !== undefined ? this.confluencePageUrl(written) : undefined) ?? this.confluencePageUrl(page),
    };
  }

  /**
   * Sorts a failed page write into what the caller can act on. A 409 (or a 400 naming the version)
   * is a conflict only if the page actually moved on; otherwise it is the approval workflow or a
   * plain rejection. A network failure after sending means the outcome is unknown.
   */
  private async classifyConfluenceWriteFailure(pageId: string, readVersion: number, err: unknown): Promise<AtlassianFieldError> {
    if (!(err instanceof AtlassianError)) {
      return new AtlassianFieldError(
        `The write may or may not have reached Confluence: ${err instanceof Error ? err.message : String(err)}`,
        "write_outcome_unknown",
        { hint: `Re-read the page (version was ${readVersion}) before retrying` }
      );
    }
    const message = err.message;
    const suspicious = err.statusCode === 409 || (err.statusCode === 400 && /version/i.test(message));
    if (!suspicious) {
      if (err instanceof AtlassianFieldError) return err;
      const code = err instanceof AtlassianAuthError ? (err.statusCode === 403 ? "permission_denied" : "auth_error") : err instanceof AtlassianNotFoundError ? "not_found" : "write_rejected";
      return new AtlassianFieldError(message, code, err.details);
    }
    let current: number | undefined;
    try {
      current = (await this.readConfluencePage(pageId)).version?.number;
    } catch {
      current = undefined;
    }
    if (current !== undefined && current > readVersion) {
      return new AtlassianFieldError(`Page ${pageId} changed while editing (version ${readVersion} -> ${current})`, "version_conflict", {
        expected: readVersion,
        current,
      });
    }
    if (/approv/i.test(message)) {
      return new AtlassianFieldError(`The space requires approval before publishing: ${message}`, "approval_required", {
        hint: "Save the change as a draft and complete the approval workflow in Confluence",
      });
    }
    return new AtlassianFieldError(`Confluence rejected the write: ${message}`, "write_rejected", err.details);
  }
}
