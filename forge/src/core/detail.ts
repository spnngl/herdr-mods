import { countsText } from "./grown";
import {
  branchKey,
  byCiRank,
  byJobRank,
  ciState,
  controlled,
  rollupCi,
  runIdOf,
  workflowLabel,
} from "./model";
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
  JobTime,
  PullRequest,
  RunOrigin,
  Verdict,
} from "./model";
import { sorted } from "./sorted";
import { ciText } from "./stats";
import type { HistoryOf } from "./stats";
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
  readonly stage: string | null;
  readonly state: CiState;
  readonly url: string;
  /** The forge serves its log; else it opens in the browser, as one nobody started does. */
  readonly log: boolean;
  readonly time: JobTime | null;
}

export interface JobGroup {
  /** The same after a refresh, and never a job's. */
  readonly id: string;
  /** The workflow or app; "Other" for commit statuses. */
  readonly name: string;
  readonly state: CiState;
  readonly jobs: readonly JobView[];
  /** The jobs behind `jobs`: what its writes act on. */
  readonly members: readonly Job[];
  /** Its workflow run; `null` for other checks, or where forge does not read runs. */
  readonly run: RunOrigin | null;
}

/** The `JobGroup.id` of a workflow run. */
export const runGroupId = (run: number): string => `run:${run}`;

const OTHER = "Other";

const jobView = (job: Job): JobView => ({
  id: job.id,
  name: job.name,
  stage: job.stage,
  state: job.state,
  url: job.url,
  log: controlled(job) && job.state !== "manual",
  time: job.time,
});

/** `members` is never empty: a group exists for its jobs. */
function jobGroup(name: string, members: readonly Job[], run: RunOrigin | null): JobGroup {
  const state = run?.state ?? rollupCi(members.map((job) => job.state)) ?? "neutral";
  // What a run that waits for someone waits for comes first.
  const first = state === "manual" ? "manual" : null;
  const last = (job: JobView): number => (job.state === first ? 0 : 1);
  return {
    id: run === null ? `group:${name}` : runGroupId(run.id),
    name,
    run,
    members,
    state,
    jobs: sorted(
      members.map(jobView),
      (a, b) => last(a) - last(b) || byJobRank(a.state, b.state) || a.name.localeCompare(b.name),
    ),
  };
}

/** Groups already made, by the jobs they show: a render must not sort them again. */
const grouped = new WeakMap<readonly Job[], JobGroup[]>();

/**
 * Jobs by group, a workflow's runs apart, worst first in each; groups worst
 * first, commit statuses last. `runs` are those of the same detail.
 */
export function jobGroups({ jobs, runs }: Pick<Detail, "jobs" | "runs">): JobGroup[] {
  const known = grouped.get(jobs);
  if (known !== undefined) return known;
  const origins = new Map(runs.map((run) => [run.id, run]));
  const byGroup = new Map<
    string,
    { readonly name: string; readonly run: RunOrigin | null; readonly members: Job[] }
  >();
  const statuses: Job[] = [];
  for (const job of jobs) {
    if (job.group === null) {
      statuses.push(job);
      continue;
    }
    const runId = runIdOf(job);
    const run = runId === null ? null : (origins.get(runId) ?? null);
    const key = `${job.group}\0${run?.id ?? ""}`;
    const group = byGroup.get(key);
    if (group === undefined) byGroup.set(key, { name: job.group, run, members: [job] });
    else group.members.push(job);
  }
  const names = [...byGroup.values()].map((group) => group.name);
  const groups = sorted(
    [...byGroup.values()].map(({ name, run, members }) =>
      jobGroup(run === null ? name : workflowLabel(name, run.event, names), members, run),
    ),
    (a, b) => byCiRank(a.state, b.state) || a.name.localeCompare(b.name),
  );
  const made = statuses.length === 0 ? groups : [...groups, jobGroup(OTHER, statuses, null)];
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

const PASSED: ReadonlySet<CiState> = new Set(["success", "skipped", "neutral"]);

/** A block of checks: one that passed is folded until opened, another open until folded. */
export interface GroupView extends JobGroup {
  readonly folded: boolean;
  /** What `expanded` holds once it was folded or opened by hand. */
  readonly toggle: string;
  /** `1 failed, 6 passed`. */
  readonly counts: string;
  /** `pull request · took 12m · waited 11m`; `null` without a run. */
  readonly facts: string | null;
}

/** The `expanded` id that opens a group that passed. */
export const openId = (group: string): string => `open:${group}`;
/** The `expanded` id that folds a group that did not. */
export const shutId = (group: string): string => `shut:${group}`;

function groupView(
  group: JobGroup,
  detail: Detail,
  expanded: ReadonlySet<string>,
  past: HistoryOf,
  now: number,
): GroupView {
  const { id, run, state, members } = group;
  const passed = PASSED.has(state);
  const toggle = passed ? openId(id) : shutId(id);
  const times = run === null ? null : ciText(detail, run.id, past, now);
  return {
    ...group,
    folded: passed !== expanded.has(toggle),
    toggle,
    counts: countsText(members),
    facts:
      run === null
        ? null
        : [run.event.replaceAll("_", " "), ...(times === null ? [] : [times])].join(" · "),
  };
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
      readonly groups: readonly GroupView[];
      /** Why this is an older answer: the last fetch failed. */
      readonly stale: string | null;
    };

const shown = (
  detail: Detail,
  expanded: ReadonlySet<string>,
  past: HistoryOf,
  now: number,
  stale: ForgeError | null,
): ExtraView => ({
  kind: "ok",
  body: detail.body,
  discussions: discussionViews(detail.discussions, expanded, now),
  groups: jobGroups(detail).map((group) => groupView(group, detail, expanded, past, now)),
  stale: stale === null ? null : describeError(stale),
});

/** `state` is `null` for a row with no detail to fetch. */
export function extraView(
  state: EntryState<Detail, ForgeError> | null,
  expanded: ReadonlySet<string>,
  past: HistoryOf,
  now: number,
): ExtraView {
  if (state === null) return { kind: "none" };
  switch (state.status) {
    case "loading":
      return { kind: "loading" };
    case "ok":
      return shown(state.value, expanded, past, now, null);
    case "error":
      return state.last === null
        ? { kind: "error", message: describeError(state.error) }
        : shown(state.last, expanded, past, now, state.error);
    default:
      state satisfies never;
      throw new Error("unknown detail state");
  }
}

/** A line of the pane the keyboard stops on. */
export type Stop =
  | { readonly kind: "group"; readonly id: string; readonly group: GroupView }
  | { readonly kind: "job"; readonly id: string; readonly job: JobView };

/** The groups and their jobs, but the folded ones, as the pane lists them: what up and down move through. */
export const stopsOf = (view: ExtraView): Stop[] =>
  view.kind === "ok"
    ? view.groups.flatMap((group): Stop[] => [
        { kind: "group", id: group.id, group },
        ...(group.folded ? [] : group.jobs).map((job): Stop => ({ kind: "job", id: job.id, job })),
      ])
    : [];
