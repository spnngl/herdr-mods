import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { PrKey, PullRequest, Restack } from "../src/core/model";
import {
  NO_STACK,
  orphans,
  pendingRestacks,
  restackOf,
  stackFacts,
  stackPlaces,
} from "../src/core/stacks";
import type { Place } from "../src/core/stacks";
import { account } from "./accounts";
import { REPO, listing, pr, stackPr } from "./rows";

const key = (number: number): PrKey => stackPr(number).key;

/** Each PR's place as `[number, parent number, depth, index, size, root number]`. */
const places = (prs: readonly PullRequest[]) => {
  const numbers = new Map(prs.map((one) => [one.key, one.number]));
  const number = (at: PrKey | null) => (at === null ? null : (numbers.get(at) ?? -1));
  return [...stackPlaces(prs)].map(([at, place]: [PrKey, Place]) => [
    number(at),
    number(place.parent),
    place.depth,
    place.index,
    place.size,
    number(place.root),
  ]);
};

describe("stackPlaces", () => {
  test("a linear stack, parents first", () => {
    expect(places([stackPr(3, "b2"), stackPr(1), stackPr(2, "b1")])).toEqual([
      [1, null, 0, 0, 3, 1],
      [2, 1, 1, 1, 3, 1],
      [3, 2, 2, 2, 3, 1],
    ]);
  });

  test("a branching stack walks each child's PRs before the next child", () => {
    expect(places([stackPr(1), stackPr(4, "b1"), stackPr(2, "b1"), stackPr(3, "b2")])).toEqual([
      [1, null, 0, 0, 4, 1],
      [2, 1, 1, 1, 4, 1],
      [3, 2, 2, 2, 4, 1],
      [4, 1, 1, 3, 4, 1],
    ]);
  });

  test("lone PRs are stacks of one", () => {
    expect(places([stackPr(1), stackPr(2)])).toEqual([
      [1, null, 0, 0, 1, 1],
      [2, null, 0, 0, 1, 2],
    ]);
  });

  test("a fork's PR sits on a stack, but nothing sits on it", () => {
    const fork = { host: "github.com", path: "you/repo" };
    const forked = stackPr(2, "b1", { head: { repo: fork, branch: "b2", sha: "f" } });
    expect(places([stackPr(1), forked, stackPr(3, "b2")])).toEqual([
      [1, null, 0, 0, 2, 1],
      [2, 1, 1, 1, 2, 1],
      [3, null, 0, 0, 1, 3],
    ]);
  });

  test("other repos and other accounts do not stack", () => {
    const other = { host: "github.com", path: "org/other" };
    const elsewhere = stackPr(2, "b1", {
      repo: other,
      key: stackPr(2, "b1", { repo: other }).key,
    });
    const theirs = stackPr(3, "b1", { account: account("two").id });
    expect(places([stackPr(1), elsewhere, theirs]).map(([, parent]) => parent)).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("PRs sharing a head branch: the lowest number is the parent", () => {
    const twin = stackPr(5, "main", { head: { repo: REPO, branch: "b1", sha: "t" } });
    expect(places([twin, stackPr(1), stackPr(2, "b1")])).toEqual([
      [1, null, 0, 0, 2, 1],
      [2, 1, 1, 1, 2, 1],
      [5, null, 0, 0, 1, 5],
    ]);
  });

  test("a PR based on its own head branch is no stack", () => {
    expect(places([stackPr(1, "b1")])).toEqual([[1, null, 0, 0, 1, 1]]);
  });

  test("a loop of bases is cut at its lowest number", () => {
    expect(places([stackPr(2, "b1"), stackPr(1, "b3"), stackPr(3, "b2")])).toEqual([
      [1, null, 0, 0, 3, 1],
      [2, 1, 1, 1, 3, 1],
      [3, 2, 2, 2, 3, 1],
    ]);
  });

  test("a parent numbered above its child is still its root", () => {
    expect(places([stackPr(3, "b5"), stackPr(5)])).toEqual([
      [5, null, 0, 0, 2, 5],
      [3, 5, 1, 1, 2, 5],
    ]);
  });

  test("any bases: every PR has one place, parents come first, one level up", () => {
    const bases = fc.array(fc.integer({ min: 0, max: 8 }), { maxLength: 8 });
    fc.assert(
      fc.property(bases, (on) => {
        const prs = on.map((base, i) => stackPr(i + 1, base === 0 ? "main" : `b${base}`));
        const found = stackPlaces(prs);
        expect(found.size).toBe(prs.length);
        for (const [at, place] of found) {
          if (place.parent === null) {
            expect(place.root).toBe(at);
            expect(place.depth).toBe(0);
            continue;
          }
          const parent = found.get(place.parent);
          expect(parent?.root).toBe(place.root);
          expect(parent?.depth).toBe(place.depth - 1);
          expect(parent?.index ?? Infinity).toBeLessThan(place.index);
        }
      }),
    );
  });
});

describe("orphans", () => {
  test("a child whose parent left the listing", () => {
    const before = [stackPr(1), stackPr(2, "b1"), stackPr(3, "b2")];
    const moved = stackPr(2, "main", { head: { repo: REPO, branch: "b2", sha: "new" } });
    expect(orphans(before, [moved, stackPr(3, "b2")])).toEqual([
      { child: moved, parent: stackPr(1), base: "main" },
    ]);
  });

  test("a child whose parent and grandparent left goes to the grandparent's base", () => {
    const before = [stackPr(1, "dev"), stackPr(2, "b1"), stackPr(3, "b2"), stackPr(4, "b3")];
    expect(orphans(before, [stackPr(3, "b2"), stackPr(4, "b3")])).toEqual([
      { child: stackPr(3, "b2"), parent: stackPr(2, "b1"), base: "dev" },
    ]);
    expect(orphans(before, [stackPr(1, "dev"), stackPr(3, "b2")])).toEqual([
      { child: stackPr(3, "b2"), parent: stackPr(2, "b1"), base: "b1" },
    ]);
  });

  test("places a listing once", () => {
    const prs = [stackPr(1), stackPr(2, "b1")];
    expect(stackPlaces(prs)).toBe(stackPlaces(prs));
  });

  test("nothing when the parent is still listed, or the child left too", () => {
    const before = [stackPr(1), stackPr(2, "b1")];
    expect(orphans(before, before)).toEqual([]);
    expect(orphans(before, [])).toEqual([]);
    expect(orphans([], [stackPr(2, "b1")])).toEqual([]);
  });
});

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

describe("restackOf", () => {
  const orphan = { child: stackPr(2, "b1"), parent: stackPr(1), base: "main" };

  test.each(["merged", "closed"] as const)("a %s parent needs a restack", (state) => {
    expect(restackOf(orphan, state)).toEqual({
      ...RESTACK,
      parent: { ...RESTACK.parent, state },
    });
  });

  test.each(["open", undefined] as const)("an %s parent does not", (state) => {
    expect(restackOf(orphan, state)).toBeNull();
  });
});

test("pendingRestacks keeps those whose child is listed at the same head", () => {
  const moved = stackPr(2, "main", { head: { repo: REPO, branch: "b2", sha: "new" } });
  expect(pendingRestacks([RESTACK], [stackPr(2, "b1")])).toEqual([RESTACK]);
  expect(pendingRestacks([RESTACK], [moved])).toEqual([]);
  expect(pendingRestacks([RESTACK], [])).toEqual([]);
});

describe("stackFacts", () => {
  const prs = [stackPr(1), stackPr(2, "b1"), stackPr(3, "b2"), stackPr(4, "b1"), stackPr(5)];

  test("the parent, and the PRs above in stack order", () => {
    expect(stackFacts(listing(prs), stackPr(2, "b1"))).toEqual({
      parent: stackPr(1),
      restack: null,
      above: [stackPr(3, "b2")],
    });
    expect(stackFacts(listing(prs), stackPr(1)).above.map((one) => one.number)).toEqual([2, 3, 4]);
  });

  test("a lone PR has no stack", () => {
    expect(stackFacts(listing(prs), stackPr(5))).toEqual(NO_STACK);
  });

  test("its restack, if any", () => {
    const pending = { ...listing([stackPr(2, "b1")]), restacks: [RESTACK] };
    expect(stackFacts(pending, stackPr(2, "b1")).restack).toEqual(RESTACK);
    expect(stackFacts(pending, pr(9)).restack).toBeNull();
  });
});
