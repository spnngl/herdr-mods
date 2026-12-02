import { describe, expect, test } from "bun:test";
import fixture from "./fixtures/github/list.json";
import { github, graphqlUrl } from "../src/core/forges/github";
import { ROLES } from "../src/core/model";
import type { Role } from "../src/core/model";
import type { Http, HttpRequest } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh");
const ALL = { roles: ROLES, inbox: true };

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

const sent = (request: HttpRequest): Sent => ({
  method: request.method,
  url: request.url,
  body: request.body === undefined ? null : JSON.parse(request.body),
});

/** An `Http` that answers each request from `route` and records them. */
function server(route: (request: Sent) => { status: number; text: string }) {
  const seen: Sent[] = [];
  const http: Http = async (request) => {
    seen.push(sent(request));
    return ok(route(sent(request)));
  };
  return { http, seen };
}

const json = (body: unknown, status = 200) => ({ status, text: JSON.stringify(body) });

/** A PR as the `nodes` query returns it; `fields` override the defaults. */
function prNode(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    number: Number(id.replace(/\D/g, "")) || 1,
    title: `PR ${id}`,
    url: `https://github.com/Org/Repo/pull/${id}`,
    isDraft: false,
    updatedAt: "2026-12-01T10:00:00Z",
    author: { login: "me" },
    repository: {
      nameWithOwner: "Org/Repo",
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
    },
    headRepository: { nameWithOwner: "Me/Repo" },
    headRefName: "feature",
    headRefOid: "abc",
    baseRefName: "main",
    reviewDecision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    ...fields,
  };
}

const QUALIFIERS: Readonly<Record<Role, string>> = {
  author: "author:@me",
  reviewer: "review-requested:@me",
  assignee: "assignee:@me",
  mentioned: "mentions:@me",
};
const roleOf = (q: string): Role | undefined => ROLES.find((role) => q.endsWith(QUALIFIERS[role]));

interface Forge {
  /** Pages of ids per role. */
  readonly searches?: Partial<Record<Role, readonly (readonly string[])[]>>;
  readonly nodes?: Readonly<Record<string, unknown>>;
  /** Pages of notifications. */
  readonly inbox?: readonly (readonly unknown[])[];
}

const GraphqlBody = (body: unknown) => {
  if (typeof body !== "object" || body === null || !("query" in body) || !("variables" in body)) {
    throw new Error("not a GraphQL body");
  }
  const { query, variables } = body;
  if (typeof query !== "string" || typeof variables !== "object" || variables === null)
    throw new Error("bad body");
  return { query, variables: new Map(Object.entries(variables)) };
};

/** A fake github.com that serves `forge`. */
function fakeGithub(forge: Forge) {
  return server((request) => {
    if (request.url.startsWith("https://api.github.com/notifications?")) {
      const page = Number(new URL(request.url).searchParams.get("page"));
      return json(forge.inbox?.[page - 1] ?? []);
    }
    const { query, variables } = GraphqlBody(request.body);
    if (query.includes("search(")) {
      const role = roleOf(String(variables.get("q")));
      const pages = role === undefined ? [] : (forge.searches?.[role] ?? [[]]);
      const after = variables.get("after");
      const index = after === null ? 0 : Number(after);
      const ids = pages[index] ?? [];
      return json({
        data: {
          search: {
            pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) },
            nodes: ids.map((id) => ({ id })),
          },
        },
      });
    }
    const ids = variables.get("ids");
    if (!Array.isArray(ids)) throw new Error("no ids");
    return json({ data: { nodes: ids.map((id) => forge.nodes?.[String(id)] ?? null) } });
  });
}

/** Answers each request with its recorded response. */
const replay = () =>
  server((request) => {
    const exchange = fixture.find((recorded) => Bun.deepEquals(recorded.request, request));
    if (exchange === undefined) throw new Error(`not recorded: ${JSON.stringify(request)}`);
    return json(exchange.response.body, exchange.response.status);
  });

/** The one PR the fake lists, its node built from `fields`. */
async function mapped(fields: Record<string, unknown>) {
  const { http } = fakeGithub({
    searches: { author: [["x1"]] },
    nodes: { x1: prNode("x1", fields) },
  });
  const listing = await github.list(gh, http, { roles: ["author"], inbox: false });
  const pr = listing.ok ? listing.value.prs[0] : undefined;
  if (pr === undefined) throw new Error("no PR");
  return pr;
}

const notification = (id: string, type: string, url: string | null) => ({
  id,
  reason: "review_requested",
  updated_at: "2026-12-01T09:00:00Z",
  unread: true,
  subject: { title: `About ${id}`, type, url },
  repository: { full_name: "Org/Repo", html_url: "https://github.com/Org/Repo" },
});

const fullPage = (n: number) =>
  Array.from({ length: 50 }, (_, i) => notification(`${n}-${i}`, "Issue", null));

const failing = (answer: { status: number; text: string }) => server(() => answer).http;

const down: Http = async () => err({ kind: "network", message: "down" });

describe("list, from the recorded fixture", () => {
  test("parses a real answer into pull requests", async () => {
    const listing = await github.list(gh, replay().http, ALL);
    expect(listing).toMatchSnapshot();
  });
});

describe("list", () => {
  test("runs one search per role, then fetches each PR once with every role that found it", async () => {
    const { http, seen } = fakeGithub({
      searches: { author: [["a1", "b2"]], reviewer: [["b2"]], mentioned: [["b2"]] },
      nodes: { a1: prNode("a1"), b2: prNode("b2") },
    });
    const listing = await github.list(gh, http, { roles: ROLES, inbox: false });
    if (!listing.ok) throw new Error("failed");
    expect(listing.value.prs.map((pr) => [pr.id, pr.roles])).toEqual([
      ["a1", ["author"]],
      ["b2", ["author", "reviewer", "mentioned"]],
    ]);
    expect(
      seen.filter((request) => JSON.stringify(request.body).includes("nodes(ids")),
    ).toHaveLength(1);
    expect(seen.some((request) => request.url.includes("notifications"))).toBe(false);
  });

  test("searches open, unarchived PRs", async () => {
    const { http, seen } = fakeGithub({});
    await github.list(gh, http, { roles: ["reviewer"], inbox: false });
    expect(seen.map((request) => GraphqlBody(request.body).variables.get("q"))).toEqual([
      "is:pr is:open archived:false review-requested:@me",
    ]);
  });

  test("follows search pages, at most 4", async () => {
    const pages = [["p1"], ["p2"], ["p3"], ["p4"], ["p5"]];
    const nodes = Object.fromEntries(pages.flat().map((id) => [id, prNode(id)]));
    const { http } = fakeGithub({ searches: { author: pages }, nodes });
    const listing = await github.list(gh, http, { roles: ["author"], inbox: false });
    expect(listing.ok && listing.value.prs.map((pr) => pr.id)).toEqual(["p1", "p2", "p3", "p4"]);
  });

  test("fetches PRs 10 at a time and skips the ones gone since the search", async () => {
    const ids = Array.from({ length: 23 }, (_, i) => `n${i + 1}`);
    const nodes = Object.fromEntries(ids.filter((id) => id !== "n5").map((id) => [id, prNode(id)]));
    const { http, seen } = fakeGithub({ searches: { author: [ids] }, nodes });
    const listing = await github.list(gh, http, { roles: ["author"], inbox: false });
    const chunks = seen.flatMap((request) => {
      const asked = GraphqlBody(request.body).variables.get("ids");
      return Array.isArray(asked) ? [asked.length] : [];
    });
    expect(chunks).toEqual([10, 10, 3]);
    expect(listing.ok && listing.value.prs).toHaveLength(22);
  });

  test("maps a PR", async () => {
    const { http } = fakeGithub({ searches: { author: [["x7"]] }, nodes: { x7: prNode("x7") } });
    const listing = await github.list(gh, http, { roles: ["author"], inbox: false });
    expect<unknown>(listing.ok && listing.value.prs[0]).toEqual({
      key: "gh:org/repo!7",
      account: "gh",
      id: "x7",
      number: 7,
      title: "PR x7",
      url: "https://github.com/Org/Repo/pull/x7",
      author: "me",
      draft: false,
      repo: { host: "github.com", path: "org/repo" },
      head: { repo: { host: "github.com", path: "me/repo" }, branch: "feature", sha: "abc" },
      base: "main",
      review: "none",
      mergeable: "clean",
      ci: { kind: "known", state: "success", url: "https://github.com/Org/Repo/pull/x7/checks" },
      roles: ["author"],
      mergeMethods: ["merge", "rebase"],
      updatedAt: "2026-12-01T10:00:00Z",
      unread: 0,
    });
  });

  test("names a deleted author ghost, and takes the base repo for a deleted fork", async () => {
    const pr = await mapped({ author: null, headRepository: null });
    expect([pr.author, pr.head.repo]).toEqual(["ghost", { host: "github.com", path: "org/repo" }]);
  });

  test.each([
    [null, { kind: "none" }],
    [{ state: "SUCCESS" }, "success"],
    [{ state: "FAILURE" }, "failure"],
    [{ state: "ERROR" }, "failure"],
    [{ state: "PENDING" }, "running"],
    [{ state: "EXPECTED" }, "queued"],
    [{ state: "SOMETHING_NEW" }, "neutral"],
  ])("maps the CI rollup %j to %j", async (statusCheckRollup, state) => {
    const pr = await mapped({ commits: { nodes: [{ commit: { statusCheckRollup } }] } });
    expect<unknown>(pr.ci).toEqual(
      typeof state === "string"
        ? { kind: "known", state, url: "https://github.com/Org/Repo/pull/x1/checks" }
        : state,
    );
  });

  test("has no CI without a commit", async () => {
    expect((await mapped({ commits: { nodes: [] } })).ci).toEqual({ kind: "none" });
  });

  test.each([
    [null, "none"],
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["REVIEW_REQUIRED", "required"],
    ["SOMETHING_NEW", "none"],
  ])("maps the review decision %j to %j", async (reviewDecision, review) => {
    expect<unknown>((await mapped({ reviewDecision })).review).toBe(review);
  });

  test.each([
    ["CONFLICTING", "CLEAN", "conflicts"],
    ["MERGEABLE", "CLEAN", "clean"],
    ["MERGEABLE", "HAS_HOOKS", "clean"],
    ["MERGEABLE", "UNSTABLE", "clean"],
    ["UNKNOWN", "DIRTY", "conflicts"],
    ["MERGEABLE", "BEHIND", "behind"],
    ["MERGEABLE", "BLOCKED", "blocked"],
    ["MERGEABLE", "DRAFT", "blocked"],
    ["UNKNOWN", "UNKNOWN", "unknown"],
    ["MERGEABLE", "SOMETHING_NEW", "unknown"],
  ])(
    "maps mergeable %s and merge state %s to %s",
    async (mergeable, mergeStateStatus, expected) => {
      expect<unknown>((await mapped({ mergeable, mergeStateStatus })).mergeable).toBe(expected);
    },
  );

  test.each([
    [
      [true, true, true],
      ["merge", "squash", "rebase"],
    ],
    [[false, true, false], ["squash"]],
    [[false, false, false], []],
  ])("offers the merge methods the repo allows: %j", async ([merge, squash, rebase], methods) => {
    const repository = {
      nameWithOwner: "Org/Repo",
      mergeCommitAllowed: merge,
      squashMergeAllowed: squash,
      rebaseMergeAllowed: rebase,
    };
    expect<unknown>((await mapped({ repository })).mergeMethods).toEqual(methods);
  });

  test("keeps draft and updatedAt", async () => {
    const pr = await mapped({ isDraft: true, updatedAt: "2026-01-02T03:04:05Z" });
    expect([pr.draft, pr.updatedAt]).toEqual([true, "2026-01-02T03:04:05Z"]);
  });
});

describe("list, inbox", () => {
  test("maps unread notifications and counts them on their PRs", async () => {
    const { http } = fakeGithub({
      searches: { author: [["x3"]] },
      nodes: { x3: prNode("x3", { number: 3 }) },
      inbox: [
        [
          notification("1", "PullRequest", "https://api.github.com/repos/Org/Repo/pulls/3"),
          notification("2", "PullRequest", "https://api.github.com/repos/Org/Repo/pulls/3"),
          notification("3", "Issue", "https://api.github.com/repos/Org/Repo/issues/9"),
          notification("4", "Release", null),
        ],
      ],
    });
    const listing = await github.list(gh, http, ALL);
    if (!listing.ok) throw new Error("failed");
    expect(listing.value.prs.map((pr) => pr.unread)).toEqual([2]);
    expect(listing.value.inbox).toEqual([
      {
        id: "1",
        account: "gh",
        title: "About 1",
        reason: "review_requested",
        repo: { host: "github.com", path: "org/repo" },
        subject: { kind: "pr", key: "gh:org/repo!3", url: "https://github.com/Org/Repo/pull/3" },
        updatedAt: "2026-12-01T09:00:00Z",
      },
      expect.objectContaining({ id: "2" }),
      expect.objectContaining({
        id: "3",
        subject: { kind: "other", url: "https://github.com/Org/Repo/issues/9" },
      }),
      expect.objectContaining({
        id: "4",
        subject: { kind: "other", url: "https://github.com/Org/Repo" },
      }),
    ]);
  });

  test("reads 50 per page while pages are full, at most 4", async () => {
    const { http, seen } = fakeGithub({
      inbox: [fullPage(1), fullPage(2), fullPage(3), fullPage(4), fullPage(5)],
    });
    const listing = await github.list(gh, http, { roles: [], inbox: true });
    expect(listing.ok && listing.value.inbox).toHaveLength(200);
    expect(seen.map((request) => request.url)).toEqual(
      [1, 2, 3, 4].map((n) => `https://api.github.com/notifications?per_page=50&page=${n}`),
    );
  });

  test("stops at the first page that is not full", async () => {
    const { http, seen } = fakeGithub({ inbox: [[notification("1", "Issue", null)], []] });
    await github.list(gh, http, { roles: [], inbox: true });
    expect(seen).toHaveLength(1);
  });
});

describe("list, errors", () => {
  test.each([
    ["401", { status: 401, text: "" }, { kind: "auth" }],
    [
      "403 rate limit",
      { status: 403, text: '{"message":"API rate limit exceeded"}' },
      { kind: "rate_limited" },
    ],
    ["429 rate limit", { status: 429, text: "secondary Rate Limit" }, { kind: "rate_limited" }],
    [
      "403 JSON message",
      { status: 403, text: '{"message":"Resource not accessible"}' },
      { kind: "http", status: 403, message: "Resource not accessible" },
    ],
    [
      "502 HTML",
      { status: 502, text: "<html>Bad Gateway</html>" },
      { kind: "http", status: 502, message: "<html>Bad Gateway</html>" },
    ],
    [
      "500 JSON without message",
      { status: 500, text: '{"other":1}' },
      { kind: "http", status: 500, message: '{"other":1}' },
    ],
    [
      "500 long text",
      { status: 500, text: "x".repeat(300) },
      { kind: "http", status: 500, message: "x".repeat(200) },
    ],
    ["199", { status: 199, text: "" }, { kind: "http", status: 199, message: "" }],
    ["300", { status: 300, text: "" }, { kind: "http", status: 300, message: "" }],
    [
      "200 not JSON",
      { status: 200, text: "<html>" },
      {
        kind: "schema",
        message: "https://api.github.com/graphql answered with something that is not JSON",
      },
    ],
    [
      "200 no data",
      { status: 200, text: "{}" },
      { kind: "schema", message: "the answer has no data" },
    ],
    [
      "200 null data",
      { status: 200, text: '{"data":null,"errors":[]}' },
      { kind: "schema", message: "the answer has no data" },
    ],
    [
      "200 RATE_LIMITED",
      { status: 200, text: '{"errors":[{"type":"RATE_LIMITED","message":"slow down"}]}' },
      { kind: "rate_limited" },
    ],
    [
      "200 errors",
      { status: 200, text: '{"errors":[{"message":"a"},{"message":"b"}]}' },
      { kind: "http", status: 200, message: "a; b" },
    ],
  ])("maps %s", async (_label, answer, error) => {
    expect<unknown>(await github.list(gh, failing(answer), ALL)).toEqual(err(error));
  });

  test("reports a missing field as a schema error, not a throw", async () => {
    const node: Record<string, unknown> = prNode("x1");
    delete node["headRefOid"];
    const { http } = fakeGithub({ searches: { author: [["x1"]] }, nodes: { x1: node } });
    const listing = await github.list(gh, http, { roles: ["author"], inbox: false });
    expect(listing.ok ? null : listing.error.kind).toBe("schema");
    expect(listing.ok ? null : JSON.stringify(listing.error)).toContain("headRefOid");
  });

  test("reports a broken notifications page as a schema error", async () => {
    const { http } = fakeGithub({ inbox: [[{ id: 1 }]] });
    const listing = await github.list(gh, http, { roles: [], inbox: true });
    expect(listing.ok ? null : listing.error.kind).toBe("schema");
  });

  test("returns the http error as it is", async () => {
    expect(await github.list(gh, down, ALL)).toEqual(err({ kind: "network", message: "down" }));
  });

  test("fails on an inbox error even when the PRs listed", async () => {
    const { http } = server((request) =>
      request.url.includes("notifications")
        ? { status: 500, text: "" }
        : json({
            data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
          }),
    );
    expect(await github.list(gh, http, { roles: ["author"], inbox: true })).toEqual(
      err({ kind: "http", status: 500, message: "" }),
    );
  });

  test("fails on a nodes error", async () => {
    const { http } = server((request) =>
      JSON.stringify(request.body).includes("nodes(ids")
        ? { status: 502, text: "" }
        : json({
            data: {
              search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "a" }] },
            },
          }),
    );
    expect(await github.list(gh, http, { roles: ["author"], inbox: false })).toEqual(
      err({ kind: "http", status: 502, message: "" }),
    );
  });
});

describe("graphqlUrl", () => {
  test.each([
    ["https://api.github.com", "https://api.github.com/graphql"],
    ["https://ghe.example.com/api/v3", "https://ghe.example.com/api/graphql"],
    ["https://ghe.example.com/v3", "https://ghe.example.com/v3/graphql"],
  ])("%s → %s", (api, url) => {
    expect(graphqlUrl(api)).toBe(url);
  });
});
