import { describe, expect, test } from "bun:test";
import type { PullRequest, Role } from "../src/core/model";
import { NEARBY, PREFETCH_PER_ACCOUNT, nearbySources, prefetchSources } from "../src/core/prefetch";
import type { AccountInput } from "../src/core/view";
import { MAIN, branchRow, fetched, gh, inboxRow, listing, pr, prRow } from "./rows";

const keysOf = (prs: readonly PullRequest[]): string[] =>
  prefetchSources(gh, listing(prs)).map((source) => source.key);

const asked = (number: number, roles: readonly Role[], fields: Partial<PullRequest> = {}) =>
  pr(number, { roles, ...fields });

describe("prefetchSources", () => {
  test.each<[string, PullRequest, boolean]>([
    ["a review asked of you", asked(1, ["reviewer"]), true],
    ["a PR assigned to you", asked(1, ["assignee"]), true],
    [
      "your PR with red CI",
      asked(1, ["author"], { ci: { kind: "known", state: "failure", url: "" } }),
      true,
    ],
    ["your PR with changes asked", asked(1, ["author"], { review: "changes_requested" }), true],
    ["a PR with unread news", asked(1, ["mentioned"], { unread: 1 }), true],
    ["your green PR", asked(1, ["author"]), false],
    ["a PR you were mentioned in, read", asked(1, ["mentioned"]), false],
  ])("%s", (_label, one, wanted) => {
    expect(keysOf([one])).toEqual(wanted ? [one.key] : []);
  });

  test("takes the most recently updated first, up to the cap", () => {
    const prs = Array.from({ length: PREFETCH_PER_ACCOUNT + 5 }, (_, at) =>
      asked(at + 1, ["reviewer"], { updatedAt: new Date(Date.UTC(2026, 0, at + 1)).toISOString() }),
    );
    const keys = keysOf(prs);
    expect(keys).toHaveLength(PREFETCH_PER_ACCOUNT);
    expect(keys[0]).toBe(prs.at(-1)?.key);
    expect(keys).not.toContain(prs[0]?.key);
  });

  test("signs each source as the detail pane does", () => {
    const one = asked(1, ["reviewer"]);
    expect(prefetchSources(gh, listing([one]))).toEqual([
      {
        key: one.key,
        signature: "2026-12-01T12:00:00Z\0success",
        account: gh,
        target: { kind: "pr", pr: one },
      },
    ]);
  });
});

const numbers = (sources: readonly { readonly key: string }[]): string[] =>
  sources.map((source) => source.key.replace(/^.*!/, ""));

describe("nearbySources", () => {
  const accounts: AccountInput[] = [
    {
      account: gh,
      state: fetched(
        listing(
          [1, 2, 3, 4, 5, 6].map((n) => pr(n)),
          [MAIN],
        ),
      ),
      busy: false,
    },
  ];
  const rows = [1, 2, 3, 4, 5, 6].map((n) => prRow(n));

  test("takes the rows around the selection, nearest first", () => {
    expect(NEARBY).toBe(2);
    expect(numbers(nearbySources(accounts, rows, rows[2] ?? null))).toEqual(["4", "2", "5", "1"]);
  });

  test("stops at the ends of the list", () => {
    expect(numbers(nearbySources(accounts, rows, rows[0] ?? null))).toEqual(["2", "3"]);
    expect(numbers(nearbySources(accounts, rows, rows[5] ?? null))).toEqual(["5", "4"]);
  });

  test("nothing without a selection", () => {
    expect(nearbySources(accounts, rows, null)).toEqual([]);
  });

  test("skips inbox rows and rows no listing has, keeps branches", () => {
    const mixed = [inboxRow("t1"), prRow(9), prRow(1), branchRow("github.com/org/repo@main")];
    expect(nearbySources(accounts, mixed, mixed[2] ?? null).map((source) => source.key)).toEqual([
      "github.com/org/repo@main",
    ]);
  });
});
