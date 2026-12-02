import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  CONFIRM_MS,
  IDLE,
  actionId,
  actionLabel,
  actionStatus,
  actionTarget,
  armedFor,
  describeWriteError,
  disarm,
  jobActions,
  offers,
  press,
  settle,
} from "../src/core/actions";
import type { Action, ActionState, ActionTarget } from "../src/core/actions";
import { MERGE_METHODS } from "../src/core/model";
import type { CiState, ControlledJob, InboxItem, Job } from "../src/core/model";
import { err, ok } from "../src/core/result";
import { EMPTY_STATE } from "../src/core/state";
import type { AccountInput } from "../src/core/view";
import { account } from "./accounts";
import { MAIN, NOW, REPO, branchRow, fetched, gh, inboxRow, listing, pr, prRow } from "./rows";

const KEY = "gh:org/repo!1";
const OTHER = "gh:org/repo!2";

const JOB: ControlledJob = {
  id: "check:3",
  name: "test",
  group: "CI",
  state: "failure",
  url: "https://ci/3",
  control: { kind: "github-actions", repo: REPO, runId: 2, jobId: 3 },
};

type Armed = Extract<ActionState, { kind: "armed" }>;

const MERGE: Extract<Action, { kind: "merge" }> = {
  kind: "merge",
  pr: pr(1),
  method: "squash",
  deleteBranch: false,
};
const APPROVE: Action = { kind: "approve", pr: pr(1) };
const COMMENT: Action = { kind: "comment", pr: pr(1), body: "hi" };
const READ: Action = { kind: "read", threads: ["9"] };
const RETRY: Extract<Action, { kind: "retry" }> = { kind: "retry", job: JOB, scope: "failed" };
const CANCEL: Action = { kind: "cancel", job: JOB };

const armed = (action: Action, target = KEY): Armed => ({
  kind: "armed",
  target,
  action,
  until: NOW + CONFIRM_MS,
});

const about = (id: string, number: number | null): InboxItem => ({
  id,
  account: gh.id,
  title: "",
  reason: "mention",
  repo: REPO,
  subject:
    number === null ? { kind: "other", url: "" } : { kind: "pr", key: pr(number).key, url: "" },
  updatedAt: "2026-12-01T00:00:00Z",
});

const target = (fields: Parameters<typeof pr>[1] = {}, unread: string[] = []): ActionTarget => ({
  key: KEY,
  account: gh,
  pr: pr(1, fields),
  unread,
});

const jobIn = (state: CiState): ControlledJob => ({ ...JOB, state });

describe("press", () => {
  test.each([MERGE, APPROVE, RETRY, CANCEL])(
    "arms $kind first, runs it on the second press",
    (action) => {
      const first = press(IDLE, KEY, action, NOW);
      expect(first).toEqual(armed(action));
      expect(press(first, KEY, action, NOW + CONFIRM_MS - 1)).toEqual({
        kind: "running",
        target: KEY,
        action,
      });
    },
  );

  test.each([COMMENT, READ])("runs $kind at once", (action) => {
    expect(press(IDLE, KEY, action, NOW)).toEqual({ kind: "running", target: KEY, action });
  });

  test("arms again once the first press ran out", () => {
    expect(press(armed(MERGE), KEY, MERGE, NOW + CONFIRM_MS)).toEqual({
      ...armed(MERGE),
      until: NOW + 2 * CONFIRM_MS,
    });
  });

  test("another action, or the same on another row, arms instead of running", () => {
    const rebase: Action = { ...MERGE, method: "rebase" };
    expect(press(armed(MERGE), KEY, rebase, NOW)).toEqual(armed(rebase));
    expect(press(armed(MERGE), OTHER, MERGE, NOW)).toEqual(armed(MERGE, OTHER));
    const deleting: Action = { ...MERGE, deleteBranch: true };
    expect(press(armed(MERGE), KEY, deleting, NOW)).toEqual(armed(deleting));
  });

  test("a running write takes no press", () => {
    const running: ActionState = { kind: "running", target: KEY, action: MERGE };
    expect(press(running, KEY, COMMENT, NOW)).toBe(running);
  });

  test("never runs a confirmed action on its first press", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(MERGE, APPROVE, RETRY, CANCEL),
        fc.integer({ min: 0, max: 10 * CONFIRM_MS }),
        (action, gap) => {
          const after = press(press(IDLE, KEY, action, NOW), KEY, action, NOW + gap);
          expect(after.kind).toBe(gap < CONFIRM_MS ? "running" : "armed");
        },
      ),
    );
  });
});

describe("disarm and settle", () => {
  test("Esc forgets only an armed action", () => {
    expect(disarm(armed(MERGE))).toEqual(IDLE);
    const running: ActionState = { kind: "running", target: KEY, action: MERGE };
    expect(disarm(running)).toBe(running);
  });

  test("settles the running write", () => {
    const running: ActionState = { kind: "running", target: KEY, action: MERGE };
    expect(settle(running, ok(undefined))).toEqual({ kind: "done", target: KEY, action: MERGE });
    expect(settle(running, err({ kind: "changed" }))).toEqual({
      kind: "failed",
      target: KEY,
      action: MERGE,
      message: "PR changed, refresh",
    });
  });

  test("ignores an answer when nothing runs", () => {
    expect(settle(IDLE, ok(undefined))).toBe(IDLE);
  });

  test.each([
    [{ kind: "changed" }, "PR changed, refresh"],
    [
      { kind: "branch_kept", error: { kind: "http", status: 403, message: "no" } },
      "Merged, but the branch stays: HTTP 403: no",
    ],
    [{ kind: "rate_limited" }, "rate limited"],
  ] as const)("describes %j", (error, text) => {
    expect(describeWriteError(error)).toBe(text);
  });
});

describe("labels and status", () => {
  test("ids tell presses apart", () => {
    const actions: Action[] = [
      MERGE,
      { ...MERGE, method: "rebase" },
      { ...MERGE, deleteBranch: true },
      APPROVE,
      COMMENT,
      READ,
      RETRY,
      { ...RETRY, scope: "job" },
      CANCEL,
    ];
    const ids = actions.map((action) => actionId(action));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "merge:squash:false",
      "merge:rebase:false",
      "merge:squash:true",
      "approve",
      "comment",
      "read",
      "retry:failed:check:3",
      "retry:job:check:3",
      "cancel:check:3",
    ]);
  });

  test.each([
    [MERGE, "Merging…", "Merged ✓"],
    [APPROVE, "Approving…", "Approved ✓"],
    [COMMENT, "Sending…", "Commented ✓"],
    [READ, "Marking read…", "Marked read ✓"],
    [RETRY, "Re-running…", "Re-run started ✓"],
    [CANCEL, "Canceling…", "Cancel sent ✓"],
  ] as const)("tells how write %# goes", (action, running, done) => {
    expect(actionStatus({ kind: "running", target: KEY, action }, KEY, NOW)?.text).toBe(running);
    expect(actionStatus({ kind: "done", target: KEY, action }, KEY, NOW)?.text).toBe(done);
  });

  test.each([
    [MERGE, "Squash", "Squash into main?"],
    [
      { ...MERGE, method: "merge", deleteBranch: true },
      "Merge",
      "Merge into main and delete feature?",
    ],
    [{ ...MERGE, method: "rebase" }, "Rebase", "Rebase into main?"],
    [APPROVE, "Approve", "Approve #1?"],
    [RETRY, "Re-run failed", "Re-run failed jobs?"],
    [{ ...RETRY, scope: "job" }, "Re-run", "Re-run test?"],
    [CANCEL, "Cancel run", "Cancel the run?"],
    [COMMENT, "Comment", "Comment"],
    [READ, "Mark read", "Mark read"],
  ] as const)("labels %#", (action, label, asking) => {
    expect(actionLabel(action, false)).toBe(label);
    expect(actionLabel(action, true)).toBe(asking);
  });

  test("an armed action asks only on its row, until it runs out", () => {
    expect(armedFor(armed(MERGE), KEY, NOW)).toBe("merge:squash:false");
    expect(armedFor(armed(MERGE), OTHER, NOW)).toBeNull();
    expect(armedFor(armed(MERGE), KEY, NOW + CONFIRM_MS)).toBeNull();
    expect(actionStatus(armed(MERGE), KEY, NOW)).toEqual({
      tone: "prompt",
      text: "Squash into main? Press again, or Esc.",
    });
    expect(actionStatus(armed(MERGE), KEY, NOW + CONFIRM_MS)).toBeNull();
  });

  test.each([
    [
      { kind: "running", target: KEY, action: MERGE },
      { tone: "busy", text: "Merging…" },
    ],
    [
      { kind: "done", target: KEY, action: MERGE },
      { tone: "done", text: "Merged ✓" },
    ],
    [
      { kind: "done", target: KEY, action: READ },
      { tone: "done", text: "Marked read ✓" },
    ],
    [
      { kind: "failed", target: KEY, action: APPROVE, message: "HTTP 422: no" },
      { tone: "error", text: "HTTP 422: no" },
    ],
  ] as const)("status %#", (state, status) => {
    expect(actionStatus(state, KEY, NOW)).toEqual(status);
    expect(actionStatus(state, OTHER, NOW)).toBeNull();
  });

  test("idle says nothing", () => {
    expect(actionStatus(IDLE, KEY, NOW)).toBeNull();
  });
});

describe("actionTarget", () => {
  const work = account("work", { host: "ghe.example.io" });
  const accounts: AccountInput[] = [
    { account: work, state: { status: "loading" }, busy: true },
    {
      account: gh,
      state: fetched(
        listing([pr(1), pr(2)], [MAIN], [about("8", 1), about("9", 1), about("7", null)]),
      ),
      busy: false,
    },
  ];

  test("a PR row: its PR and the unread threads about it", () => {
    expect(actionTarget(accounts, prRow(1))).toEqual({
      key: KEY,
      account: gh,
      pr: pr(1),
      unread: ["8", "9"],
    });
    expect(actionTarget(accounts, prRow(2))?.unread).toEqual([]);
  });

  test("a branch row: no PR", () => {
    expect(actionTarget(accounts, branchRow("github.com/org/repo@main"))).toEqual({
      key: "github.com/org/repo@main",
      account: gh,
      pr: null,
      unread: [],
    });
  });

  test("an inbox row: its own thread", () => {
    expect(actionTarget(accounts, inboxRow("7"))).toEqual({
      key: "inbox:gh:7",
      account: gh,
      pr: null,
      unread: ["7"],
    });
  });

  test("a failed account still acts on its last listing", () => {
    const failed: AccountInput = {
      account: gh,
      state: {
        status: "error",
        error: { kind: "auth" },
        last: listing([pr(1)]),
        failures: 1,
        retryAt: NOW,
        signature: "",
      },
      busy: false,
    };
    expect(actionTarget([failed], prRow(1))?.pr).toEqual(pr(1));
    expect(actionTarget([{ ...failed, state: { status: "loading" } }], prRow(1))).toBeNull();
  });

  test("an inbox row belongs to its own account", () => {
    const other: AccountInput = { account: work, state: fetched(listing([])), busy: false };
    expect(actionTarget([other, ...accounts], inboxRow("7"))?.account).toEqual(gh);
  });

  test("a branch row is found among others", () => {
    const dev = { ...MAIN, ref: { repo: REPO, branch: "dev" } };
    const both: AccountInput = {
      account: gh,
      state: fetched(listing([], [dev, MAIN])),
      busy: false,
    };
    expect(actionTarget([both], branchRow("github.com/org/repo@main"))?.key).toBe(
      "github.com/org/repo@main",
    );
  });

  test("a row its listing dropped has no target", () => {
    expect(actionTarget(accounts, prRow(3))).toBeNull();
    expect(actionTarget(accounts, branchRow("github.com/org/repo@dev"))).toBeNull();
    expect(actionTarget(accounts.slice(0, 1), inboxRow("7"))).toBeNull();
  });
});

describe("offers", () => {
  test("no row offers nothing", () => {
    expect(offers(null, EMPTY_STATE)).toEqual({
      merge: null,
      approve: false,
      comment: false,
      read: false,
    });
  });

  test("a row without PR offers mark read when unread", () => {
    const branch: ActionTarget = { key: "b", account: gh, pr: null, unread: ["1"] };
    expect(offers(branch, EMPTY_STATE)).toEqual({
      merge: null,
      approve: false,
      comment: false,
      read: true,
    });
  });

  test("your PR: merge with the first method, no approve", () => {
    expect(offers(target({ mergeMethods: ["squash", "merge"] }), EMPTY_STATE)).toEqual({
      merge: { methods: ["squash", "merge"], method: "squash", canDeleteBranch: true },
      approve: false,
      comment: true,
      read: false,
    });
  });

  test("someone else's PR offers approve", () => {
    expect(offers(target({ roles: ["reviewer"] }, ["1"]), EMPTY_STATE)).toMatchObject({
      approve: true,
      read: true,
    });
  });

  test("the method last used in the repo comes first, when still allowed", () => {
    const state = { ...EMPTY_STATE, mergeMethods: { "github.com/org/repo": "rebase" as const } };
    expect(offers(target({ mergeMethods: [...MERGE_METHODS] }), state).merge?.method).toBe(
      "rebase",
    );
    expect(offers(target({ mergeMethods: ["merge"] }), state).merge?.method).toBe("merge");
  });

  test("no merge on a draft or a repo that allows none; no delete on a fork", () => {
    expect(offers(target({ draft: true }), EMPTY_STATE).merge).toBeNull();
    expect(offers(target({ mergeMethods: [] }), EMPTY_STATE).merge).toBeNull();
    const fork = { host: "github.com", path: "me/repo" };
    const head = { repo: fork, branch: "feature", sha: "abc" };
    expect(offers(target({ head }), EMPTY_STATE).merge?.canDeleteBranch).toBe(false);
  });
});

describe("jobActions", () => {
  test.each([
    ["queued", null, "cancel"],
    ["running", null, "cancel"],
    ["manual", null, "cancel"],
    ["failure", "failed", null],
    ["canceled", "failed", null],
    ["success", "job", null],
    ["skipped", "job", null],
    ["neutral", "job", null],
  ] as const)("%s", (state, scope, cancel) => {
    const { retry, cancel: canceling } = jobActions(jobIn(state));
    expect(retry).toEqual(scope === null ? null : { kind: "retry", job: jobIn(state), scope });
    expect(canceling?.kind ?? null).toBe(cancel);
  });

  test("an external job offers nothing", () => {
    const external: Job = { ...JOB, control: { kind: "external" } };
    expect(jobActions(external)).toEqual({ retry: null, cancel: null });
  });
});
