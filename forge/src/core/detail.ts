import { branchKey, byCiRank, ciState, rollupCi } from "./model";
import type {
  Account,
  BranchCi,
  BranchRef,
  CiState,
  Comment,
  Detail,
  Discussion,
  ForgeError,
  Job,
  PullRequest,
  Verdict,
} from "./model";
import { sorted } from "./sorted";
import type { EntryState } from "./store";
import type { Target } from "./target";
import { age, describeError } from "./view";

/** What to fetch for a row's detail, and from which account. */
export interface DetailSource {
  /** The row's key: a `PrKey`, or `host/path@branch`. */
  readonly key: string;
  /** Changes when the list sees the PR or branch change: the detail is fetched again. */
  readonly signature: string;
  readonly account: Account;
  readonly target:
    | { readonly kind: "pr"; readonly pr: PullRequest }
    | { readonly kind: "branch"; readonly ref: BranchRef };
}

/** Where a PR's detail comes from. */
export const prSource = (account: Account, pr: PullRequest): DetailSource => ({
  key: pr.key,
  signature: `${pr.updatedAt}\0${ciState(pr.ci) ?? "none"}`,
  account,
  target: { kind: "pr", pr },
});

/** Where a pipeline or space branch's detail comes from. */
export const branchSource = (account: Account, branch: BranchCi): DetailSource => ({
  key: branchKey(branch.ref),
  signature: `${branch.url}\0${ciState(branch.ci) ?? "none"}`,
  account,
  target: { kind: "branch", ref: branch.ref },
});

/** Where `target`'s detail comes from; `null` for an inbox item, which has none. */
export function detailSource({ account, subject }: Target): DetailSource | null {
  switch (subject.kind) {
    case "pr":
      return prSource(account, subject.pr);
    case "branch":
      return branchSource(account, subject.branch);
    case "inbox":
      return null;
    default:
      subject satisfies never;
      throw new Error("unknown subject");
  }
}

export interface JobView {
  readonly id: string;
  readonly name: string;
  readonly state: CiState;
  readonly url: string;
  /** The forge serves its log; else it opens in the browser. */
  readonly log: boolean;
}

export interface JobGroup {
  /** The workflow or app; "Other" for commit statuses. */
  readonly name: string;
  readonly state: CiState;
  readonly jobs: readonly JobView[];
}

const OTHER = "Other";

const jobView = (job: Job): JobView => ({
  id: job.id,
  name: job.name,
  state: job.state,
  url: job.url,
  log: job.control.kind !== "external",
});

/** `members` is never empty: a group exists for its jobs. */
function jobGroup(name: string, members: readonly Job[]): JobGroup {
  return {
    name,
    state: rollupCi(members.map((job) => job.state)) ?? "neutral",
    jobs: sorted(
      members.map(jobView),
      (a, b) => byCiRank(a.state, b.state) || a.name.localeCompare(b.name),
    ),
  };
}

/** The jobs of `run` alone, or all of them without one. */
export const runJobs = (jobs: readonly Job[], run: number | null): readonly Job[] =>
  run === null
    ? jobs
    : jobs.filter((job) => job.control.kind === "run" && job.control.runId === run);

/** Groups already made, by the jobs they show: a render must not sort them again. */
const grouped = new WeakMap<readonly Job[], JobGroup[]>();

/** Jobs by group, worst first in each; groups worst first, commit statuses last. */
export function jobGroups(jobs: readonly Job[]): JobGroup[] {
  const known = grouped.get(jobs);
  if (known !== undefined) return known;
  const byGroup = new Map<string, Job[]>();
  const statuses: Job[] = [];
  for (const job of jobs) {
    const group = job.group === null ? statuses : byGroup.get(job.group);
    if (group !== undefined) group.push(job);
    else if (job.group !== null) byGroup.set(job.group, [job]);
  }
  const groups = sorted(
    [...byGroup].map(([name, members]) => jobGroup(name, members)),
    (a, b) => byCiRank(a.state, b.state) || a.name.localeCompare(b.name),
  );
  const made = statuses.length === 0 ? groups : [...groups, jobGroup(OTHER, statuses)];
  grouped.set(jobs, made);
  return made;
}

export interface CommentView {
  readonly author: string;
  /** Markdown. */
  readonly body: string;
  readonly age: string;
  readonly url: string;
}

export type DiscussionView =
  | {
      readonly kind: "comment";
      readonly id: string;
      /** What the author did: "commented", "approved", ... */
      readonly action: string;
      readonly comment: CommentView;
    }
  | {
      readonly kind: "thread";
      readonly id: string;
      /** `path:line`, or the path of an outdated thread. */
      readonly where: string;
      readonly resolved: boolean;
      /** A resolved thread shows one line until expanded. */
      readonly folded: boolean;
      readonly comments: readonly CommentView[];
    };

const ACTION: Readonly<Record<Verdict, string>> = {
  approved: "approved",
  changes_requested: "requested changes",
  commented: "reviewed",
  dismissed: "review dismissed",
};

const commentView = (comment: Comment, now: number): CommentView => ({
  author: comment.author,
  body: comment.body,
  age: age(comment.createdAt, now),
  url: comment.url,
});

/** The conversation; `expanded` holds the resolved threads opened. */
export function discussionViews(
  discussions: readonly Discussion[],
  expanded: ReadonlySet<string>,
  now: number,
): DiscussionView[] {
  return discussions.map((item): DiscussionView => {
    switch (item.kind) {
      case "comment":
        return {
          kind: "comment",
          id: item.id,
          action: "commented",
          comment: commentView(item.comment, now),
        };
      case "review":
        return {
          kind: "comment",
          id: item.id,
          action: ACTION[item.verdict],
          comment: commentView(item.comment, now),
        };
      case "thread":
        return {
          kind: "thread",
          id: item.id,
          where: item.line === null ? item.path : `${item.path}:${item.line}`,
          resolved: item.resolved,
          folded: item.resolved && !expanded.has(item.id),
          comments: item.comments.map((comment) => commentView(comment, now)),
        };
      default:
        item satisfies never;
        throw new Error("unknown discussion");
    }
  });
}

/** The fetched part of the detail pane. */
export type ExtraView =
  /** An inbox item: nothing to fetch. */
  | { readonly kind: "none" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ok";
      readonly body: string | null;
      readonly discussions: readonly DiscussionView[];
      readonly groups: readonly JobGroup[];
      /** The one line that stands for the checks while nothing needs a look; `null` lists them. */
      readonly checks: string | null;
      /** Why this is an older answer: the last fetch failed. */
      readonly stale: string | null;
    };

/** The `expanded` id that lists checks that all passed. */
export const CHECKS_ID = "checks";

const PASSED: ReadonlySet<CiState> = new Set(["success", "skipped", "neutral"]);

const checks = (count: number): string => (count === 1 ? "1 check" : `${count} checks`);

/** "All 14 checks passed", or `null` while a check failed, runs, or waits. */
export function passedChecks(jobs: readonly Job[]): string | null {
  if (jobs.length === 0 || !jobs.every((job) => PASSED.has(job.state))) return null;
  const passed = jobs.filter((job) => job.state === "success").length;
  if (passed === jobs.length)
    return passed === 1 ? "1 check passed" : `All ${passed} checks passed`;
  return `${checks(passed)} passed, ${jobs.length - passed} skipped`;
}

const shown = (
  detail: Detail,
  jobs: readonly Job[],
  expanded: ReadonlySet<string>,
  now: number,
  stale: ForgeError | null,
): ExtraView => ({
  kind: "ok",
  body: detail.body,
  discussions: discussionViews(detail.discussions, expanded, now),
  groups: jobGroups(jobs),
  checks: expanded.has(CHECKS_ID) ? null : passedChecks(jobs),
  stale: stale === null ? null : describeError(stale),
});

/** `state` is `null` for a row with no detail to fetch; `run` lists only that run's jobs. */
export function extraView(
  state: EntryState<Detail, ForgeError> | null,
  expanded: ReadonlySet<string>,
  now: number,
  run: number | null = null,
): ExtraView {
  if (state === null) return { kind: "none" };
  switch (state.status) {
    case "loading":
      return { kind: "loading" };
    case "ok":
      return shown(state.value, runJobs(state.value.jobs, run), expanded, now, null);
    case "error":
      return state.last === null
        ? { kind: "error", message: describeError(state.error) }
        : shown(state.last, runJobs(state.last.jobs, run), expanded, now, state.error);
    default:
      state satisfies never;
      throw new Error("unknown detail state");
  }
}

/** The jobs in the order the pane lists them: what up and down move through. */
export const jobOrder = (view: ExtraView): JobView[] =>
  view.kind === "ok" && view.checks === null ? view.groups.flatMap((group) => group.jobs) : [];
