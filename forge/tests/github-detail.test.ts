import { describe, expect, test } from "bun:test";
import { github } from "../src/core/forges/github";
import { prKey } from "../src/core/model";
import type { CiState, ForgeError, Job, PullRequest } from "../src/core/model";
import type { Exec, Fetch, Http, HttpRequest, HttpResponse } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh");
const REPO = { host: "github.com", path: "org/repo" };
const PR_URL = "https://github.com/org/repo/pull/7";

const PR: PullRequest = {
  key: prKey(gh.id, REPO, 7),
  account: gh.id,
  id: "PR_7",
  number: 7,
  forge: "github",
  title: "Seven",
  url: PR_URL,
  author: "me",
  draft: false,
  repo: REPO,
  head: { repo: REPO, branch: "feature", sha: "abc" },
  base: "main",
  review: "none",
  mergeable: "clean",
  ci: { kind: "none" },
  roles: [],
  mergeMethods: [],
  autoMerge: false,
  size: null,
  updatedAt: "2026-12-01T10:00:00Z",
  unread: 0,
};

const json = (body: unknown, status = 200): HttpResponse => ({
  status,
  text: JSON.stringify(body),
});

/** An `Http` that answers every request with `answer` and records them. */
function server(answer: HttpResponse) {
  const seen: HttpRequest[] = [];
  const http: Http = async (request) => {
    seen.push(request);
    return ok(answer);
  };
  return { http, seen };
}

const bodyOf = (request: HttpRequest | undefined): unknown =>
  request?.body === undefined ? null : JSON.parse(request.body);

const comment = (author: string | null, body: string, createdAt: string) => ({
  author: author === null ? null : { login: author },
  body,
  createdAt,
  url: `https://github.com/org/repo/pull/7#${body}`,
});

const run = (databaseId: number, name: string, fields: Record<string, unknown> = {}) => ({
  databaseId,
  name,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  startedAt: null,
  completedAt: null,
  detailsUrl: `https://ci/${databaseId}`,
  url: `https://github.com/runs/${databaseId}`,
  ...fields,
});

interface Suite {
  readonly app?: string | null;
  readonly workflow?: {
    readonly id: number;
    readonly name: string;
    readonly event?: string;
    readonly attempt?: number;
    readonly conclusion?: string | null;
  } | null;
  readonly runs: readonly unknown[];
  readonly repo?: string;
}

const suite = ({ app = "GitHub Actions", workflow = null, runs, repo = "Org/Repo" }: Suite) => ({
  app: app === null ? null : { name: app },
  repository: { nameWithOwner: repo },
  status: workflow?.conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion: workflow?.conclusion === undefined ? "SUCCESS" : workflow.conclusion,
  workflowRun:
    workflow === null
      ? null
      : {
          databaseId: workflow.id,
          event: workflow.event ?? "pull_request",
          runAttempt: workflow.attempt ?? 1,
          url: `https://run/${workflow.id}`,
          createdAt: "2026-12-01T09:00:00Z",
          workflow: { id: `W${workflow.id}`, name: workflow.name },
        },
  checkRuns: { nodes: runs },
});

const checks = (suites: readonly unknown[], contexts: readonly unknown[] | null = null) => ({
  checkSuites: { nodes: suites },
  status: contexts === null ? null : { contexts },
});

interface Node {
  readonly body?: string;
  readonly comments?: readonly unknown[];
  readonly reviews?: readonly unknown[];
  readonly threads?: readonly unknown[];
  readonly commit?: unknown;
  readonly baseRef?: unknown;
  readonly viewer?: Readonly<Record<string, boolean>>;
}

const detailAnswer = ({
  body = "",
  comments = [],
  reviews = [],
  threads = [],
  commit,
  baseRef = null,
  viewer = {},
}: Node) =>
  json({
    data: {
      node: {
        body,
        isDraft: false,
        viewerCanEnableAutoMerge: false,
        viewerCanDisableAutoMerge: false,
        viewerCanUpdateBranch: false,
        viewerCanUpdate: true,
        ...viewer,
        baseRef,
        comments: { nodes: comments },
        reviews: { nodes: reviews },
        reviewThreads: { nodes: threads },
        commits: { nodes: commit === undefined ? [] : [{ commit }] },
      },
    },
  });

async function jobsOf(commit: unknown): Promise<readonly Job[]> {
  const detail = await github.detail(gh, server(detailAnswer({ commit })).http, PR);
  if (!detail.ok) throw new Error(JSON.stringify(detail.error));
  return detail.value.jobs;
}

const CI = { id: 11, name: "CI" };

describe("detail", () => {
  test("asks for the PR by its node id", async () => {
    const { http, seen } = server(detailAnswer({}));
    await github.detail(gh, http, PR);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://api.github.com/graphql");
    expect(bodyOf(seen[0])).toMatchObject({ variables: { id: "PR_7" } });
    expect(JSON.stringify(bodyOf(seen[0]))).toContain("node(id: $id)");
  });

  test.each([
    ["a deleted base", null, null],
    ["no rule", { refUpdateRule: null, rules: null }, { checks: [], threads: false }],
    [
      "classic protection",
      {
        refUpdateRule: {
          requiredStatusCheckContexts: ["ci", null],
          requiresConversationResolution: true,
        },
        rules: { nodes: [] },
      },
      { checks: ["ci"], threads: true },
    ],
    [
      "classic protection without checks",
      {
        refUpdateRule: { requiredStatusCheckContexts: null, requiresConversationResolution: false },
        rules: null,
      },
      { checks: [], threads: false },
    ],
    [
      "both, naming a check once",
      {
        refUpdateRule: {
          requiredStatusCheckContexts: ["ci"],
          requiresConversationResolution: false,
        },
        rules: {
          nodes: [
            { parameters: null },
            { parameters: {} },
            { parameters: { requiredStatusChecks: [{ context: "ci" }, { context: "lint" }] } },
            { parameters: { requiredReviewThreadResolution: true } },
          ],
        },
      },
      { checks: ["ci", "lint"], threads: true },
    ],
  ])("reads the rules of %s", async (_name, baseRef, rules) => {
    const detail = await github.detail(gh, server(detailAnswer({ baseRef })).http, PR);
    expect(detail).toMatchObject(ok({ rules }));
  });

  test.each([
    [{}, ["draft"]],
    [{ isDraft: true }, ["ready"]],
    [{ viewerCanUpdate: false }, []],
    [
      { viewerCanEnableAutoMerge: true, viewerCanUpdateBranch: true },
      ["auto_merge", "update_branch", "draft"],
    ],
    [{ viewerCanDisableAutoMerge: true }, ["no_auto_merge", "draft"]],
  ])("with %j it offers %j", async (viewer, changes) => {
    const read = await github.detail(gh, server(detailAnswer({ viewer })).http, PR);
    expect(read).toMatchObject(ok({ changes }));
  });

  test("maps the body and the conversation, oldest first", async () => {
    const answer = detailAnswer({
      body: "Hello",
      comments: [{ id: "c1", ...comment("ann", "late", "2026-12-01T12:00:00Z") }],
      reviews: [
        { id: "r1", state: "APPROVED", ...comment("bob", "lgtm", "2026-12-01T11:00:00Z") },
        { id: "r2", state: "PENDING", ...comment("me", "draft", "2026-12-01T09:00:00Z") },
        { id: "r3", state: "COMMENTED", ...comment("bob", " \n", "2026-12-01T09:00:00Z") },
      ],
      threads: [
        {
          id: "t1",
          isResolved: true,
          path: "src/a.ts",
          line: 4,
          comments: {
            nodes: [
              comment(null, "why", "2026-12-01T10:00:00Z"),
              comment("me", "because", "2026-12-01T10:30:00Z"),
            ],
          },
        },
        { id: "t2", isResolved: false, path: "b", line: null, comments: { nodes: [] } },
      ],
    });
    expect(await github.detail(gh, server(answer).http, PR)).toEqual(
      ok({
        body: "Hello",
        changes: ["draft"],
        rules: null,
        jobs: [],
        runs: [],
        discussions: [
          {
            kind: "thread",
            id: "t1",
            path: "src/a.ts",
            line: 4,
            resolved: true,
            comments: [
              {
                author: "ghost",
                body: "why",
                createdAt: "2026-12-01T10:00:00Z",
                url: "https://github.com/org/repo/pull/7#why",
              },
              {
                author: "me",
                body: "because",
                createdAt: "2026-12-01T10:30:00Z",
                url: "https://github.com/org/repo/pull/7#because",
              },
            ],
          },
          {
            kind: "review",
            id: "r1",
            verdict: "approved",
            comment: {
              author: "bob",
              body: "lgtm",
              createdAt: "2026-12-01T11:00:00Z",
              url: "https://github.com/org/repo/pull/7#lgtm",
            },
          },
          {
            kind: "comment",
            id: "c1",
            comment: {
              author: "ann",
              body: "late",
              createdAt: "2026-12-01T12:00:00Z",
              url: "https://github.com/org/repo/pull/7#late",
            },
          },
        ],
      }),
    );
  });

  test.each([
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["DISMISSED", "dismissed"],
    ["COMMENTED", "commented"],
    ["SOMETHING_NEW", "commented"],
  ])("maps a %s review to %s", async (state, verdict) => {
    const answer = detailAnswer({
      reviews: [{ id: "r", state, ...comment("bob", "text", "2026-12-01T11:00:00Z") }],
    });
    const detail = await github.detail(gh, server(answer).http, PR);
    expect(detail.ok && detail.value.discussions[0]).toMatchObject({ kind: "review", verdict });
  });

  test("controls an Actions job by its run, and leaves other apps' checks external", async () => {
    const jobs = await jobsOf(
      checks([
        suite({ workflow: CI, runs: [run(1, "build", { detailsUrl: null })] }),
        suite({ app: "Netlify", runs: [run(2, "deploy")] }),
        suite({ app: null, runs: [run(3, "gone app")] }),
      ]),
    );
    expect(jobs).toEqual([
      {
        id: "check:1",
        name: "build",
        group: "CI",
        stage: null,
        state: "success",
        url: "https://github.com/runs/1",
        time: null,
        control: { kind: "run", repo: REPO, runId: 11, jobId: 1, playable: false },
      },
      {
        id: "check:2",
        name: "deploy",
        group: "Netlify",
        stage: null,
        state: "success",
        url: "https://ci/2",
        time: null,
        control: { kind: "external" },
      },
      {
        id: "check:3",
        name: "gone app",
        group: "Checks",
        stage: null,
        state: "success",
        url: "https://ci/3",
        time: null,
        control: { kind: "external" },
      },
    ]);
  });

  test("names the runs behind the jobs, and tells a re-run", async () => {
    const commit = checks([
      suite({ workflow: CI, runs: [] }),
      suite({
        workflow: { id: 12, name: "Lint", event: "push", attempt: 2, conclusion: null },
        runs: [],
      }),
      suite({ app: "Netlify", runs: [run(2, "deploy")] }),
    ]);
    const detail = await github.detail(gh, server(detailAnswer({ commit })).http, PR);
    const createdAt = "2026-12-01T09:00:00Z";
    expect(detail.ok && detail.value.runs).toEqual([
      {
        id: 11,
        workflowId: "W11",
        event: "pull_request",
        createdAt,
        firstAttempt: true,
        state: "success",
        url: "https://run/11",
      },
      {
        id: 12,
        workflowId: "W12",
        event: "push",
        createdAt,
        firstAttempt: false,
        state: "running",
        url: "https://run/12",
      },
    ]);
  });

  const FROM = "2026-12-01T09:05:00Z";
  const TO = "2026-12-01T09:08:00Z";
  test.each<[string, string | null, string | null, string | null, Job["time"]]>([
    ["IN_PROGRESS", null, FROM, null, { startedAt: FROM, endedAt: null }],
    ["COMPLETED", "SUCCESS", FROM, TO, { startedAt: FROM, endedAt: TO }],
    ["COMPLETED", "FAILURE", FROM, TO, { startedAt: FROM, endedAt: TO }],
    ["COMPLETED", "NEUTRAL", FROM, TO, { startedAt: FROM, endedAt: TO }],
    ["COMPLETED", "SUCCESS", FROM, null, null],
    ["COMPLETED", "SUCCESS", null, TO, null],
    // GitHub dates these although they may never have had a runner.
    ["QUEUED", null, FROM, null, null],
    ["WAITING", null, FROM, null, null],
    ["COMPLETED", "CANCELLED", FROM, TO, null],
    ["COMPLETED", "SKIPPED", FROM, TO, null],
  ])("times a %s job concluded %p from %p to %p", async (status, conclusion, from, to, time) => {
    const fields = { status, conclusion, startedAt: from, completedAt: to };
    const jobs = await jobsOf(checks([suite({ workflow: CI, runs: [run(1, "x", fields)] })]));
    expect(jobs[0]?.time).toEqual(time);
  });

  test("keeps the latest run of a job run again, in either order", async () => {
    const again = { id: 12, name: "CI" };
    const forward = await jobsOf(
      checks([
        suite({ workflow: CI, runs: [run(1, "build", { conclusion: "FAILURE" })] }),
        suite({ workflow: again, runs: [run(5, "build")] }),
      ]),
    );
    const backward = await jobsOf(
      checks([
        suite({ workflow: again, runs: [run(5, "build")] }),
        suite({ workflow: CI, runs: [run(1, "build", { conclusion: "FAILURE" })] }),
      ]),
    );
    for (const jobs of [forward, backward]) {
      expect(jobs.map((job) => [job.id, job.state])).toEqual([["check:5", "success"]]);
      expect(jobs[0]?.control).toMatchObject({ runId: 12 });
    }
  });

  test("keeps the job of a push beside the pull request's", async () => {
    const push = { id: 12, name: "CI", event: "push" };
    const jobs = await jobsOf(
      checks([
        suite({ workflow: CI, runs: [run(1, "build", { conclusion: "FAILURE" })] }),
        suite({ workflow: push, runs: [run(5, "build")] }),
      ]),
    );
    expect(new Set(jobs.map((job) => job.state))).toEqual(new Set(["failure", "success"]));
  });

  test("keeps jobs of the same name in different workflows", async () => {
    const jobs = await jobsOf(
      checks([
        suite({ workflow: CI, runs: [run(1, "check")] }),
        suite({ workflow: { id: 13, name: "Lint" }, runs: [run(2, "check")] }),
      ]),
    );
    expect(jobs.map((job) => [job.group, job.name])).toEqual([
      ["CI", "check"],
      ["Lint", "check"],
    ]);
  });

  test.each<[string, string | null, CiState]>([
    ["QUEUED", null, "queued"],
    ["PENDING", null, "queued"],
    ["IN_PROGRESS", null, "running"],
    ["WAITING", null, "manual"],
    ["COMPLETED", "SUCCESS", "success"],
    ["COMPLETED", "FAILURE", "failure"],
    ["COMPLETED", "TIMED_OUT", "failure"],
    ["COMPLETED", "STARTUP_FAILURE", "failure"],
    ["COMPLETED", "CANCELLED", "canceled"],
    ["COMPLETED", "SKIPPED", "skipped"],
    ["COMPLETED", "ACTION_REQUIRED", "manual"],
    ["COMPLETED", "NEUTRAL", "neutral"],
    ["COMPLETED", "STALE", "neutral"],
    ["COMPLETED", null, "neutral"],
  ])("maps a %s run concluded %p to %s", async (status, conclusion, state) => {
    const jobs = await jobsOf(
      checks([suite({ workflow: CI, runs: [run(1, "x", { status, conclusion })] })]),
    );
    expect(jobs[0]?.state).toBe(state);
  });

  test("lists commit statuses last, with no group, linked to the PR's checks without a target", async () => {
    const jobs = await jobsOf(
      checks(
        [suite({ workflow: CI, runs: [run(1, "build")] })],
        [
          { context: "ci/old", state: "ERROR", targetUrl: "https://old/1" },
          { context: "ci/new", state: "SOMETHING", targetUrl: null },
        ],
      ),
    );
    expect(jobs.slice(1)).toEqual([
      {
        id: "status:ci/old",
        name: "ci/old",
        group: null,
        stage: null,
        state: "failure",
        url: "https://old/1",
        time: null,
        control: { kind: "external" },
      },
      {
        id: "status:ci/new",
        name: "ci/new",
        group: null,
        stage: null,
        state: "neutral",
        url: `${PR_URL}/checks`,
        time: null,
        control: { kind: "external" },
      },
    ]);
  });

  test("reports a PR gone since the listing", async () => {
    const gone = json({
      data: { node: null },
      errors: [{ type: "NOT_FOUND", message: "no node" }],
    });
    expect(await github.detail(gh, server(gone).http, PR)).toEqual(
      err({ kind: "http", status: 404, message: "the PR is gone" }),
    );
  });

  test("returns GraphQL errors", async () => {
    const answer = json({ errors: [{ type: "FORBIDDEN", message: "no such node" }] });
    expect(await github.detail(gh, server(answer).http, PR)).toEqual(
      err({ kind: "http", status: 200, message: "no such node" }),
    );
  });
});

const pastRun = (fields: Record<string, unknown> = {}, conclusion: string | null = "SUCCESS") => ({
  event: "push",
  runAttempt: 1,
  createdAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:09:00Z",
  checkSuite: { conclusion },
  ...fields,
});
const workflowAnswer = (node: unknown) => json({ data: { node } });

describe("pastRuns", () => {
  const { pastRuns } = github;
  if (pastRuns === null) throw new Error("GitHub reads past runs");

  test("times the successful first attempts of a workflow", async () => {
    const nodes = [
      pastRun(),
      pastRun({ runAttempt: 2 }),
      pastRun({}, "FAILURE"),
      pastRun({}, null),
      pastRun({ event: "schedule", updatedAt: "2026-12-01T11:00:00Z" }),
    ];
    const { http, seen } = server(workflowAnswer({ runs: { nodes } }));
    expect(await pastRuns(gh, http, "W1")).toEqual(
      ok([
        { event: "push", ms: 9 * 60_000 },
        { event: "schedule", ms: 60 * 60_000 },
      ]),
    );
    expect(bodyOf(seen[0])).toMatchObject({ variables: { id: "W1" } });
  });

  test("has none for a workflow that is gone", async () => {
    expect(await pastRuns(gh, server(workflowAnswer(null)).http, "W1")).toEqual(ok([]));
  });

  test("refuses a date it cannot read", async () => {
    const nodes = [pastRun({ updatedAt: "soon" })];
    const read = await pastRuns(gh, server(workflowAnswer({ runs: { nodes } })).http, "W1");
    expect(read).toMatchObject(err({ kind: "schema" }));
  });

  test("passes a failure on", async () => {
    const read = await pastRuns(gh, server(json({ message: "no" }, 500)).http, "W1");
    expect(read.ok).toBe(false);
  });
});

const MAIN = { repo: REPO, branch: "main" };
const COMMIT_URL = "https://github.com/org/repo/commit/abc";

const branchAnswer = (repository: unknown, errors?: unknown) =>
  json(errors === undefined ? { data: { repository } } : { data: { repository }, errors });

describe("branchDetail", () => {
  test("lists the head commit's jobs, linked to the commit without a target", async () => {
    const answer = branchAnswer({
      ref: {
        target: {
          url: COMMIT_URL,
          ...checks(
            [suite({ workflow: CI, runs: [run(1, "build")] })],
            [{ context: "ci/x", state: "PENDING", targetUrl: null }],
          ),
        },
      },
    });
    const { http, seen } = server(answer);
    const detail = await github.branchDetail(gh, http, MAIN);
    expect(bodyOf(seen[0])).toMatchObject({
      variables: { o: "org", n: "repo", b: "refs/heads/main" },
    });
    if (!detail.ok) throw new Error("failed");
    expect(detail.value.body).toBeNull();
    expect(detail.value.discussions).toEqual([]);
    expect(detail.value.jobs.map((job) => [job.id, job.state, job.url])).toEqual([
      ["check:1", "success", "https://ci/1"],
      ["status:ci/x", "running", COMMIT_URL],
    ]);
    expect(detail.value.runs.map((one) => one.id)).toEqual([11]);
  });

  test.each([
    ["a missing repo", branchAnswer(null, [{ type: "NOT_FOUND", message: "no repo" }])],
    ["a missing branch", branchAnswer({ ref: null })],
    ["a tag", branchAnswer({ ref: { target: {} } })],
  ])("reports %s as a gone branch", async (_, answer) => {
    expect(await github.branchDetail(gh, server(answer).http, MAIN)).toEqual(
      err({ kind: "http", status: 404, message: "the branch is gone" }),
    );
  });

  test("returns other errors", async () => {
    expect(await github.branchDetail(gh, server(json({}, 500)).http, MAIN)).toEqual(
      err({ kind: "http", status: 500, message: "{}" }),
    );
  });
});

const ACTIONS_JOB: Job = {
  id: "check:42",
  name: "build",
  group: "CI",
  stage: null,
  state: "failure",
  url: "https://github.com/org/repo/actions/runs/11/job/42",
  time: null,
  control: { kind: "run", repo: REPO, runId: 11, jobId: 42, playable: false },
};
const LOG_URL = "https://api.github.com/repos/org/repo/actions/jobs/42/logs";
const BLOB = "https://blob.example/log?sig=1";
const REFUSED = `cross-origin redirect from ${LOG_URL} to ${BLOB} refused because the request carries Authorization`;

interface Ports {
  readonly http?: Awaited<ReturnType<Http>>;
  readonly fetch?: Awaited<ReturnType<Fetch>>;
  readonly exec?: Awaited<ReturnType<Exec>>;
}

/** Log ports answering `answers`, recording what each was asked; an unanswered port throws. */
function ports(answers: Ports) {
  const asked: { port: string; args: unknown }[] = [];
  const answer = <T>(port: string, args: unknown, value: T | undefined): T => {
    asked.push({ port, args });
    if (value === undefined) throw new Error(`${port} was not expected`);
    return value;
  };
  return {
    asked,
    ports: {
      http: async (request: HttpRequest) => answer("http", request, answers.http),
      fetch: async (request: HttpRequest) => answer("fetch", request, answers.fetch),
      exec: async (command: string, args: readonly string[], options: unknown) =>
        answer("exec", { command, args, options }, answers.exec),
    },
  };
}

const EXEC_OK = ok({ code: 0, stdout: "from gh", stderr: "" });
const notGh = account("work", { tokenCommand: ["pass", "show", "token"] });

describe("log", () => {
  test("sends the browser to a job it has no log for", async () => {
    const { ports: p, asked } = ports({});
    const job: Job = { ...ACTIONS_JOB, control: { kind: "external" } };
    expect(await github.log(gh, p, job)).toEqual({ kind: "browser", url: job.url, error: null });
    expect(asked).toEqual([]);
  });

  test("reads the log the API answers itself", async () => {
    const { ports: p, asked } = ports({ http: ok({ status: 200, text: "line" }) });
    expect(await github.log(gh, p, ACTIONS_JOB)).toEqual({ kind: "text", text: "line" });
    expect(asked).toEqual([
      {
        port: "http",
        args: {
          method: "GET",
          url: LOG_URL,
          headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        },
      },
    ]);
  });

  test("fetches the refused redirect target without the token", async () => {
    const { ports: p, asked } = ports({
      http: err({ kind: "network", message: REFUSED }),
      fetch: ok({ status: 200, text: "blob" }),
    });
    expect(await github.log(gh, p, ACTIONS_JOB)).toEqual({ kind: "text", text: "blob" });
    expect(asked[1]).toEqual({ port: "fetch", args: { method: "GET", url: BLOB, headers: {} } });
  });

  test("asks gh when the target fails, on this machine, for 30 s", async () => {
    const { ports: p, asked } = ports({
      http: err({ kind: "network", message: REFUSED }),
      fetch: ok({ status: 403, text: "expired" }),
      exec: EXEC_OK,
    });
    expect(await github.log(gh, p, ACTIONS_JOB)).toEqual({ kind: "text", text: "from gh" });
    expect(asked[2]).toEqual({
      port: "exec",
      args: {
        command: "gh",
        args: ["api", "--hostname", "github.com", "repos/org/repo/actions/jobs/42/logs"],
        options: { on: null, timeout: 30_000 },
      },
    });
  });

  test.each<[string, Ports, ForgeError]>([
    [
      "an API error",
      { http: ok({ status: 404, text: '{"message":"Not Found"}' }) },
      { kind: "http", status: 404, message: "Not Found" },
    ],
    [
      "a token command that fails",
      { http: err({ kind: "auth_command", exit: 1, stderr: "no" }) },
      { kind: "auth_command", exit: 1, stderr: "no" },
    ],
    [
      "another network error",
      { http: err({ kind: "network", message: "down" }) },
      { kind: "network", message: "down" },
    ],
    [
      "a target that fails",
      { http: err({ kind: "network", message: REFUSED }), fetch: ok({ status: 403, text: "no" }) },
      { kind: "http", status: 403, message: "no" },
    ],
    [
      "a target that does not answer",
      { http: err({ kind: "network", message: REFUSED }), fetch: err("reset") },
      { kind: "network", message: "reset" },
    ],
  ])("sends the browser on %s, without gh", async (_, answers, error) => {
    const { ports: p, asked } = ports(answers);
    expect(await github.log(notGh, p, ACTIONS_JOB)).toEqual({
      kind: "browser",
      url: ACTIONS_JOB.url,
      error,
    });
    expect(asked.map((call) => call.port)).not.toContain("exec");
  });

  test.each([
    ["exits non-zero", ok({ code: 1, stdout: "partial", stderr: "no" })],
    ["does not run", err("cannot run gh: not found")],
  ])("sends the browser with the first error when gh %s", async (_, exec) => {
    const { ports: p } = ports({ http: ok({ status: 410, text: "gone" }), exec });
    expect(await github.log(gh, p, ACTIONS_JOB)).toEqual({
      kind: "browser",
      url: ACTIONS_JOB.url,
      error: { kind: "http", status: 410, message: "gone" },
    });
  });

  test("does not follow a redirect it was not refused", async () => {
    const message = `cross-origin redirect from ${LOG_URL} to ${BLOB} would replay a POST request`;
    const { ports: p, asked } = ports({ http: err({ kind: "network", message }), exec: EXEC_OK });
    expect(await github.log(gh, p, ACTIONS_JOB)).toEqual({ kind: "text", text: "from gh" });
    expect(asked.map((call) => call.port)).toEqual(["http", "exec"]);
  });
});
