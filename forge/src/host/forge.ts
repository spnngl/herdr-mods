import { appHome, readTextFile, spaces as herdrSpaces } from "herdr";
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
import type { Account, ForgeError, Listing, RepoRef } from "../core/model";
import type { Http } from "../core/ports";
import { createStore, shownValue } from "../core/store";
import type { Copy, Store } from "../core/store";
import type { SpaceInput } from "../core/view";
import { badgeText, minePrs } from "../core/notify";
import { herdrExec, herdrFetch } from "./herdr";
import { reportListing, showBadge } from "./notify";
import { readState } from "./state";

/** A space's git is read again this often, and when its branch changes. */
const SPACE_MAX_AGE = 5 * 60_000;

export interface PollRequest {
  readonly now: number;
  readonly visible: boolean;
  readonly force: boolean;
}

/** What every copy of the mod shares: the config and the stores. */
export interface Forge {
  readonly configPath: string;
  /** Listings by account id. */
  readonly accounts: Store<Listing, ForgeError>;
  config(): ConfigState;
  /** Bumps when forge.json changes: copies refresh then. */
  configVersion(): number;
  /** Bumps when anything a copy shows changed. */
  version(): number;
  /** Reads forge.json again. */
  reloadConfig(): Promise<void>;
  /** Herdr's spaces, with their git once read. */
  spaces(): SpaceInput[];
  /** The folders of the spaces with a remote on `repo`. */
  clonesOf(repo: RepoRef): SpaceFolder[];
  /** Requests signed in as `account`, sharing the token cache. */
  http(account: Account): Http;
  /** Starts what is due: spaces' git, then each account's listing. */
  poll(copy: Copy, config: Config, request: PollRequest): void;
}

/** A space's folder on its machine; `""` is the machine's home, never a clone we read. */
const spaceKey = (folder: string, machine: string | null): string => `${machine ?? ""}\0${folder}`;

function createForge(): Forge {
  const configPath = `${appHome()}/forge.json`;
  let config: ConfigState = { kind: "loading" };
  let configText: string | null | undefined;
  let configVersion = 0;
  // Reset with the config: an account's token_command may have changed.
  let tokens: Tokens = createTokens(herdrExec);
  const readGit = createGitReader(herdrExec);
  const accounts = createStore<Listing, ForgeError>(Date.now);
  const gits = createStore<SpaceGit, string>(Date.now);

  const accountsOf = (): Config["accounts"] => (config.kind === "ok" ? config.config.accounts : []);

  const spaces = (): SpaceInput[] =>
    herdrSpaces().map(({ id, name, folder, machine }) => {
      if (folder === "") return { id, name, repos: spaceRepos(NO_GIT, accountsOf()) };
      const state = gits.state(spaceKey(folder, machine));
      const git = state.status === "ok" ? state.value : state.status === "error" ? NO_GIT : null;
      return { id, name, repos: git === null ? null : spaceRepos(git, accountsOf()) };
    });

  return {
    configPath,
    accounts,
    config: () => config,
    configVersion: () => configVersion,
    version: () => accounts.version + gits.version + configVersion,
    async reloadConfig() {
      const text = await readTextFile(configPath);
      if (text === configText) return;
      configText = text;
      config = configState(text);
      tokens = createTokens(herdrExec);
      configVersion += 1;
    },
    spaces,
    clonesOf(repo) {
      const want = repoKey(repo);
      return herdrSpaces().flatMap(({ folder, machine }) => {
        const state = gits.state(spaceKey(folder, machine));
        if (folder === "" || state.status !== "ok") return [];
        const { remotes } = spaceRepos(state.value, accountsOf());
        return remotes.some((remote) => repoKey(remote) === want) ? [{ folder, machine }] : [];
      });
    },
    http: (account) => authedHttp(herdrFetch, tokens, account),
    poll(copy, current, { now, visible, force }) {
      showBadge(
        badgeText(
          current.badge,
          current.accounts.flatMap((account) => shownValue(accounts.state(account.id)) ?? []),
        ),
      );
      const folders = new Map(
        herdrSpaces()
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

      const repos = spaces().flatMap((space) => (space.repos === null ? [] : [space.repos]));
      const queries = accountQueries(current, repos);
      const seconds = visible ? current.pollSeconds : current.pollHiddenSeconds;
      accounts.poll(
        copy,
        current.accounts.flatMap((account) => {
          const query = queries.get(account.id);
          if (query === undefined) return [];
          return [
            {
              key: account.id,
              signature: JSON.stringify(query),
              load: async () => {
                const listing = await fetchListing(
                  adapterFor(account.forge),
                  account,
                  authedHttp(herdrFetch, tokens, account),
                  query,
                  shownValue(accounts.state(account.id)),
                  minePrs(readState().seen[account.id]),
                );
                if (listing.ok)
                  reportListing(
                    account.id,
                    listing.value,
                    current.notify,
                    current.accounts.map((one) => one.id),
                  );
                return listing;
              },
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
