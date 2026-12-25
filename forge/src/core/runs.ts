import { branchKey, numberLabel } from "./model";
import type { Account, CiState, ForgeError, Listing, Run } from "./model";
import { onSpaceBranch, spaceTracks } from "./links";
import type { SpaceRepos } from "./git";
import { byTime, sorted } from "./sorted";
import { runProgress, runTime } from "./stats";
import type { HistoryOf } from "./stats";
import { shownValue } from "./store";
import type { EntryState } from "./store";
import { age, chip, chipsOf, describeError, knownSpaces, matches } from "./view";
import type { ListInput, ListView, RunRow, RunSection, SectionView } from "./view";

/** An account's runs, as its store has them. */
export type RunsState = EntryState<readonly Run[], ForgeError>;

/** The Actions tab's sections, in order: what needs you first, what passed near the end. */
const SECTIONS: readonly (readonly [id: RunSection, title: string])[] = [
  ["failed", "Failed"],
  ["running", "Running"],
  ["waiting", "Waiting"],
  ["canceled", "Canceled"],
  ["passed", "Passed"],
  ["skipped", "Skipped"],
];

const SECTION_OF: Readonly<Record<CiState, RunSection>> = {
  failure: "failed",
  running: "running",
  queued: "waiting",
  manual: "waiting",
  canceled: "canceled",
  success: "passed",
  neutral: "skipped",
  skipped: "skipped",
};

const UNFINISHED: ReadonlySet<RunSection> = new Set(["running", "waiting"]);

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

/** What a run ran on: the text that names it, what the filter reads, and the spaces on it. */
interface Head {
  readonly repo: string;
  readonly subject: string;
  readonly filtered: readonly string[];
  readonly on: (repos: SpaceRepos) => boolean;
}

/** The PRs and branches of a listing, by the key runs name them with. */
const headsOf = (listing: Listing): Map<string, Head> =>
  new Map([
    ...listing.branches.map(({ ref }): [string, Head] => [
      branchKey(ref),
      {
        repo: ref.repo.path,
        subject: ref.branch,
        filtered: [],
        on: (repos) => spaceTracks(repos, ref),
      },
    ]),
    ...listing.prs.map((pr): [string, Head] => [
      pr.key,
      {
        repo: pr.repo.path,
        subject: `${numberLabel(pr)} ${pr.title}`,
        filtered: [pr.author, pr.head.branch],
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

/**
 * What the Actions tab shows. `runsOf` is `null` for an account whose forge
 * lists no runs yet; `pastOf` has the past runs that say when one will be done.
 */
export function runsView(
  { accounts, hidden, spaces, filter, now }: ListInput,
  runsOf: (account: Account) => RunsState | null,
  pastOf: (account: Account) => HistoryOf,
): ListView {
  const known = knownSpaces(spaces);
  const wanted = filter.trim().toLowerCase();
  const notes: string[] = [];
  const unsupported: string[] = [];
  const found: { readonly run: Run; readonly row: RunRow }[] = [];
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
    for (const run of latestRuns(shownValue(runs) ?? [])) {
      const head = heads.get(run.head);
      // Its PR or branch left the listing since.
      if (head === undefined) continue;
      const { repo, subject, filtered, on } = head;
      if (!matches(wanted, repo, subject, run.workflow, ...filtered)) continue;
      found.push({
        run,
        row: {
          kind: "run",
          id: `run:${account.id}:${run.id}`,
          key: run.head,
          run: run.id,
          repo,
          workflow: run.workflow,
          subject,
          event: run.event,
          ci: run.state,
          url: run.url,
          age: age(movedAt(run), now),
          time: runTime(run, pastOf(account), now),
          progress: runProgress(run, pastOf(account), now),
          spaces: chipsOf(known, on),
        },
      });
    }
  }
  if (unsupported.length > 0) notes.push(`${unsupported.join(", ")}: GitHub only for now.`);

  const newest = sorted(found, (a, b) => byTime(movedAt(b.run), movedAt(a.run)));
  const sections = SECTIONS.flatMap(([id, title]): SectionView[] => {
    const rows = newest.filter(({ run }) => SECTION_OF[run.state] === id).map(({ row }) => row);
    return rows.length === 0 ? [] : [{ id, title, rows, note: null }];
  });
  return {
    accounts: accounts.map((entry) => chip(entry, hidden.has(entry.account.id), now)),
    notes,
    sections,
    rows: sections.flatMap((section) => section.rows),
  };
}
