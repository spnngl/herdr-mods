import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { GROWN_LINES, barOf, grownView, jobCounts, sizeText } from "../src/core/grown";
import type { Tone } from "../src/core/grown";
import { CI_STATES } from "../src/core/model";
import type { CiState, Detail, Job, PullRequest } from "../src/core/model";
import { NO_HISTORY } from "../src/core/stats";
import type { Row } from "../src/core/view";
import { NOW, branchRow, inboxRow, pr, prRow } from "./rows";

const job = (name: string, state: CiState): Job => ({
  id: name,
  name,
  group: null,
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

const lines = (fields: Partial<PullRequest>, read: Detail | null) =>
  grown(prRow(1), pr(1, fields), read)?.lines;

describe("grownView", () => {
  test("shows what the listing knows while the detail loads", () => {
    expect(grown(prRow(1), pr(1), null)).toEqual({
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
    expect(lines({}, read)?.[1]).toEqual({
      text: "1 passed · 20m of runner time",
      tone: "plain",
    });
    // A branch has the room for a line of its own.
    expect(grown(branchRow("b"), null, read)?.lines).toEqual([
      { text: "1 passed", tone: "plain" },
      { text: "20m of runner time", tone: "plain" },
      { text: "org/repo", tone: "muted" },
    ]);
  });

  test("counts one comment, and says when there is no check", () => {
    expect(lines({}, detail({ discussions: [said("a")] }))?.slice(1)).toEqual([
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
    expect(lines(fields, null)?.[0]?.tone).toBe(tone);
  });

  test("a PR its checks alone keep waits", () => {
    const read = detail({
      jobs: [job("unit", "running")],
      rules: { checks: ["unit"], threads: false },
    });
    expect(lines({ mergeable: "blocked" }, read)?.[0]).toEqual({
      text: "Merge: waiting for unit",
      tone: "wait",
    });
  });

  test("has an empty bar without checks", () => {
    expect(grown(prRow(1), pr(1), detail())?.bar).toEqual([]);
  });

  test("says a restack is needed", () => {
    const view = grown({ ...prRow(1), restack: "#2 merged" }, pr(1), detail());
    expect(view?.lines[0]?.text).toBe("Merge: ready · restack: #2 merged");
  });

  test("a PR that left the listings does not grow", () => {
    expect(grown(prRow(1), null, null)).toBeNull();
  });

  test("a branch shows its checks", () => {
    const repo = { text: "org/repo", tone: "muted" } as const;
    expect(grown(branchRow("b"), null, null)).toEqual({
      bar: [],
      lines: [{ text: "Loading…", tone: "muted" }, repo],
    });
    expect(grown(branchRow("b"), null, detail({ jobs: [job("a", "success")] }))).toEqual({
      bar: [{ state: "success", count: 1 }],
      lines: [{ text: "1 passed", tone: "plain" }, repo],
    });
  });

  test("an inbox item shows its reason", () => {
    const row = { ...inboxRow("1"), reason: "review_requested_by_team" };
    expect(grown(row, null, null)).toEqual({
      bar: [],
      lines: [
        { text: "review requested by team", tone: "plain" },
        { text: "org/repo", tone: "muted" },
      ],
    });
  });

  test("never has more lines than a row has room for", () => {
    for (const row of [prRow(1), branchRow("b"), inboxRow("1")])
      expect(grown(row, pr(1), detail())?.lines.length).toBeLessThanOrEqual(GROWN_LINES);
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

test("jobCounts puts the worst first, and names every state", () => {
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
  expect(jobCounts(states.map((state, i) => job(String(i), state)))).toBe(
    "1 failed (7), 1 canceled, 1 running, 1 queued, 1 manual, 2 passed, 1 neutral, 1 skipped",
  );
  expect(jobCounts([])).toBe("");
});

test("sizeText counts files", () => {
  expect(sizeText({ additions: 1, deletions: 0, files: 1 })).toBe("+1 −0, 1 file");
  expect(sizeText({ additions: 1, deletions: 2, files: 3 })).toBe("+1 −2, 3 files");
});
