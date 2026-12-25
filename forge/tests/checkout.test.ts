import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  checkout,
  checkoutPlan,
  cloneDir,
  cloneUrl,
  mainCheckout,
  parseWorktrees,
  remoteFor,
} from "../src/core/checkout";
import type { CheckoutPorts, CheckoutRequest } from "../src/core/checkout";
import type { SpaceFolder, SpaceGit } from "../src/core/git";
import type { Exec, ExecOutput } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { account } from "./accounts";
import { MAIN, REPO, gh, pr } from "./rows";

const pullRef = (number: number): string => `refs/pull/${number}/head`;
const FORK = { host: "github.com", path: "me/repo" };

describe("checkoutPlan", () => {
  test("a branch is tracked under its own name", () => {
    expect(checkoutPlan({ kind: "branch", branch: MAIN }, pullRef)).toEqual({
      repo: REPO,
      source: { kind: "branch", branch: "main" },
    });
  });

  test("a PR from the repo checks its head branch out", () => {
    expect(checkoutPlan({ kind: "pr", pr: pr(4) }, pullRef)).toEqual({
      repo: REPO,
      source: { kind: "branch", branch: "feature" },
    });
  });

  test.each([FORK, null])("a PR from fork %p is fetched by its pull ref into pr/N", (repo) => {
    const fork = pr(4, { head: { repo, branch: "feature", sha: "abc" } });
    expect(checkoutPlan({ kind: "pr", pr: fork }, pullRef)).toEqual({
      repo: REPO,
      source: { kind: "pull", ref: "refs/pull/4/head", branch: "pr/4" },
    });
  });
});

describe("cloneDir and cloneUrl", () => {
  test.each([
    ["~/src/{host}/{path}", "/home/me/src/github.com/org/repo"],
    ["~", "/home/me"],
    ["~other/{path}", "~other/org/repo"],
    ["/srv/{path}", "/srv/org/repo"],
    ["/srv/{path}/{path}", "/srv/org/repo/org/repo"],
  ])("%s", (pattern, dir) => {
    expect(cloneDir(pattern, REPO, "/home/me")).toBe(dir);
  });

  test("drop the port", () => {
    const repo = { host: "git.example:8443", path: "team/app" };
    expect(cloneDir("~/{host}/{path}", repo, "/h")).toBe("/h/git.example/team/app");
    expect(cloneUrl(repo)).toBe("git@git.example:team/app.git");
    expect(cloneUrl(REPO)).toBe("git@github.com:org/repo.git");
  });
});

const git = (remotes: Record<string, string>, sshHosts: Record<string, string> = {}): SpaceGit => ({
  top: null,
  remotes: Object.entries(remotes).map(([name, url]) => ({ name, url })),
  head: null,
  defaults: [],
  sshHosts,
});

describe("remoteFor", () => {
  test("finds the remote on the repo, through aliases", () => {
    const work = account("work", { sshAliases: ["gh-work"] });
    const remotes = git({
      odd: "not a url",
      fork: "git@github.com:me/repo.git",
      up: "gh-work:org/repo",
    });
    expect(remoteFor(remotes, [work], REPO)).toBe("up");
    expect(remoteFor(remotes, [gh], REPO)).toBeNull();
    expect(remoteFor(remotes, [gh], FORK)).toBe("fork");
  });

  test("an alias from ssh -G counts too", () => {
    const remotes = git({ origin: "alias:org/repo" }, { alias: "github.com" });
    expect(remoteFor(remotes, [gh], REPO)).toBe("origin");
  });
});

describe("parseWorktrees", () => {
  test("lists the checked-out branches, skipping bare and detached trees", () => {
    const text = [
      "worktree /r",
      "bare",
      "",
      "worktree /r/main",
      "HEAD abc",
      "branch refs/heads/main",
      "",
      "worktree /w/detached",
      "HEAD def",
      "detached",
      "",
      "worktree /w/fix",
      "HEAD 123",
      "branch refs/heads/fix/a",
      "",
      "branch refs/heads/orphan",
    ].join("\n");
    expect(parseWorktrees(text)).toEqual([
      { path: "/r/main", branch: "main" },
      { path: "/w/fix", branch: "fix/a" },
    ]);
  });

  test("never throws", () => {
    fc.assert(fc.property(fc.string(), (text) => Array.isArray(parseWorktrees(text))));
  });
});

test("mainCheckout strips the trailing .git", () => {
  expect(mainCheckout("/r/.git")).toBe("/r");
  expect(mainCheckout("/r/repo.git")).toBe("/r/repo.git");
});

type Answer = Result<ExecOutput, string>;

const out = (stdout = "", code = 0, stderr = ""): Answer => ok({ code, stdout, stderr });
const fail = (stderr: string): Answer => out("", 128, stderr);

/**
 * A machine with git: `answers` by `<command> <args>`, git's `-C <folder>`
 * folded into `<folder>: git …`. Anything else fails.
 */
function machine(
  answers: Readonly<Record<string, Answer>>,
  gits: Readonly<Record<string, SpaceGit>>,
) {
  const calls: string[] = [];
  const options: { on: string | null; timeout: number }[] = [];
  const exec: Exec = async (command, args, { on, timeout }) => {
    options.push({ on, timeout });
    const [flag, folder, ...rest] = args;
    const call =
      command === "git" && flag === "-C"
        ? `${folder ?? ""}: git ${rest.join(" ")}`
        : [command, ...args].join(" ");
    calls.push(call);
    return answers[call] ?? fail(`fatal: no answer for ${call}`);
  };
  const ports: CheckoutPorts = {
    exec,
    readGit: async (space: SpaceFolder) => {
      const found = gits[space.folder];
      return found === undefined ? err("not a repo") : ok(found);
    },
    accounts: [gh],
  };
  return { ports, calls, options };
}

const REQUEST: CheckoutRequest = {
  plan: { repo: REPO, source: { kind: "branch", branch: "feature" } },
  candidates: [{ folder: "/w/space", machine: null }],
  dir: "/src/org/repo",
  clone: false,
};

const ORIGIN = git({ origin: "git@github.com:org/repo.git" });
const COMMON = "/w/space: git rev-parse --path-format=absolute --git-common-dir";
const LIST = "/r: git worktree list --porcelain";
const FETCH = "/r: git fetch origin +refs/heads/feature:refs/remotes/origin/feature";
const LOCAL = "/r: git rev-parse --verify --quiet refs/heads/feature";

describe("checkout", () => {
  test("a branch checked out already lands in its worktree, unfetched", async () => {
    const { ports, calls } = machine(
      {
        [COMMON]: out("/r/.git\n"),
        [LIST]: out(
          "worktree /r\nbranch refs/heads/main\n\nworktree /w/f\nbranch refs/heads/feature\n",
        ),
      },
      { "/r": ORIGIN },
    );
    expect(await checkout(ports, REQUEST)).toEqual(
      ok({ kind: "existing", folder: "/w/f", machine: null }),
    );
    expect(calls).toEqual([COMMON, LIST]);
  });

  test("a new branch is fetched and tracked", async () => {
    const { ports, calls } = machine(
      {
        [COMMON]: out("/r/.git"),
        [LIST]: out("worktree /r\nbranch refs/heads/main\n"),
        [FETCH]: out(),
        [LOCAL]: out("", 1),
        "/r: git branch --track -- feature refs/remotes/origin/feature": out(),
      },
      { "/r": ORIGIN },
    );
    expect(await checkout(ports, REQUEST)).toEqual(
      ok({ kind: "new", main: "/r", machine: null, branch: "feature", kept: false }),
    );
    expect(calls.slice(2)).toEqual([
      FETCH,
      LOCAL,
      "/r: git branch --track -- feature refs/remotes/origin/feature",
    ]);
  });

  test("a local branch is fast-forwarded, and kept when it cannot be", async () => {
    const forward = "/r: git fetch . refs/remotes/origin/feature:refs/heads/feature";
    const answers = {
      [COMMON]: out("/r/.git"),
      [LIST]: out(""),
      [FETCH]: out(),
      [LOCAL]: out("abc"),
    };
    for (const [answer, kept] of [
      [out(), false],
      [fail("! [rejected] (non-fast-forward)"), true],
    ] as const) {
      const { ports, calls } = machine({ ...answers, [forward]: answer }, { "/r": ORIGIN });
      expect(await checkout(ports, REQUEST)).toEqual(
        ok({ kind: "new", main: "/r", machine: null, branch: "feature", kept }),
      );
      expect(calls.at(-1)).toBe(forward);
    }
  });

  test("a fork's PR is fetched into pr/N on the remote of the repo", async () => {
    const { ports, calls } = machine(
      {
        "/w/space: git rev-parse --path-format=absolute --git-common-dir": out("/r/.git"),
        [LIST]: out(""),
        "/r: git fetch up +refs/pull/4/head:refs/forge/pr/4": out(),
        "/r: git rev-parse --verify --quiet refs/heads/pr/4": out("", 1),
        "/r: git branch -- pr/4 refs/forge/pr/4": out(),
      },
      { "/r": git({ mine: "git@github.com:me/repo.git", up: "https://github.com/org/repo" }) },
    );
    const plan = {
      repo: REPO,
      source: { kind: "pull", ref: "refs/pull/4/head", branch: "pr/4" },
    } as const;
    expect(await checkout(ports, { ...REQUEST, plan })).toEqual(
      ok({ kind: "new", main: "/r", machine: null, branch: "pr/4", kept: false }),
    );
    expect(calls.at(-1)).toBe("/r: git branch -- pr/4 refs/forge/pr/4");
  });

  test("a fork's PR already fetched moves forward only: local commits stay", async () => {
    const forward = "/r: git fetch . refs/forge/pr/4:refs/heads/pr/4";
    const { ports, calls } = machine(
      {
        [COMMON]: out("/r/.git"),
        [LIST]: out(""),
        "/r: git fetch origin +refs/pull/4/head:refs/forge/pr/4": out(),
        "/r: git rev-parse --verify --quiet refs/heads/pr/4": out("abc"),
        [forward]: out("", 1, "rejected (non-fast-forward)"),
      },
      { "/r": ORIGIN },
    );
    const plan = {
      repo: REPO,
      source: { kind: "pull", ref: "refs/pull/4/head", branch: "pr/4" },
    } as const;
    expect(await checkout(ports, { ...REQUEST, plan })).toEqual(
      ok({ kind: "new", main: "/r", machine: null, branch: "pr/4", kept: true }),
    );
    expect(calls.at(-1)).toBe(forward);
  });

  test("a space on another machine checks out there, fetches given longer", async () => {
    const { ports, options } = machine(
      {
        [COMMON]: out("/r/.git"),
        [LIST]: out(""),
        [FETCH]: out(),
        [LOCAL]: out("abc"),
        "/r: git fetch . refs/remotes/origin/feature:refs/heads/feature": out(),
      },
      { "/r": ORIGIN },
    );
    const remote = { ...REQUEST, candidates: [{ folder: "/w/space", machine: "box" }] };
    expect(await checkout(ports, remote)).toEqual(
      ok({ kind: "new", main: "/r", machine: "box", branch: "feature", kept: false }),
    );
    expect(options).toEqual([
      { on: "box", timeout: 10_000 },
      { on: "box", timeout: 10_000 },
      { on: "box", timeout: 120_000 },
      { on: "box", timeout: 10_000 },
      { on: "box", timeout: 10_000 },
    ]);
  });

  test("a git that does not run fails with why", async () => {
    const { ports } = machine(
      { [COMMON]: out("/r/.git"), [LIST]: err("cannot run git: not found") },
      { "/r": ORIGIN },
    );
    expect(await checkout(ports, REQUEST)).toEqual(
      err({ kind: "local", message: "cannot run git: not found" }),
    );
  });

  test("skips spaces that are no clone of the repo, then tries the clones folder", async () => {
    const { ports, calls } = machine(
      {
        [COMMON]: out("/other/.git"),
        "/w/gone: git rev-parse --path-format=absolute --git-common-dir": out("/gone/.git"),
        "/src/org/repo: git rev-parse --path-format=absolute --git-common-dir":
          out("/src/org/repo/.git"),
        "/src/org/repo: git worktree list --porcelain": out(
          "worktree /src/org/repo\nbranch refs/heads/feature\n",
        ),
      },
      {
        "/other": git({ origin: "git@github.com:me/repo.git" }),
        "/r": ORIGIN,
        "/src/org/repo": ORIGIN,
      },
    );
    const request = {
      ...REQUEST,
      candidates: [
        { folder: "/w/space", machine: null },
        { folder: "/w/gone", machine: null },
        { folder: "/w/broken", machine: null },
      ],
    };
    expect(await checkout(ports, request)).toEqual(
      ok({ kind: "existing", folder: "/src/org/repo", machine: null }),
    );
    expect(calls).toHaveLength(5);
  });

  test("no clone: asks first, then clones over ssh into the clones folder", async () => {
    const clone = "git clone -- git@github.com:org/repo.git /src/org/repo";
    const asked = machine({}, {});
    const lone = { ...REQUEST, candidates: [] };
    expect(await checkout(asked.ports, lone)).toEqual(
      err({ kind: "no_clone", url: "git@github.com:org/repo.git", dir: "/src/org/repo" }),
    );
    expect(asked.calls).not.toContain(clone);

    const made = machine(
      {
        [clone]: out(),
        "/src/org/repo: git worktree list --porcelain": out(
          "worktree /src/org/repo\nbranch refs/heads/main\n",
        ),
        "/src/org/repo: git fetch origin +refs/heads/feature:refs/remotes/origin/feature": out(),
        "/src/org/repo: git rev-parse --verify --quiet refs/heads/feature": out("", 1),
        "/src/org/repo: git branch --track -- feature refs/remotes/origin/feature": out(),
      },
      {},
    );
    expect(await checkout(made.ports, { ...lone, clone: true })).toEqual(
      ok({ kind: "new", main: "/src/org/repo", machine: null, branch: "feature", kept: false }),
    );
    expect(made.options[1]).toEqual({ on: null, timeout: 600_000 });
  });

  test.each([
    [
      "exits non-zero",
      fail("Cloning…\nremote: no\nfatal: repository not found\n"),
      "git clone failed: fatal: repository not found",
    ],
    ["does not run", err("cannot run git: not found"), "cannot run git: not found"],
  ])("a clone that %s fails", async (_, answer, message) => {
    const { ports } = machine(
      { "git clone -- git@github.com:org/repo.git /src/org/repo": answer },
      {},
    );
    expect(await checkout(ports, { ...REQUEST, candidates: [], clone: true })).toEqual(
      err({ kind: "local", message }),
    );
  });

  test.each([
    [{}, "git worktree failed: fatal: no answer for /r: git worktree list --porcelain"],
    [{ [LIST]: out("") }, `git fetch failed: fatal: no answer for ${FETCH}`],
    [{ [LIST]: out(""), [FETCH]: fail("") }, "git fetch failed"],
    [
      { [LIST]: out(""), [FETCH]: fail("remote: hi\nfatal: gone\n") },
      "git fetch failed: fatal: gone",
    ],
    [
      { [LIST]: out(""), [FETCH]: out(), [LOCAL]: out("", 1) },
      "git branch failed: fatal: no answer for /r: git branch --track -- feature refs/remotes/origin/feature",
    ],
  ])("says which git failed %#", async (answers, message) => {
    const { ports } = machine({ [COMMON]: out("/r/.git"), ...answers }, { "/r": ORIGIN });
    expect(await checkout(ports, REQUEST)).toEqual(err({ kind: "local", message }));
  });

  test("a failed pull fetch fails", async () => {
    const { ports } = machine({ [COMMON]: out("/r/.git"), [LIST]: out("") }, { "/r": ORIGIN });
    const plan = {
      repo: REPO,
      source: { kind: "pull", ref: "refs/pull/4/head", branch: "pr/4" },
    } as const;
    expect(await checkout(ports, { ...REQUEST, plan })).toEqual(
      err({
        kind: "local",
        message:
          "git fetch failed: fatal: no answer for /r: git fetch origin +refs/pull/4/head:refs/forge/pr/4",
      }),
    );
  });
});
