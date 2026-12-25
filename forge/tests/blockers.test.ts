import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { blockerText, mergeBlockers, mergeText, someNames } from "../src/core/blockers";
import type { Blocker } from "../src/core/blockers";
import type { CiState, Detail, Discussion, Job, MergeRules, PullRequest } from "../src/core/model";
import { pr } from "./rows";

const job = (name: string, state: CiState, runId: number | null = null): Job => ({
  id: name,
  name,
  group: null,
  stage: null,
  state,
  url: "u",
  time: null,
  control: runId === null ? { kind: "external" } : { kind: "logless", runId },
});

const thread = (id: string, resolved: boolean): Discussion => ({
  kind: "thread",
  id,
  path: "a.ts",
  line: 1,
  resolved,
  comments: [{ author: "me", body: "hi", createdAt: "2026-12-01T12:00:00Z", url: "u" }],
});

const detail = (fields: Partial<Detail> = {}): Detail => ({
  body: null,
  discussions: [],
  jobs: [],
  runs: [],
  rules: { checks: [], threads: false },
  changes: [],
  ...fields,
});

const needs = (...checks: string[]): MergeRules => ({ checks, threads: false });
const BLOCKED: Partial<PullRequest> = { mergeable: "blocked" };

describe("mergeBlockers", () => {
  test.each([
    ["clean", {}, []],
    ["not computed yet", { mergeable: "unknown" }, []],
    ["a clean draft", { draft: true }, [{ kind: "draft" }]],
    ["conflicts", { mergeable: "conflicts" }, [{ kind: "conflicts" }]],
    ["behind", { mergeable: "behind" }, [{ kind: "behind", base: "main" }]],
    ["no review", { ...BLOCKED, review: "required" }, [{ kind: "review_required" }]],
    [
      "changes requested",
      { ...BLOCKED, review: "changes_requested" },
      [{ kind: "changes_requested" }],
    ],
    ["nothing known", BLOCKED, [{ kind: "other", rules: false }]],
  ] satisfies [string, Partial<PullRequest>, Blocker[]][])(
    "%s, before the detail",
    (_name, fields, blockers) => {
      expect(mergeBlockers(pr(1, fields), null)).toEqual(blockers);
    },
  );

  test("a clean PR is not blocked by a failed check", () => {
    const failed = detail({ rules: needs("ci"), jobs: [job("ci", "failure")] });
    expect(mergeBlockers(pr(1), failed)).toEqual([]);
  });

  test.each([
    ["failure", { kind: "checks_failed", names: ["ci"] }],
    ["canceled", { kind: "checks_failed", names: ["ci"] }],
    ["manual", { kind: "checks_manual", names: ["ci"] }],
    ["running", { kind: "checks_running", names: ["ci"] }],
    ["queued", { kind: "checks_running", names: ["ci"] }],
    ["success", { kind: "other", rules: true }],
    ["neutral", { kind: "other", rules: true }],
    ["skipped", { kind: "other", rules: true }],
  ] satisfies [CiState, Blocker][])("a required check that is %s", (state, blocker) => {
    const read = detail({ rules: needs("ci"), jobs: [job("ci", state), job("other", "failure")] });
    expect(mergeBlockers(pr(1, BLOCKED), read)).toEqual([blocker]);
  });

  test.each([
    ["running", { kind: "checks_running", names: ["ci"] }],
    ["success", { kind: "checks_missing", names: ["ci"] }],
  ] satisfies [CiState, Blocker][])(
    "a check not reported while another is %s",
    (state, blocker) => {
      const read = detail({ rules: needs("ci"), jobs: [job("e2e", state)] });
      expect(mergeBlockers(pr(1, BLOCKED), read)).toEqual([blocker]);
    },
  );

  test.each([
    // GitHub cuts a long name in the rules.
    ["build (lin...", "checks_failed"],
    ["build (lin", "checks_missing"],
  ])("the required name %s is %s", (required, kind) => {
    const read = detail({ rules: needs(required), jobs: [job("build (linux, amd64)", "failure")] });
    expect(mergeBlockers(pr(1, BLOCKED), read)).toMatchObject([{ kind, names: [required] }]);
  });

  test("a whole run counts each of its jobs but the manual ones, and no other run's", () => {
    const jobs = [
      job("a", "failure", 1),
      job("b", "manual", 1),
      job("c", "running", 1),
      job("d", "success", 1),
      job("child", "failure", 2),
      job("other CI", "failure"),
    ];
    const read = detail({ rules: { checks: 1, threads: false }, jobs });
    expect(mergeBlockers(pr(1, BLOCKED), read)).toEqual([
      { kind: "checks_failed", names: ["a"] },
      { kind: "checks_running", names: ["c"] },
    ]);
  });

  test("open threads count only where the branch asks to resolve them", () => {
    const discussions = [thread("a", false), thread("b", true), thread("c", false)];
    const read = (threads: boolean) =>
      mergeBlockers(pr(1, BLOCKED), detail({ discussions, rules: { checks: [], threads } }));
    expect(read(true)).toEqual([{ kind: "threads", count: 2 }]);
    expect(read(false)).toEqual([{ kind: "other", rules: true }]);
  });

  test("puts what needs you first", () => {
    const read = detail({
      discussions: [thread("a", false)],
      jobs: [job("bad", "failure"), job("go", "manual"), job("slow", "running")],
      rules: { checks: ["slow", "go", "bad"], threads: true },
    });
    const one = pr(1, { mergeable: "conflicts", draft: true, review: "required" });
    expect(mergeBlockers(one, read).map((blocker) => blocker.kind)).toEqual([
      "conflicts",
      "checks_failed",
      "checks_manual",
      "draft",
      "review_required",
      "threads",
      "checks_running",
    ]);
  });

  test("always says why a blocked PR is blocked", () => {
    const states = fc.constantFrom<CiState>(
      "queued",
      "running",
      "success",
      "failure",
      "canceled",
      "skipped",
      "manual",
      "neutral",
    );
    const name = fc.constantFrom("a", "b", "c", "a...");
    fc.assert(
      fc.property(
        fc.array(fc.tuple(name, states)),
        fc.oneof(fc.constantFrom(1, 2), fc.array(name)),
        fc.boolean(),
        fc.constantFrom("blocked" as const, "behind" as const, "conflicts" as const),
        (jobs, checks, threads, mergeable) => {
          const read = detail({
            jobs: jobs.map(([of, state]) => job(of, state, 1)),
            rules: { checks, threads },
          });
          const one = pr(1, { mergeable });
          expect(mergeBlockers(one, read).length).toBeGreaterThan(0);
          expect(mergeText(one, read)).not.toBe("");
        },
      ),
    );
  });
});

describe("the text", () => {
  test.each([
    [{ kind: "conflicts" }, "conflicts"],
    [{ kind: "checks_failed", names: ["a", "b"] }, "failed: a, b"],
    [{ kind: "checks_manual", names: ["a"] }, "needs a go: a"],
    [{ kind: "changes_requested" }, "changes requested"],
    [{ kind: "draft" }, "draft"],
    [{ kind: "review_required" }, "needs a review"],
    [{ kind: "threads", count: 1 }, "1 open thread"],
    [{ kind: "threads", count: 2 }, "2 open threads"],
    [{ kind: "checks_missing", names: ["a"] }, "did not run: a"],
    [{ kind: "behind", base: "main" }, "behind main"],
    [{ kind: "checks_running", names: ["a"] }, "waiting for a"],
    [{ kind: "other", rules: true }, "blocked by another rule"],
    [{ kind: "other", rules: false }, "blocked"],
  ] satisfies [Blocker, string][])("%j", (blocker, text) => {
    expect(blockerText(blocker)).toBe(text);
  });

  test("names three checks, and counts the rest", () => {
    expect(someNames(["a", "b", "c"])).toBe("a, b, c");
    expect(someNames(["a", "b", "c", "d", "e"])).toBe("a, b, c +2");
  });

  test("joins the blockers, else says ready or unknown", () => {
    expect(mergeText(pr(1, { mergeable: "conflicts", review: "required" }), null)).toBe(
      "conflicts · needs a review",
    );
    expect(mergeText(pr(1), null)).toBe("ready");
    expect(mergeText(pr(1, { mergeable: "unknown" }), null)).toBe("unknown");
  });
});
