import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { aliasHosts, parseRemote } from "../src/core/remotes";
import { account } from "./accounts";

const aliases = aliasHosts([
  account("gh"),
  account("work", { host: "gitlab.example.io", sshAliases: ["gitlab-work", "gl"] }),
]);

describe("parseRemote", () => {
  test.each([
    ["scp", "git@github.com:Owner/Repo.git", "github.com", "owner/repo"],
    ["scp without user", "github.com:o/r", "github.com", "o/r"],
    ["scp subgroups", "git@gitlab.example.io:a/b/c.git", "gitlab.example.io", "a/b/c"],
    ["scp alias", "gitlab-work:a/b", "gitlab.example.io", "a/b"],
    ["scp alias, any case", "git@GL:a/b.git", "gitlab.example.io", "a/b"],
    ["ssh", "ssh://git@github.com/o/r.git", "github.com", "o/r"],
    [
      "ssh port dropped",
      "ssh://git@gitlab.example.io:2222/a/b/c.git",
      "gitlab.example.io",
      "a/b/c",
    ],
    ["ssh alias", "ssh://gitlab-work/a/b", "gitlab.example.io", "a/b"],
    ["git+ssh", "git+ssh://git@github.com/o/r", "github.com", "o/r"],
    ["https", "https://github.com/o/r.git", "github.com", "o/r"],
    ["https without .git", "https://github.com/o/r", "github.com", "o/r"],
    ["https trailing slash", "https://github.com/o/r/", "github.com", "o/r"],
    ["https user", "https://me:pw@github.com/o/r.git", "github.com", "o/r"],
    ["https port kept", "https://Git.Example.io:8443/a/b/c.git", "git.example.io:8443", "a/b/c"],
    ["http", "http://git.local/o/r", "git.local", "o/r"],
    ["surrounding space", "  git@github.com:o/r.git\n", "github.com", "o/r"],
    ["trailing slashes", "https://github.com/o/r//", "github.com", "o/r"],
    [".git only at the end", "git@github.com:o/my.github.io.git", "github.com", "o/my.github.io"],
  ])("%s", (_name, url, host, path) => {
    expect(parseRemote(url, aliases)).toEqual({ host, path });
  });

  test.each([
    ["a local path", "/srv/git/repo.git"],
    ["a relative path", "../repo"],
    ["a file URL", "file:///srv/repo.git"],
    ["one segment", "git@github.com:repo.git"],
    ["an empty segment", "https://github.com/o//r"],
    ["a dot segment", "https://github.com/./r"],
    ["a dot-dot segment", "https://github.com/o/../r"],
    ["a leading slash", "https://github.com//o/r"],
    ["text before a URL", "see https://github.com/o/r"],
    ["a path before a colon", "./dir:o/r"],
    ["a host that ssh would read as an option", "-oProxyCommand=x:o/r"],
    ["a URL host that ssh would read as an option", "ssh://-oProxyCommand=x/o/r"],
    ["no path", "https://github.com"],
    ["empty", ""],
  ])("rejects %s", (_name, url) => {
    expect(parseRemote(url, aliases)).toBeNull();
  });

  test("never throws", () => {
    fc.assert(
      fc.property(fc.string(), (url) => {
        parseRemote(url, aliases);
      }),
    );
  });

  test("reads the same repo from every form", () => {
    const name = fc
      .stringMatching(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,10}$/)
      .filter((s) => !s.toLowerCase().endsWith(".git") && s !== "." && s !== "..");
    const host = fc.stringMatching(/^[a-z0-9]{1,8}\.[a-z]{2,4}$/);
    fc.assert(
      fc.property(host, fc.array(name, { minLength: 2, maxLength: 4 }), (h, segments) => {
        const path = segments.join("/");
        const expected = { host: h, path: path.toLowerCase() };
        for (const url of [
          `git@${h}:${path}.git`,
          `ssh://git@${h}:22/${path}`,
          `https://${h}/${path}.git`,
        ]) {
          expect(parseRemote(url, new Map())).toEqual(expected);
        }
      }),
    );
  });
});
