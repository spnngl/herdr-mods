import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { ALL, FILTER_FIELDS, matches, parseFilter } from "../src/core/filter";
import type { Searched } from "../src/core/filter";
import { err, ok } from "../src/core/result";

const ROW: Searched = {
  repo: ["spnngl/images"],
  title: ["fix(deps): update Node and nginx"],
  author: ["Renovate"],
  branch: ["renovate/node-24"],
  number: ["!12", "#12"],
  workflow: ["build-apps", "lint"],
};

const keeps = (text: string, row = ROW): boolean => {
  const filter = parseFilter(text);
  if (!filter.ok) throw new Error(filter.error);
  return matches(filter.value, row);
};

describe("a filter", () => {
  test.each([
    // Words, anywhere, without case.
    ["", true],
    ["  ", true],
    ["NODE", true],
    ["node nginx", true],
    ["nginx node", true],
    ["node python", false],
    ["fix(deps):", true],
    ["lint", true],
    ["#12", true],
    ["!12", true],
    ["!13", false],
    ["(!12)", true],
    ["!12q", true],
    ["!12 node", true],
    // Quotes: spaces and operators as text.
    ['"node AND nginx"', true],
    ['"nginx and node"', false],
    ['title:"update node"', true],
    // Fields.
    ["repo:images", true],
    ["REPO:Images", true],
    ["repo:renovate", false],
    ["author:renovate", true],
    ["branch:node-24", true],
    ["workflow:lint", true],
    ["workflow:deps", false],
    ["repo:(author:renovate)", true],
    ["title: node", false],
    ["other:node", false],
    // Operators: `or` binds less than `and`.
    ["node and nginx", true],
    ["node && python", false],
    ["python || node", true],
    ["python OR ruby", false],
    ["node or python and ruby", true],
    ["(node or python) and ruby", false],
    ["python ruby or node", true],
    ["a|b", false],
    ["a&b", false],
    // Negation.
    ["!python", true],
    ["!node", false],
    ["!!node", true],
    ["!python node", true],
    ["repo:!images", false],
    ["!repo:images", false],
    ["repo:!(images || charts)", false],
    ["repo:!(charts || infra) and author:renovate", true],
    ["repo:!(charts || infra) and author:spnngl", false],
    // Regexes.
    ["/NODE.*nginx/", true],
    ["/^node/", false],
    ["title:/^fix\\(.+\\):/", true],
    ["repo:/^spnngl\\/im/", true],
    ["repo:/^images$/", false],
    ["repo:!/charts|infra/", true],
    ["workflow:/^lint$/", true],
  ])("%s keeps the row: %p", (text, kept) => {
    expect(keeps(text)).toBe(kept);
  });

  test("a field the row has not is not matched, and its negation is", () => {
    expect(keeps("author:me", { repo: ["me"] })).toBe(false);
    expect(keeps("author:!me", { repo: ["me"] })).toBe(true);
  });

  test("a regex matches each row the same, however often", () => {
    const filter = parseFilter("/node/");
    if (!filter.ok) throw new Error(filter.error);
    expect([1, 2, 3].map(() => matches(filter.value, ROW))).toEqual([true, true, true]);
  });

  test.each([
    ['"node', 'missing "'],
    ["/node", "missing /"],
    ["//", "missing /"],
    ["/(/", "bad regex"],
    ["repo:", "unfinished"],
    ["node and", "unfinished"],
    ["node or", "unfinished"],
    ["!", "unfinished"],
    ["(node", "missing )"],
    ["repo:!(images ||", "unfinished"],
    ["repo:!(images || charts", "missing )"],
    ["node)", "unexpected )"],
    ["()", "unexpected )"],
    ["and node", "unexpected and"],
    ["node or || nginx", "unexpected or"],
  ])("%s says what is wrong: %s", (text, error) => {
    expect(parseFilter(text)).toEqual(err(error));
  });

  test("blank text keeps everything", () => {
    expect(parseFilter(" ")).toEqual(ok(ALL));
  });

  test("never throws, and what it reads can filter", () => {
    const piece = fc.oneof(
      fc.constantFrom("(", ")", "!", "&&", "||", " and ", " or ", '"', "/", " ", "\\", "[", "7"),
      fc.constantFrom(...FILTER_FIELDS.map((field) => `${field}:`)),
      fc.string(),
    );
    fc.assert(
      fc.property(fc.array(piece), (pieces) => {
        const filter = parseFilter(pieces.join(""));
        if (filter.ok) expect(typeof matches(filter.value, ROW)).toBe("boolean");
        else expect(filter.error).not.toBe("");
      }),
    );
  });

  test("a negated filter keeps what the filter drops", () => {
    const word = fc.constantFrom("node", "python", "repo:images", "author:me", "/x$/", "!12");
    const joined = fc
      .array(fc.tuple(word, fc.constantFrom(" ", " and ", " || ")), { minLength: 1 })
      .map((parts) => parts.map(([text, by], i) => (i === 0 ? text : `${by}${text}`)).join(""));
    fc.assert(fc.property(joined, (text) => keeps(`!(${text})`) === !keeps(text)));
  });
});
