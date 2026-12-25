import { describe, expect, test } from "bun:test";
import { SECTIONS } from "../src/core/config";
import { ALL } from "../src/core/filter";
import type { PrKey, PullRequest, Restack } from "../src/core/model";
import { listView } from "../src/core/view";
import type { ListInput, PrRow } from "../src/core/view";
import { NOW, detailIn, fetched, filterOf, gh, listing, stackPr } from "./rows";

const key = (number: number): PrKey => stackPr(number).key;
const RED = { kind: "known", state: "failure", url: "u" } as const;

function view(
  prs: readonly PullRequest[],
  fields: Partial<ListInput> = {},
  restacks: Restack[] = [],
) {
  const accounts = [{ account: gh, state: fetched({ ...listing(prs), restacks }), busy: false }];
  const input: ListInput = {
    accounts,
    sections: ["mine"],
    spaces: [],
    focusedSpace: null,
    pipelines: [],
    filter: ALL,
    folds: [],
    hidden: new Set(),
    now: NOW,
    ...fields,
  };
  return { accounts, rows: listView(input).rows.filter((row) => row.kind === "pr") };
}

const numbers = (rows: readonly PrRow[]) => rows.map((row) => row.numberLabel);

const STACK = [stackPr(5), stackPr(3, "b2"), stackPr(1), stackPr(2, "b1")];

describe("stacks in the list", () => {
  test("a stack's PRs come together, parents first", () => {
    expect(numbers(view(STACK).rows)).toEqual(["#5", "#1", "#2", "#3"]);
  });

  test("a stack ranks by its most pressing PR", () => {
    const urgent = [...STACK.slice(0, 1), stackPr(3, "b2", { ci: RED }), ...STACK.slice(2)];
    expect(numbers(view(urgent).rows)).toEqual(["#1", "#2", "#3", "#5"]);
  });

  test("each stacked row knows its place; a lone PR has none", () => {
    const [lone, root, middle] = view(STACK).rows;
    expect(lone?.stack).toBeNull();
    expect(root?.stack).toEqual({
      depth: 0,
      position: "1/3",
      root: key(1),
      rootRow: `mine:${key(1)}`,
      fold: { folded: false, hidden: 0 },
    });
    expect(middle?.stack).toEqual({
      depth: 1,
      position: "2/3",
      root: key(1),
      rootRow: `mine:${key(1)}`,
      fold: null,
    });
  });

  test("a folded stack shows its bottom PR, with what it hides", () => {
    const { rows } = view(STACK, { folds: [key(1)] });
    expect(numbers(rows)).toEqual(["#5", "#1"]);
    expect(rows[1]?.stack?.fold).toEqual({ folded: true, hidden: 2 });
  });

  test("a filter that hides the bottom PR shows the rest of a folded stack", () => {
    const { rows } = view(STACK, { folds: [key(1)], filter: filterOf("title:3") });
    expect(numbers(rows)).toEqual(["#3"]);
  });

  test("a fold of a stack not listed changes nothing", () => {
    expect(numbers(view(STACK, { folds: [key(9)] }).rows)).toEqual(["#5", "#1", "#2", "#3"]);
  });

  test("all sections list every stack", () => {
    const roles = { roles: ["author", "reviewer"] as const };
    const both = STACK.map((one) => ({ ...one, ...roles }));
    const { rows } = view(both, { sections: SECTIONS });
    expect(rows.map((row) => row.id.split(":")[0])).toEqual([
      ...Array.from({ length: 4 }, () => "review_requested"),
      ...Array.from({ length: 4 }, () => "mine"),
    ]);
    expect(rows[1]?.stack?.rootRow).toBe(`review_requested:${key(1)}`);
  });
});

describe("restacks in the list", () => {
  const RESTACK: Restack = {
    child: key(2),
    childSha: "s2",
    parent: {
      key: key(1),
      number: 1,
      forge: "github",
      branch: "b1",
      sha: "s1",
      base: "main",
      state: "merged",
    },
  };

  test("the child says why, and its detail too", () => {
    const { accounts, rows } = view([stackPr(2, "b1"), stackPr(3, "b2")], {}, [RESTACK]);
    const [child, above] = rows;
    expect(child?.restack).toBe("#1 was merged");
    expect(above?.restack).toBeNull();
    if (child === undefined) throw new Error("no row");
    expect(detailIn(accounts, child, NOW)?.facts).toContainEqual({
      label: "Restack",
      value: "#1 was merged: its commits are still here",
    });
    expect(detailIn(accounts, child, NOW)?.facts).toContainEqual({
      label: "Stack",
      value: "1/2",
    });
  });
});
