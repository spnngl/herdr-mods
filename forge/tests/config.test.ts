import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { NOTIFY_EVENTS, SECTIONS, configState, defaultApi, parseConfig } from "../src/core/config";
import type { Config } from "../src/core/config";
import { DEFAULT_KEYS } from "../src/core/keymap";
import { AccountIdSchema } from "../src/core/model";

const gh = {
  id: "gh",
  forge: "github",
  host: "github.com",
  token_command: ["gh", "auth", "token"],
};

function config(value: unknown): Config {
  const parsed = parseConfig(JSON.stringify(value));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

function error(value: unknown): string {
  const parsed = parseConfig(typeof value === "string" ? value : JSON.stringify(value));
  if (parsed.ok) throw new Error("expected an error");
  return parsed.error;
}

test.each([
  ["github", "github.com", "https://api.github.com"],
  ["github", "ghe.example.io", "https://ghe.example.io/api/v3"],
  ["gitlab", "gitlab.com", "https://gitlab.com/api/v4"],
  ["forgejo", "codeberg.org", "https://codeberg.org/api/v1"],
] as const)("defaultApi(%s, %s)", (forge, host, api) => {
  expect(defaultApi(forge, host)).toBe(api);
});

describe("parseConfig", () => {
  test("reads a GitLab account", () => {
    const gl = { id: "gl", forge: "gitlab", host: "gitlab.com", token_command: ["glab"] };
    expect(config({ accounts: [gl] }).accounts[0]?.api).toBe("https://gitlab.com/api/v4");
  });

  test("fills every default", () => {
    expect(config({ accounts: [gh] })).toEqual({
      pollSeconds: 60,
      pollHiddenSeconds: 300,
      accounts: [
        {
          id: AccountIdSchema.parse("gh"),
          forge: "github",
          host: "github.com",
          api: "https://api.github.com",
          tokenCommand: ["gh", "auth", "token"],
          sshAliases: [],
          repos: [],
        },
      ],
      sections: [...SECTIONS],
      watch: [],
      clones: "~/src/{host}/{path}",
      agent: null,
      notify: [...NOTIFY_EVENTS],
      badge: "actionable",
      keys: DEFAULT_KEYS,
    });
  });

  test("reads every key", () => {
    const parsed = config({
      poll_seconds: 30,
      poll_hidden_seconds: 600,
      accounts: [
        {
          ...gh,
          id: "ghe",
          host: "GHE.Example.io",
          ssh_aliases: ["ghe-work"],
          repos: ["Team/*"],
        },
      ],
      sections: ["inbox"],
      watch: ["github.com/Owner/Repo@Release/1.x@rc", "gitlab.example.io:8443/a/b/c@main"],
      clones: "~/code/{path}",
      agent: { argv: ["pi", "--fast"] },
      notify: ["merged"],
      badge: "off",
    });
    expect(parsed).toMatchObject({
      pollSeconds: 30,
      pollHiddenSeconds: 600,
      accounts: [
        {
          host: "ghe.example.io",
          api: "https://ghe.example.io/api/v3",
          sshAliases: ["ghe-work"],
          repos: ["team/*"],
        },
      ],
      sections: ["inbox"],
      watch: [
        { repo: { host: "github.com", path: "owner/repo" }, branch: "Release/1.x@rc" },
        { repo: { host: "gitlab.example.io:8443", path: "a/b/c" }, branch: "main" },
      ],
      clones: "~/code/{path}",
      agent: { argv: ["pi", "--fast"] },
      notify: ["merged"],
      badge: "off",
    });
  });

  test.each([
    ["https://gh.local/api/", "https://gh.local/api"],
    ["http://localhost:3300/api//", "http://localhost:3300/api"],
    ["http://127.0.0.1/api", "http://127.0.0.1/api"],
    ["http://localhost:3300", "http://localhost:3300"],
    ["http://[::1]:8080/api", "http://[::1]:8080/api"],
  ])("keeps the given api %s, without trailing slashes", (api, expected) => {
    expect(config({ accounts: [{ ...gh, api }] }).accounts[0]?.api).toBe(expected);
  });

  test("puts the keys it names in place of the defaults", () => {
    const { keys } = config({ accounts: [gh], keys: { down: "n", up: ["e", "up"], fold: [] } });
    expect(keys).toEqual({ ...DEFAULT_KEYS, down: ["n"], up: ["e", "up"], fold: [] });
  });

  test.each([
    [{ jump: "j" }, "jump"],
    [{ down: "ctrl-jj" }, '"ctrl-jj" is not a key'],
    [{ down: "k" }, '"k" is both up and down'],
    [{ down: 4 }, "keys.down"],
  ])("refuses keys %p", (keys, message) => {
    expect(error({ accounts: [gh], keys })).toContain(message);
  });

  test("names each bad key on its own line", () => {
    const lines = error({ accounts: [gh], keys: { comment: "x", down: "jj" } }).split("\n");
    expect(lines.filter((line) => line.startsWith("✖"))).toHaveLength(2);
  });

  test("shows a section once, where it first appears", () => {
    expect(config({ accounts: [gh], sections: ["inbox", "mine", "inbox"] }).sections).toEqual([
      "inbox",
      "mine",
    ]);
  });

  test("reads a host with a port", () => {
    expect(config({ accounts: [{ ...gh, host: "ghe.io:8443" }] }).accounts[0]).toMatchObject({
      host: "ghe.io:8443",
      api: "https://ghe.io:8443/api/v3",
    });
  });

  // Each case lists what the error must contain: the bad key, and our own
  // message where we wrote one.
  test.each([
    ["broken JSON", "{", ["not valid JSON"]],
    ["no accounts", {}, ["accounts"]],
    ["a typo", { accounts: [gh], pol_seconds: 5 }, ["pol_seconds"]],
    ["an unknown forge", { accounts: [{ ...gh, forge: "bitbucket" }] }, ["accounts[0].forge"]],
    ["a bad id", { accounts: [{ ...gh, id: "My GH" }] }, ["accounts[0].id", "lowercase letters"]],
    ["an id with a capital first", { accounts: [{ ...gh, id: "Gh" }] }, ["accounts[0].id"]],
    ["an id with a symbol last", { accounts: [{ ...gh, id: "gh!" }] }, ["accounts[0].id"]],
    [
      "duplicate ids",
      { accounts: [gh, { ...gh, host: "ghe.io" }] },
      ["accounts[1].id", 'duplicate id "gh"'],
    ],
    [
      "an empty token_command",
      { accounts: [{ ...gh, token_command: [] }] },
      ["accounts[0].token_command"],
    ],
    [
      "an empty program",
      { accounts: [{ ...gh, token_command: [""] }] },
      ["accounts[0].token_command[0]"],
    ],
    [
      "a host with a scheme",
      { accounts: [{ ...gh, host: "https://github.com" }] },
      ["accounts[0].host", "no scheme"],
    ],
    ["a host with a bad port", { accounts: [{ ...gh, host: "ghe.io:" }] }, ["accounts[0].host"]],
    ["an api without http", { accounts: [{ ...gh, api: "ftp://x.io" }] }, ["accounts[0].api"]],
    [
      "an api with a longer scheme",
      { accounts: [{ ...gh, api: "https2://x.io" }] },
      ["accounts[0].api"],
    ],
    [
      "an api with a prefixed scheme",
      { accounts: [{ ...gh, api: "xhttp://x.io" }] },
      ["accounts[0].api"],
    ],
    [
      "an api over plain http elsewhere",
      { accounts: [{ ...gh, api: "http://gh.local/api" }] },
      ["accounts[0].api", "in clear"],
    ],
    [
      "an api whose host only starts as localhost",
      { accounts: [{ ...gh, api: "http://localhost.evil.io/api" }] },
      ["accounts[0].api", "in clear"],
    ],
    [
      "an api with a query",
      { accounts: [{ ...gh, api: "https://x.io/api?a=1" }] },
      ["accounts[0].api", "no user"],
    ],
    [
      "an api with a fragment",
      { accounts: [{ ...gh, api: "https://x.io/api#a" }] },
      ["accounts[0].api", "no user"],
    ],
    [
      "an api with a user",
      { accounts: [{ ...gh, api: "https://me:pw@x.io/api" }] },
      ["accounts[0].api", "no user"],
    ],
    [
      "clones without {path}",
      { accounts: [gh], clones: "~/src/{host}" },
      ["clones", "must contain {path}"],
    ],
    [
      "watch without a branch",
      { accounts: [gh], watch: ["github.com/o/r"] },
      ["watch[0]", "host/owner/repo@branch"],
    ],
    ["watch without an owner", { accounts: [gh], watch: ["github.com/r@main"] }, ["watch[0]"]],
    ["watch with a prefix", { accounts: [gh], watch: ["~github.com/o/r@main"] }, ["watch[0]"]],
    ["watch with a space", { accounts: [gh], watch: ["github.com/o/r@main x"] }, ["watch[0]"]],
    ["an unknown section", { accounts: [gh], sections: ["all"] }, ["sections[0]"]],
    ["an unknown event", { accounts: [gh], notify: ["pushed"] }, ["notify[0]"]],
    ["an unknown badge", { accounts: [gh], badge: "all" }, ["badge"]],
    ["a fast poll", { accounts: [gh], poll_seconds: 1 }, ["poll_seconds"]],
    ["a fast hidden poll", { accounts: [gh], poll_hidden_seconds: 59 }, ["poll_hidden_seconds"]],
    ["an empty agent argv", { accounts: [gh], agent: { argv: [] } }, ["agent.argv"]],
  ])("names the bad key on %s", (_name, value, fragments) => {
    const text = error(value);
    for (const fragment of fragments) expect(text).toContain(fragment);
  });

  test.each(["actionable", "unread", "off"])("reads the badge %s", (badge) => {
    expect(config({ accounts: [gh], badge }).badge).toBe(badge);
  });

  test("never throws on any text or JSON", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.json()), (text) => {
        expect(typeof parseConfig(text).ok).toBe("boolean");
      }),
    );
  });

  test("gives back the accounts it is given", () => {
    const id = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
    fc.assert(
      fc.property(fc.uniqueArray(id, { minLength: 1, maxLength: 5 }), (ids) => {
        const parsed = config({ accounts: ids.map((i) => ({ ...gh, id: i })) });
        expect(parsed.accounts.map((a): string => a.id)).toEqual(ids);
      }),
    );
  });
});

describe("configState", () => {
  test("is missing without a file", () => {
    expect(configState(null)).toEqual({ kind: "missing" });
  });

  test("is invalid with the reason", () => {
    expect(configState("{")).toEqual({
      kind: "invalid",
      message: expect.stringContaining("forge.json is not valid JSON"),
    });
  });

  test("is ok with the config", () => {
    const state = configState(JSON.stringify({ accounts: [gh] }));
    expect(state.kind === "ok" && state.config.accounts.map((account) => account.id)).toEqual([
      AccountIdSchema.parse("gh"),
    ]);
  });
});
