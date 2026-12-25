import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  DIRS_ARGS,
  NO_GIT,
  REFS_ARGS,
  createGitReader,
  parseRefs,
  parseRemotes,
  parseSshHostname,
  spaceRepos,
  unknownSshHosts,
} from "../src/core/git";
import type { SpaceGit } from "../src/core/git";
import type { Exec, ExecOutput } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh", { sshAliases: ["gh-work"] });
const REPO = { host: "github.com", path: "org/repo" };
const FORK = { host: "github.com", path: "me/repo" };

describe("parseRemotes", () => {
  test("keeps each remote's fetch URL, once", () => {
    const text = [
      "origin\tgit@github.com:me/repo.git (fetch)",
      "origin\tgit@github.com:me/repo.git (push)",
      "upstream\thttps://github.com/org/repo (fetch)",
      "upstream\thttps://github.com/org/repo (push)",
      "odd line",
      "",
    ].join("\n");
    expect(parseRemotes(text)).toEqual([
      { name: "origin", url: "git@github.com:me/repo.git" },
      { name: "upstream", url: "https://github.com/org/repo" },
    ]);
  });

  test("reads a partial clone's remote, listed with its filter", () => {
    const text = "origin\thttps://github.com/org/repo (fetch) [blob:none]";
    expect(parseRemotes(text)).toEqual([{ name: "origin", url: "https://github.com/org/repo" }]);
    expect(parseRemotes(`${text} odd`)).toEqual([]);
  });

  test("keeps the first fetch URL of a remote listed twice", () => {
    expect(parseRemotes("o\ta (fetch)\no\tb (fetch)")).toEqual([{ name: "o", url: "a" }]);
  });

  test("never throws", () => {
    fc.assert(fc.property(fc.string(), (text) => Array.isArray(parseRemotes(text))));
  });
});

const line = (...fields: string[]) => fields.join("\t");

describe("parseRefs", () => {
  const remotes = ["origin", "origin/sub", "upstream"];

  test("reads the checked-out branch, its upstream, and default branches", () => {
    const text = [
      line(" ", "refs/heads/main", "refs/remotes/upstream/main", ""),
      line("*", "refs/heads/fix/a", "refs/remotes/origin/fix/a", ""),
      line(" ", "refs/remotes/origin/HEAD", "", "refs/remotes/origin/main"),
      line(" ", "refs/remotes/origin/main", "", ""),
      line(" ", "refs/remotes/upstream/HEAD", "", "refs/remotes/upstream/trunk"),
    ].join("\n");
    expect(parseRefs(text, remotes)).toEqual({
      head: { branch: "fix/a", upstream: { remote: "origin", branch: "fix/a" } },
      defaults: [
        { remote: "origin", branch: "main" },
        { remote: "upstream", branch: "trunk" },
      ],
    });
  });

  test.each([
    ["no upstream", "", null],
    ["an upstream on an unknown remote", "refs/remotes/gone/x", null],
    ["a local upstream", "refs/heads/main", null],
    ["an upstream outside refs/remotes/", "refs/tracked/origin/x", null],
    ["the longest remote name", "refs/remotes/origin/sub/x", { remote: "origin/sub", branch: "x" }],
    ["a remote with no branch", "refs/remotes/origin/", null],
  ])("a branch with %s", (_label, upstream, expected) => {
    expect(parseRefs(line("*", "refs/heads/x", upstream, ""), remotes).head?.upstream).toEqual(
      expected,
    );
  });

  test("splits on the longest remote name, whatever their order", () => {
    const text = line("*", "refs/heads/x", "refs/remotes/origin/sub/x", "");
    expect(parseRefs(text, ["origin/sub", "origin"]).head?.upstream).toEqual({
      remote: "origin/sub",
      branch: "x",
    });
  });

  test.each([
    ["a detached HEAD", line(" ", "refs/heads/main", "", "")],
    ["a current remote ref", line("*", "refs/remotes/origin/main", "", "")],
  ])("%s is no branch", (_label, text) => {
    expect(parseRefs(text, remotes).head).toBeNull();
  });

  test.each([
    [
      "a HEAD that points at another remote",
      "refs/remotes/origin/HEAD",
      "refs/remotes/upstream/main",
    ],
    ["a HEAD that points nowhere", "refs/remotes/origin/HEAD", ""],
    ["a symref that is no HEAD", "refs/remotes/origin/main", "refs/remotes/origin/trunk"],
  ])("ignores %s", (_label, ref, symref) => {
    expect(parseRefs(line(" ", ref, "", symref), remotes).defaults).toEqual([]);
  });

  test("a detached HEAD in a rebase is on the branch being rebased", () => {
    const text = [
      line(" ", "refs/heads/fix", "refs/remotes/origin/fix", ""),
      line(" ", "refs/heads/main", "", ""),
    ].join("\n");
    expect(parseRefs(text, remotes, "refs/heads/fix").head).toEqual({
      branch: "fix",
      upstream: { remote: "origin", branch: "fix" },
    });
    expect(parseRefs(text, remotes, "detached HEAD").head).toBeNull();
  });

  test("never throws", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.string()),
        (text, rebasing) => typeof parseRefs(text, remotes, rebasing) === "object",
      ),
    );
  });
});

test.each([
  ["user git\nhostname GitHub.com\nport 22", "github.com"],
  ["user git", null],
  ["xhostname a", null],
  ["hostname a b", null],
])("parseSshHostname(%j)", (text, expected) => {
  expect(parseSshHostname(text)).toBe(expected);
});

test("unknownSshHosts lists ssh hosts no account names, once", () => {
  const remotes = [
    { name: "a", url: "git@github.com:org/repo.git" },
    { name: "b", url: "git@gh-work:org/repo.git" },
    { name: "c", url: "git@Work:org/repo.git" },
    { name: "d", url: "ssh://git@work/org/x.git" },
    { name: "e", url: "https://example.com/org/repo" },
    { name: "f", url: "/local/path" },
  ];
  expect(unknownSshHosts(remotes, [gh])).toEqual(["work"]);
});

const git = (fields: Partial<SpaceGit>): SpaceGit => ({ ...NO_GIT, ...fields });

describe("spaceRepos", () => {
  test("maps remotes through account aliases and ssh -G, account first", () => {
    const repos = spaceRepos(
      git({
        remotes: [
          { name: "origin", url: "git@gh-work:me/repo.git" },
          { name: "upstream", url: "git@work:org/repo.git" },
          { name: "again", url: "https://github.com/org/repo" },
          { name: "local", url: "/srv/repo" },
        ],
        sshHosts: { work: "github.com", "gh-work": "elsewhere.io" },
      }),
      [gh],
    );
    expect(repos.remotes).toEqual([FORK, REPO]);
  });

  test("names the branch after its upstream, with the upstream's repo", () => {
    const repos = spaceRepos(
      git({
        remotes: [{ name: "origin", url: "git@github.com:org/repo.git" }],
        head: { branch: "local-name", upstream: { remote: "origin", branch: "feature" } },
        defaults: [
          { remote: "origin", branch: "main" },
          { remote: "gone", branch: "main" },
        ],
      }),
      [gh],
    );
    expect(repos).toEqual({
      remotes: [REPO],
      branch: { name: "feature", upstream: REPO },
      defaults: [{ repo: REPO, branch: "main" }],
    });
  });

  test.each([
    ["no upstream", null],
    ["an upstream on a remote that is no forge", { remote: "local", branch: "x" }],
  ])("keeps the local name with %s", (_label, upstream) => {
    const repos = spaceRepos(
      git({
        remotes: [{ name: "local", url: "/srv/repo" }],
        head: { branch: "wip", upstream },
      }),
      [gh],
    );
    expect(repos.branch).toEqual({ name: "wip", upstream: null });
  });

  test("has no branch on a detached HEAD", () => {
    expect(spaceRepos(NO_GIT, [gh])).toEqual({ remotes: [], branch: null, defaults: [] });
  });
});

const out = (stdout: string, code = 0): Result<ExecOutput, string> =>
  ok({ code, stdout, stderr: "" });

/** An `Exec` that answers from `answer` and records each call. */
function fake(answer: (command: string, args: readonly string[]) => Result<ExecOutput, string>) {
  const calls: {
    command: string;
    args: readonly string[];
    on: string | null;
    timeout: number;
  }[] = [];
  const exec: Exec = async (command, args, { on, timeout }) => {
    calls.push({ command, args, on, timeout });
    return answer(command, args);
  };
  return { exec, calls };
}

describe("createGitReader", () => {
  const REMOTES = "origin\tgit@work:org/repo.git (fetch)\nfork\tgit@github.com:me/repo.git (fetch)";
  const REFS = "*\trefs/heads/fix\trefs/remotes/origin/fix\t";

  test("runs git in the folder on the space's machine, and ssh -G once per host", async () => {
    const { exec, calls } = fake((command, args) => {
      if (command === "ssh") return out("hostname github.com\n");
      return args.includes("remote") ? out(REMOTES) : out(REFS);
    });
    const read = createGitReader(exec);
    const space = { folder: "/src/repo", machine: "box" };
    const expected = ok({
      top: null,
      remotes: [
        { name: "origin", url: "git@work:org/repo.git" },
        { name: "fork", url: "git@github.com:me/repo.git" },
      ],
      head: { branch: "fix", upstream: { remote: "origin", branch: "fix" } },
      defaults: [],
      sshHosts: { work: "github.com" },
    });
    expect(await read(space, [gh])).toEqual(expected);
    expect(await read(space, [gh])).toEqual(expected);
    expect(calls.filter((call) => call.command === "ssh")).toEqual([
      { command: "ssh", args: ["-G", "work"], on: "box", timeout: 5000 },
    ]);
    expect(calls.slice(0, 3)).toEqual([
      { command: "git", args: ["-C", "/src/repo", "remote", "-v"], on: "box", timeout: 5000 },
      { command: "git", args: ["-C", "/src/repo", ...REFS_ARGS], on: "box", timeout: 5000 },
      { command: "git", args: ["-C", "/src/repo", ...DIRS_ARGS], on: "box", timeout: 5000 },
    ]);
  });

  test("asks ssh -G again on another machine", async () => {
    const { exec, calls } = fake((command, args) => {
      if (command === "ssh") return out("hostname github.com\n");
      return args.includes("remote") ? out(REMOTES) : out(REFS);
    });
    const read = createGitReader(exec);
    await read({ folder: "/r", machine: "box" }, [gh]);
    await read({ folder: "/r", machine: null }, [gh]);
    expect(calls.filter((call) => call.command === "ssh").map((call) => call.on)).toEqual([
      "box",
      null,
    ]);
  });

  test("asks ssh -G again after a failure", async () => {
    const answers = [err("ssh took longer than 5 s and was stopped"), out("hostname github.com\n")];
    const { exec } = fake((command, args) => {
      if (command === "ssh") return answers.shift() ?? out("", 1);
      return args.includes("remote") ? out(REMOTES) : out(REFS);
    });
    const read = createGitReader(exec);
    const space = { folder: "/r", machine: null };
    expect((await read(space, [gh])).ok).toBe(true);
    const again = await read(space, [gh]);
    expect(again.ok && again.value.sshHosts).toEqual({ work: "github.com" });
  });

  test.each([
    ["ssh fails", err("cannot run ssh")],
    ["ssh exits non-zero", out("hostname github.com\n", 255)],
    ["ssh -G names the host itself", out("hostname work\n")],
  ])("leaves a host out when %s", async (_label, ssh) => {
    const { exec } = fake((command, args) => {
      if (command === "ssh") return ssh;
      return args.includes("remote") ? out(REMOTES) : out(REFS);
    });
    const read = await createGitReader(exec)({ folder: "/r", machine: null }, [gh]);
    expect(read.ok && read.value.sshHosts).toEqual({});
  });

  test("a folder that is no clone has no git", async () => {
    const { exec } = fake((_command, args) =>
      args.includes("remote") ? out(REMOTES, 128) : out(REFS, 128),
    );
    expect(await createGitReader(exec)({ folder: "/tmp", machine: null }, [gh])).toEqual(
      ok(NO_GIT),
    );
  });

  describe("the checkout", () => {
    const DETACHED = " \trefs/heads/fix\trefs/remotes/origin/fix\t";
    const space = { folder: "/w/fix/src", machine: "box" };
    /** A clone whose git folder is `/r/.git/worktrees/fix`, and `cat` answers `headName`. */
    const clone = (refs: string, dirs: string, headName: Result<ExecOutput, string>) =>
      fake((command, args) => {
        if (command === "cat") return headName;
        if (args.includes("rev-parse")) return out(dirs);
        return args.includes("remote") ? out("origin\tgit@github.com:org/repo (fetch)") : out(refs);
      });
    const DIRS = "/r/.git/worktrees/fix\n/w/fix\n";

    test("has its top folder, and asks for no rebase while on a branch", async () => {
      const { exec, calls } = clone(REFS, DIRS, out("refs/heads/other\n"));
      const read = await createGitReader(exec)(space, [gh]);
      expect(read).toMatchObject(ok({ top: "/w/fix", head: { branch: "fix" } }));
      expect(calls.some((call) => call.command === "cat")).toBe(false);
    });

    test("is on the branch being rebased", async () => {
      // `cat` fails for the one of the two files that is not there.
      const { exec, calls } = clone(DETACHED, DIRS, out("refs/heads/fix\n", 1));
      const read = await createGitReader(exec)(space, [gh]);
      expect(read.ok && read.value.head).toEqual({
        branch: "fix",
        upstream: { remote: "origin", branch: "fix" },
      });
      expect(calls.filter((call) => call.command === "cat")).toEqual([
        {
          command: "cat",
          args: [
            "/r/.git/worktrees/fix/rebase-merge/head-name",
            "/r/.git/worktrees/fix/rebase-apply/head-name",
          ],
          on: "box",
          timeout: 5000,
        },
      ]);
    });

    test.each([
      ["no rebase runs", out("", 1)],
      ["cat does not run", err("cannot run cat")],
    ])("is on no branch when %s", async (_label, headName) => {
      const { exec } = clone(DETACHED, DIRS, headName);
      const read = await createGitReader(exec)(space, [gh]);
      expect(read).toMatchObject(ok({ top: "/w/fix", head: null }));
    });

    test("looks for no rebase when git does not name its folder", async () => {
      const { exec, calls } = clone(DETACHED, "", out("refs/heads/fix\n"));
      const read = await createGitReader(exec)(space, [gh]);
      expect(read).toMatchObject(ok({ top: null, head: null }));
      expect(calls.some((call) => call.command === "cat")).toBe(false);
    });

    test("has no top folder in a bare repo", async () => {
      const { exec } = clone(REFS, "/r.git\n", out("", 1));
      const read = await createGitReader(exec)(space, [gh]);
      expect(read).toMatchObject(ok({ top: null, head: { branch: "fix" } }));
    });
  });

  test("a clone whose refs fail has remotes but no branch", async () => {
    const { exec } = fake((_command, args) =>
      args.includes("remote") ? out(REMOTES) : out(REFS, 1),
    );
    const read = await createGitReader(exec)({ folder: "/r", machine: null }, [
      account("w", { sshAliases: ["work"] }),
    ]);
    expect(read).toMatchObject(ok({ head: null, defaults: [], sshHosts: {} }));
  });

  test.each([
    ["git remote", "remote"],
    ["git for-each-ref", "for-each-ref"],
    ["git rev-parse", "rev-parse"],
  ])("fails when %s does not run", async (_label, failing) => {
    const { exec } = fake((_command, args) =>
      args.includes(failing) ? err("git took longer than 5 s and was stopped") : out(""),
    );
    expect(await createGitReader(exec)({ folder: "/r", machine: null }, [gh])).toEqual(
      err("git took longer than 5 s and was stopped"),
    );
  });
});
