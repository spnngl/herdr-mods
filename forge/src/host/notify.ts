import { notify, setBadge } from "herdr";
import type { NotifyEvent } from "../core/config";
import type { AccountId, Listing } from "../core/model";
import { toasts, transitions } from "../core/notify";
import { withSeen } from "../core/state";
import { readState, updateState } from "./state";

/**
 * Toasts what changed in `account` since it was last seen, and remembers
 * the listing, forgetting accounts no longer in `accounts`. Called once
 * per fetched listing, whichever copy asked for it, so two copies never
 * post the same toast.
 */
export function reportListing(
  account: AccountId,
  listing: Listing,
  wanted: readonly NotifyEvent[],
  accounts: readonly AccountId[],
): void {
  const { events, seen } = transitions(readState().seen[account], listing, wanted);
  updateState((state) => withSeen(state, account, seen, accounts));
  for (const toast of toasts(events)) {
    notify({
      title: toast.title,
      body: toast.body,
      level: toast.level,
      action: {
        name: "tab.new",
        args: {
          mod: "forge",
          name: "Forge",
          props: toast.select === null ? {} : { select: toast.select },
        },
      },
    });
  }
}

/**
 * Starts as none, so forge with nothing to count (or `"badge": "off"`)
 * never clears a badge another mod set: the last call wins.
 */
let shownBadge: string | null = null;

/** Sets the dock badge when its text changes: Herdr asks not to on every render. */
export function showBadge(text: string | null): void {
  if (text === shownBadge) return;
  shownBadge = text;
  setBadge(text);
}
