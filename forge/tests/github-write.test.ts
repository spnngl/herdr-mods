import { describe, expect, test } from "bun:test";
import { github } from "../src/core/forges/github";
import { prKey } from "../src/core/model";
import type { ControlledJob, PrChange, PullRequest } from "../src/core/model";
import type { Http, HttpRequest, HttpResponse } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh");
const REPO = { host: "github.com", path: "org/repo" };
const FORK = { host: "github.com", path: "me/repo" };
const API = "https://api.github.com";

const PR: PullRequest = {
  key: prKey(gh.id, REPO, 7),
  account: gh.id,
  id: "PR_7",
  number: 7,
  forge: "github",
  title: "Seven",
  url: "https://github.com/org/repo/pull/7",
  author: "me",
  draft: false,
  repo: REPO,
  head: { repo: REPO, branch: "feat/a b", sha: "abc" },
  base: "main",
  review: "none",
  mergeable: "clean",
  ci: { kind: "none" },
  roles: [],
  mergeMethods: ["squash"],
  autoMerge: false,
  size: null,
  updatedAt: "2026-12-01T10:00:00Z",
  unread: 0,
};

const JOB: ControlledJob = {
  id: "check:3",
  name: "test",
  group: "CI",
  stage: null,
  state: "failure",
  url: "https://github.com/org/repo/actions/runs/2/job/3",
  time: null,
  control: { kind: "run", repo: REPO, runId: 2, jobId: 3, playable: false },
};

const NO_CONTENT: HttpResponse = { status: 204, text: "" };
const status = (code: number, message = "nope"): HttpResponse => ({
  status: code,
  text: JSON.stringify({ message }),
});

/** An `Http` that gives `answers` in turn, the last one for ever, and records requests. */
function server(...answers: readonly HttpResponse[]) {
  const seen: HttpRequest[] = [];
  const http: Http = async (request) => {
    seen.push(request);
    return ok(answers[Math.min(seen.length, answers.length) - 1] ?? NO_CONTENT);
  };
  const asked = () => seen.map((request) => `${request.method} ${request.url}`);
  const bodies = () =>
    seen.map((request) => (request.body === undefined ? null : JSON.parse(request.body)));
  return { http, seen, asked, bodies };
}

const offline: Http = async () => err({ kind: "network", message: "offline" });

describe("merge", () => {
  test("puts the method and the head it saw", async () => {
    const { http, asked, bodies, seen } = server(NO_CONTENT);
    expect(await github.merge(gh, http, PR, "squash", false)).toEqual(ok(undefined));
    expect(asked()).toEqual([`PUT ${API}/repos/org/repo/pulls/7/merge`]);
    expect(bodies()).toEqual([{ merge_method: "squash", sha: "abc" }]);
    expect(seen[0]?.headers["Content-Type"]).toBe("application/json");
  });

  test("a moved head is a changed PR", async () => {
    const { http } = server(status(409, "Head branch was modified"));
    expect(await github.merge(gh, http, PR, "merge", true)).toEqual(err({ kind: "changed" }));
  });

  test("another refusal carries the forge's message, and keeps the branch", async () => {
    const { http, asked } = server(status(405, "Required status check is failing"));
    expect(await github.merge(gh, http, PR, "merge", true)).toEqual(
      err({ kind: "http", status: 405, message: "Required status check is failing" }),
    );
    expect(asked()).toHaveLength(1);
  });

  test("deletes the head branch of the head repo, each segment escaped", async () => {
    const { http, asked } = server(NO_CONTENT);
    const fork = { ...PR, head: { ...PR.head, repo: FORK } };
    expect(await github.merge(gh, http, fork, "rebase", true)).toEqual(ok(undefined));
    expect(asked()).toEqual([
      `PUT ${API}/repos/org/repo/pulls/7/merge`,
      `DELETE ${API}/repos/me/repo/git/refs/heads/feat/a%20b`,
    ]);
  });

  test("never deletes a branch of a deleted fork: the name may be the base repo's", async () => {
    const { http, asked } = server(NO_CONTENT);
    const gone = { ...PR, head: { ...PR.head, repo: null } };
    expect(await github.merge(gh, http, gone, "merge", true)).toEqual(ok(undefined));
    expect(asked()).toEqual([`PUT ${API}/repos/org/repo/pulls/7/merge`]);
  });

  test("a branch already gone counts as deleted", async () => {
    const { http } = server(NO_CONTENT, status(422, "Reference does not exist"));
    expect(await github.merge(gh, http, PR, "merge", true)).toEqual(ok(undefined));
  });

  test("a branch that stays says why", async () => {
    const { http } = server(NO_CONTENT, status(403, "Resource not accessible"));
    expect(await github.merge(gh, http, PR, "merge", true)).toEqual(
      err({
        kind: "branch_kept",
        error: { kind: "http", status: 403, message: "Resource not accessible" },
      }),
    );
  });
});

describe("change", () => {
  const done = { status: 200, text: JSON.stringify({ data: { m: { clientMutationId: null } } }) };

  test.each([
    [
      { kind: "auto_merge", method: "squash" },
      "enablePullRequestAutoMerge",
      { id: "PR_7", sha: "abc", method: "SQUASH" },
    ],
    [{ kind: "no_auto_merge" }, "disablePullRequestAutoMerge", { id: "PR_7" }],
    [{ kind: "update_branch" }, "updatePullRequestBranch", { id: "PR_7", sha: "abc" }],
    [{ kind: "ready" }, "markPullRequestReadyForReview", { id: "PR_7" }],
    [{ kind: "draft" }, "convertPullRequestToDraft", { id: "PR_7" }],
  ] satisfies [PrChange, string, Record<string, string>][])(
    "%j sends %s",
    async (change, mutation, variables) => {
      const { http, asked, bodies } = server(done);
      expect(await github.change?.(gh, http, PR, change)).toEqual(ok(undefined));
      expect(asked()).toEqual([`POST ${API}/graphql`]);
      expect(bodies()).toEqual([{ query: expect.stringContaining(`${mutation}(`), variables }]);
    },
  );

  test("a refusal carries GitHub's message", async () => {
    const message = "Pull request is in clean status";
    const refused = { data: { m: null }, errors: [{ type: "UNPROCESSABLE", message }] };
    const { http } = server({ status: 200, text: JSON.stringify(refused) });
    expect(await github.change?.(gh, http, PR, { kind: "ready" })).toEqual(
      err({ kind: "http", status: 200, message }),
    );
  });

  test("a PR GitHub no longer finds is no success", async () => {
    const gone = { data: { m: null }, errors: [{ type: "NOT_FOUND", message: "no" }] };
    const { http } = server({ status: 200, text: JSON.stringify(gone) });
    expect(await github.change?.(gh, http, PR, { kind: "ready" })).toEqual(
      err({ kind: "http", status: 404, message: "the PR is gone" }),
    );
  });
});

describe("the other writes", () => {
  test("approve reviews the head it saw", async () => {
    const { http, asked, bodies } = server({ status: 200, text: "{}" });
    expect(await github.approve(gh, http, PR)).toEqual(ok(undefined));
    expect(asked()).toEqual([`POST ${API}/repos/org/repo/pulls/7/reviews`]);
    expect(bodies()).toEqual([{ event: "APPROVE", commit_id: "abc" }]);
  });

  test("comment posts on the PR's issue", async () => {
    const { http, asked, bodies } = server({ status: 201, text: "{}" });
    expect(await github.comment(gh, http, PR, "hi")).toEqual(ok(undefined));
    expect(asked()).toEqual([`POST ${API}/repos/org/repo/issues/7/comments`]);
    expect(bodies()).toEqual([{ body: "hi" }]);
  });

  test("markRead patches every thread", async () => {
    const { http, asked, bodies } = server({ status: 205, text: "" });
    expect(await github.markRead(gh, http, ["1", "2"])).toEqual(ok(undefined));
    expect(asked()).toEqual([
      `PATCH ${API}/notifications/threads/1`,
      `PATCH ${API}/notifications/threads/2`,
    ]);
    expect(bodies()).toEqual([null, null]);
  });

  test("markRead fails with the first refusal", async () => {
    const { http } = server(NO_CONTENT, status(404, "Not Found"));
    expect(await github.markRead(gh, http, ["1", "2", "3"])).toEqual(
      err({ kind: "http", status: 404, message: "Not Found" }),
    );
  });

  test.each([
    ["failed", `POST ${API}/repos/org/repo/actions/runs/2/rerun-failed-jobs`],
    ["job", `POST ${API}/repos/org/repo/actions/jobs/3/rerun`],
  ] as const)("retry %s", async (scope, asks) => {
    const { http, asked } = server({ status: 201, text: "{}" });
    expect(await github.retry(gh, http, JOB, scope)).toEqual(ok(undefined));
    expect(asked()).toEqual([asks]);
  });

  test("cancel posts to the run", async () => {
    const { http, asked } = server({ status: 202, text: "{}" });
    expect(await github.cancel(gh, http, JOB)).toEqual(ok(undefined));
    expect(asked()).toEqual([`POST ${API}/repos/org/repo/actions/runs/2/cancel`]);
  });

  test("play is refused without a request: GitHub has no manual jobs", async () => {
    const { http, asked } = server({ status: 200, text: "{}" });
    expect(await github.play(gh, http, JOB)).toEqual(
      err({ kind: "http", status: 501, message: "GitHub has no manual jobs to start" }),
    );
    expect(asked()).toEqual([]);
  });

  test.each([
    [
      { message: "Unprocessable Entity", errors: ["Review Can not approve your own pull request"] },
      "Unprocessable Entity: Review Can not approve your own pull request",
    ],
    [
      {
        message: "Validation Failed",
        errors: [{ code: "invalid" }, { message: "body is empty" }, {}],
      },
      "Validation Failed: invalid; body is empty",
    ],
    [{ message: "Not Found", errors: "odd" }, "Not Found"],
    [{ message: "Not Found", errors: [] }, "Not Found"],
  ])("says why a write was refused: %j", async (body, message) => {
    const { http } = server({ status: 422, text: JSON.stringify(body) });
    expect(await github.approve(gh, http, PR)).toEqual(err({ kind: "http", status: 422, message }));
  });

  test("a network failure comes back as is", async () => {
    expect(await github.cancel(gh, offline, JOB)).toEqual(
      err({ kind: "network", message: "offline" }),
    );
  });
});
