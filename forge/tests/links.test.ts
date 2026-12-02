import { describe, expect, test } from "bun:test";
import { accountFor } from "../src/core/links";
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
