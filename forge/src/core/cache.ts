import { z } from "zod";
import {
  AccountIdSchema,
  CHANGE_KINDS,
  CI_STATES,
  FORGE_KINDS,
  MERGE_METHODS,
  PrKeySchema,
  REVIEWS,
  ROLES,
} from "./model";
import type { AccountId, Detail, Listing, Run } from "./model";
import { sorted } from "./sorted";

/**
 * What an account showed, kept across restarts in `localStorage`: one value
 * per account, under Herdr's 1 MiB limit per value. Written by forge only,
 * but by any older build too: a value this build cannot parse is no cache.
 */
export interface AccountCache {
  readonly listing: Entry<Listing> | null;
  /** What the Actions tab lists; `null` where the forge has none yet. */
  readonly runs: Entry<readonly Run[]> | null;
  readonly details: readonly Entry<Detail>[];
  /** Job logs, their last lines. */
  readonly logs: readonly Entry<string>[];
}

/** A store entry as it was loaded. */
export interface Entry<V> {
  readonly key: string;
  readonly signature: string;
  readonly at: number;
  readonly value: V;
}

export const EMPTY_CACHE: AccountCache = {
  listing: null,
  runs: null,
  details: [],
  logs: [],
};

export const CACHE_PREFIX = "forge.cache.";

/** Where `account`'s cache lives in `localStorage`. */
export const cacheKey = (account: AccountId): string => `${CACHE_PREFIX}${account}`;

/** Under Herdr's 1 MiB per `localStorage` value, as `stored` counts it. */
export const CACHE_MAX_BYTES = 1_000_000;

const FORMAT = 1;

const RepoSchema = z.object({ host: z.string(), path: z.string() });
const CiSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("known"), state: z.enum(CI_STATES), url: z.string() }),
]);
const PrRefFields = {
  key: PrKeySchema,
  id: z.string(),
  number: z.number(),
  forge: z.enum(FORGE_KINDS),
  repo: RepoSchema,
  title: z.string(),
};

// Typed by the model: a field added there fails to compile until added here.
const ListingSchema: z.ZodType<Listing> = z.object({
  prs: z.array(
    z.object({
      ...PrRefFields,
      account: AccountIdSchema,
      url: z.string(),
      author: z.string(),
      draft: z.boolean(),
      head: z.object({ repo: RepoSchema.nullable(), branch: z.string(), sha: z.string() }),
      base: z.string(),
      review: z.enum(REVIEWS),
      mergeable: z.enum(["clean", "conflicts", "blocked", "behind", "unknown"]),
      ci: CiSchema,
      roles: z.array(z.enum(ROLES)),
      mergeMethods: z.array(z.enum(MERGE_METHODS)),
      autoMerge: z.boolean(),
      size: z
        .object({ additions: z.number(), deletions: z.number(), files: z.number() })
        .nullable(),
      updatedAt: z.string(),
      unread: z.number(),
    }),
  ),
  inbox: z.array(
    z.object({
      id: z.string(),
      account: AccountIdSchema,
      title: z.string(),
      reason: z.string(),
      repo: RepoSchema,
      subject: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("pr"), key: PrKeySchema, url: z.string() }),
        z.object({ kind: z.literal("other"), url: z.string() }),
      ]),
      updatedAt: z.string(),
    }),
  ),
  branches: z.array(
    z.object({
      ref: z.object({ repo: RepoSchema, branch: z.string() }),
      url: z.string(),
      ci: CiSchema,
    }),
  ),
  restacks: z.array(
    z.object({
      child: PrKeySchema,
      childSha: z.string(),
      parent: z.object({
        key: PrKeySchema,
        number: z.number(),
        forge: z.enum(FORGE_KINDS),
        branch: z.string(),
        sha: z.string(),
        base: z.string(),
        state: z.enum(["merged", "closed"]),
      }),
    }),
  ),
  merged: z.array(z.object(PrRefFields)),
});

const CommentSchema = z.object({
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string(),
});

const RunOriginFields = {
  id: z.number(),
  workflowId: z.string(),
  event: z.string(),
  createdAt: z.string(),
  firstAttempt: z.boolean(),
  url: z.string(),
};

const RunSchema: z.ZodType<Run> = z.object({
  ...RunOriginFields,
  head: z.string(),
  workflow: z.string(),
  state: z.enum(CI_STATES),
  updatedAt: z.string(),
});

const DetailSchema: z.ZodType<Detail> = z.object({
  body: z.string().nullable(),
  discussions: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("comment"), id: z.string(), comment: CommentSchema }),
      z.object({
        kind: z.literal("review"),
        id: z.string(),
        verdict: z.enum(["approved", "changes_requested", "commented", "dismissed"]),
        comment: CommentSchema,
      }),
      z.object({
        kind: z.literal("thread"),
        id: z.string(),
        path: z.string(),
        line: z.number().nullable(),
        resolved: z.boolean(),
        comments: z.tuple([CommentSchema], CommentSchema),
      }),
    ]),
  ),
  jobs: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      group: z.string().nullable(),
      stage: z.string().nullable(),
      state: z.enum(CI_STATES),
      url: z.string(),
      control: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("run"),
          repo: RepoSchema,
          runId: z.number(),
          jobId: z.number(),
          playable: z.boolean(),
        }),
        z.object({ kind: z.literal("trigger"), runId: z.number() }),
        z.object({ kind: z.literal("external") }),
      ]),
      time: z.object({ startedAt: z.string(), endedAt: z.string().nullable() }).nullable(),
    }),
  ),
  runs: z.array(z.object(RunOriginFields)),
  rules: z
    .object({ checks: z.union([z.number(), z.array(z.string())]), threads: z.boolean() })
    .nullable(),
  changes: z.array(z.enum(CHANGE_KINDS)),
});

const entry = <V>(value: z.ZodType<V>) =>
  z.object({ key: z.string(), signature: z.string(), at: z.number(), value });

const CacheSchema = z.object({
  format: z.literal(FORMAT),
  listing: entry(ListingSchema).nullable(),
  runs: entry(z.array(RunSchema)).nullable(),
  details: z.array(entry(DetailSchema)),
  logs: z.array(entry(z.string())),
});

/** The cache in `text`; none when absent, unreadable or from another format. */
export function parseCache(text: string | null): AccountCache {
  if (text === null) return EMPTY_CACHE;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return EMPTY_CACHE;
  }
  const parsed = CacheSchema.safeParse(value);
  if (!parsed.success) return EMPTY_CACHE;
  const { listing, runs, details, logs } = parsed.data;
  return { listing, runs, details, logs };
}

/** How many bytes `text` takes in UTF-8, as Herdr counts its limit. */
export function utf8Bytes(text: string): number {
  // Counting each character of a whole cache overruns Herdr's 500 ms per task
  // on a busy machine, so the ASCII, nearly all of it, is counted at once.
  const wide = text.replaceAll(/[\0-\u007F]+/g, "");
  let bytes = text.length - wide.length;
  for (const char of wide) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x800 ? 2 : code < 0x1_00_00 ? 3 : 4;
  }
  return bytes;
}

/**
 * The bytes Herdr counts for `value` written as text: it keeps the text as a
 * JSON string, so every quote, backslash and newline is escaped once more.
 */
export const stored = (value: unknown): number =>
  utf8Bytes(JSON.stringify(JSON.stringify(value))) - 2;

/**
 * `cache` as stored, within `max` bytes: details, then logs, are kept newest
 * first while they fit. `null` when the listing and runs alone do not fit.
 */
export function cacheText(cache: AccountCache, max: number = CACHE_MAX_BYTES): string | null {
  const { listing, runs } = cache;
  let room = max - stored({ format: FORMAT, listing, runs, details: [], logs: [] });
  if (room < 0) return null;
  const fitting = <V>(entries: readonly Entry<V>[]): Entry<V>[] => {
    const kept: Entry<V>[] = [];
    for (const one of sorted([...entries], (a, b) => b.at - a.at)) {
      // The entry, and the comma before it.
      const size = stored(one) + 1;
      if (size > room) continue;
      room -= size;
      kept.push(one);
    }
    return kept;
  };
  const details = fitting(cache.details);
  const logs = fitting(cache.logs);
  return JSON.stringify({ format: FORMAT, listing, runs, details, logs });
}
