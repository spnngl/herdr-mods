import { z } from "zod";
import type { ForgeError } from "../model";
import type { Http, HttpRequest } from "../ports";
import { all, err, ok } from "../result";
import type { Result } from "../result";

/** Why a forge refused, in the shapes GitHub and GitLab answer. */
const RefusalSchema = z.union([
  // GitHub, and GitLab's plain refusals: `errors` says why when `message` is only the status text.
  z.object({
    message: z.string(),
    errors: z
      .array(
        z.union([
          z.string(),
          z
            .object({ message: z.string().optional(), code: z.string().optional() })
            .transform((item) => item.message ?? item.code ?? ""),
        ]),
      )
      .catch([])
      .optional(),
  }),
  // GitLab validation: `{"message": {"base": ["..."]}}` or `{"message": ["..."]}`.
  z
    .object({ message: z.union([z.array(z.string()), z.record(z.string(), z.array(z.string()))]) })
    .transform(({ message }) => ({
      message: Array.isArray(message)
        ? message.join("; ")
        : Object.entries(message)
            .map(([field, why]) =>
              field === "base" ? why.join("; ") : `${field} ${why.join("; ")}`,
            )
            .join("; "),
      errors: [],
    })),
  // GitLab OAuth and some API refusals.
  z
    .object({ error: z.string(), error_description: z.string().optional() })
    .transform(({ error, error_description }) => ({
      message: error_description ?? error,
      errors: [],
    })),
]);

function errorMessage(text: string): string {
  try {
    const parsed = RefusalSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      const { message, errors = [] } = parsed.data;
      const details = errors.filter((why) => why !== "");
      return details.length === 0 ? message : `${message}: ${details.join("; ")}`;
    }
  } catch {
    // Not JSON: fall through to the text.
  }
  // A proxy's HTML page, such as nginx's 502: its title, else its text on one line.
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim() ?? "";
  if (title !== "") return title;
  return text
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** The body of a 2xx answer, or why there is none. */
export function bodyOf(answer: {
  readonly status: number;
  readonly text: string;
}): Result<string, ForgeError> {
  const { status, text } = answer;
  if (status === 401) return err({ kind: "auth" });
  if ((status === 403 || status === 429) && /rate limit|retry later/i.test(text))
    return err({ kind: "rate_limited" });
  if (status < 200 || status > 299)
    return err({ kind: "http", status, message: errorMessage(text) });
  return ok(text);
}

/** A request whose JSON answer `schema` parses. */
export async function call<T>(
  http: Http,
  request: HttpRequest,
  schema: z.ZodType<T>,
): Promise<Result<T, ForgeError>> {
  const answer = await http(request);
  if (!answer.ok) return answer;
  const text = bodyOf(answer.value);
  if (!text.ok) return text;
  let body: unknown;
  try {
    body = JSON.parse(text.value);
  } catch {
    return err({
      kind: "schema",
      message: `${request.url} answered with something that is not JSON`,
    });
  }
  const parsed = schema.safeParse(body);
  return parsed.success
    ? ok(parsed.data)
    : err({ kind: "schema", message: z.prettifyError(parsed.error) });
}

const GraphqlErrorsSchema = z
  .array(z.object({ message: z.string(), type: z.string().optional() }))
  .optional();

/**
 * A GraphQL query's `data`, parsed by `data`, or its `errors` as a `ForgeError`.
 * Something that does not exist (GitHub's `NOT_FOUND`: a deleted PR, repo or
 * ref) is a `null` in `data`, not an error: one of them must not fail the rest.
 */
export async function graphqlCall<T>(
  http: Http,
  url: string,
  headers: Readonly<Record<string, string>>,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  data: z.ZodType<T>,
): Promise<Result<T, ForgeError>> {
  const answer = await call(
    http,
    {
      method: "POST",
      url,
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    },
    z.object({ data: data.nullish(), errors: GraphqlErrorsSchema }),
  );
  if (!answer.ok) return answer;
  const errors = (answer.value.errors ?? []).filter((e) => e.type !== "NOT_FOUND");
  if (errors.some((e) => e.type === "RATE_LIMITED")) return err({ kind: "rate_limited" });
  if (errors.length > 0)
    return err({ kind: "http", status: 200, message: errors.map((e) => e.message).join("; ") });
  const { data: value } = answer.value;
  if (value === null || value === undefined)
    return err({ kind: "schema", message: "the answer has no data" });
  return ok(value);
}

/** Sends a write whose answer is not worth reading. */
export async function send(
  http: Http,
  headers: Readonly<Record<string, string>>,
  method: HttpRequest["method"],
  url: string,
  body?: Readonly<Record<string, string | boolean>>,
): Promise<Result<void, ForgeError>> {
  const answer = await http(
    body === undefined
      ? { method, url, headers }
      : {
          method,
          url,
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  if (!answer.ok) return answer;
  const text = bodyOf(answer.value);
  return text.ok ? ok(undefined) : text;
}

/** `items` cut into runs of `size`, the last one shorter. */
export const chunked = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

/** Pages read of one list at most: 200 items at 50 a page. */
const MAX_PAGES = 4;

/**
 * How long an adapter keeps what it read of a PR. A push, review or comment
 * moves the PR's update time and refetches it at once; this catches what
 * does not, such as the base moving under it.
 */
export const KEPT_MS = 600_000;

/** Drops what is too old to be used again: it is read afresh, and the cache does not grow. */
export function forgetOld(cache: Map<string, { readonly at: number }>, at: number): void {
  for (const [key, entry] of cache) if (at - entry.at >= KEPT_MS) cache.delete(key);
}

/** A page's items, and the cursor of the next page: `null` on the last. */
export interface Page<C, T> {
  readonly items: readonly T[];
  readonly next: C | null;
}

/** GraphQL's `pageInfo`, read as the cursor of the next page. */
export const PageInfoSchema = z
  .object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
  .transform((info) => (info.hasNextPage ? info.endCursor : null));

/** Every item of a paged list. `read` gets `null` for the first page, then each `next`. */
export async function pages<C, T>(
  read: (cursor: C | null) => Promise<Result<Page<C, T>, ForgeError>>,
): Promise<Result<T[], ForgeError>> {
  const items: T[] = [];
  let cursor: C | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer: Result<Page<C, T>, ForgeError> = await read(cursor);
    if (!answer.ok) return answer;
    items.push(...answer.value.items);
    cursor = answer.value.next;
    if (cursor === null) break;
  }
  return ok(items);
}

/** Page `page` (from 1) of a list read `size` items a page: a short page is the last. */
export const numbered = <T>(page: number, items: readonly T[], size: number): Page<number, T> => ({
  items,
  next: items.length < size ? null : page + 1,
});

/** Asks of `items` `size` at a time, every chunk at once; each answer comes beside its chunk. */
export async function inChunks<T, A>(
  items: readonly T[],
  size: number,
  ask: (chunk: readonly T[]) => Promise<Result<A, ForgeError>>,
): Promise<Result<[readonly T[], A][], ForgeError>> {
  const chunks = chunked(items, size);
  const answers = all(await Promise.all(chunks.map(ask)));
  if (!answers.ok) return answers;
  return ok(answers.value.map((answer, i): [readonly T[], A] => [chunks[i] ?? [], answer]));
}

/** Each item beside what alias `r<i>` of its chunk's query answered. */
export const byAlias = <T, A>(
  asked: readonly (readonly [readonly T[], Readonly<Record<string, A>>])[],
): [T, A | undefined][] =>
  asked.flatMap(([chunk, answer]) =>
    chunk.map((item, i): [T, A | undefined] => [item, answer[`r${i}`]]),
  );

/** One request per URL, at once; the first refusal, if any. */
export async function sendEach(
  http: Http,
  headers: Readonly<Record<string, string>>,
  method: HttpRequest["method"],
  urls: readonly string[],
): Promise<Result<void, ForgeError>> {
  const answers = await Promise.all(urls.map(async (url) => send(http, headers, method, url)));
  return answers.find((answer) => !answer.ok) ?? ok(undefined);
}
