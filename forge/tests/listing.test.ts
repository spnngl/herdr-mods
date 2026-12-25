import { describe, expect, test } from "bun:test";
import { SECTIONS, parseConfig } from "../src/core/config";
import type { Config, Section } from "../src/core/config";
import type { Adapter } from "../src/core/forges/adapter";
import type { SpaceRepos } from "../src/core/git";
import { accountQueries, fetchListing, pipelineRefs } from "../src/core/listing";
import { prKey, prRef } from "../src/core/model";
import type {
  BranchCi,
  BranchRef,
  InboxItem,
  PrKey,
  PrState,
  PullRequest,
  Restack,
} from "../src/core/model";
import type { Http } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";
import { listing as listingOf, stackPr } from "./rows";

const gh = account("gh");
const oss = account("oss", { repos: ["oss/*"] });
const REPO = { host: "github.com", path: "org/repo" };
const FORK = { host: "github.com", path: "me/repo" };
const OSS = { host: "github.com", path: "oss/lib" };
const OTHER = { host: "gitlab.example.io", path: "a/b" };

function config(sections: readonly Section[], watch: readonly string[] = []): Config {
  const parsed = parseConfig(
    JSON.stringify({
      accounts: [
        { id: "gh", forge: "github", host: "github.com", token_command: ["t"] },
        { id: "oss", forge: "github", host: "github.com", token_command: ["t"], repos: ["oss/*"] },
      ],
      sections,
      watch,
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

const space = (fields: Partial<SpaceRepos>): SpaceRepos => ({
  remotes: [],
  branch: null,
  defaults: [],
  ...fields,
});

/** A fork clone on `feature`, tracking origin; upstream is org/repo. */
const forkSpace = space({
  remotes: [FORK, REPO],
  branch: { name: "feature", upstream: FORK },
  defaults: [
    { repo: FORK, branch: "main" },
    { repo: REPO, branch: "main" },
  ],
});
/** A clone on its default branch. */
const ossSpace = space({
  remotes: [OSS],
  branch: { name: "main", upstream: OSS },
  defaults: [{ repo: OSS, branch: "main" }],
});
/** A clone of a host no account serves, on a local branch. */
const otherSpace = space({ remotes: [OTHER], branch: { name: "wip", upstream: null } });

const at = (repo: typeof REPO, branch: string): BranchRef => ({ repo, branch });

/** An adapter call a listing never makes. */
const notListing = async (): Promise<never> => {
  throw new Error("a listing does not ask this");
};

describe("accountQueries", () => {
  test("asks each account only for its repos", () => {
    const queries = accountQueries(config(SECTIONS, ["github.com/oss/lib@release"]), [
      forkSpace,
      ossSpace,
      otherSpace,
    ]);
    expect(queries.get(gh.id)).toEqual({
      roles: ["author", "reviewer", "assignee", "mentioned"],
      inbox: true,
      branchPrs: [at(FORK, "feature"), at(REPO, "feature")],
      branchCi: [at(FORK, "feature"), at(FORK, "main"), at(REPO, "main")],
    });
    expect(queries.get(oss.id)).toEqual({
      roles: ["author", "reviewer", "assignee", "mentioned"],
      inbox: true,
      branchPrs: [],
      branchCi: [at(OSS, "main"), at(OSS, "release")],
    });
  });

  test.each([
    [["mentioned", "mine"], ["author", "mentioned"], false, 0, 0],
    [["this_space"], [], false, 2, 1],
    [["pipelines"], [], false, 0, 2],
    [["inbox"], [], true, 0, 0],
  ] satisfies [Section[], string[], boolean, number, number][])(
    "%j fetches roles %j, inbox %p, %i branch PRs, %i branch CIs",
    (sections, roles, inbox, prs, cis) => {
      const query = accountQueries(config(sections), [forkSpace]).get(gh.id);
      expect(query).toMatchObject({ roles, inbox });
      expect([query?.branchPrs.length, query?.branchCi.length]).toEqual([prs, cis]);
    },
  );

  test("makes the same signature whatever the spaces' order", () => {
    const other = space({ remotes: [REPO], branch: { name: "another", upstream: REPO } });
    const one = accountQueries(config(SECTIONS), [forkSpace, other, ossSpace]);
    const two = accountQueries(config(SECTIONS), [ossSpace, other, forkSpace, forkSpace]);
    expect(JSON.stringify([...two])).toBe(JSON.stringify([...one]));
    expect(one.get(gh.id)?.branchPrs.map((ref) => `${ref.repo.path}@${ref.branch}`)).toEqual([
      "me/repo@feature",
      "org/repo@another",
      "org/repo@feature",
    ]);
  });

  test("asks nothing about a detached space, and no CI for a branch with no upstream", () => {
    const detached = space({ remotes: [REPO], branch: null });
    const local = space({ remotes: [REPO], branch: { name: "wip", upstream: null } });
    expect(accountQueries(config(["this_space"]), [detached, local]).get(gh.id)).toEqual({
      roles: [],
      inbox: false,
      branchPrs: [at(REPO, "wip")],
      branchCi: [],
    });
  });
});

test("pipelineRefs lists spaces' default branches, then watch, once", () => {
  expect(
    pipelineRefs(config(["pipelines"], ["github.com/org/repo@main", "github.com/org/repo@rc"]), [
      forkSpace,
      ossSpace,
    ]),
  ).toEqual([at(FORK, "main"), at(REPO, "main"), at(OSS, "main"), at(REPO, "rc")]);
});

const http: Http = async () => err({ kind: "network", message: "unused" });
const rateLimited = async () => err({ kind: "rate_limited" } as const);

describe("fetchListing", () => {
  function pr(number: number, fields: Partial<PullRequest> = {}): PullRequest {
    return {
      key: prKey(gh.id, REPO, number),
      account: gh.id,
      id: `id${number}`,
      number,
      forge: "github",
      title: `PR ${number}`,
      url: `https://github.com/org/repo/pull/${number}`,
      author: "me",
      draft: false,
      repo: REPO,
      head: { repo: REPO, branch: "feature", sha: "a" },
      base: "main",
      review: "none",
      mergeable: "clean",
      ci: { kind: "none" },
      roles: ["author"],
      mergeMethods: [],
      autoMerge: false,
      size: null,
      updatedAt: "2026-12-01T00:00:00Z",
      unread: 0,
      ...fields,
    };
  }

  const about = (id: string, number: number): InboxItem => ({
    id,
    account: gh.id,
    title: id,
    reason: "mention",
    repo: REPO,
    subject: { kind: "pr", key: prKey(gh.id, REPO, number), url: "" },
    updatedAt: "2026-12-01T00:00:00Z",
  });

  const green: BranchCi = {
    ref: at(REPO, "main"),
    url: "u",
    ci: { kind: "known", state: "success", url: "u" },
  };

  function adapter(fields: Partial<Adapter> = {}) {
    const asked: string[] = [];
    const fake: Adapter = {
      list: async () => {
        asked.push("list");
        return ok({
          prs: [pr(1), pr(2)],
          inbox: [
            about("a", 1),
            about("b", 1),
            about("c", 3),
            { ...about("d", 1), subject: { kind: "other", url: "" } },
          ],
        });
      },
      branchPrs: async () => {
        asked.push("branchPrs");
        return ok([pr(1, { roles: [] }), pr(3, { roles: [] })]);
      },
      branchCi: async () => {
        asked.push("branchCi");
        return ok([green]);
      },
      detail: notListing,
      branchDetail: notListing,
      runs: null,
      pastRuns: null,
      change: null,
      log: notListing,
      merge: notListing,
      approve: notListing,
      comment: notListing,
      markRead: notListing,
      retry: notListing,
      cancel: notListing,
      play: notListing,
      states: notListing,
      pullRef: () => {
        throw new Error("not a listing call");
      },
      ...fields,
    };
    return { fake, asked };
  }

  const query = {
    roles: ["author"],
    inbox: true,
    branchPrs: [at(REPO, "feature")],
    branchCi: [at(REPO, "main")],
  } as const;

  test("adds the PRs only a branch found, and counts unread items on every PR", async () => {
    const { fake } = adapter();
    const listing = await fetchListing(fake, gh, http, query, null, []);
    if (!listing.ok) throw new Error("failed");
    expect(listing.value.prs.map((one) => [one.number, one.roles, one.unread])).toEqual([
      [1, ["author"], 2],
      [2, ["author"], 0],
      [3, [], 1],
    ]);
    expect(listing.value.inbox).toHaveLength(4);
    expect(listing.value.branches).toEqual([green]);
  });

  test("asks for no branches when the query has none", async () => {
    const { fake, asked } = adapter();
    const listing = await fetchListing(
      fake,
      gh,
      http,
      { ...query, branchPrs: [], branchCi: [] },
      null,
      [],
    );
    expect(asked).toEqual(["list"]);
    expect(listing.ok && listing.value.branches).toEqual([]);
  });

  test.each(["list", "branchPrs", "branchCi"] as const)("fails when %s fails", async (method) => {
    const { fake } = adapter({ [method]: rateLimited });
    expect(await fetchListing(fake, gh, http, query, null, [])).toEqual(
      err({ kind: "rate_limited" }),
    );
  });

  /** An adapter that lists `now` and answers `states`, and the PR numbers it was asked the states of. */
  function stacked(now: readonly PullRequest[], states: ReadonlyMap<PrKey, PrState>) {
    const asked: (readonly number[])[] = [];
    const { fake } = adapter({
      list: async () => ok({ prs: now, inbox: [] }),
      states: async (_account, _http, prs) => {
        asked.push(prs.map((one) => one.number));
        return ok(states);
      },
    });
    return { fake, asked };
  }

  describe("restacks", () => {
    const quiet = { ...query, branchPrs: [], branchCi: [] };
    const before = listingOf([stackPr(1), stackPr(2, "b1")]);
    const RESTACK: Restack = {
      child: stackPr(2).key,
      childSha: "s2",
      parent: {
        key: stackPr(1).key,
        number: 1,
        forge: "github",
        branch: "b1",
        sha: "s1",
        base: "main",
        state: "merged",
      },
    };

    test("a child whose parent was merged needs a restack", async () => {
      const { fake, asked } = stacked([stackPr(2, "b1")], new Map([[stackPr(1).key, "merged"]]));
      const found = await fetchListing(fake, gh, http, quiet, before, []);
      expect(asked).toEqual([[1]]);
      expect(found.ok && found.value.restacks).toEqual([RESTACK]);
    });

    test.each([
      ["still open", new Map<PrKey, PrState>([[stackPr(1).key, "open"]])],
      ["unknown", new Map<PrKey, PrState>()],
    ])("none when the parent is %s", async (_, states) => {
      const { fake } = stacked([stackPr(2, "b1")], states);
      const found = await fetchListing(fake, gh, http, quiet, before, []);
      expect(found.ok && found.value.restacks).toEqual([]);
    });

    test("asks nothing on a first listing, or with no parent gone", async () => {
      const { fake, asked } = stacked([stackPr(1), stackPr(2, "b1")], new Map());
      await fetchListing(fake, gh, http, quiet, null, []);
      await fetchListing(fake, gh, http, quiet, before, []);
      expect(asked).toEqual([]);
    });

    test("keeps a restack until the child's head moves, without asking again", async () => {
      const pending = { ...listingOf([stackPr(2, "b1")]), restacks: [RESTACK] };
      const same = stacked([stackPr(2, "b1")], new Map());
      const kept = await fetchListing(same.fake, gh, http, quiet, pending, []);
      expect(kept.ok && kept.value.restacks).toEqual([RESTACK]);
      expect(same.asked).toEqual([]);
      const head = { repo: REPO, branch: "b2", sha: "new" };
      const moved = stacked([stackPr(2, "main", { head })], new Map());
      const gone = await fetchListing(moved.fake, gh, http, quiet, pending, []);
      expect(gone.ok && gone.value.restacks).toEqual([]);
    });

    test("reports your PRs last seen, now gone, that the forge says were merged", async () => {
      const mine = [1, 2, 3].map((number) => prRef(stackPr(number, "main")));
      const states = new Map<PrKey, PrState>([
        [stackPr(1, "main").key, "merged"],
        [stackPr(2, "main").key, "closed"],
      ]);
      const { fake, asked } = stacked([stackPr(3, "main")], states);
      // No previous listing: what was seen is enough, after a restart too.
      const found = await fetchListing(fake, gh, http, quiet, null, mine);
      expect(asked).toEqual([[1, 2]]);
      expect(found.ok && found.value.merged).toEqual([prRef(stackPr(1, "main"))]);
    });

    test("asks once about a gone PR that is both a parent and yours", async () => {
      const parent = stackPr(1);
      const { fake, asked } = stacked(
        [stackPr(2, "b1")],
        new Map<PrKey, PrState>([[parent.key, "merged"]]),
      );
      const found = await fetchListing(fake, gh, http, quiet, before, [prRef(parent)]);
      expect(asked).toEqual([[1]]);
      expect(found.ok && found.value.merged).toEqual([prRef(parent)]);
    });

    test("fails when the states fail", async () => {
      const { fake } = adapter({
        list: async () => ok({ prs: [stackPr(2, "b1")], inbox: [] }),
        states: rateLimited,
      });
      expect(await fetchListing(fake, gh, http, quiet, before, [])).toEqual(
        err({ kind: "rate_limited" }),
      );
    });
  });
});
