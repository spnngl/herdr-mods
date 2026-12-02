import { appHome, readTextFile } from "herdr";
import { createTokens } from "../core/auth";
import type { Tokens } from "../core/auth";
import { configState } from "../core/config";
import type { ConfigState } from "../core/config";
import { adapterFor } from "../core/forges/adapter";
import { authedHttp } from "../core/http";
import { createStore } from "../core/store";
import type { Store } from "../core/store";
import { listQuery } from "../core/view";
import { herdrExec, herdrFetch } from "./herdr";

/** What every copy of the mod shares: the config and the store. */
export interface Forge {
  readonly configPath: string;
  readonly store: Store;
  config(): ConfigState;
  /** Bumps when forge.json changes: copies refresh then. */
  configVersion(): number;
  /** Reads forge.json again. */
  reloadConfig(): Promise<void>;
}

function createForge(): Forge {
  const configPath = `${appHome()}/forge.json`;
  let config: ConfigState = { kind: "loading" };
  let configText: string | null | undefined;
  let configVersion = 0;
  // Reset with the config: an account's token_command may have changed.
  let tokens: Tokens = createTokens(herdrExec);

  const store = createStore({
    list: (account) => {
      const sections = config.kind === "ok" ? config.config.sections : [];
      return adapterFor(account.forge).list(
        account,
        authedHttp(herdrFetch, tokens, account),
        listQuery(sections),
      );
    },
    now: Date.now,
  });

  return {
    configPath,
    store,
    config: () => config,
    configVersion: () => configVersion,
    async reloadConfig() {
      const text = await readTextFile(configPath);
      if (text === configText) return;
      configText = text;
      config = configState(text);
      tokens = createTokens(herdrExec);
      configVersion += 1;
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
