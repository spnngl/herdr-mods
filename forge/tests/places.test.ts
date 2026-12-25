import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { livePlace } from "../src/core/places";
import type { PlacedPane, PlacedSpace } from "../src/core/places";

const SPACE: PlacedSpace = {
  folder: "/made/here",
  branch: "main",
  tabs: [
    { id: "t1", active: false },
    { id: "t2", active: true },
  ],
};

const pane = (tab: string, cwd: string, fields: Partial<PlacedPane> = {}): PlacedPane => ({
  tab,
  cwd,
  branch: null,
  focused: false,
  ...fields,
});

/** A mod's pane, as Herdr gives it: no `cwd` and no `branch`. */
const modPane = (tab: string): PlacedPane => ({ tab, focused: true });

describe("livePlace", () => {
  test.each<[string, PlacedPane[], { folder: string; branch: string | null }]>([
    [
      "the focused pane first",
      [
        pane("t2", "/a", { branch: "main" }),
        pane("t2", "/b", { branch: "fix", focused: true }),
        pane("t1", "/c"),
      ],
      { folder: "/b", branch: "fix" },
    ],
    [
      "then the shown tab's pane on the space's branch",
      [
        pane("t1", "/c", { branch: "main" }),
        pane("t2", "/a", { branch: "fix" }),
        pane("t2", "/b", { branch: "main" }),
      ],
      { folder: "/b", branch: "main" },
    ],
    [
      "then the shown tab's first pane",
      [pane("t1", "/c"), pane("t2", "/a"), pane("t2", "/b")],
      { folder: "/a", branch: null },
    ],
    [
      "another tab's when the shown one holds a mod",
      [modPane("t2"), pane("t1", "/c", { branch: "fix" })],
      { folder: "/c", branch: "fix" },
    ],
    [
      "never another space's",
      [pane("other", "/x", { branch: "main", focused: true })],
      { folder: "/made/here", branch: "main" },
    ],
    [
      "not a pane whose folder is unknown",
      [pane("t2", "", { focused: true }), { tab: "t2", cwd: null, branch: null, focused: true }],
      { folder: "/made/here", branch: "main" },
    ],
    ["where it was made with no pane", [], { folder: "/made/here", branch: "main" }],
  ])("%s", (_label, panes, expected) => {
    expect(livePlace(SPACE, panes)).toEqual(expected);
  });

  test("is always one of the space's panes, or where it was made", () => {
    const anyPane = fc.record({
      tab: fc.constantFrom("t1", "t2", "other"),
      cwd: fc.option(fc.string()),
      branch: fc.option(fc.constantFrom("main", "fix")),
      focused: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(anyPane), (panes) => {
        const own = panes.filter(({ tab, cwd }) => tab !== "other" && cwd !== null && cwd !== "");
        const { folder } = livePlace(SPACE, panes);
        if (own.length === 0) expect(folder).toBe(SPACE.folder);
        else expect(own.map(({ cwd }) => cwd)).toContain(folder);
      }),
    );
  });
});
