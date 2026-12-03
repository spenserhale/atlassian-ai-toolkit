/** Jira issue links: matching a relation to a link type, the request payload, and the short form commands print. */
import { AtlassianFieldError } from "./errors.js";
import type {
  JiraIssueLink,
  JiraIssueLinkDirection,
  JiraIssueLinkPayload,
  JiraIssueLinkSummary,
  JiraIssueLinkType,
} from "./types.js";

export interface JiraLinkRelation {
  readonly type: JiraIssueLinkType;
  readonly direction: JiraIssueLinkDirection;
  /** The phrase for the direction, such as "is blocked by". */
  readonly relation: string;
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function typeChoices(types: readonly JiraIssueLinkType[]) {
  return types.map((type) => ({ id: type.id, name: type.name, outward: type.outward, inward: type.inward }));
}

function relationOf(type: JiraIssueLinkType, direction: JiraIssueLinkDirection): JiraLinkRelation {
  return { type, direction, relation: direction === "outward" ? type.outward : type.inward };
}

/**
 * Matches a relation against the site's link types. A type id or name reads in the outward direction
 * ("Blocks" means "blocks"); a phrase reads in its own direction, so "is blocked by" links the other
 * way round. A type whose two phrases are the same, such as "relates to", reads outward.
 */
export function resolveJiraLinkRelation(types: readonly JiraIssueLinkType[], relation: string): JiraLinkRelation {
  const wanted = normalize(relation);
  if (wanted.length === 0) {
    throw new AtlassianFieldError("Provide a link relation, such as \"relates to\" or \"blocks\"", "link_type_required", {
      linkTypes: typeChoices(types),
    });
  }

  const byName = types.find((type) => type.id === relation.trim()) ?? types.find((type) => normalize(type.name) === wanted);
  if (byName !== undefined) return relationOf(byName, "outward");

  const matches = new Map<string, JiraLinkRelation>();
  for (const type of types) {
    if (normalize(type.outward) === wanted) matches.set(type.id, relationOf(type, "outward"));
    else if (normalize(type.inward) === wanted) matches.set(type.id, relationOf(type, "inward"));
  }
  const found = [...matches.values()];
  if (found.length === 1) return found[0] as JiraLinkRelation;
  if (found.length > 1) {
    throw new AtlassianFieldError(`"${relation}" matches more than one link type; use the type name`, "link_type_ambiguous", {
      relation,
      candidates: typeChoices(found.map((match) => match.type)),
    });
  }
  throw new AtlassianFieldError(`"${relation}" is not a link type or link phrase on this site`, "link_type_not_found", {
    relation,
    linkTypes: typeChoices(types),
  });
}

/** Jira's body reads "<inwardIssue> <outward phrase> <outwardIssue>", so an inward relation swaps the two. */
export function buildJiraIssueLinkPayload(typeId: string, issue: string, direction: JiraIssueLinkDirection, target: string): JiraIssueLinkPayload {
  const [from, to] = direction === "outward" ? [issue, target] : [target, issue];
  return { type: { id: typeId }, inwardIssue: { key: from }, outwardIssue: { key: to } };
}

function nameOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const name = (value as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/** A link from an issue's `issuelinks` field, as read from that issue. */
export function summarizeJiraIssueLink(link: JiraIssueLink): JiraIssueLinkSummary {
  const direction: JiraIssueLinkDirection = link.outwardIssue !== undefined ? "outward" : "inward";
  const other = link.outwardIssue ?? link.inwardIssue;
  const summary = other?.fields?.summary;
  const status = nameOf(other?.fields?.status);
  return {
    id: link.id,
    type: link.type.name,
    direction,
    relation: direction === "outward" ? link.type.outward : link.type.inward,
    issue: {
      key: other?.key ?? "unknown",
      ...(typeof summary === "string" ? { summary } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  };
}

/** A standalone link in words, read from its outward side: "DMP-1 blocks DMP-2". */
export function jiraIssueLinkSentence(link: JiraIssueLink): string {
  return `${link.inwardIssue?.key ?? "unknown"} ${link.type.outward} ${link.outwardIssue?.key ?? "unknown"}`;
}
