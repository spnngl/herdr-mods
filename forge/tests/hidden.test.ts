import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { showOnly, toggleHidden } from "../src/core/hidden";
import { AccountIdSchema } from "../src/core/model";
import type { AccountId } from "../src/core/model";
import { sorted } from "../src/core/sorted";

const id = (name: string): AccountId => AccountIdSchema.parse(name);
const [GH, WM, CB] = [id("gh"), id("wm"), id("cb")];
const ALL = [GH, WM, CB];

const ids = (hidden: ReadonlySet<AccountId>): AccountId[] =>
  sorted([...hidden], (a, b) => a.localeCompare(b));

describe("showOnly", () => {
  test.each<[string, AccountId[], AccountId, AccountId[]]>([
    ["hides the others", [], WM, [CB, GH]],
    ["shows a hidden one alone", [WM], WM, [CB, GH]],
    ["switches to another one", [GH, CB], GH, [CB, WM]],
    ["brings every account back when it already shows alone", [GH, CB], WM, []],
  ])("%s", (_label, hidden, picked, after) => {
    expect(ids(showOnly(ALL, new Set(hidden), picked))).toEqual(after);
  });

  test("shows the account picked, alone or with every other", () => {
    fc.assert(
      fc.property(fc.subarray(ALL), fc.constantFrom(...ALL), (hidden, picked) => {
        const after = showOnly(ALL, new Set(hidden), picked);
        expect(after.has(picked)).toBe(false);
        expect([0, ALL.length - 1]).toContain(after.size);
      }),
    );
  });
});

describe("toggleHidden", () => {
  test("hides a shown account, and shows a hidden one", () => {
    expect(ids(toggleHidden(new Set([GH]), WM))).toEqual([GH, WM]);
    expect(ids(toggleHidden(new Set([GH, WM]), GH))).toEqual([WM]);
  });

  test("leaves the set it was given alone", () => {
    const hidden = new Set([GH]);
    toggleHidden(hidden, GH);
    expect(ids(hidden)).toEqual([GH]);
  });
});
