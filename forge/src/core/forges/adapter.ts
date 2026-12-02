import type { Account, ForgeError, ForgeKind, Listing, Role } from "../model";
import type { Http } from "../ports";
import type { Result } from "../result";
import { github } from "./github";

/** What a listing fetches: the searches by role, and the inbox or not. */
export interface ListQuery {
  readonly roles: readonly Role[];
  readonly inbox: boolean;
}

/** What each forge implements. */
export interface Adapter {
  list(
    account: Account,
    http: Http,
    query: ListQuery,
  ): Promise<Result<Omit<Listing, "at">, ForgeError>>;
}

/** `null` until M2. parseConfig refuses those forges, so nothing asks for them. */
const ADAPTERS: Readonly<Record<ForgeKind, Adapter | null>> = {
  github,
  gitlab: null,
  forgejo: null,
};

export function adapterFor(forge: ForgeKind): Adapter {
  const adapter = ADAPTERS[forge];
  if (adapter === null) throw new Error(`no ${forge} adapter before M2`);
  return adapter;
}
