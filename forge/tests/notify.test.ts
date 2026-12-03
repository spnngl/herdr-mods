import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { NOTIFY_EVENTS } from "../src/core/config";
import type { NotifyEvent } from "../src/core/config";
import { prRef } from "../src/core/model";
import type { InboxItem, Listing, PullRequest } from "../src/core/model";
import { AccountIdSchema } from "../src/core/model";
import {
  MAX_TOASTS,
  badgeText,
  minePrs,
  openForge,
  reported,
  seenOf,
  toasts,
  transitions,
} from "../src/core/notify";
import { EMPTY_STATE } from "../src/core/state";
import type { Event } from "../src/core/notify";
import { REPO, gh, listing, pr } from "./rows";

const ACCOUNT = AccountIdSchema.parse("other");

const red = { kind: "known", state: "failure", url: "https://ci" } as const;
const running = { kind: "known", state: "running", url: "https://ci" } as const;

const item = (id: string, reason: string, subject: InboxItem["subject"]): InboxItem => ({
  id,
  account: gh.id,
  title: `Item ${id}`,
  reason,
  repo: REPO,
  subject,
  updatedAt: "2026-12-02T12:00:00Z",
});

const onPr = (number: number): InboxItem["subject"] => ({
  kind: "pr",
  key: pr(number).key,
  url: pr(number).url,
});

const withInbox = (prs: readonly PullRequest[], inbox: readonly InboxItem[]): Listing =>
  listing(prs, [], inbox);

/** The event kinds and PR numbers (or inbox ids) found going from `before` to `after`. */
function changes(
  before: Listing,
  after: Listing,
  wanted: readonly NotifyEvent[] = NOTIFY_EVENTS,
): string[] {
  return transitions(seenOf(before), after, wanted).events.map((event) =>
    event.kind === "mentioned" ? `mentioned ${event.item.id}` : `${event.kind} ${event.pr.number}`,
  );
}

describe("transitions", () => {
  test("a first listing is the baseline: nothing to say", () => {
    const now = listing([pr(1, { ci: red, roles: ["reviewer"] })]);
    const { events, seen } = transitions(undefined, now, NOTIFY_EVENTS);
    expect(events).toEqual([]);
    expect(seen).toEqual(seenOf(now));
  });

  test("an unchanged listing says nothing", () => {
    const now = withInbox(
      [pr(1, { ci: red, review: "approved", roles: ["author", "reviewer"] })],
      [item("1", "mention", onPr(1))],
    );
    expect(changes(now, now)).toEqual([]);
  });

  test.each([
    [
      "a review asked of you",
      pr(1, { roles: ["author"] }),
      pr(1, { roles: ["reviewer"] }),
      "review_requested 1",
    ],
    ["a new PR asking your review", pr(9), pr(1, { roles: ["reviewer"] }), "review_requested 1"],
    ["your CI turning red", pr(1, { ci: running }), pr(1, { ci: red }), "ci_failed 1"],
    ["an approval", pr(1, { review: "required" }), pr(1, { review: "approved" }), "approved 1"],
    [
      "changes asked",
      pr(1, { review: "approved" }),
      pr(1, { review: "changes_requested" }),
      "changes_requested 1",
    ],
  ])("tells %s", (_, before, after, said) => {
    expect(changes(listing([before]), listing([after]))).toEqual([said]);
  });

  test.each([
    ["a new PR of yours already red", pr(9), pr(1, { ci: red })],
    ["a new PR of yours already approved", pr(9), pr(1, { review: "approved" })],
    [
      "red CI on a PR you only review",
      pr(1, { ci: running, roles: ["reviewer"] }),
      pr(1, { ci: red, roles: ["reviewer"] }),
    ],
    [
      "an approval of a PR you only review",
      pr(1, { roles: ["reviewer"] }),
      pr(1, { review: "approved", roles: ["reviewer"] }),
    ],
    ["CI staying red", pr(1, { ci: red }), pr(1, { ci: red })],
    ["CI going from red to green", pr(1, { ci: red }), pr(1)],
    [
      "a review going back to required",
      pr(1, { review: "approved" }),
      pr(1, { review: "required" }),
    ],
    ["a review still asked of you", pr(1, { roles: ["reviewer"] }), pr(1, { roles: ["reviewer"] })],
  ])("keeps quiet about %s", (_, before, after) => {
    expect(changes(listing([before]), listing([after]))).toEqual([]);
  });

  test("tells each merge the listing found", () => {
    const after = { ...listing([]), merged: [prRef(pr(1)), prRef(pr(2))] };
    expect(changes(listing([pr(1)]), after)).toEqual(["merged 1", "merged 2"]);
  });

  test.each(["mention", "team_mention", "mentioned", "directly_addressed"])(
    "tells a new %s in the inbox",
    (reason) => {
      const before = withInbox([], [item("1", "mention", onPr(1))]);
      const after = withInbox([], [item("1", "mention", onPr(1)), item("2", reason, onPr(2))]);
      expect(changes(before, after)).toEqual(["mentioned 2"]);
    },
  );

  test("tells a mention on a thread already unread for another reason", () => {
    const before = withInbox([], [item("1", "subscribed", onPr(1))]);
    const after = withInbox([], [item("1", "mention", onPr(1))]);
    expect(changes(before, after)).toEqual(["mentioned 1"]);
  });

  test("knows the threads an older seen state names by id alone", () => {
    const after = withInbox([], [item("1", "mention", onPr(1))]);
    const seen = { ...seenOf(listing([])), inbox: ["1"] };
    expect(transitions(seen, after, NOTIFY_EVENTS).events).toEqual([]);
  });

  test.each(["review_requested", "subscribed", "pull", "assigned"])(
    "keeps quiet about a new %s in the inbox",
    (reason) => {
      expect(changes(withInbox([], []), withInbox([], [item("2", reason, onPr(2))]))).toEqual([]);
    },
  );

  test("keeps only the wanted kinds", () => {
    const before = listing([pr(1, { ci: running }), pr(2)]);
    const after = listing([pr(1, { ci: red }), pr(2, { review: "approved" })]);
    expect(changes(before, after, ["approved"])).toEqual(["approved 2"]);
    expect(changes(before, after, [])).toEqual([]);
  });

  test("remembers the new listing, whatever is wanted", () => {
    const after = listing([pr(1, { ci: red })]);
    expect(transitions(seenOf(listing([])), after, []).seen).toEqual(seenOf(after));
  });

  test("never tells the same change twice", () => {
    const review = fc.constantFrom("approved", "changes_requested", "required", "none" as const);
    const ci = fc.constantFrom(red, running);
    const prs = fc
      .uniqueArray(fc.record({ number: fc.integer({ min: 1, max: 5 }), review, ci }), {
        selector: (one) => one.number,
      })
      .map((all) => all.map(({ number, ...fields }) => pr(number, fields)));
    fc.assert(
      fc.property(prs, prs, (first, second) => {
        const once = transitions(seenOf(listing(first)), listing(second), NOTIFY_EVENTS);
        expect(transitions(once.seen, listing(second), NOTIFY_EVENTS).events).toEqual([]);
      }),
    );
  });
});

describe("seenOf", () => {
  test("keeps each PR's CI, review, whether you review it and, if yours, its ref; and the inbox ids", () => {
    const now = withInbox(
      [
        pr(1, { ci: red, review: "approved" }),
        pr(2, { ci: { kind: "none" }, roles: ["reviewer"] }),
      ],
      [item("7", "mention", onPr(1))],
    );
    expect<unknown>(seenOf(now)).toEqual({
      prs: {
        [pr(1).key]: { ci: "failure", review: "approved", reviewer: false, mine: prRef(pr(1)) },
        [pr(2).key]: { ci: null, review: "none", reviewer: true, mine: null },
      },
      inbox: ["7\0mention"],
    });
  });

  test("keeps PRs and inbox in key order: a list moving changes nothing seen", () => {
    const items = [item("8", "mention", onPr(1)), item("7", "subscribed", onPr(2))];
    const one = withInbox([pr(1), pr(2)], items);
    const other = withInbox(
      [pr(2), pr(1)],
      [item("7", "subscribed", onPr(2)), item("8", "mention", onPr(1))],
    );
    expect(JSON.stringify(seenOf(one))).toBe(JSON.stringify(seenOf(other)));
  });
});

describe("minePrs", () => {
  test("lists the refs of your PRs seen, none when nothing was seen", () => {
    const seen = seenOf(listing([pr(1), pr(2, { roles: ["reviewer"] }), pr(3)]));
    expect(minePrs(seen)).toEqual([prRef(pr(1)), prRef(pr(3))]);
    expect(minePrs(undefined)).toEqual([]);
  });
});

const mention = (subject: InboxItem["subject"]): Event => ({
  kind: "mentioned",
  item: item("3", "mention", subject),
});

describe("toasts", () => {
  test.each([
    ["review_requested", "Review requested", "info"],
    ["ci_failed", "CI failed", "error"],
    ["approved", "Approved", "success"],
    ["changes_requested", "Changes requested", "warning"],
    ["merged", "Merged", "success"],
  ] as const)("says %s about the PR, and opens it", (kind, title, level) => {
    expect(toasts([{ kind, pr: pr(12) }])).toEqual([
      { title, level, body: "org/repo#12 Title 12", action: openForge(pr(12).key) },
    ]);
  });

  test("names a GitLab MR with !", () => {
    expect(toasts([{ kind: "approved", pr: pr(4, { forge: "gitlab" }) }])[0]?.body).toBe(
      "org/repo!4 Title 4",
    );
  });

  test("says where you were mentioned, and opens the PR", () => {
    expect(toasts([mention(onPr(2))])).toEqual([
      { title: "Mentioned", level: "info", body: "org/repo: Item 3", action: openForge(pr(2).key) },
    ]);
  });

  test("a mention outside a PR opens forge on nothing", () => {
    const issue = { kind: "other", url: "https://github.com/org/repo/issues/2" } as const;
    expect(toasts([mention(issue)])[0]?.action).toStrictEqual(openForge(null));
  });

  test("a click opens a forge tab on the PR", () => {
    expect(openForge(pr(1).key)).toEqual({
      name: "tab.new",
      args: { mod: "forge", name: "Forge", props: { select: pr(1).key } },
    });
    expect(openForge(null).args.props).toEqual({});
  });

  test(`shows ${MAX_TOASTS}, then counts the rest`, () => {
    const events: Event[] = [1, 2, 3, 4, 5].map((number) => ({ kind: "merged", pr: pr(number) }));
    const shown = toasts(events);
    expect(shown.map((toast) => toast.title)).toEqual(["Merged", "Merged", "Merged", "2 more"]);
    expect(shown.at(-1)).toEqual({
      title: "2 more",
      body: "Open forge to see them.",
      level: "info",
      action: openForge(null),
    });
    expect(toasts(events.slice(0, MAX_TOASTS))).toHaveLength(MAX_TOASTS);
    expect(toasts([])).toEqual([]);
  });
});

describe("badgeText", () => {
  const red1 = pr(1, { ci: red });
  const listings = [
    withInbox(
      [red1, pr(2, { unread: 1 }), pr(3, { roles: ["reviewer"] })],
      [item("1", "mention", onPr(2))],
    ),
    withInbox(
      [red1],
      [item("2", "mention", onPr(9)), item("3", "subscribed", onPr(9)), item("4", "pull", onPr(9))],
    ),
  ];

  test("counts actionable PRs once across accounts", () => {
    expect(badgeText("actionable", listings)).toBe("3");
  });

  test("counts unread inbox items", () => {
    expect(badgeText("unread", listings)).toBe("4");
  });

  test.each(["actionable", "unread", "off"] as const)(
    "shows nothing for %s with nothing to count",
    (badge) => {
      expect(badgeText(badge, [listing([pr(2)])])).toBeNull();
      expect(badgeText(badge, [])).toBeNull();
    },
  );

  test("off shows nothing at all", () => {
    expect(badgeText("off", listings)).toBeNull();
  });
});

describe("reported", () => {
  const before = listing([pr(1, { ci: running })]);
  const after = listing([pr(1, { ci: red })]);
  const known = { ...EMPTY_STATE, seen: { [gh.id]: seenOf(before) } };

  test("toasts the change and remembers the listing", () => {
    const report = reported(known, gh.id, after, NOTIFY_EVENTS, [gh.id]);
    expect(report.toasts.map((toast) => toast.title)).toEqual(["CI failed"]);
    expect(report.state.seen[gh.id]).toEqual(seenOf(after));
  });

  test("a first listing is remembered quietly", () => {
    const report = reported(EMPTY_STATE, gh.id, after, NOTIFY_EVENTS, [gh.id]);
    expect(report.toasts).toEqual([]);
    expect(report.state.seen[gh.id]).toEqual(seenOf(after));
  });

  test("an unchanged listing leaves the state as it is", () => {
    expect(reported(known, gh.id, before, NOTIFY_EVENTS, [gh.id]).state).toBe(known);
  });

  test("forgets accounts no longer configured", () => {
    const report = reported(known, ACCOUNT, before, NOTIFY_EVENTS, [ACCOUNT]);
    expect(Object.keys(report.state.seen)).toEqual([ACCOUNT]);
  });
});
