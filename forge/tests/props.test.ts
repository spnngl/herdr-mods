import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseProps } from "../src/core/props";

describe("parseProps", () => {
  test.each([
    ["no props", undefined, {}],
    ["a non-object", "x", {}],
    ["select", { select: "github:o/r#1" }, { select: "github:o/r#1" }],
    ["an empty select", { select: "" }, {}],
    ["a non-string select", { select: 42 }, {}],
    ["a window's overlay", { overlay: "mod-forge" }, { overlay: "mod-forge" }],
    ["an empty overlay", { overlay: "" }, {}],
    ["unknown keys", { bare: true }, {}],
  ])("%s", (_name, input, expected) => {
    expect(parseProps(input)).toEqual(expected);
  });

  test("never throws, and keeps only a non-empty select and overlay", () => {
    fc.assert(
      fc.property(fc.anything(), (input) => {
        const { select, overlay, ...rest } = parseProps(input);
        expect(rest).toEqual({});
        expect(select === undefined || select.length > 0).toBe(true);
        expect(overlay === undefined || overlay.length > 0).toBe(true);
      }),
    );
  });

  test("keeps any non-empty select beside other keys", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.dictionary(fc.string(), fc.anything()),
        (select, extra) => {
          expect(parseProps({ ...extra, select }).select).toBe(select);
        },
      ),
    );
  });
});
