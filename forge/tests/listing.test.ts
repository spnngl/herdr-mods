import { describe, expect, test } from "bun:test";
import { SECTIONS, parseConfig } from "../src/core/config";
import type { Config, Section } from "../src/core/config";
import type { Adapter } from "../src/core/forges/adapter";
import type { SpaceRepos } from "../src/core/git";
import { accountQueries, fetchListing, pipelineRefs } from "../src/core/listing";
import { prKey } from "../src/core/model";
import type { BranchCi, BranchRef, InboxItem, PullRequest } from "../src/core/model";
import type { Http } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import { account } from "./accounts";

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
      numberLabel: `#${number}`,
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
      log: notListing,
      merge: notListing,
      approve: notListing,
      comment: notListing,
      markRead: notListing,
      retry: notListing,
      cancel: notListing,
      play: notListing,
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
    const listing = await fetchListing(fake, gh, http, query);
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
    const listing = await fetchListing(fake, gh, http, { ...query, branchPrs: [], branchCi: [] });
    expect(asked).toEqual(["list"]);
    expect(listing.ok && listing.value.branches).toEqual([]);
  });

  test.each(["list", "branchPrs", "branchCi"] as const)("fails when %s fails", async (method) => {
    const { fake } = adapter({ [method]: rateLimited });
    expect(await fetchListing(fake, gh, http, query)).toEqual(err({ kind: "rate_limited" }));
  });
});
