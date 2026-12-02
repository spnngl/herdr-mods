import type { Section } from "./config";
import type { ListQuery } from "./forges/adapter";
import { ROLES } from "./model";
import type {
  Account,
  AccountId,
  CiState,
  ForgeError,
  InboxItem,
  Listing,
  Mergeable,
  PrKey,
  PullRequest,
  Review,
  Role,
} from "./model";
import type { AccountState } from "./store";

export interface PrRow {
  readonly kind: "pr";
  /** Unique in the list: one PR can sit in several sections. */
  readonly id: string;
  readonly key: PrKey;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly author: string;
  readonly draft: boolean;
  readonly ci: CiState | null;
  readonly review: Review;
  readonly conflicts: boolean;
  readonly unread: number;
  readonly age: string;
  readonly url: string;
  readonly actionable: boolean;
}

export interface InboxRow {
  readonly kind: "inbox";
  readonly id: string;
  readonly repo: string;
  readonly title: string;
  readonly reason: string;
  readonly age: string;
  readonly url: string;
  /** The PR it is about, if any. */
  readonly key: PrKey | null;
}

export type Row = PrRow | InboxRow;

export interface SectionView {
  readonly id: Section;
  readonly title: string;
  readonly rows: readonly Row[];
}

export type AccountChip =
  | { readonly id: AccountId; readonly status: "loading" }
  | { readonly id: AccountId; readonly status: "ok"; readonly busy: boolean }
  | {
      readonly id: AccountId;
      readonly status: "error";
      readonly message: string;
      readonly retryInMin: number;
    };

export interface ListView {
  readonly accounts: readonly AccountChip[];
  readonly sections: readonly SectionView[];
  /** The rows of every section, in order: what up and down move through. */
  readonly rows: readonly Row[];
}

export interface ListInput {
  readonly accounts: readonly {
    readonly account: Account;
    readonly state: AccountState;
    readonly busy: boolean;
  }[];
  readonly sections: readonly Section[];
  readonly filter: string;
  readonly now: number;
}

const PR_SECTIONS: Readonly<
  Partial<Record<Section, { readonly title: string; readonly role: Role }>>
> = {
  review_requested: { title: "Review requested", role: "reviewer" },
  mine: { title: "Mine", role: "author" },
  assigned: { title: "Assigned", role: "assignee" },
  mentioned: { title: "Mentioned", role: "mentioned" },
};

/** What to fetch for `sections`: only the searches and inbox they show. */
export function listQuery(sections: readonly Section[]): ListQuery {
  const roles = new Set(sections.flatMap((id) => PR_SECTIONS[id]?.role ?? []));
  return { roles: ROLES.filter((role) => roles.has(role)), inbox: sections.includes("inbox") };
}

export function describeError(error: ForgeError): string {
  switch (error.kind) {
    case "auth":
      return "the forge rejected the token";
    case "auth_command": {
      const why = error.exit === null ? "did not run" : `exited with ${error.exit}`;
      return error.stderr === "" ? `token_command ${why}` : `token_command ${why}: ${error.stderr}`;
    }
    case "rate_limited":
      return "rate limited";
    case "network":
      return error.message;
    case "http":
      return `HTTP ${error.status}: ${error.message}`;
    case "schema":
      return `unexpected answer: ${error.message}`;
    default:
      error satisfies never;
      throw new Error("unknown forge error");
  }
}

const UNITS = [
  ["w", 7 * 24 * 3_600_000],
  ["d", 24 * 3_600_000],
  ["h", 3_600_000],
  ["m", 60_000],
] as const;

/** `3d`, `5h`, `12m`, or `now`. */
export function age(iso: string, now: number): string {
  const elapsed = now - Date.parse(iso);
  for (const [unit, ms] of UNITS) if (elapsed >= ms) return `${Math.floor(elapsed / ms)}${unit}`;
  return "now";
}

/** Waits on you: a review request, your PR with failed CI or changes requested, or unread news. */
export const actionable = (pr: PullRequest): boolean =>
  pr.roles.includes("reviewer") ||
  (pr.roles.includes("author") &&
    ((pr.ci.kind === "known" && pr.ci.state === "failure") || pr.review === "changes_requested")) ||
  pr.unread > 0;

const matches = (filter: string, ...fields: readonly string[]): boolean =>
  filter === "" || fields.some((field) => field.toLowerCase().includes(filter));

/**
 * Sorts an array the caller just made. `toSorted` is ES2023: the `es2022` lib
 * does not declare it, and Herdr's runtime is not known to have it.
 */
function sorted<T>(fresh: T[], compare: (a: T, b: T) => number): T[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- `fresh` is ours to mutate.
  return fresh.sort(compare);
}

/** Actionable first, then the most recently updated. Stable. */
const byPriority = (a: PullRequest, b: PullRequest): number =>
  Number(actionable(b)) - Number(actionable(a)) || b.updatedAt.localeCompare(a.updatedAt);

function prRows(
  section: Section,
  prs: readonly PullRequest[],
  role: Role,
  filter: string,
  now: number,
): PrRow[] {
  const shown = prs.filter(
    (pr) =>
      pr.roles.includes(role) &&
      matches(filter, pr.repo.path, pr.title, pr.author, `#${pr.number}`),
  );
  return sorted(shown, byPriority).map((pr) => ({
    kind: "pr",
    id: `${section}:${pr.key}`,
    key: pr.key,
    repo: pr.repo.path,
    number: pr.number,
    title: pr.title,
    author: pr.author,
    draft: pr.draft,
    ci: pr.ci.kind === "known" ? pr.ci.state : null,
    review: pr.review,
    conflicts: pr.mergeable === "conflicts",
    unread: pr.unread,
    age: age(pr.updatedAt, now),
    url: pr.url,
    actionable: actionable(pr),
  }));
}

function inboxRows(items: readonly InboxItem[], filter: string, now: number): InboxRow[] {
  const shown = items.filter((item) => matches(filter, item.repo.path, item.title));
  return sorted(shown, (a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((item) => ({
    kind: "inbox",
    id: `inbox:${item.account}:${item.id}`,
    repo: item.repo.path,
    title: item.title,
    reason: item.reason,
    age: age(item.updatedAt, now),
    url: item.subject.url,
    key: item.subject.kind === "pr" ? item.subject.key : null,
  }));
}

function chip({ account, state, busy }: ListInput["accounts"][number], now: number): AccountChip {
  switch (state.status) {
    case "loading":
      return { id: account.id, status: "loading" };
    case "ok":
      return { id: account.id, status: "ok", busy };
    case "error":
      return {
        id: account.id,
        status: "error",
        message: describeError(state.error),
        retryInMin: Math.max(Math.ceil((state.retryAt - now) / 60_000), 0),
      };
    default:
      state satisfies never;
      throw new Error("unknown account state");
  }
}

/** The listings on screen. A failed account keeps its last one. */
const listings = (accounts: ListInput["accounts"]): Listing[] =>
  accounts.flatMap(({ state }) => {
    if (state.status === "ok") return [state.listing];
    if (state.status === "error" && state.last !== null) return [state.last];
    return [];
  });

/** What the list screen shows. */
export function listView({ accounts, sections, filter, now }: ListInput): ListView {
  const needle = filter.trim().toLowerCase();
  const shown = listings(accounts);
  const prs = shown.flatMap((listing) => listing.prs);
  const inbox = shown.flatMap((listing) => listing.inbox);

  const views = sections.flatMap((id): SectionView[] => {
    if (id === "inbox") return [{ id, title: "Inbox", rows: inboxRows(inbox, needle, now) }];
    const pr = PR_SECTIONS[id];
    // This space and pipelines are not built yet.
    if (pr === undefined) return [];
    return [{ id, title: pr.title, rows: prRows(id, prs, pr.role, needle, now) }];
  });

  return {
    accounts: accounts.map((entry) => chip(entry, now)),
    sections: views,
    rows: views.flatMap((section) => section.rows),
  };
}

export interface Detail {
  readonly title: string;
  /** `owner/repo#N`, or the repo for an inbox item. */
  readonly ref: string;
  readonly url: string;
  readonly facts: readonly { readonly label: string; readonly value: string }[];
}

const REVIEW_TEXT: Readonly<Record<Review, string>> = {
  approved: "approved",
  changes_requested: "changes requested",
  required: "review required",
  none: "none",
};

const MERGEABLE_TEXT: Readonly<Record<Mergeable, string>> = {
  clean: "ready",
  conflicts: "conflicts",
  blocked: "blocked",
  behind: "behind its base",
  unknown: "unknown",
};

function prDetail(pr: PullRequest, now: number): Detail {
  const fork = pr.head.repo.path === pr.repo.path ? "" : `${pr.head.repo.path}:`;
  return {
    title: pr.draft ? `[draft] ${pr.title}` : pr.title,
    ref: `${pr.repo.path}#${pr.number}`,
    url: pr.url,
    facts: [
      { label: "Author", value: pr.author },
      { label: "Branch", value: `${fork}${pr.head.branch} → ${pr.base}` },
      { label: "Review", value: REVIEW_TEXT[pr.review] },
      { label: "Merge", value: MERGEABLE_TEXT[pr.mergeable] },
      { label: "CI", value: pr.ci.kind === "known" ? pr.ci.state : "none" },
      { label: "You are", value: pr.roles.join(", ") },
      { label: "Updated", value: age(pr.updatedAt, now) },
      { label: "Unread", value: String(pr.unread) },
    ],
  };
}

/** What the detail pane shows for `row`; `null` once its PR left the listings. */
export function detailView(accounts: ListInput["accounts"], row: Row, now: number): Detail | null {
  if (row.kind === "inbox") {
    return {
      title: row.title,
      ref: row.repo,
      url: row.url,
      facts: [
        { label: "Reason", value: row.reason.replaceAll("_", " ") },
        { label: "Updated", value: row.age },
      ],
    };
  }
  const pr = listings(accounts)
    .flatMap((listing) => listing.prs)
    .find((candidate) => candidate.key === row.key);
  return pr === undefined ? null : prDetail(pr, now);
}
