import type { AuthCommandError } from "./model";
import type { Result } from "./result";

export interface ExecOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs a program, as Herdr's `exec`. A non-zero exit is a value; the error
 * is why it did not run: it could not start, or it timed out
 * (docs/platform.md, `exec`).
 */
export type Exec = (
  command: string,
  args: readonly string[],
  options: { readonly on: string | null; readonly timeout: number },
) => Promise<Result<ExecOutput, string>>;

export interface HttpRequest {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly text: string;
}

/**
 * One HTTP exchange, as Herdr's `fetch`. Any status is a value; the error is
 * why no answer came (docs/platform.md, `fetch`).
 */
export type Fetch = (request: HttpRequest) => Promise<Result<HttpResponse, string>>;

/** Why a signed request got no answer. */
export type HttpError = { readonly kind: "network"; readonly message: string } | AuthCommandError;

/** A `Fetch` signed in as one account, made by `authedHttp`. */
export type Http = (request: HttpRequest) => Promise<Result<HttpResponse, HttpError>>;

/**
 * What reading a job log may need: the signed `http`, a plain `fetch` for
 * where the forge redirects it, and `exec` for a forge CLI that holds its
 * own token.
 */
export interface LogPorts {
  readonly http: Http;
  readonly fetch: Fetch;
  readonly exec: Exec;
}
