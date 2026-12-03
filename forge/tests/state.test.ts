import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { AccountIdSchema, PrKeySchema } from "../src/core/model";
import {
  EMPTY_STATE,
  MAX_FOLDS,
  parseState,
  toggleFold,
  withMergeMethod,
  withSeen,
} from "../src/core/state";

const valid = {
  version: 1,
  mergeMethods: { "github.com/a/b": "merge", "github.com/o/r": "squash", "ghe.io/x/y": "rebase" },
  folds: ["gh:o/r!12", "gh-oss:a/b/c!7"],
  seen: {
    gh: {
      prs: {
        "gh:o/r!12": {
          ci: "failure",
          review: "approved",
          reviewer: false,
          mine: {
            key: "gh:o/r!12",
            id: "PR_1",
            number: 12,
            forge: "github",
            repo: { host: "github.com", path: "o/r" },
            title: "Fix it",
          },
        },
      },
      inbox: ["1", "2"],
    },
    lab: {
      prs: { "lab:g/p!3": { ci: null, review: "none", reviewer: true, mine: null } },
      inbox: [],
    },
  },
};

const SEEN_PR = { ci: "success", review: "none", reviewer: false, mine: null };
const MINE = valid.seen.gh.prs["gh:o/r!12"].mine;

describe("parseState", () => {
  test("reads a valid value", () => {
    expect<unknown>(parseState(valid)).toEqual(valid);
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["not an object", "state"],
    ["another version", { ...valid, version: 2 }],
    ["an unknown merge method", { ...valid, mergeMethods: { "github.com/o/r": "ff" } }],
    ["a bad fold key", { ...valid, folds: ["o/r#12"] }],
    ["a fold key with a capital", { ...valid, folds: ["Gh:o/r!1"] }],
    ["a fold key with a suffix", { ...valid, folds: ["gh:o/r!1x"] }],
    ["a fold key with number 0", { ...valid, folds: ["gh:o/r!0"] }],
    ["a bad account id", { ...valid, seen: { Gh: { prs: {}, inbox: [] } } }],
    ["a bad seen PR key", { ...valid, seen: { gh: { prs: { "o/r#1": SEEN_PR }, inbox: [] } } }],
    [
      "an unknown CI state",
      { ...valid, seen: { gh: { prs: { "gh:o/r!1": { ...SEEN_PR, ci: "red" } }, inbox: [] } } },
    ],
    [
      "an unknown review",
      { ...valid, seen: { gh: { prs: { "gh:o/r!1": { ...SEEN_PR, review: "ok" } }, inbox: [] } } },
    ],
    ["seen without its inbox", { ...valid, seen: { gh: { prs: {} } } }],
    [
      "a mine of another forge",
      {
        ...valid,
        seen: {
          gh: { prs: { "gh:o/r!1": { ...SEEN_PR, mine: { ...MINE, forge: "gitea" } } }, inbox: [] },
        },
      },
    ],
    [
      "a mine numbered 0",
      {
        ...valid,
        seen: {
          gh: { prs: { "gh:o/r!1": { ...SEEN_PR, mine: { ...MINE, number: 0 } } }, inbox: [] },
        },
      },
    ],
  ])("gives the empty state when %s", (_name, value) => {
    expect(parseState(value)).toEqual(EMPTY_STATE);
  });

  test("fills fields an older value lacks, and drops unknown ones", () => {
    expect(parseState({ version: 1, later: true })).toEqual(EMPTY_STATE);
  });

  test("reads a seen PR written before forge kept your PRs", () => {
    const old = {
      ...valid,
      seen: {
        gh: { prs: { "gh:o/r!1": { ci: null, review: "none", reviewer: false } }, inbox: [] },
      },
    };
    expect<unknown>(parseState(old).seen).toEqual({
      gh: {
        prs: { "gh:o/r!1": { ci: null, review: "none", reviewer: false, mine: null } },
        inbox: [],
      },
    });
  });

  test("never throws, and what it gives parses to itself", () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.constant(valid)), (value) => {
        const state = parseState(value);
        expect(parseState(JSON.parse(JSON.stringify(state)))).toEqual(state);
      }),
    );
  });
});

describe("withMergeMethod", () => {
  const repo = { host: "github.com", path: "o/r" };

  test("remembers the method per repo, and reads back", () => {
    const state = withMergeMethod(EMPTY_STATE, repo, "rebase");
    expect(state.mergeMethods).toEqual({ "github.com/o/r": "rebase" });
    expect(parseState(state)).toEqual(state);
  });

  test("returns the same state when nothing changes, so nothing is written", () => {
    const state = withMergeMethod(EMPTY_STATE, repo, "squash");
    expect(withMergeMethod(state, repo, "squash")).toBe(state);
  });
});

const foldKey = (n: number) => PrKeySchema.parse(`gh:o/r!${n}`);

describe("toggleFold", () => {
  test("folds, then unfolds, and reads back", () => {
    const folded = toggleFold(EMPTY_STATE, foldKey(1));
    expect(folded.folds).toEqual([foldKey(1)]);
    expect(parseState(folded)).toEqual(folded);
    expect(toggleFold(toggleFold(folded, foldKey(2)), foldKey(1)).folds).toEqual([foldKey(2)]);
  });

  test("keeps the newest MAX_FOLDS", () => {
    let state = EMPTY_STATE;
    for (let n = 1; n <= MAX_FOLDS + 2; n += 1) state = toggleFold(state, foldKey(n));
    expect(state.folds).toHaveLength(MAX_FOLDS);
    expect(state.folds[0]).toBe(foldKey(3));
    expect(state.folds.at(-1)).toBe(foldKey(MAX_FOLDS + 2));
  });
});

describe("withSeen", () => {
  const gh = AccountIdSchema.parse("gh");
  const lab = AccountIdSchema.parse("lab");
  const old = AccountIdSchema.parse("old");
  const seen = { prs: {}, inbox: ["1"] };
  const accounts = [gh, lab];

  test("remembers what an account showed, and reads back", () => {
    const state = withSeen(EMPTY_STATE, gh, seen, accounts);
    expect<unknown>(state.seen).toEqual({ gh: seen });
    expect(parseState(state)).toEqual(state);
  });

  test("keeps the other accounts, and forgets those gone from the config", () => {
    const before = withSeen(withSeen(EMPTY_STATE, old, seen, [old]), lab, seen, [old, lab]);
    expect<unknown>(withSeen(before, gh, seen, accounts).seen).toEqual({ gh: seen, lab: seen });
  });

  test("returns the same state when nothing changes, so nothing is written", () => {
    const state = withSeen(EMPTY_STATE, gh, seen, accounts);
    expect(withSeen(state, gh, { prs: {}, inbox: ["1"] }, accounts)).toBe(state);
    expect(withSeen(state, gh, { prs: {}, inbox: [] }, accounts)).not.toBe(state);
  });
});
