import { describe, expect, test } from "bun:test";
import { cardView, jobCounts, sizeText } from "../src/core/card";
import type { Tone } from "../src/core/card";
import type { CiState, Detail, Job, PullRequest } from "../src/core/model";
import { NO_HISTORY } from "../src/core/stats";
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

const lines = (fields: Partial<PullRequest>, read: Detail | null) =>
  cardView(prRow(1), pr(1, fields), read, NO_HISTORY, NOW)?.lines;

describe("cardView", () => {
  test("shows what the listing knows while the detail loads", () => {
    expect(cardView({ ...prRow(1), title: "A long title" }, pr(1), null, NO_HISTORY, NOW)).toEqual({
      ref: "org/repo#1",
      title: "A long title",
      lines: [
        { text: "feature → main", tone: "muted" },
        { text: "Merge: ready", tone: "good" },
        { text: "Loading…", tone: "muted" },
      ],
    });
  });

  test("shows the detail once fetched", () => {
    const read = detail({
      discussions: [said("a"), said("b")],
      jobs: [job("lint", "failure"), job("unit", "success"), job("e2e", "running")],
      rules: { checks: ["lint"], threads: false },
    });
    const size = { additions: 51, deletions: 11, files: 4 };
    expect(lines({ mergeable: "blocked", review: "approved", size }, read)).toEqual([
      { text: "feature → main", tone: "muted" },
      { text: "Merge: failed: lint", tone: "bad" },
      { text: "approved · +51 −11, 4 files · 2 comments", tone: "plain" },
      { text: "CI: 1 failed, 1 running, 1 passed", tone: "plain" },
      { text: "Failing: lint", tone: "bad" },
    ]);
  });

  test("counts one comment, and says when there is no check", () => {
    expect(lines({}, detail({ discussions: [said("a")] }))?.slice(2)).toEqual([
      { text: "1 comment", tone: "plain" },
      { text: "No checks", tone: "muted" },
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
    expect(lines(fields, null)?.[1]?.tone).toBe(tone);
  });

  test("says a restack is needed", () => {
    const view = cardView({ ...prRow(1), restack: "#2 merged" }, pr(1), detail(), NO_HISTORY, NOW);
    expect(view?.lines.at(-1)).toEqual({ text: "Restack: #2 merged", tone: "wait" });
  });

  test("a PR that left the listings has no card", () => {
    expect(cardView(prRow(1), null, null, NO_HISTORY, NOW)).toBeNull();
  });

  test("a branch shows its checks", () => {
    const row = branchRow("b");
    expect(cardView(row, null, null, NO_HISTORY, NOW)).toEqual({
      ref: "org/repo",
      title: "main",
      lines: [{ text: "Loading…", tone: "muted" }],
    });
    expect(
      cardView(row, null, detail({ jobs: [job("a", "success")] }), NO_HISTORY, NOW)?.lines,
    ).toEqual([{ text: "CI: 1 passed", tone: "plain" }]);
  });

  test("an inbox item shows its title and reason", () => {
    const row = { ...inboxRow("1"), title: "About", reason: "review_requested_by_team" };
    expect(cardView(row, null, null, NO_HISTORY, NOW)).toEqual({
      ref: "org/repo",
      title: "About",
      lines: [{ text: "review requested by team", tone: "muted" }],
    });
  });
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
    "1 failed, 1 canceled, 1 running, 1 queued, 1 manual, 2 passed, 1 neutral, 1 skipped",
  );
  expect(jobCounts([])).toBeNull();
});

test("sizeText counts files", () => {
  expect(sizeText({ additions: 1, deletions: 0, files: 1 })).toBe("+1 −0, 1 file");
  expect(sizeText({ additions: 1, deletions: 2, files: 3 })).toBe("+1 −2, 3 files");
});
