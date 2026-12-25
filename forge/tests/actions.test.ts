import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  CONFIRM_MS,
  IDLE,
  JOB_ORDER,
  actionId,
  actionLabel,
  actionStatus,
  armedFor,
  describeActionError,
  disarm,
  unexpired,
  jobActions,
  mergeAction,
  offers,
  press,
  runActions,
  runsFor,
  settle,
} from "../src/core/actions";
import type { Action, ActionState, OfferInput } from "../src/core/actions";
import { prOf, targetOf } from "../src/core/target";
import type { Target } from "../src/core/target";
import { MERGE_METHODS } from "../src/core/model";
import type {
  CiState,
  ControlledJob,
  Detail,
  InboxItem,
  Job,
  PrChange,
  RunOrigin,
} from "../src/core/model";
import { err, ok } from "../src/core/result";
import { NO_STACK } from "../src/core/stacks";
import { EMPTY_STATE } from "../src/core/state";
import { describeError } from "../src/core/view";
import type { AccountInput } from "../src/core/view";
import { account } from "./accounts";
import {
  MAIN,
  NOW,
  REPO,
  branchRow,
  fetched,
  gh,
  inboxRow,
  listing,
  pr,
  prRow,
  stackPr,
} from "./rows";

const KEY = "gh:org/repo!1";
const OTHER = "gh:org/repo!2";

const JOB: ControlledJob = {
  id: "check:3",
  name: "test",
  group: "CI",
  stage: null,
  state: "failure",
  url: "https://ci/3",
  time: null,
  control: { kind: "run", repo: REPO, runId: 2, jobId: 3, playable: false },
};

type Armed = Extract<ActionState, { kind: "armed" }>;

const MERGE: Extract<Action, { kind: "merge" }> = {
  kind: "merge",
  pr: pr(1),
  method: "squash",
  deleteBranch: false,
  parent: null,
};
const APPROVE: Action = { kind: "approve", pr: pr(1) };
const change = (of: PrChange): Action => ({ kind: "change", pr: pr(1), change: of });
const AUTO = change({ kind: "auto_merge", method: "squash" });
const UPDATE = change({ kind: "update_branch" });
const COMMENT: Action = { kind: "comment", pr: pr(1), body: "hi" };
const READ: Action = { kind: "read", threads: ["9"] };
const RETRY: Extract<Action, { kind: "retry" }> = { kind: "retry", job: JOB, scope: "failed" };
const CANCEL: Action = { kind: "cancel", job: JOB };
const PLAY: Action = { kind: "play", job: JOB };
const CHECKOUT: Extract<Action, { kind: "handoff" }> = {
  kind: "handoff",
  subject: { kind: "pr", pr: pr(1) },
  prompt: null,
  detail: null,
  stack: NO_STACK,
  clone: null,
};
const REVIEW: Action = { ...CHECKOUT, prompt: "review" };
const CLONE = { url: "git@github.com:org/repo.git", dir: "/src/org/repo" };
const CLONING: Action = { ...CHECKOUT, clone: CLONE };

const INPUT: OfferInput = { state: EMPTY_STATE, detail: null, agent: true };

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

const target = (fields: Parameters<typeof pr>[1] = {}, unread: string[] = []): Target => ({
  key: KEY,
  account: gh,
  subject: { kind: "pr", pr: pr(1, fields), stack: NO_STACK },
  unread,
});

const stackIn = (found: Target | null) =>
  found?.subject.kind === "pr" ? found.subject.stack : null;

const jobIn = (state: CiState): ControlledJob => ({ ...JOB, state });

const running = (action: Action, at = NOW): ActionState => ({
  kind: "running",
  target: KEY,
  action,
  until: at + runsFor(action),
});

describe("press", () => {
  test.each([MERGE, APPROVE, AUTO, UPDATE, RETRY, CANCEL])(
    "arms $kind first, runs it on the second press",
    (action) => {
      const first = press(IDLE, KEY, action, NOW);
      expect(first).toEqual(armed(action));
      expect(press(first, KEY, action, NOW + CONFIRM_MS - 1)).toEqual(
        running(action, NOW + CONFIRM_MS - 1),
      );
    },
  );

  test.each([COMMENT, READ])("runs $kind at once", (action) => {
    expect(press(IDLE, KEY, action, NOW)).toEqual(running(action));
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
    const busy = running(MERGE);
    expect(press(busy, KEY, COMMENT, NOW)).toBe(busy);
  });

  test("a write that never answered takes presses again", () => {
    const lost = running(MERGE);
    expect(press(lost, KEY, COMMENT, NOW + runsFor(MERGE))).toEqual(
      running(COMMENT, NOW + runsFor(MERGE)),
    );
    expect(runsFor(CHECKOUT)).toBeGreaterThan(10 * 60_000);
  });

  test("never runs a confirmed action on its first press", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(MERGE, APPROVE, AUTO, UPDATE, RETRY, CANCEL),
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
    const busy = running(MERGE);
    expect(disarm(busy)).toBe(busy);
  });

  test("an arming that ran out is gone; one still asking stays", () => {
    expect(unexpired(armed(MERGE), NOW + CONFIRM_MS)).toEqual(IDLE);
    expect(unexpired(armed(MERGE), NOW + CONFIRM_MS - 1)).toEqual(armed(MERGE));
    const busy = running(MERGE);
    expect(unexpired(busy, Infinity)).toBe(busy);
  });

  test("settles the running write", () => {
    const busy = running(MERGE);
    expect(settle(busy, MERGE, ok(undefined), NOW)).toEqual({
      kind: "done",
      target: KEY,
      action: MERGE,
    });
    expect(settle(busy, MERGE, err({ kind: "changed" }), NOW)).toEqual({
      kind: "failed",
      target: KEY,
      action: MERGE,
      message: "PR changed, refresh",
    });
  });

  test("ignores an answer when nothing runs", () => {
    expect(settle(IDLE, MERGE, ok(undefined), NOW)).toBe(IDLE);
  });

  test("ignores the late answer of a write no longer running", () => {
    const now = running(COMMENT);
    expect(settle(now, MERGE, ok(undefined), NOW)).toBe(now);
  });

  test("a handoff without clone arms itself again to make one", () => {
    const checking = running(CHECKOUT);
    const noClone = err({ kind: "no_clone", ...CLONE } as const);
    const asking = settle(checking, CHECKOUT, noClone, NOW);
    expect(asking).toEqual(armed(CLONING));
    // The second press runs the armed action, clone included.
    expect(press(asking, KEY, CHECKOUT, NOW + 1)).toEqual(running(CLONING, NOW + 1));
    // A clone that fails anyway is a failure, not a new question.
    const cloning = running(CLONING);
    expect(settle(cloning, CLONING, noClone, NOW)).toMatchObject({ kind: "failed" });
    const merging = running(MERGE);
    expect(settle(merging, MERGE, noClone, NOW)).toMatchObject({ kind: "failed" });
    const local = err({ kind: "local", message: "no" } as const);
    expect(settle(checking, CHECKOUT, local, NOW)).toMatchObject({ kind: "failed", message: "no" });
    expect(settle(cloning, CLONING, local, NOW)).toMatchObject({ kind: "failed", message: "no" });
  });

  test("a press that clones asks first", () => {
    expect(press(IDLE, KEY, CLONING, NOW)).toEqual(armed(CLONING));
  });

  test.each([
    { kind: "auth" },
    { kind: "auth_command", exit: 1, stderr: "no" },
    { kind: "network", message: "down" },
    { kind: "http", status: 500, message: "oops" },
    { kind: "schema", message: "odd" },
  ] as const)("describes a forge error as the list does: %j", (error) => {
    expect(describeActionError(error)).toBe(describeError(error));
  });

  test("a checkout runs at once; another prompt is another press", () => {
    expect(press(IDLE, KEY, CHECKOUT, NOW)).toEqual(running(CHECKOUT));
    expect(press(armed(CLONING), KEY, REVIEW, NOW)).toEqual(running(REVIEW));
  });

  test.each([
    [{ kind: "changed" }, "PR changed, refresh"],
    [
      { kind: "branch_kept", error: { kind: "http", status: 403, message: "no" } },
      "Merged, but the branch stays: HTTP 403: no",
    ],
    [{ kind: "rate_limited" }, "rate limited"],
    [{ kind: "no_clone", ...CLONE }, "No clone found in a space or at /src/org/repo"],
    [{ kind: "local", message: "git fetch failed: no" }, "git fetch failed: no"],
  ] as const)("describes %j", (error, text) => {
    expect(describeActionError(error)).toBe(text);
  });
});

describe("labels and status", () => {
  test.each([
    [
      { kind: "auto_merge", method: "squash" },
      "Merge when ready",
      "Squash into main once nothing blocks it?",
      "Merges when ready ✓",
    ],
    [{ kind: "no_auto_merge" }, "Stop auto-merge", "Stop the auto-merge?", "Auto-merge stopped ✓"],
    [{ kind: "update_branch" }, "Update branch", "Merge main into feature?", "Update sent ✓"],
    [{ kind: "ready" }, "Mark ready", "Mark #1 ready for review?", "Ready for review ✓"],
    [{ kind: "draft" }, "Back to draft", "Turn #1 back into a draft?", "Back to draft ✓"],
  ] satisfies [PrChange, string, string, string][])("the change %j", (of, label, asking, done) => {
    const action = change(of);
    expect(actionLabel(action, false)).toBe(label);
    expect(actionLabel(action, true)).toBe(asking);
    expect(actionStatus(running(action), KEY, NOW)?.text).toBe("Changing…");
    expect(actionStatus({ kind: "done", target: KEY, action }, KEY, NOW)?.text).toBe(done);
  });

  test("ids tell presses apart", () => {
    const actions: Action[] = [
      MERGE,
      { ...MERGE, method: "rebase" },
      { ...MERGE, deleteBranch: true },
      APPROVE,
      AUTO,
      UPDATE,
      COMMENT,
      READ,
      RETRY,
      { ...RETRY, scope: "job" },
      CANCEL,
      PLAY,
      CHECKOUT,
      REVIEW,
    ];
    const ids = actions.map((action) => actionId(action));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      "merge:squash:false",
      "merge:rebase:false",
      "merge:squash:true",
      "approve",
      "change:auto_merge",
      "change:update_branch",
      "comment",
      "read",
      "retry:failed:check:3",
      "retry:job:check:3",
      "cancel:check:3",
      "play:check:3",
      "handoff:checkout",
      "handoff:review",
    ]);
  });

  test.each([
    [MERGE, "Merging…", "Merged ✓"],
    [APPROVE, "Approving…", "Approved ✓"],
    [COMMENT, "Sending…", "Commented ✓"],
    [READ, "Marking read…", "Marked read ✓"],
    [RETRY, "Re-running…", "Re-run started ✓"],
    [CANCEL, "Canceling…", "Cancel sent ✓"],
    [PLAY, "Starting…", "Started ✓"],
    [CHECKOUT, "Preparing…", "Checked out ✓"],
    [REVIEW, "Preparing…", "Agent started ✓"],
  ] as const)("tells how write %# goes", (action, busy, done) => {
    expect(actionStatus(running(action), KEY, NOW)?.text).toBe(busy);
    expect(actionStatus(running(action), OTHER, NOW)?.text).toBe("Another write is running…");
    expect(actionStatus(running(action), OTHER, NOW + runsFor(action))).toBeNull();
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
    [{ ...MERGE, parent: "#11" }, "Squash", "Squash into main while #11 is still open?"],
    [
      { ...MERGE, deleteBranch: true, parent: "!11" },
      "Squash",
      "Squash into main and delete feature while !11 is still open?",
    ],
    [APPROVE, "Approve", "Approve #1?"],
    [RETRY, "Re-run failed", "Re-run failed jobs?"],
    [{ ...RETRY, scope: "job" }, "Re-run", "Re-run test?"],
    [CANCEL, "Cancel run", "Cancel the run?"],
    [PLAY, "Start", "Start test?"],
    [COMMENT, "Comment", "Comment"],
    [READ, "Mark read", "Mark read"],
    [CHECKOUT, "Check out", "Check out"],
    [REVIEW, "Review", "Review"],
    [CLONING, "Check out", "No clone found. Clone git@github.com:org/repo.git into /src/org/repo?"],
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

describe("targetOf", () => {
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
    expect(targetOf(accounts, prRow(1))).toEqual({
      key: KEY,
      account: gh,
      subject: { kind: "pr", pr: pr(1), stack: NO_STACK },
      unread: ["8", "9"],
    });
    expect(targetOf(accounts, prRow(2))?.unread).toEqual([]);
  });

  test("a branch row: its branch, no PR", () => {
    expect(targetOf(accounts, branchRow("github.com/org/repo@main"))).toEqual({
      key: "github.com/org/repo@main",
      account: gh,
      subject: { kind: "branch", branch: MAIN },
      unread: [],
    });
  });

  test("an inbox row: its own thread", () => {
    expect(targetOf(accounts, inboxRow("7"))).toEqual({
      key: "inbox:gh:7",
      account: gh,
      subject: { kind: "inbox" },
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
    expect(prOf(targetOf([failed], prRow(1)))).toEqual(pr(1));
    expect(targetOf([{ ...failed, state: { status: "loading" } }], prRow(1))).toBeNull();
  });

  test("an inbox row belongs to its own account", () => {
    const other: AccountInput = { account: work, state: fetched(listing([])), busy: false };
    expect(targetOf([other, ...accounts], inboxRow("7"))?.account).toEqual(gh);
  });

  test("a branch row is found among others", () => {
    const dev = { ...MAIN, ref: { repo: REPO, branch: "dev" } };
    const both: AccountInput = {
      account: gh,
      state: fetched(listing([], [dev, MAIN])),
      busy: false,
    };
    expect(targetOf([both], branchRow("github.com/org/repo@main"))?.key).toBe(
      "github.com/org/repo@main",
    );
  });

  test("a row its listing dropped has no target", () => {
    expect(targetOf(accounts, prRow(3))).toBeNull();
    expect(targetOf(accounts, branchRow("github.com/org/repo@dev"))).toBeNull();
    expect(targetOf(accounts.slice(0, 1), inboxRow("7"))).toBeNull();
  });
});

const detail = (changes: Detail["changes"]): Detail => ({
  body: null,
  discussions: [],
  jobs: [],
  runs: [],
  rules: null,
  changes,
});

describe("offers", () => {
  test("no row offers nothing", () => {
    expect(offers(null, INPUT)).toEqual({
      merge: null,
      approve: false,
      changes: [],
      comment: false,
      read: false,
      handoff: null,
    });
  });

  test("an inbox row offers mark read when unread", () => {
    const inbox: Target = {
      key: "b",
      account: gh,
      subject: { kind: "inbox" },
      unread: ["1"],
    };
    expect(offers(inbox, INPUT)).toEqual({
      merge: null,
      approve: false,
      changes: [],
      comment: false,
      read: true,
      handoff: null,
    });
  });

  test("a branch row offers its checkout, and fix CI when red", () => {
    const red = { ...MAIN, ci: { kind: "known", state: "failure", url: "u" } } as const;
    const branch: Target = {
      key: "b",
      account: gh,
      subject: { kind: "branch", branch: red },
      unread: [],
    };
    expect(offers(branch, INPUT)).toEqual({
      merge: null,
      approve: false,
      changes: [],
      comment: false,
      read: false,
      handoff: { subject: { kind: "branch", branch: red }, stack: NO_STACK, prompts: ["fix_ci"] },
    });
    expect(offers(branch, { ...INPUT, agent: false }).handoff?.prompts).toEqual([]);
  });

  test("your PR: merge with the first method, no approve", () => {
    expect(offers(target({ mergeMethods: ["squash", "merge"] }), INPUT)).toEqual({
      merge: {
        methods: ["squash", "merge"],
        method: "squash",
        canDeleteBranch: true,
        parent: null,
      },
      approve: false,
      changes: [],
      comment: true,
      read: false,
      handoff: {
        subject: { kind: "pr", pr: pr(1, { mergeMethods: ["squash", "merge"] }) },
        stack: NO_STACK,
        prompts: ["review"],
      },
    });
  });

  test("offers the changes the detail allows, with the merge method last used", () => {
    const read = (fields: Parameters<typeof pr>[1], changes: Detail["changes"]) =>
      offers(target(fields), { ...INPUT, detail: detail(changes) }).changes;
    const all = ["auto_merge", "update_branch", "draft"] as const;
    expect(read({ mergeMethods: ["squash"] }, all)).toEqual([
      { kind: "auto_merge", method: "squash" },
      { kind: "update_branch" },
      { kind: "draft" },
    ]);
    expect(read({ mergeMethods: [], mergeable: "conflicts" }, all)).toEqual([{ kind: "draft" }]);
    expect(offers(target(), INPUT).changes).toEqual([]);
  });

  test("someone else's PR offers approve", () => {
    expect(offers(target({ roles: ["reviewer"] }, ["1"]), INPUT)).toMatchObject({
      approve: true,
      read: true,
    });
  });

  test("the method last used in the repo comes first, when still allowed", () => {
    const state = { ...EMPTY_STATE, mergeMethods: { "github.com/org/repo": "rebase" as const } };
    const input = { ...INPUT, state };
    expect(offers(target({ mergeMethods: [...MERGE_METHODS] }), input).merge?.method).toBe(
      "rebase",
    );
    expect(offers(target({ mergeMethods: ["merge"] }), input).merge?.method).toBe("merge");
  });

  test("no merge on a draft, a conflict or a repo that allows none; no delete on a fork", () => {
    expect(offers(target({ draft: true }), INPUT).merge).toBeNull();
    expect(offers(target({ mergeable: "conflicts" }), INPUT).merge).toBeNull();
    expect(offers(target({ mergeable: "behind" }), INPUT).merge).not.toBeNull();
    expect(offers(target({ mergeMethods: [] }), INPUT).merge).toBeNull();
    const fork = { host: "github.com", path: "me/repo" };
    const head = { repo: fork, branch: "feature", sha: "abc" };
    expect(offers(target({ head }), INPUT).merge?.canDeleteBranch).toBe(false);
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
    const { retry, cancel: canceling, play } = jobActions(jobIn(state));
    expect(retry).toEqual(scope === null ? null : { kind: "retry", job: jobIn(state), scope });
    expect(canceling?.kind ?? null).toBe(cancel);
    expect(play).toBeNull();
  });

  test("a manual job you may start offers play beside cancel", () => {
    const job: ControlledJob = {
      ...JOB,
      state: "manual",
      control: { ...JOB.control, playable: true },
    };
    expect(jobActions(job)).toEqual({
      retry: null,
      cancel: { kind: "cancel", job },
      play: { kind: "play", job },
    });
  });

  test("job actions show in the order start, re-run, cancel", () => {
    expect(JOB_ORDER).toEqual(["play", "retry", "cancel"]);
  });

  test("an external job offers nothing", () => {
    const external: Job = { ...JOB, control: { kind: "external" } };
    expect(jobActions(external)).toEqual({ retry: null, cancel: null, play: null });
  });
});

describe("runActions", () => {
  const NONE = { retry: null, cancel: null, play: null };
  const run: RunOrigin = {
    id: 2,
    workflowId: "W",
    event: "push",
    createdAt: "2026-12-01T12:00:00Z",
    firstAttempt: true,
    state: "failure",
    url: "https://run/2",
  };

  test("cancels while a job is pending, though another failed", () => {
    const members = [jobIn("failure"), jobIn("queued")];
    expect(runActions({ run, members })).toEqual({
      ...NONE,
      cancel: { kind: "cancel", job: jobIn("queued") },
    });
  });

  test.each(["failure", "canceled"] as const)("re-runs what failed after a %s", (state) => {
    expect(runActions({ run, members: [jobIn("success"), jobIn(state)] })).toEqual({
      ...NONE,
      retry: { kind: "retry", job: jobIn(state), scope: "failed" },
    });
  });

  test("offers nothing once passed, without a run, or for external checks", () => {
    const external: Job = { ...JOB, control: { kind: "external" } };
    expect(runActions({ run, members: [jobIn("success")] })).toEqual(NONE);
    expect(runActions({ run: null, members: [JOB] })).toEqual(NONE);
    expect(runActions({ run, members: [external] })).toEqual(NONE);
  });
});

describe("stacks", () => {
  const STACK = [stackPr(1), stackPr(2, "b1"), stackPr(3, "b2")];
  const accounts: AccountInput[] = [{ account: gh, state: fetched(listing(STACK)), busy: false }];

  test("a PR row's target knows its stack", () => {
    expect(stackIn(targetOf(accounts, prRow(2)))).toEqual({
      parent: stackPr(1),
      restack: null,
      above: [stackPr(3, "b2")],
    });
  });

  test("merging a PR on an open one names it, and mergeAction carries it", () => {
    const child = targetOf(accounts, prRow(2));
    const merge = offers(child, INPUT).merge;
    expect(merge?.parent).toBe("#1");
    const childPr = prOf(child);
    if (merge === null || childPr === null) throw new Error("no merge");
    expect(mergeAction(childPr, merge, "squash", true)).toEqual({
      kind: "merge",
      pr: childPr,
      method: "squash",
      deleteBranch: true,
      parent: "#1",
    });
    expect(offers(targetOf(accounts, prRow(1)), INPUT).merge?.parent).toBeNull();
  });

  test("a PR behind its parent offers a restack, and the checkout carries the stack", () => {
    const behind = [stackPr(1), stackPr(2, "b1", { mergeable: "behind" })];
    const input: AccountInput[] = [{ account: gh, state: fetched(listing(behind)), busy: false }];
    const handoff = offers(targetOf(input, prRow(2)), INPUT).handoff;
    expect(handoff?.prompts).toEqual(["review", "restack"]);
    expect(handoff?.stack.parent).toEqual(stackPr(1));
  });
});
