import { prKey } from "../src/core/model";
import type { BranchCi, ForgeError, Listing, PullRequest } from "../src/core/model";
import type { EntryState } from "../src/core/store";
import { prOf, targetOf } from "../src/core/target";
import { NO_HISTORY } from "../src/core/stats";
import { parseFilter } from "../src/core/filter";
import type { Filter } from "../src/core/filter";
import { detailView } from "../src/core/view";
import type { AccountInput, BranchRow, DetailView, InboxRow, PrRow, Row } from "../src/core/view";
import { account } from "./accounts";

/** The account the builders below put everything in. */
export const gh = account("gh");
export const REPO = { host: "github.com", path: "org/repo" };
export const NOW = Date.parse("2026-12-02T12:00:00Z");

/** Your PR `number` in `REPO`, green and mergeable; `fields` override. */
export function pr(number: number, fields: Partial<PullRequest> = {}): PullRequest {
  return {
    key: prKey(gh.id, REPO, number),
    account: gh.id,
    id: `id${number}`,
    number,
    forge: "github",
    title: `Title ${number}`,
    url: `https://github.com/org/repo/pull/${number}`,
    author: "me",
    draft: false,
    repo: REPO,
    head: { repo: REPO, branch: "feature", sha: "abc" },
    base: "main",
    review: "none",
    mergeable: "clean",
    ci: { kind: "known", state: "success", url: "https://ci" },
    roles: ["author"],
    mergeMethods: ["merge"],
    autoMerge: false,
    size: null,
    updatedAt: "2026-12-01T12:00:00Z",
    unread: 0,
    ...fields,
  };
}

/** `main` of `REPO`, red. */
export const MAIN: BranchCi = {
  ref: { repo: REPO, branch: "main" },
  url: "https://github.com/org/repo/commit/abc",
  ci: { kind: "known", state: "failure", url: "https://github.com/org/repo/commit/abc" },
};

export const listing = (
  prs: readonly PullRequest[],
  branches: readonly BranchCi[] = [],
  inbox: Listing["inbox"] = [],
): Listing => ({ prs, inbox, branches, restacks: [], merged: [] });

export const fetched = (value: Listing): EntryState<Listing, ForgeError> => ({
  status: "ok",
  value,
  at: NOW,
  signature: "",
});

export const prRow = (number: number): PrRow => ({
  kind: "pr",
  id: `mine:${number}`,
  key: prKey(gh.id, REPO, number),
  repo: REPO.path,
  numberLabel: `#${number}`,
  title: "",
  author: "me",
  draft: false,
  ci: null,
  review: "none",
  conflicts: false,
  autoMerge: false,
  lines: null,
  unread: 0,
  age: "1d",
  url: "",
  actionable: false,
  spaces: [],
  stack: null,
  restack: null,
});

export const branchRow = (key: string): BranchRow => ({
  kind: "branch",
  id: `pipelines:${key}`,
  key,
  repo: REPO.path,
  branch: "main",
  ci: null,
  url: "",
  spaces: [],
});

/** Notification thread `thread` of `gh`, about nothing listed. */
export const inboxRow = (thread: string): InboxRow => ({
  kind: "inbox",
  id: `inbox:gh:${thread}`,
  repo: REPO.path,
  title: "",
  reason: "mention",
  age: "1d",
  url: "",
  key: null,
  account: gh.id,
  thread,
});

/** PR `number` on branch `b<number>` at `s<number>`, into `base`: `stackPr(2, "b1")` sits on `stackPr(1)`. */
export const stackPr = (
  number: number,
  base = "main",
  fields: Partial<PullRequest> = {},
): PullRequest =>
  pr(number, { head: { repo: REPO, branch: `b${number}`, sha: `s${number}` }, base, ...fields });

/** The detail pane for `row`, with the PR its target finds. */
export const detailIn = (
  accounts: readonly AccountInput[],
  row: Row,
  now: number,
): DetailView | null => detailView(row, prOf(targetOf(accounts, row)), null, NO_HISTORY, now);

/** The filter `text` reads as; it must be a whole one. */
export function filterOf(text: string): Filter {
  const filter = parseFilter(text);
  if (!filter.ok) throw new Error(filter.error);
  return filter.value;
}
