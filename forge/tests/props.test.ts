import { describe, expect, test } from "bun:test";
import { parseProps } from "../src/core/props";

describe("parseProps", () => {
  test.each([
    ["no props", undefined, {}],
    ["a non-object", "x", {}],
    ["select", { select: "github:o/r#1" }, { select: "github:o/r#1" }],
    ["an empty select", { select: "" }, {}],
    ["a non-string select", { select: 42 }, {}],
    ["unknown keys", { bare: true, overlay: "mod-forge" }, {}],
  ])("%s", (_name, input, expected) => {
    expect(parseProps(input)).toEqual(expected);
  });
});
