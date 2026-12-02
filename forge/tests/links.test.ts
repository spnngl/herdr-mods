import { describe, expect, test } from "bun:test";
import { accountFor, onSpaceBranch, spaceTracks } from "../src/core/links";
import { account } from "./accounts";

const gh = account("gh");
const oss = account("gh-oss", { repos: ["spnngl/*", "team/**/infra"] });
const ghe = account("ghe", { host: "ghe.example.io" });
const accounts = [gh, oss, ghe];

describe("accountFor", () => {
  test.each([
    ["the glob match over an earlier account", "github.com", "spnngl/herdr-mods", oss],
    ["the first account when no glob matches", "github.com", "other/repo", gh],
    ["`*` within one segment only", "github.com", "spnngl/a/b", gh],
    ["`**` across segments", "github.com", "team/x/y/infra", oss],
    ["`/**/` as one segment or more", "github.com", "team/infra", gh],
    ["the account on the repo's host", "ghe.example.io", "spnngl/x", ghe],
  ])("picks %s", (_name, host, path, expected) => {
    expect(accountFor({ host, path }, accounts)).toBe(expected);
  });

  test("gives null when no account is on the host", () => {
    expect(accountFor({ host: "gitlab.com", path: "a/b" }, accounts)).toBeNull();
  });

  test("matches a glob literally, besides its stars", () => {
    const dotted = account("dotted", { repos: ["a.b/c+d"] });
    expect(accountFor({ host: "github.com", path: "a.b/c+d" }, [gh, dotted])).toBe(dotted);
    expect(accountFor({ host: "github.com", path: "axb/c+d" }, [gh, dotted])).toBe(gh);
  });
});

describe("onSpaceBranch", () => {
  const REPO = { host: "github.com", path: "org/repo" };
  const FORK = { host: "github.com", path: "me/repo" };
  const pr = { head: { repo: FORK, branch: "fix", sha: "a" } };
  const on = (branch: string | null, remotes = [REPO, FORK]) =>
    onSpaceBranch(pr, {
      remotes,
      branch: branch === null ? null : { name: branch, upstream: null },
      defaults: [],
    });

  test("holds when the space has the head branch, from any of its remotes", () => {
    expect(on("fix")).toBe(true);
  });

  test.each([
    ["no branch", null, [REPO, FORK]],
    ["another branch", "main", [REPO, FORK]],
    ["the head branch of another repo", "fix", [REPO]],
  ])("fails with %s", (_label, branch, remotes) => {
    expect(on(branch, remotes)).toBe(false);
  });
});

describe("spaceTracks", () => {
  const REPO = { host: "github.com", path: "org/repo" };
  const FORK = { host: "github.com", path: "me/repo" };
  const ref = { repo: REPO, branch: "fix" };

  test.each([
    ["its upstream", { name: "fix", upstream: REPO }, true],
    ["no branch", null, false],
    ["no upstream", { name: "fix", upstream: null }, false],
    ["another branch", { name: "main", upstream: REPO }, false],
    ["the branch of another repo", { name: "fix", upstream: FORK }, false],
  ])("with %s gives %p", (_label, branch, expected) => {
    expect(spaceTracks({ remotes: [REPO, FORK], branch, defaults: [] }, ref)).toBe(expected);
  });
});
