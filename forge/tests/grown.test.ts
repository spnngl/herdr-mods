import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  GROWN_LINES,
  GROWN_WORKFLOWS,
  barOf,
  countsText,
  grownView,
  sizeText,
} from "../src/core/grown";
import type { Tone } from "../src/core/grown";
import { CI_STATES } from "../src/core/model";
import type { CiState, Detail, Job, PullRequest } from "../src/core/model";
import { NO_HISTORY } from "../src/core/stats";
import type { CiRow, Row } from "../src/core/view";
import { NOW, REPO, branchRow, inboxRow, pr, prRow } from "./rows";

const job = (name: string, state: CiState): Job => ({
  id: name,
  name,
  group: null,
  stage: null,
  state,
  url: "u",
  time: null,
  control: { kind: "external" },
});

const detail = (fields: Partial<Detail> = {}): Detail => ({
  body: null,
  discussions: [],
  jobs: [],
  runs: [],
  rules: null,
  changes: [],
  ...fields,
});

const said = (id: string): Detail["discussions"][number] => ({
  kind: "comment",
  id,
  comment: { author: "me", body: "hi", createdAt: "2026-12-01T12:00:00Z", url: "u" },
});

const grown = (row: Row, one: PullRequest | null, read: Detail | null) =>
  grownView(row, one, read, NO_HISTORY, NOW);

const checksOf = (row: Row, one: PullRequest | null, read: Detail | null) => {
  const view = grown(row, one, read);
  if (view?.kind !== "checks") throw new Error("not a row of checks");
  return view;
};

const lines = (fields: Partial<PullRequest>, read: Detail | null) =>
  checksOf(prRow(1), pr(1, fields), read).lines;

describe("grownView", () => {
  test("shows what the listing knows while the detail loads", () => {
    expect(grown(prRow(1), pr(1), null)).toEqual({
      kind: "checks",
      bar: [],
      lines: [
        { text: "Merge: ready", tone: "good" },
        { text: "Loading…", tone: "muted" },
        { text: "me · feature → main", tone: "muted" },
      ],
    });
  });

  test("shows the detail once fetched", () => {
    const read = detail({
      discussions: [said("a"), said("b")],
      jobs: [job("unit", "success"), job("lint", "failure"), job("e2e", "running")],
      rules: { checks: ["lint"], threads: false },
    });
    const size = { additions: 51, deletions: 11, files: 4 };
    const one = pr(1, { mergeable: "blocked", review: "approved", size });
    expect(grown(prRow(1), one, read)).toEqual({
      kind: "checks",
      bar: [
        { state: "failure", count: 1 },
        { state: "running", count: 1 },
        { state: "success", count: 1 },
      ],
      lines: [
        { text: "Merge: failed: lint", tone: "bad" },
        { text: "1 failed (lint), 1 running, 1 passed", tone: "bad" },
        {
          text: "approved · +51 −11, 4 files · 2 comments · me · feature → main",
          tone: "muted",
        },
      ],
    });
  });

  test("adds what the checks took", () => {
    const time = { startedAt: "2026-12-02T11:00:00Z", endedAt: "2026-12-02T11:20:00Z" };
    const control = {
      kind: "run",
      repo: { host: "github.com", path: "org/repo" },
      runId: 1,
      jobId: 1,
      playable: false,
    } as const;
    const read = detail({ jobs: [{ ...job("unit", "success"), time, control }] });
    expect(lines({}, read)[1]).toEqual({
      text: "1 passed · 20m of runner time",
      tone: "plain",
    });
    // A branch has the room for a line of its own.
    expect(checksOf(branchRow("b"), null, read).lines).toEqual([
      { text: "1 passed", tone: "plain" },
      { text: "20m of runner time", tone: "plain" },
      { text: "org/repo", tone: "muted" },
    ]);
  });

  test("counts one comment, and says when there is no check", () => {
    expect(lines({}, detail({ discussions: [said("a")] })).slice(1)).toEqual([
      { text: "No checks", tone: "muted" },
      { text: "1 comment · me · feature → main", tone: "muted" },
    ]);
  });

  test.each([
    [{ mergeable: "clean" }, "good"],
    [{ mergeable: "unknown" }, "muted"],
    [{ draft: true }, "wait"],
    [{ mergeable: "blocked" }, "wait"],
    [{ mergeable: "blocked", review: "required" }, "wait"],
    [{ mergeable: "conflicts", review: "required" }, "bad"],
    [{ mergeable: "behind" }, "bad"],
  ] satisfies [Partial<PullRequest>, Tone][])("the merge line of %j is %s", (fields, tone) => {
    expect(lines(fields, null)[0]?.tone).toBe(tone);
  });

  test("a PR its checks alone keep waits", () => {
    const read = detail({
      jobs: [job("unit", "running")],
      rules: { checks: ["unit"], threads: false },
    });
    expect(lines({ mergeable: "blocked" }, read)[0]).toEqual({
      text: "Merge: waiting for unit",
      tone: "wait",
    });
  });

  test("has an empty bar without checks", () => {
    expect(checksOf(prRow(1), pr(1), detail()).bar).toEqual([]);
  });

  test("says a restack is needed", () => {
    const view = checksOf({ ...prRow(1), restack: "#2 merged" }, pr(1), detail());
    expect(view.lines[0]?.text).toBe("Merge: ready · restack: #2 merged");
  });

  test("a PR that left the listings does not grow", () => {
    expect(grown(prRow(1), null, null)).toBeNull();
  });

  test("a branch shows its checks", () => {
    const repo = { text: "org/repo", tone: "muted" } as const;
    expect(grown(branchRow("b"), null, null)).toEqual({
      kind: "checks",
      bar: [],
      lines: [{ text: "Loading…", tone: "muted" }, repo],
    });
    expect(grown(branchRow("b"), null, detail({ jobs: [job("a", "success")] }))).toEqual({
      kind: "checks",
      bar: [{ state: "success", count: 1 }],
      lines: [{ text: "1 passed", tone: "plain" }, repo],
    });
  });

  test("an inbox item shows its reason", () => {
    const row = { ...inboxRow("1"), reason: "review_requested_by_team" };
    expect(grown(row, null, null)).toEqual({
      kind: "checks",
      bar: [],
      lines: [
        { text: "review requested by team", tone: "plain" },
        { text: "org/repo", tone: "muted" },
      ],
    });
  });

  test("never has more lines than a row has room for", () => {
    for (const row of [prRow(1), branchRow("b"), inboxRow("1")])
      expect(checksOf(row, pr(1), detail()).lines.length).toBeLessThanOrEqual(GROWN_LINES);
  });
});

const ciRow = (states: readonly CiState[]): CiRow => ({
  kind: "ci",
  id: "ci:gh:1",
  key: prRow(1).key,
  repo: "org/repo",
  subject: "#1 Title 1",
  ci: "failure",
  url: "u",
  age: "1h",
  bar: [],
  summary: "",
  workflows: states.map((state, i) => ({
    run: i,
    name: `w${i}`,
    state,
    time: null,
    progress: null,
  })),
  spaces: [],
});

const workflowsOf = (row: CiRow, one: PullRequest | null, read: Detail | null) => {
  const view = grown(row, one, read);
  if (view?.kind !== "workflows") throw new Error("not a row of workflows");
  return view;
};

const inRun = (name: string, runId: number, state: CiState): Job => ({
  ...job(name, state),
  control: { kind: "run", repo: REPO, runId, jobId: 1, playable: false },
});

describe("a row of the Actions tab grows to its workflows", () => {
  test("all of them while they fit", () => {
    const view = workflowsOf(ciRow(["failure", "running", "success", "success"]), null, null);
    expect(view.workflows.map(({ name }) => name)).toEqual(["w0", "w1", "w2", "w3"]);
    expect(view.others).toBeNull();
    expect(view.merge).toBeNull();
  });

  test("else the worst, and a line for the others", () => {
    const states = ["failure", "running", "running", "queued", "success", "success"] as const;
    const view = workflowsOf(ciRow(states), null, null);
    expect(view.workflows.map(({ name }) => name)).toEqual(["w0", "w1", "w2"]);
    expect(view.others).toBe("1 queued, 2 passed: w3, w4, w5");
  });

  test("names each one's own failed jobs, once they are read", () => {
    const row = ciRow(["failure", "failure", "success"]);
    const jobs = [
      inRun("lint", 0, "failure"),
      inRun("unit", 0, "success"),
      inRun("e2e", 1, "failure"),
      inRun("docs", 2, "success"),
    ];
    const failed = (read: Detail | null) =>
      workflowsOf(row, null, read).workflows.map((workflow) => workflow.failed);
    expect(failed(null)).toEqual([null, null, null]);
    expect(failed(detail({ jobs }))).toEqual(["lint", "e2e", null]);
  });

  test("says what blocks the merge of a PR", () => {
    expect(workflowsOf(ciRow(["success"]), pr(1), null).merge).toEqual({
      text: "Merge: ready",
      tone: "good",
    });
  });

  test("never has more lines than a row has room for", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...CI_STATES), { minLength: 1 }), (states) => {
        const { workflows, others } = workflowsOf(ciRow(states), null, null);
        expect(workflows.length + (others === null ? 0 : 1)).toBeLessThanOrEqual(GROWN_WORKFLOWS);
      }),
    );
  });
});

const jobs = fc.array(
  fc.tuple(fc.string(), fc.constantFrom(...CI_STATES)).map(([name, state]) => job(name, state)),
);

test("barOf counts every job once, worst first", () => {
  fc.assert(
    fc.property(jobs, (all) => {
      const bar = barOf(all);
      expect(bar.reduce((sum, { count }) => sum + count, 0)).toBe(all.length);
      expect(new Set(bar.map(({ state }) => state)).size).toBe(bar.length);
      if (all.some(({ state }) => state === "failure")) expect(bar[0]?.state).toBe("failure");
    }),
  );
});

test("countsText puts the worst first, and names every state", () => {
  const states: CiState[] = [
    "skipped",
    "success",
    "neutral",
    "manual",
    "queued",
    "running",
    "canceled",
    "failure",
    "success",
  ];
  const all = states.map((state, i) => job(String(i), state));
  expect(countsText(all, ["7"])).toBe(
    "1 failed (7), 1 canceled, 1 running, 1 queued, 2 passed, 1 manual, 1 neutral, 1 skipped",
  );
  expect(countsText([job("a", "failure")])).toBe("1 failed");
  expect(countsText([])).toBe("");
});

test("sizeText counts files", () => {
  expect(sizeText({ additions: 1, deletions: 0, files: 1 })).toBe("+1 −0, 1 file");
  expect(sizeText({ additions: 1, deletions: 2, files: 3 })).toBe("+1 −2, 3 files");
});
