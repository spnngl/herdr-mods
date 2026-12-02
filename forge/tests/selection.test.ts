import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { NO_SELECTION, current, move, select } from "../src/core/selection";

const rows = (...ids: readonly string[]) => ids.map((id) => ({ id }));

describe("current", () => {
  test.each([
    ["the same id", rows("a", "b", "c"), { id: "c", index: 0 }, "c"],
    ["the old index once the id left", rows("a", "c"), { id: "b", index: 1 }, "c"],
    ["the last row past the end", rows("a", "b"), { id: "z", index: 5 }, "b"],
    ["the first row without a selection", rows("a", "b"), NO_SELECTION, "a"],
  ])("is %s", (_label, list, selection, id) => {
    expect(current(list, selection)?.id).toBe(id);
  });

  test("is null on an empty list", () => {
    expect(current([], { id: "a", index: 3 })).toBeNull();
  });
});

describe("select", () => {
  test("keeps the id and its index", () => {
    expect(select(rows("a", "b"), { id: "b" })).toEqual({ id: "b", index: 1 });
  });

  test("falls back to index 0 for a row not in the list", () => {
    expect(select(rows("a"), { id: "z" })).toEqual({ id: "z", index: 0 });
  });
});

describe("move", () => {
  test.each([
    [{ id: "a", index: 0 }, 1, { id: "b", index: 1 }],
    [{ id: "b", index: 1 }, -1, { id: "a", index: 0 }],
    [{ id: "c", index: 2 }, 1, { id: "c", index: 2 }],
    [{ id: "a", index: 0 }, -1, { id: "a", index: 0 }],
    [NO_SELECTION, 1, { id: "b", index: 1 }],
  ])("from %j by %i is %j", (selection, delta, expected) => {
    expect(move(rows("a", "b", "c"), selection, delta)).toEqual(expected);
  });

  test("selects nothing on an empty list", () => {
    expect(move([], { id: "a", index: 0 }, 1)).toEqual(NO_SELECTION);
  });

  test("always lands on a row of the list", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string(), { minLength: 1 }),
        fc.nat(),
        fc.integer({ min: -5, max: 5 }),
        (ids, index, delta) => {
          const list = rows(...ids);
          const moved = move(list, { id: null, index }, delta);
          return list.some((row) => row.id === moved.id) && list[moved.index]?.id === moved.id;
        },
      ),
    );
  });
});
