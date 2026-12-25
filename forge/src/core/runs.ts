import { branchKey, byCiRank, numberLabel, workflowLabel } from "./model";
import type { Account, CiState, ForgeError, Listing, Run } from "./model";
import { matches } from "./filter";
import type { Searched } from "./filter";
import { countsText } from "./grown";
import { onSpaceBranch, spaceTracks } from "./links";
import type { SpaceRepos } from "./git";
import { byTime, sorted } from "./sorted";
import { runProgress, runsTime } from "./stats";
import type { HistoryOf } from "./stats";
import { shownValue } from "./store";
import type { EntryState } from "./store";
import { age, chip, chipsOf, describeError, knownSpaces, searchedPr } from "./view";
import type { CiRow, CiSection, ListInput, ListView, SectionView } from "./view";

/** An account's runs, as its store has them. */
export type RunsState = EntryState<readonly Run[], ForgeError>;

/** The Actions tab's sections, in order: what needs you first, what passed last. */
const SECTIONS: readonly (readonly [id: CiSection, title: string])[] = [
  ["failed", "Failed"],
  ["running", "Running"],
  ["waiting", "Waiting"],
  ["canceled", "Canceled"],
  ["passed", "Passed"],
];

const SECTION_OF: Readonly<Record<CiState, CiSection>> = {
  failure: "failed",
  running: "running",
  queued: "waiting",
  manual: "waiting",
  canceled: "canceled",
  success: "passed",
  neutral: "passed",
  skipped: "passed",
};

const sectionRank = ({ state }: Run): number =>
  SECTIONS.findIndex(([id]) => id === SECTION_OF[state]);

const UNFINISHED: ReadonlySet<CiSection> = new Set(["running", "waiting"]);

/** When a run ended, or was created while it has not. */
const movedAt = (run: Run): string =>
  UNFINISHED.has(SECTION_OF[run.state]) ? run.createdAt : run.updatedAt;

/**
 * The latest run of each workflow and event on each head: an earlier one was
 * superseded. A PR and a branch on one commit share its runs: each is kept
 * once, for whichever comes first.
 */
export function latestRuns(runs: readonly Run[]): Run[] {
  const latest = new Map<string, Run>();
  for (const run of runs) {
    const key = [run.head, run.workflow, run.event].join("\0");
    const seen = latest.get(key);
    if (seen === undefined || seen.id < run.id) latest.set(key, run);
  }
  const once = new Map<number, Run>();
  for (const run of latest.values()) if (!once.has(run.id)) once.set(run.id, run);
  return [...once.values()];
}

/** What runs ran on: the text that names it, what the filter reads, and the spaces on it. */
interface Head {
  readonly repo: string;
  readonly subject: string;
  readonly url: string;
  readonly searched: Searched;
  readonly on: (repos: SpaceRepos) => boolean;
}

/** The PRs and branches of a listing, by the key runs name them with. */
const headsOf = (listing: Listing): Map<string, Head> =>
  new Map([
    ...listing.branches.map(({ ref, url }): [string, Head] => [
      branchKey(ref),
      {
        repo: ref.repo.path,
        subject: ref.branch,
        url,
        searched: { repo: [ref.repo.path], branch: [ref.branch] },
        on: (repos) => spaceTracks(repos, ref),
      },
    ]),
    ...listing.prs.map((pr): [string, Head] => [
      pr.key,
      {
        repo: pr.repo.path,
        subject: `${numberLabel(pr)} ${pr.title}`,
        url: pr.url,
        searched: searchedPr(pr),
        on: (repos) => onSpaceBranch(pr, repos),
      },
    ]),
  ]);

/** What an account without runs to show says; `null` when it has some, or none to wait for. */
function note(account: Account, state: RunsState): string | null {
  switch (state.status) {
    case "loading":
      return `${account.id}: reading runs…`;
    case "error":
      return `${account.id}: ${describeError(state.error)}`;
    case "ok":
      return null;
    default:
      state satisfies never;
      throw new Error("unknown runs state");
  }
}

/** A head's row, in the section of its worst run, and when that one moved. */
interface Placed {
  readonly section: CiSection;
  readonly moved: string;
  readonly row: CiRow;
}

/** The runs of each head, worst first. */
function byHead(runs: readonly Run[]): Map<string, readonly [worst: Run, ...rest: Run[]]> {
  const heads = new Map<string, [Run, ...Run[]]>();
  const worstFirst = sorted(
    latestRuns(runs),
    (a, b) =>
      sectionRank(a) - sectionRank(b) ||
      byCiRank(a.state, b.state) ||
      a.workflow.localeCompare(b.workflow),
  );
  for (const run of worstFirst) {
    const members = heads.get(run.head);
    if (members === undefined) heads.set(run.head, [run]);
    else members.push(run);
  }
  return heads;
}

/**
 * What the Actions tab shows: a row per PR or branch, with its workflows.
 * `runsOf` is `null` for an account whose forge lists no runs yet; `pastOf`
 * has the past runs that say when one will be done. What passed is folded
 * until `unfolded`, or while the filter looks for something.
 */
export function runsView(
  { accounts, hidden, spaces, filter, now }: ListInput,
  runsOf: (account: Account) => RunsState | null,
  pastOf: (account: Account) => HistoryOf,
  unfolded: boolean,
): ListView {
  const known = knownSpaces(spaces);
  const notes: string[] = [];
  const unsupported: string[] = [];
  const found: Placed[] = [];
  for (const { account, state } of accounts) {
    if (hidden.has(account.id)) continue;
    const listing = shownValue(state);
    // Its chip says why; no run will load before the listing does.
    if (listing === null && state.status === "error") continue;
    const runs = runsOf(account);
    if (runs === null) {
      unsupported.push(account.id);
      continue;
    }
    const said = note(account, runs);
    if (said !== null) notes.push(said);
    const heads = listing === null ? new Map<string, Head>() : headsOf(listing);
    const past = pastOf(account);
    for (const [key, members] of byHead(shownValue(runs) ?? [])) {
      const head = heads.get(key);
      // The PR or branch left the listing since.
      if (head === undefined) continue;
      const { repo, subject, url, searched, on } = head;
      const names = members.map((run) => run.workflow);
      if (!matches(filter, { ...searched, workflow: names })) continue;
      const [worst] = members;
      const section = SECTION_OF[worst.state];
      const time = runsTime(members, past, now);
      const moved = members
        .filter((run) => SECTION_OF[run.state] === section)
        .map(movedAt)
        .reduce((a, b) => (byTime(a, b) < 0 ? b : a));
      found.push({
        section,
        moved,
        row: {
          kind: "ci",
          id: `ci:${account.id}:${key}`,
          key,
          repo,
          subject,
          ci: worst.state,
          url,
          age: age(moved, now),
          summary: [countsText(members), ...(time === null ? [] : [time])].join(" · "),
          workflows: members.map((run) => ({
            run: run.id,
            name: workflowLabel(run.workflow, run.event, names),
            state: run.state,
            time: runsTime([run], past, now),
            progress: runProgress(run, past, now),
          })),
          spaces: chipsOf(known, on),
        },
      });
    }
  }
  if (unsupported.length > 0) notes.push(`${unsupported.join(", ")}: GitHub only for now.`);

  const newest = sorted(found, (a, b) => byTime(b.moved, a.moved));
  const sections = SECTIONS.flatMap(([id, title]): SectionView[] => {
    const rows = newest.filter(({ section }) => section === id).map(({ row }) => row);
    if (rows.length === 0) return [];
    if (id !== "passed" || filter.kind !== "all")
      return [{ id, title, rows, note: null, fold: null }];
    const fold = { folded: !unfolded, count: rows.length };
    return [{ id, title, rows: unfolded ? rows : [], note: null, fold }];
  });
  return {
    accounts: accounts.map((entry) => chip(entry, hidden.has(entry.account.id), now)),
    notes,
    sections,
    rows: sections.flatMap((section) => section.rows),
  };
}
