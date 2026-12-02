import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { EMPTY_STATE, parseState, withMergeMethod } from "../src/core/state";

const valid = {
  version: 1,
  mergeMethods: { "github.com/a/b": "merge", "github.com/o/r": "squash", "ghe.io/x/y": "rebase" },
  folds: ["gh:o/r!12", "gh-oss:a/b/c!7"],
};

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
  ])("gives the empty state when %s", (_name, value) => {
    expect(parseState(value)).toEqual(EMPTY_STATE);
  });

  test("fills fields an older value lacks, and drops unknown ones", () => {
    expect(parseState({ version: 1, later: true })).toEqual(EMPTY_STATE);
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
