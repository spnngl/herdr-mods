import { appHome, readTextFile } from "herdr";
import { createTokens } from "../core/auth";
import type { Tokens } from "../core/auth";
import { configState } from "../core/config";
import type { Config, ConfigState } from "../core/config";
import { adapterFor } from "../core/forges/adapter";
import { NO_GIT, createGitReader, spaceRepos } from "../core/git";
import type { SpaceFolder, SpaceGit } from "../core/git";
import { authedHttp } from "../core/http";
import { accountQueries, fetchListing } from "../core/listing";
import { repoKey } from "../core/model";
import type { Account, AccountId, ForgeError, Listing, RepoRef, Run } from "../core/model";
import type { Http } from "../core/ports";
import { err, ok } from "../core/result";
import { createStore, shownValue } from "../core/store";
import type { Copy, Store } from "../core/store";
import type { RunsState } from "../core/runs";
import { readRepos } from "../core/view";
import type { SpaceInput } from "../core/view";
import { badgeText, minePrs } from "../core/notify";
import { herdrExec, herdrFetch } from "./herdr";
import { reportListing, showBadge } from "./notify";
import { liveSpaces } from "./spaces";
import { readState } from "./state";

/** A space's git is read again this often, and when its branch changes. */
const SPACE_MAX_AGE = 5 * 60_000;

/** The runs are read again this often while no copy shows the Actions tab. */
const RUNS_AHEAD_MAX_AGE = 5 * 60_000;

export interface PollRequest {
  readonly now: number;
  readonly visible: boolean;
  readonly force: boolean;
  /** The copy shows the Actions tab: keep the runs as fresh as the listings. */
  readonly runs: boolean;
}

/** What every copy of the mod shares: the config and the stores. */
export interface Forge {
  readonly configPath: string;
  /** Listings by account id. */
  readonly accounts: Store<Listing, ForgeError>;
  /** `account`'s workflow runs; `null` where its forge lists none yet. */
  runs(account: Account): RunsState | null;
  /** Shows the runs `account` had before a restart, until they load. */
  seedRuns(account: AccountId, runs: readonly Run[], at: number): void;
  config(): ConfigState;
  /** Bumps when anything a copy shows changed. */
  version(): number;
  /** Reads forge.json again. */
  reloadConfig(): Promise<void>;
  /** Herdr's spaces, with their git once read. */
  spaces(): SpaceInput[];
  /** The folders of the spaces with a remote on `repo`. */
  clonesOf(repo: RepoRef): SpaceFolder[];
  /** The id of a space in the checkout whose top folder is `folder`, or in one of its subfolders. */
  spaceAt(checkout: SpaceFolder): string | null;
  /** Requests signed in as `account`, sharing the token cache. */
  http(account: Account): Http;
  /** Starts what is due: spaces' git, then each account's listing. */
  poll(copy: Copy, config: Config, request: PollRequest): void;
  /** Loads `account`'s listing again at the next poll, as after a write. */
  refresh(account: AccountId): void;
}

/** A space's folder on its machine; `""` is the machine's home, never a clone we read. */
const spaceKey = (folder: string, machine: string | null): string => `${machine ?? ""}\0${folder}`;

function createForge(): Forge {
  const configPath = `${appHome()}/forge.json`;
  let config: ConfigState = { kind: "loading" };
  // The config as last applied, to bump the version only when it changed.
  let configText = "";
  let configVersion = 0;
  // Writes answered, per account: each one signs the listing anew.
  const refreshes = new Map<AccountId, number>();
  // Reads of forge.json started, and the newest applied: an older read that answers late loses.
  let reads = 0;
  let applied = 0;
  // Reset with the config: an account's token_command may have changed.
  let tokens: Tokens = createTokens(herdrExec, Date.now);
  const readGit = createGitReader(herdrExec);
  const accounts = createStore<Listing, ForgeError>(Date.now);
  const runs = createStore<readonly Run[], ForgeError>(Date.now);
  const gits = createStore<SpaceGit, string>(Date.now);

  const accountsOf = (): Config["accounts"] => (config.kind === "ok" ? config.config.accounts : []);

  const spaces = (): SpaceInput[] =>
    liveSpaces().map(({ id, name, folder, machine }) => {
      if (folder === "") return { id, name, repos: ok(spaceRepos(NO_GIT, accountsOf())) };
      const state = gits.state(spaceKey(folder, machine));
      switch (state.status) {
        case "loading":
          return { id, name, repos: null };
        case "error":
          return { id, name, repos: err(state.error) };
        case "ok":
          return { id, name, repos: ok(spaceRepos(state.value, accountsOf())) };
        default:
          state satisfies never;
          throw new Error("unknown entry state");
      }
    });

  /**
   * Loads the runs of what each account lists, ahead of the Actions tab too.
   * A hidden copy asks for none, but stays alive for the loads it started.
   */
  const pollRuns = (copy: Copy, current: Config, request: PollRequest): void => {
    const { now, visible, force } = request;
    if (!visible) {
      runs.tick(copy, now);
      return;
    }
    const jobs = current.accounts.flatMap((account) => {
      const load = adapterFor(account.forge).runs;
      const listing = shownValue(accounts.state(account.id));
      if (load === null || listing === null) return [];
      const { prs, branches } = listing;
      // A push moves a head: its runs are asked for at once.
      const heads = [...prs.map((pr) => pr.head.sha), ...branches.map((branch) => branch.url)];
      return [
        {
          key: account.id,
          signature: [configVersion, refreshes.get(account.id) ?? 0, ...heads].join("\0"),
          load: async () =>
            load(
              account,
              authedHttp(herdrFetch, tokens, account),
              prs,
              branches.map((branch) => branch.ref),
            ),
        },
      ];
    });
    const maxAgeMs = request.runs ? current.pollSeconds * 1000 : RUNS_AHEAD_MAX_AGE;
    runs.poll(copy, jobs, { now, maxAgeMs, force: force && request.runs });
  };

  return {
    configPath,
    accounts,
    runs: (account) => (adapterFor(account.forge).runs === null ? null : runs.state(account.id)),
    // Signed by no query: loaded again at once.
    seedRuns: (account, before, at) => runs.seed(account, before, at, ""),
    config: () => config,
    version: () => accounts.version + runs.version + gits.version + configVersion,
    async reloadConfig() {
      reads += 1;
      const read = reads;
      let next: ConfigState;
      try {
        next = configState(await readTextFile(configPath));
      } catch (error) {
        next = { kind: "invalid", message: `cannot read ${configPath}: ${String(error)}` };
      }
      if (read < applied) return;
      applied = read;
      const text = JSON.stringify(next);
      if (text === configText) return;
      configText = text;
      config = next;
      // No accounts to count: do not leave the last count up.
      if (next.kind !== "ok") showBadge(null);
      tokens = createTokens(herdrExec, Date.now);
      configVersion += 1;
    },
    spaces,
    clonesOf(repo) {
      const want = repoKey(repo);
      return liveSpaces().flatMap(({ folder, machine }) => {
        const state = gits.state(spaceKey(folder, machine));
        if (folder === "" || state.status !== "ok") return [];
        const { remotes } = spaceRepos(state.value, accountsOf());
        return remotes.some((remote) => repoKey(remote) === want) ? [{ folder, machine }] : [];
      });
    },
    spaceAt(checkout) {
      const found = liveSpaces().find(({ folder, machine }) => {
        const state = gits.state(spaceKey(folder, machine));
        const top = state.status === "ok" ? state.value.top : null;
        return machine === checkout.machine && (top ?? folder) === checkout.folder;
      });
      return found?.id ?? null;
    },
    http: (account) => authedHttp(herdrFetch, tokens, account),
    refresh(account) {
      refreshes.set(account, (refreshes.get(account) ?? 0) + 1);
    },
    poll(copy, current, request) {
      const { now, visible, force } = request;
      pollRuns(copy, current, request);
      showBadge(
        badgeText(
          current.badge,
          current.accounts.flatMap((account) => shownValue(accounts.state(account.id)) ?? []),
        ),
      );
      const folders = new Map(
        liveSpaces()
          .filter(({ folder }) => folder !== "")
          .map(({ folder, machine, branch }) => [
            spaceKey(folder, machine),
            { folder, machine, branch },
          ]),
      );
      gits.poll(
        copy,
        [...folders].map(([key, { folder, machine, branch }]) => ({
          key,
          signature: `${branch ?? ""}\0${configVersion}`,
          load: () => readGit({ folder, machine }, current.accounts),
        })),
        { now, maxAgeMs: SPACE_MAX_AGE, force },
      );
      // Wait for the spaces' git: a listing without their branches is fetched again at once.
      if ([...folders.keys()].some((key) => gits.state(key).status === "loading")) return;

      const queries = accountQueries(current, readRepos(spaces()));
      const seconds = visible ? current.pollSeconds : current.pollHiddenSeconds;
      accounts.poll(
        copy,
        current.accounts.flatMap((account) => {
          const query = queries.get(account.id);
          if (query === undefined) return [];
          return [
            {
              key: account.id,
              // A changed forge.json (a new token_command, say) loads again.
              signature: `${configVersion}\0${refreshes.get(account.id) ?? 0}\0${JSON.stringify(query)}`,
              load: async () =>
                fetchListing(
                  adapterFor(account.forge),
                  account,
                  authedHttp(herdrFetch, tokens, account),
                  query,
                  shownValue(accounts.state(account.id)),
                  minePrs(readState().seen[account.id]),
                ),
              // Only a listing the store keeps: a copy that took over must not toast it twice.
              commit: (listing: Listing) =>
                reportListing(
                  account.id,
                  listing,
                  current.notify,
                  current.accounts.map((one) => one.id),
                ),
            },
          ];
        }),
        { now, maxAgeMs: seconds * 1000, force },
      );
    },
  };
}

let forge: Forge | undefined;

/**
 * The one `Forge` of this build, made on first use: the module's top level
 * stays free of side effects (docs/platform.md, Loading and reload). A reload
 * makes a new one, so new code never runs with an old build's store.
 */
export function sharedForge(): Forge {
  forge ??= createForge();
  return forge;
}
