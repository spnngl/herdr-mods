import type { Badge, NotifyEvent } from "./config";
import { ciState, numberLabel, prRef } from "./model";
import type {
  AccountId,
  CiState,
  InboxItem,
  Listing,
  PrKey,
  PrRef,
  PullRequest,
  Review,
} from "./model";
import { byText, sorted } from "./sorted";
import { withSeen } from "./state";
import type { State } from "./state";
import { actionable } from "./view";

/** What forge last saw of one PR, to tell what changed since. */
export interface SeenPr {
  readonly ci: CiState | null;
  readonly review: Review;
  readonly reviewer: boolean;
  /** Yours: kept to ask the forge whether it was merged once gone, even after a restart. */
  readonly mine: PrRef | null;
}

/** What forge last saw of one account: its PRs, and the ids of its unread inbox items. */
export interface SeenAccount {
  readonly prs: Readonly<Partial<Record<PrKey, SeenPr>>>;
  readonly inbox: readonly string[];
}

/** Something worth a toast. */
export type Event =
  | {
      readonly kind: Exclude<NotifyEvent, "mentioned">;
      readonly pr: PrRef;
    }
  | { readonly kind: "mentioned"; readonly item: InboxItem };

/** Inbox reasons that mean someone named you: GitHub's, then GitLab's to-do actions. */
const MENTIONS: ReadonlySet<string> = new Set([
  "mention",
  "team_mention",
  "mentioned",
  "directly_addressed",
]);

/** Your PRs in `seen`, to ask about those gone. */
export const minePrs = (seen: SeenAccount | undefined): PrRef[] =>
  Object.values(seen?.prs ?? {}).flatMap((pr) => (pr?.mine ? [pr.mine] : []));

/**
 * How an inbox item is remembered: its thread and reason, so a mention on a
 * thread already unread for another reason is news.
 */
const inboxMark = (item: InboxItem): string => `${item.id}\0${item.reason}`;

/**
 * What `listing` leaves to remember, in key order: PRs moving up the list
 * change nothing seen, so nothing is written.
 */
export function seenOf(listing: Listing): SeenAccount {
  return {
    prs: Object.fromEntries(
      sorted([...listing.prs], (a, b) => byText(a.key, b.key)).map((pr) => [
        pr.key,
        {
          ci: ciState(pr.ci),
          review: pr.review,
          reviewer: pr.roles.includes("reviewer"),
          mine: pr.roles.includes("author") ? prRef(pr) : null,
        },
      ]),
    ),
    inbox: sorted(listing.inbox.map(inboxMark), byText),
  };
}

/** The events of one PR against what was seen of it, `undefined` when new. */
function prEvents(pr: PullRequest, before: SeenPr | undefined): Event[] {
  const events: Exclude<NotifyEvent, "mentioned">[] = [];
  if (pr.roles.includes("reviewer") && before?.reviewer !== true) events.push("review_requested");
  // A PR of yours seen for the first time (new, or back in the list) sets
  // where its CI and review start: their state is not news.
  if (pr.roles.includes("author") && before !== undefined) {
    if (ciState(pr.ci) === "failure" && before.ci !== "failure") events.push("ci_failed");
    if (pr.review !== before.review) {
      if (pr.review === "approved") events.push("approved");
      if (pr.review === "changes_requested") events.push("changes_requested");
    }
  }
  return events.map((kind) => ({ kind, pr }));
}

/**
 * What changed in one account since `seen`, kept to the `wanted` kinds, and
 * what to remember now. With nothing seen yet the listing is only the
 * baseline: a first run, or a new account, notifies nothing.
 */
export function transitions(
  seen: SeenAccount | undefined,
  listing: Listing,
  wanted: readonly NotifyEvent[],
): { readonly events: readonly Event[]; readonly seen: SeenAccount } {
  const next = seenOf(listing);
  if (seen === undefined) return { events: [], seen: next };
  // Before marks had reasons, they were bare thread ids: those are known too.
  const known = new Set(seen.inbox);
  const isKnown = (item: InboxItem): boolean => known.has(inboxMark(item)) || known.has(item.id);
  const events = [
    ...listing.prs.flatMap((pr) => prEvents(pr, seen.prs[pr.key])),
    ...listing.merged.map((pr): Event => ({ kind: "merged", pr })),
    ...listing.inbox.flatMap((item): Event[] =>
      !isKnown(item) && MENTIONS.has(item.reason) ? [{ kind: "mentioned", item }] : [],
    ),
  ];
  return { events: events.filter((event) => wanted.includes(event.kind)), seen: next };
}

/** A toast to post; `select` is the PR a click opens. */
export interface Toast {
  readonly title: string;
  readonly body: string;
  readonly level: "info" | "success" | "warning" | "error";
  /** Opens a forge tab on the PR, if there is one. */
  readonly action: OpenForge;
}

/** The Herdr command a toast runs when clicked: a forge tab, selecting `select`. */
export interface OpenForge {
  readonly name: "tab.new";
  readonly args: {
    readonly mod: "forge";
    readonly name: "Forge";
    readonly props: { readonly select?: PrKey };
  };
}

export const openForge = (select: PrKey | null): OpenForge => ({
  name: "tab.new",
  args: { mod: "forge", name: "Forge", props: select === null ? {} : { select } },
});

/** Toasts posted at most per refresh; the rest come as one more. */
export const MAX_TOASTS = 3;

const TOAST: Readonly<Record<NotifyEvent, Pick<Toast, "title" | "level">>> = {
  review_requested: { title: "Review requested", level: "info" },
  ci_failed: { title: "CI failed", level: "error" },
  approved: { title: "Approved", level: "success" },
  changes_requested: { title: "Changes requested", level: "warning" },
  merged: { title: "Merged", level: "success" },
  mentioned: { title: "Mentioned", level: "info" },
};

function toast(event: Event): Toast {
  if (event.kind === "mentioned") {
    const { item } = event;
    return {
      ...TOAST.mentioned,
      body: `${item.repo.path}: ${item.title}`,
      action: openForge(item.subject.kind === "pr" ? item.subject.key : null),
    };
  }
  const { pr } = event;
  return {
    ...TOAST[event.kind],
    body: `${pr.repo.path}${numberLabel(pr)} ${pr.title}`,
    action: openForge(pr.key),
  };
}

/** The toasts for `events`: one each up to `MAX_TOASTS`, then one that counts the rest. */
export function toasts(events: readonly Event[]): Toast[] {
  const shown = events.slice(0, MAX_TOASTS).map(toast);
  const rest = events.length - shown.length;
  if (rest <= 0) return shown;
  return [
    ...shown,
    {
      title: `${rest} more`,
      body: "Open forge to see them.",
      level: "info",
      action: openForge(null),
    },
  ];
}

/**
 * A fetched listing of `account`, reported: the toasts for what changed
 * since it was last seen, and the state remembering it, without accounts
 * no longer in `accounts`.
 */
export function reported(
  state: State,
  account: AccountId,
  listing: Listing,
  wanted: readonly NotifyEvent[],
  accounts: readonly AccountId[],
): { readonly state: State; readonly toasts: readonly Toast[] } {
  const { events, seen } = transitions(state.seen[account], listing, wanted);
  return { state: withSeen(state, account, seen, accounts), toasts: toasts(events) };
}

/** The dock badge for `listings`, `null` for none. */
export function badgeText(badge: Badge, listings: readonly Listing[]): string | null {
  if (badge === "off") return null;
  const count =
    badge === "unread"
      ? listings.reduce((sum, listing) => sum + listing.inbox.length, 0)
      : new Set(listings.flatMap((listing) => listing.prs.filter(actionable).map((pr) => pr.key)))
          .size;
  return count === 0 ? null : String(count);
}
