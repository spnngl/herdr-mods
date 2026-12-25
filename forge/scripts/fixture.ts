// Records what the GitHub adapter exchanges with github.com into
// tests/fixtures/github/list.json, for tests/github.test.ts to replay.
// Run it with `just forge fixture`; it signs in with `gh auth token`.
//
// The file goes into git, so it is scrubbed: logins, repos, titles, branches
// and non-GitHub URLs become placeholders, and each notification
// keeps only the fields the adapter reads.
import { createTokens } from "../src/core/auth";
import { github } from "../src/core/forges/github";
import { authedHttp } from "../src/core/http";
import { AccountIdSchema, ROLES } from "../src/core/model";
import type { Account } from "../src/core/model";
import { exec, fetchThen } from "./ports";

const OUT = new URL("../tests/fixtures/github/list.json", import.meta.url);

interface Exchange {
  readonly request: { readonly method: string; readonly url: string; readonly body: unknown };
  readonly response: { readonly status: number; readonly body: unknown };
}
const exchanges: Exchange[] = [];

// Records below the auth layer, without the headers: they carry the token.
const fetch = fetchThen((request, status, text) => {
  if (!text.startsWith("{") && !text.startsWith("[")) {
    throw new Error(`${request.method} ${request.url} answered ${status}: ${text.slice(0, 300)}`);
  }
  exchanges.push({
    request: {
      method: request.method,
      url: request.url,
      body: request.body === undefined ? null : JSON.parse(request.body),
    },
    response: { status, body: JSON.parse(text) },
  });
});

const account: Account = {
  id: AccountIdSchema.parse("gh"),
  forge: "github",
  host: "github.com",
  api: "https://api.github.com",
  tokenCommand: ["gh", "auth", "token"],
  sshAliases: [],
  repos: [],
};

const listing = await github.list(
  account,
  authedHttp(fetch, createTokens(exec, Date.now), account),
  {
    roles: ROLES,
    inbox: true,
  },
);
if (!listing.ok) throw new Error(`listing failed: ${JSON.stringify(listing.error)}`);

// Pass 1: every owner and repo, so URLs can be rewritten consistently.
const owners = new Map<string, string>();
const repos = new Map<string, string>();
const owner = (name: string): string => {
  const key = name.toLowerCase();
  const known = owners.get(key) ?? `user${owners.size + 1}`;
  owners.set(key, known);
  return known;
};
const repo = (full: string): string => {
  const key = full.toLowerCase();
  const known = repos.get(key) ?? `${owner(key.split("/")[0] ?? "")}/repo${repos.size + 1}`;
  repos.set(key, known);
  return known;
};

const walk = (value: unknown, visit: (key: string, text: string) => string, key = ""): unknown => {
  if (typeof value === "string") return visit(key, value);
  if (Array.isArray(value)) return value.map((item) => walk(item, visit, key));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, visit, k)]));
  }
  return value;
};

const KEPT = ["id", "reason", "updated_at", "subject", "repository"];
const SUBJECT_KEPT = ["title", "type", "url"];
const isNotification = (url: string): boolean => url.includes("/notifications");
const bodies = exchanges.map(({ request, response }) => {
  if (!isNotification(request.url) || !Array.isArray(response.body)) return response.body;
  return response.body.map((item: unknown) =>
    typeof item === "object" && item !== null
      ? Object.fromEntries(
          Object.entries(item)
            .filter(([k]) => KEPT.includes(k))
            .map(([k, v]) =>
              k === "repository" && typeof v === "object" && v !== null
                ? [
                    k,
                    Object.fromEntries(
                      Object.entries(v).filter(([rk]) => rk === "full_name" || rk === "html_url"),
                    ),
                  ]
                : k === "subject" && typeof v === "object" && v !== null
                  ? [
                      k,
                      Object.fromEntries(
                        Object.entries(v).filter(([sk]) => SUBJECT_KEPT.includes(sk)),
                      ),
                    ]
                  : [k, v],
            ),
        )
      : item,
  );
});

for (const body of bodies) {
  walk(body, (key, text) => {
    if (key === "nameWithOwner" || key === "full_name") repo(text);
    if (key === "login") owner(text);
    return text;
  });
}

// Pass 2: placeholders.
const placeholders = new Map<string, string>();
const placeholder = (kind: string, text: string): string => {
  const known = placeholders.get(`${kind}\0${text}`) ?? `${kind}${placeholders.size + 1}`;
  placeholders.set(`${kind}\0${text}`, known);
  return known;
};

const rewriteUrl = (text: string): string => {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return text;
  }
  if (url.hostname !== "github.com" && url.hostname !== "api.github.com")
    return `https://ci.example/${placeholder("ci", text)}`;
  const segments = url.pathname.split("/");
  const out = segments.map((segment, i) => {
    const prev = segments[i - 1];
    const full = prev === undefined ? undefined : repos.get(`${prev}/${segment}`.toLowerCase());
    if (full !== undefined) return full.split("/")[1] ?? segment;
    return owners.get(segment.toLowerCase()) ?? segment;
  });
  return `${url.origin}${out.join("/")}`;
};

const scrub = (key: string, text: string): string => {
  switch (key) {
    case "nameWithOwner":
    case "full_name":
      return repo(text);
    case "login":
      return owner(text);
    case "title":
      return placeholder("Title ", text);
    case "headRefName":
      return placeholder("branch", text);
    case "url":
    case "html_url":
      return rewriteUrl(text);
    default:
      return text;
  }
};

const fixture = exchanges.map(({ request }, i) => ({
  request,
  response: { status: exchanges[i]?.response.status, body: walk(bodies[i], scrub) },
}));

const text = JSON.stringify(fixture, null, 2);
const left = [...repos.keys()].filter((name) => text.toLowerCase().includes(name));
if (left.length > 0) throw new Error(`not scrubbed, nothing written: ${left.join(", ")}`);
await Bun.write(OUT, `${text}\n`);
console.log(
  `${exchanges.length} exchanges, ${listing.value.prs.length} PRs, ${listing.value.inbox.length} inbox items → ${OUT.pathname}`,
);
