import { describe, expect, test } from "bun:test";
import type { Tokens } from "../src/core/auth";
import { authedHttp } from "../src/core/http";
import type { AuthCommandError } from "../src/core/model";
import type { Fetch, HttpRequest, HttpResponse } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh");
const request: HttpRequest = {
  method: "GET",
  url: "https://api.github.com/x",
  headers: { Accept: "a" },
};

/** Tokens that hand out `tokens` in order, one per `token` call after an invalidate. */
function fakeTokens(...tokens: Result<string, AuthCommandError>[]) {
  const log: string[] = [];
  let current: Result<string, AuthCommandError> | undefined;
  const fake: Tokens = {
    async token() {
      current ??= tokens.shift();
      if (current === undefined) throw new Error("no token left");
      log.push("token");
      return current;
    },
    invalidate(id) {
      log.push(`invalidate ${id}`);
      current = undefined;
    },
    redact: (text) => text.replaceAll("secret", "***"),
  };
  return { tokens: fake, log };
}

function fakeFetch(...answers: Result<HttpResponse, string>[]) {
  const seen: HttpRequest[] = [];
  const fetch: Fetch = async (sent) => {
    seen.push(sent);
    const answer = answers.shift();
    if (answer === undefined) throw new Error("no answer left");
    return answer;
  };
  return { fetch, seen };
}

const commandFailed: AuthCommandError = { kind: "auth_command", exit: 1, stderr: "no" };

describe("authedHttp", () => {
  test("signs the request and names the client", async () => {
    const { fetch, seen } = fakeFetch(ok({ status: 200, text: "{}" }));
    const { tokens } = fakeTokens(ok("t1"));
    expect(await authedHttp(fetch, tokens, gh)(request)).toEqual(ok({ status: 200, text: "{}" }));
    expect(seen).toEqual([
      {
        ...request,
        headers: { Accept: "a", Authorization: "Bearer t1", "User-Agent": "herdr-forge" },
      },
    ]);
  });

  test("on a 401, reruns token_command and retries once", async () => {
    const { fetch, seen } = fakeFetch(
      ok({ status: 401, text: "" }),
      ok({ status: 200, text: "ok" }),
    );
    const { tokens, log } = fakeTokens(ok("old"), ok("new"));
    expect(await authedHttp(fetch, tokens, gh)(request)).toEqual(ok({ status: 200, text: "ok" }));
    expect(seen.map((sent) => sent.headers["Authorization"])).toEqual(["Bearer old", "Bearer new"]);
    expect(log).toEqual(["token", "invalidate gh", "token"]);
  });

  test("returns a second 401 for the caller to report", async () => {
    const { fetch, seen } = fakeFetch(
      ok({ status: 401, text: "a" }),
      ok({ status: 401, text: "b" }),
    );
    const { tokens } = fakeTokens(ok("old"), ok("new"));
    expect(await authedHttp(fetch, tokens, gh)(request)).toEqual(ok({ status: 401, text: "b" }));
    expect(seen).toHaveLength(2);
  });

  test.each([
    ["the first token", [err(commandFailed)], []],
    ["the fresh token", [ok("old"), err(commandFailed)], [ok({ status: 401, text: "" })]],
  ] as const)("returns a failed token_command for %s", async (_, given, answers) => {
    const { fetch, seen } = fakeFetch(...answers);
    const { tokens } = fakeTokens(...given);
    expect(await authedHttp(fetch, tokens, gh)(request)).toEqual(err(commandFailed));
    expect(seen).toHaveLength(answers.length);
  });

  test("turns a failed fetch into a redacted network error", async () => {
    const { fetch } = fakeFetch(err("refused: Bearer secret"));
    const { tokens } = fakeTokens(ok("secret"));
    expect(await authedHttp(fetch, tokens, gh)(request)).toEqual(
      err({ kind: "network", message: "refused: Bearer ***" }),
    );
  });

  test("redacts a refusal's text, not a success's", async () => {
    const { fetch } = fakeFetch(
      ok({ status: 400, text: "you sent Bearer secret" }),
      ok({ status: 200, text: "secret" }),
    );
    const { tokens } = fakeTokens(ok("secret"));
    const http = authedHttp(fetch, tokens, gh);
    expect(await http(request)).toEqual(ok({ status: 400, text: "you sent Bearer ***" }));
    expect(await http(request)).toEqual(ok({ status: 200, text: "secret" }));
  });

  test("does not retry a failed fetch", async () => {
    const { fetch, seen } = fakeFetch(err("down"));
    const { tokens, log } = fakeTokens(ok("t"));
    await authedHttp(fetch, tokens, gh)(request);
    expect([seen.length, log]).toEqual([1, ["token"]]);
  });
});
