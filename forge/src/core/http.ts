import type { Tokens } from "./auth";
import type { Account } from "./model";
import type { Fetch, Http, HttpRequest } from "./ports";
import { err, ok } from "./result";

const USER_AGENT = "herdr-forge";

/**
 * Signs every request as `account`. On a 401 it forgets the token, reruns
 * `token_command` and retries once; a second 401 is the caller's to report.
 * Core never sees the token: it goes into the header here and nowhere else.
 */
export function authedHttp(fetch: Fetch, tokens: Tokens, account: Account): Http {
  const send = async (request: HttpRequest, token: string): ReturnType<Http> => {
    const answer = await fetch({
      ...request,
      headers: { ...request.headers, Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT },
    });
    if (!answer.ok) return err({ kind: "network", message: tokens.redact(answer.error) });
    // A refusal's text becomes an error on screen; a page that echoes headers must not show the token.
    const { status, text } = answer.value;
    return status < 300 ? answer : ok({ status, text: tokens.redact(text) });
  };

  return async (request) => {
    const token = await tokens.token(account);
    if (!token.ok) return token;
    const answer = await send(request, token.value);
    if (!answer.ok || answer.value.status !== 401) return answer;
    tokens.invalidate(account.id, token.value);
    const fresh = await tokens.token(account);
    if (!fresh.ok) return fresh;
    return send(request, fresh.value);
  };
}
