import type { Section } from "./config";
import { matches } from "./filter";
import type { Filter, Searched } from "./filter";
import type { SpaceRepos } from "./git";
import type { BarPart } from "./grown";
import { onSpaceBranch, spaceTracks } from "./links";
import { SECTION_ROLES } from "./listing";
import { branchKey, ciState, numberLabel, sameRepoHead } from "./model";
import type {
  Account,
  AccountId,
  BranchCi,
  BranchRef,
  CiState,
  Detail,
  ForgeError,
  InboxItem,
  Listing,
  PrKey,
  PullRequest,
  Restack,
  Review,
  Role,
} from "./model";
import type { Result } from "./result";
import { byTime, sorted } from "./sorted";
import { stackPlaces } from "./stacks";
import type { Place } from "./stacks";
import { ciText, mergeStatus } from "./stats";
import type { HistoryOf } from "./stats";
import { shownValue } from "./store";
import type { EntryState } from "./store";

/** A space a row is checked out in: a click selects it. */
export interface SpaceChip {
  readonly id: string;
  readonly name: string;
}

/** A PR's place in a stack of 2 or more. */
export interface StackCell {
  /** Indent: 0 for the stack's bottom PR. */
  readonly depth: number;
  /** `2/4`. */
  readonly position: string;
  /** The bottom PR, which a fold is kept by. */
  readonly root: PrKey;
  /** The bottom PR's row in this section: where a fold leaves the selection. */
  readonly rootRow: string | null;
  /** On the bottom PR's row: whether the stack is folded, and how many rows that hides. */
  readonly fold: { readonly folded: boolean; readonly hidden: number } | null;
}

export interface PrRow {
  readonly kind: "pr";
  /** Unique in the list: one PR can sit in several sections. */
  readonly id: string;
  readonly key: PrKey;
  readonly repo: string;
  /** `#12`, or `!12` on GitLab. */
  readonly numberLabel: string;
  readonly title: string;
  readonly author: string;
  readonly draft: boolean;
  readonly ci: CiState | null;
  readonly review: Review;
  readonly conflicts: boolean;
  readonly autoMerge: boolean;
  /** Lines added and removed, `+51 −11`; `null` where the forge does not say. */
  readonly lines: string | null;
  readonly unread: number;
  readonly age: string;
  readonly url: string;
  readonly actionable: boolean;
  /** The spaces that have its head branch checked out. */
  readonly spaces: readonly SpaceChip[];
  readonly stack: StackCell | null;
  /** Why it needs a restack: `#11 was merged`. */
  readonly restack: string | null;
}

/** A branch's head commit CI. */
export interface BranchRow {
  readonly kind: "branch";
  readonly id: string;
  /** `host/path@branch`. */
  readonly key: string;
  readonly repo: string;
  readonly branch: string;
  readonly ci: CiState | null;
  readonly url: string;
  /** The spaces that track it. */
  readonly spaces: readonly SpaceChip[];
}

export interface InboxRow {
  readonly kind: "inbox";
  readonly id: string;
  readonly account: AccountId;
  /** The forge's id of the notification thread. */
  readonly thread: string;
  readonly repo: string;
  readonly title: string;
  readonly reason: string;
  readonly age: string;
  readonly url: string;
  /** The PR it is about, if any. */
  readonly key: PrKey | null;
}

/** The latest run of a workflow on a `CiRow`'s head. */
export interface WorkflowView {
  /** The forge's id of the run, which picks its jobs out of the head's. */
  readonly run: number;
  /** The workflow, with its event when two events ran it: `ci (push)`. */
  readonly name: string;
  readonly state: CiState;
  /** How long it took, or when it should be done; `null` when that cannot be told. */
  readonly time: string | null;
  /** How far a pending run is, 0 to 1; `null` when that cannot be told. */
  readonly progress: number | null;
}

/** A PR or a branch and its workflows, in the Actions tab. */
export interface CiRow {
  readonly kind: "ci";
  readonly id: string;
  /** The key of its `PrRow` or `BranchRow`. */
  readonly key: string;
  readonly repo: string;
  /** `#12 Its title`, or the branch. */
  readonly subject: string;
  /** The state of its worst workflow. */
  readonly ci: CiState;
  /** The PR, or the branch's head commit. */
  readonly url: string;
  /** Since the last of its worst workflows ended, or was created while it has not. */
  readonly age: string;
  /** Its jobs by state, or its workflows until its jobs are read. */
  readonly bar: readonly BarPart[];
  /** The counts of `bar`, and the time: `1 failed, 3 running · done in 12m–29m`. */
  readonly summary: string;
  /** Worst first, never empty. */
  readonly workflows: readonly WorkflowView[];
  /** The spaces on the PR's branch, or that track the branch. */
  readonly spaces: readonly SpaceChip[];
}

export type Row = PrRow | BranchRow | InboxRow | CiRow;

/** The Actions tab's sections: a head is in the one of its worst workflow. */
export type CiSection = "failed" | "running" | "waiting" | "canceled" | "passed";

export interface SectionView {
  readonly id: Section | CiSection;
  readonly title: string;
  /** None while folded. */
  readonly rows: readonly Row[];
  /** Why it has no rows, when that needs saying. */
  readonly note: string | null;
  /** Whether it is folded, and how many rows it has; `null` when it does not fold. */
  readonly fold: { readonly folded: boolean; readonly count: number } | null;
}

/** An account in the header; a hidden one shows none of its rows. */
export type AccountChip = { readonly id: AccountId; readonly hidden: boolean } & (
  | { readonly status: "loading" }
  | { readonly status: "ok"; readonly busy: boolean }
  | { readonly status: "error"; readonly message: string; readonly retryInMin: number }
);

export interface ListView {
  readonly accounts: readonly AccountChip[];
  /** Lines over the sections: what is missing from them, and why. */
  readonly notes: readonly string[];
  readonly sections: readonly SectionView[];
  /** The rows of every section, in order: what up and down move through. */
  readonly rows: readonly Row[];
  /** What a row calls its repo, by path. */
  readonly repoNames: ReadonlyMap<string, string>;
}

const tail = (path: readonly string[], parts: number): string => path.slice(-parts).join("/");

/** Each path's last part, with as many of its groups as tell it from the others. */
export function repoNames(rows: readonly Pick<Row, "repo">[]): ReadonlyMap<string, string> {
  const paths = [...new Set(rows.map((row) => row.repo))].map((path) => path.split("/"));
  return new Map(
    paths.map((path) => {
      let parts = 1;
      const shared = (): boolean =>
        paths.some((other) => other !== path && tail(other, parts) === tail(path, parts));
      while (parts < path.length && shared()) parts += 1;
      return [path.join("/"), tail(path, parts)];
    }),
  );
}

/** A Herdr space and what its git says, or why git did not run; `null` until it is read. */
export interface SpaceInput {
  readonly id: string;
  readonly name: string;
  readonly repos: Result<SpaceRepos, string> | null;
}

/** The repos of the spaces whose git is read. */
export const readRepos = (spaces: readonly SpaceInput[]): SpaceRepos[] =>
  spaces.flatMap(({ repos }) => (repos?.ok === true ? [repos.value] : []));

export interface AccountInput {
  readonly account: Account;
  readonly state: EntryState<Listing, ForgeError>;
  readonly busy: boolean;
}

export interface ListInput {
  readonly accounts: readonly AccountInput[];
  /** Accounts whose rows this copy leaves out; their chips stay. */
  readonly hidden: ReadonlySet<AccountId>;
  readonly sections: readonly Section[];
  readonly spaces: readonly SpaceInput[];
  /** The focused space's id, for This space. */
  readonly focusedSpace: string | null;
  /** What Pipelines shows, from `pipelineRefs`. */
  readonly pipelines: readonly BranchRef[];
  readonly filter: Filter;
  /** The bottom PRs of folded stacks. */
  readonly folds: readonly PrKey[];
  readonly now: number;
}

const TITLES: Readonly<Record<Section, string>> = {
  this_space: "This space",
  review_requested: "Review requested",
  mine: "Mine",
  assigned: "Assigned",
  mentioned: "Mentioned",
  pipelines: "Pipelines",
  inbox: "Inbox",
};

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

/** What a filter reads of a PR: `#7` finds a GitLab MR too. */
export const searchedPr = (pr: PullRequest): Searched => ({
  repo: [pr.repo.path],
  title: [pr.title],
  author: [pr.author],
  branch: [pr.head.branch],
  number: [numberLabel(pr), `#${pr.number}`],
});

/** Actionable first, then the most recently updated. Stable. */
const byPriority = (a: PullRequest, b: PullRequest): number =>
  Number(actionable(b)) - Number(actionable(a)) || byTime(b.updatedAt, a.updatedAt);

/** A space whose git is read. */
type KnownSpace = SpaceChip & { readonly repos: SpaceRepos };

export const knownSpaces = (spaces: readonly SpaceInput[]): KnownSpace[] =>
  spaces.flatMap((space) =>
    space.repos?.ok === true ? [{ ...space, repos: space.repos.value }] : [],
  );

/** What lists rows: the input's spaces with known repos, stacks, folds, and the time. */
interface Context {
  readonly spaces: readonly KnownSpace[];
  readonly filter: Filter;
  readonly places: ReadonlyMap<PrKey, Place>;
  readonly restacks: ReadonlyMap<PrKey, Restack>;
  readonly folds: ReadonlySet<PrKey>;
  readonly now: number;
}

export const chipsOf = (
  spaces: readonly KnownSpace[],
  has: (repos: SpaceRepos) => boolean,
): SpaceChip[] => spaces.filter((space) => has(space.repos)).map(({ id, name }) => ({ id, name }));

const restackText = (restack: Restack | undefined): string | null =>
  restack === undefined ? null : `${numberLabel(restack.parent)} was ${restack.parent.state}`;

/**
 * Whole stacks together, ranked by their most pressing PR; in a stack,
 * parents first. A folded stack shows only its bottom PR.
 */
function stacked(
  section: Section,
  prs: readonly PullRequest[],
  cx: Context,
): { pr: PullRequest; stack: StackCell | null }[] {
  const rootOf = (pr: PullRequest): PrKey => cx.places.get(pr.key)?.root ?? pr.key;
  const indexOf = (pr: PullRequest): number => cx.places.get(pr.key)?.index ?? 0;
  const ranked = sorted([...prs], byPriority);
  const rank = new Map<PrKey, number>();
  for (const [i, pr] of ranked.entries()) if (!rank.has(rootOf(pr))) rank.set(rootOf(pr), i);
  const ordered = sorted(
    ranked,
    (a, b) => (rank.get(rootOf(a)) ?? 0) - (rank.get(rootOf(b)) ?? 0) || indexOf(a) - indexOf(b),
  );
  const present = new Set(ordered.map((pr) => pr.key));
  const hides = (pr: PullRequest): boolean =>
    rootOf(pr) !== pr.key && cx.folds.has(rootOf(pr)) && present.has(rootOf(pr));
  const hidden = new Map<PrKey, number>();
  for (const pr of ordered.filter(hides)) hidden.set(rootOf(pr), (hidden.get(rootOf(pr)) ?? 0) + 1);
  const members = new Map<PrKey, number>();
  for (const pr of ordered) members.set(rootOf(pr), (members.get(rootOf(pr)) ?? 0) + 1);
  return ordered
    .filter((pr) => !hides(pr))
    .map((pr) => {
      const place = cx.places.get(pr.key);
      if (place === undefined || place.size < 2) return { pr, stack: null };
      // Only a bottom PR shown here, with more of its stack beside it, folds.
      const folds = present.has(place.root) && (members.get(place.root) ?? 0) > 1;
      return {
        pr,
        stack: {
          depth: place.depth,
          position: `${place.index + 1}/${place.size}`,
          root: place.root,
          rootRow: folds ? `${section}:${place.root}` : null,
          fold:
            folds && place.root === pr.key
              ? { folded: cx.folds.has(pr.key), hidden: hidden.get(pr.key) ?? 0 }
              : null,
        },
      };
    });
}

function prRows(section: Section, prs: readonly PullRequest[], cx: Context): PrRow[] {
  const shown = prs.filter((pr) => matches(cx.filter, searchedPr(pr)));
  return stacked(section, shown, cx).map(({ pr, stack }) => ({
    kind: "pr",
    id: `${section}:${pr.key}`,
    key: pr.key,
    repo: pr.repo.path,
    numberLabel: numberLabel(pr),
    title: pr.title,
    author: pr.author,
    draft: pr.draft,
    ci: ciState(pr.ci),
    review: pr.review,
    conflicts: pr.mergeable === "conflicts",
    autoMerge: pr.autoMerge,
    lines: pr.size === null ? null : `+${pr.size.additions} −${pr.size.deletions}`,
    unread: pr.unread,
    age: age(pr.updatedAt, cx.now),
    url: pr.url,
    actionable: actionable(pr),
    spaces: chipsOf(cx.spaces, (repos) => onSpaceBranch(pr, repos)),
    stack,
    restack: restackText(cx.restacks.get(pr.key)),
  }));
}

function branchRows(section: Section, branches: readonly BranchCi[], cx: Context): BranchRow[] {
  return branches
    .filter(({ ref }) => matches(cx.filter, { repo: [ref.repo.path], branch: [ref.branch] }))
    .map(({ ref, url, ci }) => ({
      kind: "branch",
      id: `${section}:${branchKey(ref)}`,
      key: branchKey(ref),
      repo: ref.repo.path,
      branch: ref.branch,
      ci: ciState(ci),
      url,
      spaces: chipsOf(cx.spaces, (repos) => spaceTracks(repos, ref)),
    }));
}

function inboxRows(items: readonly InboxItem[], cx: Context): InboxRow[] {
  const shown = items.filter((item) =>
    matches(cx.filter, { repo: [item.repo.path], title: [item.title] }),
  );
  return sorted(shown, (a, b) => byTime(b.updatedAt, a.updatedAt)).map((item) => ({
    kind: "inbox",
    id: `inbox:${item.account}:${item.id}`,
    account: item.account,
    thread: item.id,
    repo: item.repo.path,
    title: item.title,
    reason: item.reason,
    age: age(item.updatedAt, cx.now),
    url: item.subject.url,
    key: item.subject.kind === "pr" ? item.subject.key : null,
  }));
}

function chip({ account, state, busy }: AccountInput, hidden: boolean, now: number): AccountChip {
  const { id } = account;
  switch (state.status) {
    case "loading":
      return { id, hidden, status: "loading" };
    case "ok":
      return { id, hidden, status: "ok", busy };
    case "error":
      return {
        id,
        hidden,
        status: "error",
        // A chip has one line; a token command's stderr may have many.
        message: describeError(state.error).replaceAll(/\s+/g, " ").trim(),
        retryInMin: Math.max(Math.ceil((state.retryAt - now) / 60_000), 0),
      };
    default:
      state satisfies never;
      throw new Error("unknown account state");
  }
}

/** The listings on screen. A failed account keeps its last one. */
const listings = (accounts: readonly AccountInput[]): Listing[] =>
  accounts.flatMap(({ state }) => shownValue(state) ?? []);

/**
 * The focused space's PRs: those on its branch. With none, its branch's CI
 * if it tracks one; else a note on why there is nothing.
 */
function thisSpace(
  focused: SpaceInput | undefined,
  listed: readonly Listing[],
  cx: Context,
): Pick<SectionView, "rows" | "note"> {
  if (focused === undefined) return { rows: [], note: "No space is focused." };
  if (focused.repos === null) return { rows: [], note: "Reading git…" };
  if (!focused.repos.ok) return { rows: [], note: `Cannot read git: ${focused.repos.error}` };
  const repos = focused.repos.value;
  if (repos.remotes.length === 0) return { rows: [], note: "No forge remote here." };
  const { branch } = repos;
  if (branch === null) return { rows: [], note: "No branch checked out." };
  const prs = listed.flatMap((l) => l.prs).filter((pr) => onSpaceBranch(pr, repos));
  if (prs.length > 0) return { rows: prRows("this_space", prs, cx), note: null };
  const ci = listed.flatMap((l) => l.branches).filter(({ ref }) => spaceTracks(repos, ref));
  return {
    rows: branchRows("this_space", ci, cx),
    note: `No open PR for ${branch.name}.`,
  };
}

/** A tab's sections, with what the list derives from them. */
export function viewOf(
  { accounts, hidden, now }: Pick<ListInput, "accounts" | "hidden" | "now">,
  notes: readonly string[],
  sections: readonly SectionView[],
): ListView {
  const rows = sections.flatMap((section) => section.rows);
  return {
    accounts: accounts.map((entry) => chip(entry, hidden.has(entry.account.id), now)),
    notes,
    sections,
    rows,
    repoNames: repoNames(rows),
  };
}

/** What the list screen shows. */
export function listView(input: ListInput): ListView {
  const { accounts, sections, hidden, now } = input;
  const listed = listings(accounts.filter(({ account }) => !hidden.has(account.id)));
  const prs = listed.flatMap((l) => l.prs);
  const cx: Context = {
    spaces: knownSpaces(input.spaces),
    filter: input.filter,
    places: stackPlaces(prs),
    restacks: new Map(listed.flatMap((l) => l.restacks).map((r) => [r.child, r])),
    folds: new Set(input.folds),
    now,
  };

  const views = sections.map((id): SectionView => {
    const title = TITLES[id];
    if (id === "this_space") {
      const focused = input.spaces.find((space) => space.id === input.focusedSpace);
      return { id, title, ...thisSpace(focused, listed, cx), fold: null };
    }
    if (id === "inbox") {
      const items = listed.flatMap((l) => l.inbox);
      return { id, title, rows: inboxRows(items, cx), note: null, fold: null };
    }
    if (id === "pipelines") {
      const byKey = new Map(listed.flatMap((l) => l.branches).map((b) => [branchKey(b.ref), b]));
      const shown = input.pipelines.flatMap((ref) => byKey.get(branchKey(ref)) ?? []);
      return { id, title, rows: branchRows(id, shown, cx), note: null, fold: null };
    }
    const role: Role | undefined = SECTION_ROLES[id];
    const mine = role === undefined ? [] : prs.filter((pr) => pr.roles.includes(role));
    return { id, title, rows: prRows(id, mine, cx), note: null, fold: null };
  });

  return viewOf(input, [], views);
}

/** The detail pane, from the listing alone. */
interface Fact {
  readonly label: string;
  readonly value: string;
}

export interface DetailView {
  readonly title: string;
  /** `owner/repo#N`, the repo of a branch, or the repo for an inbox item. */
  readonly ref: string;
  readonly url: string;
  readonly facts: readonly Fact[];
}

export const REVIEW_TEXT: Readonly<Record<Review, string>> = {
  approved: "approved",
  changes_requested: "changes requested",
  required: "review required",
  none: "none",
};

const spaceNames = (spaces: readonly SpaceChip[]): string =>
  spaces.length === 0 ? "none" : spaces.map((space) => space.name).join(", ");

/** A CI state, and what its runs took. */
const ciFact = (state: CiState | null, stats: string | null): Fact => ({
  label: "CI",
  value: [state ?? "none", ...(stats === null ? [] : [stats])].join(" · "),
});

function prDetail(
  pr: PullRequest,
  row: Pick<PrRow, "spaces" | "stack" | "restack">,
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): DetailView {
  const head = pr.head.repo;
  const fork = head === null ? "deleted fork:" : sameRepoHead(pr) ? "" : `${head.path}:`;
  return {
    title: pr.draft ? `[draft] ${pr.title}` : pr.title,
    ref: `${pr.repo.path}${numberLabel(pr)}`,
    url: pr.url,
    facts: [
      { label: "Author", value: pr.author },
      { label: "Branch", value: `${fork}${pr.head.branch} → ${pr.base}` },
      { label: "Review", value: REVIEW_TEXT[pr.review] },
      { label: "Merge", value: mergeStatus(pr, detail, past, now) },
      ciFact(ciState(pr.ci), ciText(detail, null, past, now)),
      {
        label: "You are",
        value: pr.roles.length === 0 ? "not involved; a space has its branch" : pr.roles.join(", "),
      },
      { label: "Spaces", value: spaceNames(row.spaces) },
      ...(row.stack === null ? [] : [{ label: "Stack", value: row.stack.position }]),
      ...(row.restack === null
        ? []
        : [{ label: "Restack", value: `${row.restack}: its commits are still here` }]),
      { label: "Updated", value: age(pr.updatedAt, now) },
      { label: "Unread", value: String(pr.unread) },
    ],
  };
}

/**
 * What the detail pane shows for `row`; `null` once its PR left the listings.
 * `detail` is `null` until fetched.
 */
export function detailView(
  row: Row,
  pr: PullRequest | null,
  detail: Detail | null,
  past: HistoryOf,
  now: number,
): DetailView | null {
  switch (row.kind) {
    case "inbox":
      return {
        title: row.title,
        ref: row.repo,
        url: row.url,
        facts: [
          { label: "Reason", value: row.reason.replaceAll("_", " ") },
          { label: "Updated", value: row.age },
        ],
      };
    case "branch":
      return {
        title: row.branch,
        ref: row.repo,
        url: row.url,
        facts: [
          ciFact(row.ci, ciText(detail, null, past, now)),
          { label: "Spaces", value: spaceNames(row.spaces) },
        ],
      };
    case "ci":
      if (pr !== null)
        return prDetail(pr, { spaces: row.spaces, stack: null, restack: null }, detail, past, now);
      return {
        title: row.subject,
        ref: row.repo,
        url: row.url,
        facts: [
          ciFact(row.ci, ciText(detail, null, past, now)),
          { label: "Spaces", value: spaceNames(row.spaces) },
        ],
      };
    case "pr":
      return pr === null ? null : prDetail(pr, row, detail, past, now);
    default:
      row satisfies never;
      throw new Error("unknown row");
  }
}
