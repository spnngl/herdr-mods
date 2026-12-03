/**
 * The keys and what they do, shown on `?`. forge/README.md lists them in a
 * table that a test holds to this list, with code marks taken out.
 */
export const KEYS: readonly (readonly [keys: string, does: string])[] = [
  ["↑ ↓ / k j", "Move in the list; in the detail, move between checks"],
  ["enter", "Open the detail; on a check, its log"],
  ["tab", "Switch between the list and the detail"],
  ["/", "Filter by repo, title, author, #N or !N"],
  ["1-9 / 0", "Show only one account (press again for all) / show all"],
  ["o", "Open in the browser"],
  ["s", "Go to the space on this PR's branch"],
  ["r", "Refresh now (in a log: read it again)"],
  ["z", "Fold or unfold a stack"],
  ["m a", "Merge, approve: press twice within 4 s"],
  ["d", "Delete the branch after the merge"],
  ["c", "Comment (⌘/ctrl-enter sends); in a log, copy it"],
  ["x", "Mark read"],
  ["w", "Check out into a worktree and open its space"],
  ["g", "Hand to your agent: review, fix CI, address comments, resolve conflicts, restack"],
  ["R C P", "On a check: re-run, cancel, start a manual job (press twice)"],
  ["esc", "Step back; on the list, close the window"],
  ["?", "Show or hide these keys"],
];
