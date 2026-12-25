import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  CACHE_MAX_BYTES,
  EMPTY_CACHE,
  cacheKey,
  cacheText,
  parseCache,
  stored,
  utf8Bytes,
} from "../src/core/cache";
import type { AccountCache, Entry } from "../src/core/cache";
import type { Detail, Listing, Mergeable, Restack, Run, Verdict } from "../src/core/model";
import { MAIN, REPO, gh, listing, pr, stackPr } from "./rows";

const LISTING: Listing = {
  ...listing(
    [pr(1), stackPr(2, "b1", { head: { repo: null, branch: "b2", sha: "s2" } })],
    [MAIN],
    [
      {
        id: "n1",
        account: gh.id,
        title: "Title",
        reason: "mention",
        repo: REPO,
        subject: { kind: "pr", key: pr(1).key, url: "https://github.com/org/repo/pull/1" },
        updatedAt: "2026-12-01T12:00:00Z",
      },
    ],
  ),
  merged: [{ key: pr(3).key, id: "id3", number: 3, forge: "github", repo: REPO, title: "T" }],
};

const comment = { author: "me", body: "Hi", createdAt: "2026-12-01T12:00:00Z", url: "u" };
const DETAIL: Detail = {
  body: "Body",
  runs: [
    {
      id: 1,
      workflowId: "W1",
      event: "push",
      createdAt: "2026-12-01T10:00:00Z",
      firstAttempt: true,
      state: "failure",
      url: "https://run",
    },
  ],
  rules: { checks: ["build"], threads: true },
  changes: ["auto_merge", "draft"],
  discussions: [
    { kind: "comment", id: "c1", comment },
    { kind: "review", id: "r1", verdict: "approved", comment },
    { kind: "thread", id: "t1", path: "a.ts", line: null, resolved: true, comments: [comment] },
  ],
  jobs: [
    {
      id: "j1",
      name: "build",
      group: "CI",
      stage: null,
      state: "failure",
      url: "u",
      time: null,
      control: { kind: "run", repo: REPO, runId: 1, jobId: 2, playable: false },
    },
    {
      id: "j2",
      name: "lint",
      group: null,
      stage: null,
      state: "success",
      url: "u",
      time: null,
      control: { kind: "external" },
    },
  ],
};

const at = <V>(key: string, when: number, value: V): Entry<V> => ({
  key,
  signature: "s",
  at: when,
  value,
});

const RUN: Run = {
  id: 1,
  workflowId: "W1",
  event: "push",
  createdAt: "2026-12-01T10:00:00Z",
  firstAttempt: true,
  url: "https://run",
  head: pr(1).key,
  workflow: "CI",
  state: "running",
  updatedAt: "2026-12-01T10:05:00Z",
};

const CACHE: AccountCache = {
  listing: at("gh", 1, LISTING),
  runs: at("gh", 1, [RUN]),
  details: [at(pr(1).key, 2, DETAIL)],
  logs: [at(`${pr(1).key}\0j1`, 3, "line 1\nline 2")],
};

const withListing = (fields: Partial<Listing>): AccountCache => ({
  ...CACHE,
  listing: at("gh", 1, { ...LISTING, ...fields }),
});
const withDetail = (fields: Partial<Detail>): AccountCache => ({
  ...CACHE,
  details: [at(pr(1).key, 2, { ...DETAIL, ...fields })],
});
const restack = (state: Restack["parent"]["state"]): Restack => ({
  child: pr(2).key,
  childSha: "s2",
  parent: {
    key: pr(1).key,
    number: 1,
    forge: "github",
    branch: "b1",
    sha: "s1",
    base: "main",
    state,
  },
});
const MERGEABLES: readonly Mergeable[] = ["clean", "conflicts", "blocked", "behind", "unknown"];
const VERDICTS: readonly Verdict[] = ["approved", "changes_requested", "commented", "dismissed"];

describe("parseCache", () => {
  test("reads what cacheText wrote", () => {
    expect(parseCache(cacheText(CACHE))).toEqual(CACHE);
  });

  test.each<[string, AccountCache]>([
    ...MERGEABLES.map((mergeable): [string, AccountCache] => [
      `a PR ${mergeable}`,
      withListing({ prs: [pr(1, { mergeable })] }),
    ]),
    ["a PR without CI", withListing({ prs: [pr(1, { ci: { kind: "none" } })] })],
    [
      "an inbox item outside a PR",
      withListing({
        inbox: [
          {
            id: "n2",
            account: gh.id,
            title: "Issue",
            reason: "mention",
            repo: REPO,
            subject: { kind: "other", url: "https://github.com/org/repo/issues/2" },
            updatedAt: "2026-12-01T12:00:00Z",
          },
        ],
      }),
    ],
    [
      "a PR's size",
      withListing({ prs: [pr(1, { size: { additions: 1, deletions: 2, files: 3 } })] }),
    ],
    ["rules that ask for a whole run", withDetail({ rules: { checks: 42, threads: false } })],
    [
      "a job of a stage that starts another run",
      withDetail({
        jobs: DETAIL.jobs.map((job) => ({
          ...job,
          stage: "deploy",
          control: { kind: "logless", runId: 1 },
        })),
      }),
    ],
    [
      "when a job ran",
      withDetail({
        jobs: DETAIL.jobs.map((job) => ({
          ...job,
          time: { startedAt: "2026-12-01T10:00:00Z", endedAt: null },
        })),
      }),
    ],
    ["an account without runs", { ...CACHE, runs: null }],
    ["a restack after a merge", withListing({ restacks: [restack("merged")] })],
    ["a restack after a close", withListing({ restacks: [restack("closed")] })],
    ...VERDICTS.map((verdict): [string, AccountCache] => [
      `a review ${verdict}`,
      withDetail({ discussions: [{ kind: "review", id: "r1", verdict, comment }] }),
    ]),
    [
      "a thread of two comments",
      withDetail({
        discussions: [
          {
            kind: "thread",
            id: "t1",
            path: "a.ts",
            line: 3,
            resolved: false,
            comments: [comment, comment],
          },
        ],
      }),
    ],
  ])("keeps %s", (_label, cache) => {
    expect(parseCache(cacheText(cache))).toEqual(cache);
  });

  test.each([
    ["nothing", null],
    ["text that is not JSON", "{"],
    ["another format", JSON.stringify({ ...CACHE, format: 2 })],
    ["no format", JSON.stringify(CACHE)],
    ["a PR missing a field", (cacheText(CACHE) ?? "").replace('"draft":false,', "")],
  ])("no cache from %s", (_label, text) => {
    expect(parseCache(text)).toEqual(EMPTY_CACHE);
  });

  test("keys each account apart", () => {
    expect(cacheKey(gh.id)).toBe("forge.cache.gh");
  });
});

describe("utf8Bytes", () => {
  test.each([
    ["", 0],
    ["abc", 3],
    ["é", 2],
    ["€", 3],
    ["😀", 4],
    ["a😀é", 7],
    ["\u007F", 1],
    ["\u0080", 2],
    ["\u07FF", 2],
    ["\u0800", 3],
    ["\uFFFF", 3],
    ["\u{10000}", 4],
  ])("%p takes %i bytes", (text, bytes) => {
    expect(utf8Bytes(text)).toBe(bytes);
  });

  test("agrees with an encoder", () => {
    const encoder = new TextEncoder();
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (text) => {
        expect(utf8Bytes(text)).toBe(encoder.encode(text).length);
      }),
    );
  });
});

const sized = (bytes: number, when: number): Entry<string> =>
  at(`k${when}`, when, "x".repeat(bytes));
/** What Herdr counts for a value written as `text`. */
const storedSize = (text: string | null): number => utf8Bytes(JSON.stringify(text ?? "")) - 2;
const kept = (cache: AccountCache, max: number): string[] =>
  parseCache(cacheText(cache, max)).logs.map((one) => one.key);

describe("cacheText", () => {
  const base = storedSize(cacheText({ ...EMPTY_CACHE, listing: CACHE.listing }));

  test("stays under Herdr's 1 MiB", () => {
    expect(CACHE_MAX_BYTES).toBeLessThan(1024 * 1024);
  });

  test("keeps the newest entries that fit, and the listing", () => {
    const cache = {
      ...EMPTY_CACHE,
      listing: CACHE.listing,
      logs: [sized(100, 1), sized(100, 3), sized(100, 2)],
    };
    const entry = stored(sized(100, 1)) + 1;
    expect(kept(cache, base + 3 * entry)).toEqual(["k3", "k2", "k1"]);
    expect(kept(cache, base + 2 * entry)).toEqual(["k3", "k2"]);
    expect(kept(cache, base + 2 * entry - 1)).toEqual(["k3"]);
    expect(kept(cache, base)).toEqual([]);
  });

  test("keeps details before logs", () => {
    const text = cacheText(CACHE, storedSize(cacheText(CACHE)) - 1);
    expect(parseCache(text)).toEqual({ ...CACHE, logs: [] });
  });

  test("counts what Herdr counts: escapes cost twice", () => {
    // JSON writes 6 characters; the store escapes its 2 quotes and backslash again.
    expect(stored("a\nb")).toBe(9);
    const lines = at("k1", 1, 'a\nb"c');
    const text = cacheText({ ...EMPTY_CACHE, listing: CACHE.listing, logs: [lines] }) ?? "";
    expect(stored(JSON.parse(text))).toBe(storedSize(text));
  });

  test("a smaller older entry still fits after a big one does not", () => {
    const cache = { ...EMPTY_CACHE, logs: [sized(1000, 2), sized(10, 1)] };
    expect(kept(cache, 200)).toEqual(["k1"]);
  });

  test("never writes more than asked", () => {
    fc.assert(
      fc.property(fc.array(fc.nat(500)), fc.nat(5000), (sizes, max) => {
        const cache = { ...EMPTY_CACHE, logs: sizes.map((size, index) => sized(size, index)) };
        const text = cacheText(cache, max);
        return text === null || storedSize(text) <= max;
      }),
    );
  });

  test("nothing when the listing and runs alone do not fit", () => {
    const alone = { ...EMPTY_CACHE, listing: CACHE.listing };
    const withRuns = storedSize(cacheText({ ...alone, runs: CACHE.runs }));
    expect(cacheText(alone, base)).not.toBeNull();
    expect(cacheText(alone, base - 1)).toBeNull();
    expect(parseCache(cacheText(CACHE, withRuns))).toEqual({ ...CACHE, details: [], logs: [] });
    expect(cacheText(CACHE, withRuns - 1)).toBeNull();
  });
});
