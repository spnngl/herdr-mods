import { keyLabel } from "./keymap";
import type { Command, Keys } from "./keymap";

/**
 * The commands and what they do, in the order `?` lists them. forge/README.md
 * lists them in a table, with the default keys, that a test holds to this list.
 */
export const HELP: readonly (readonly [commands: readonly Command[], does: string])[] = [
  [["up", "down"], "Move in the list; in the detail, move between checks"],
  [["left", "right"], "Go to the list, to the detail; in a log, close it"],
  [["top", "bottom"], "Go to the first, the last row"],
  [["half_up", "half_down"], "Move half a page"],
  [["open"], "Open the detail; on a check, its log; on a workflow, fold or unfold it"],
  [["switch"], "Switch between the list and the detail"],
  [["filter"], "Filter by words, /regex/ or field: see the README"],
  [["view"], "Switch between the PRs and the Actions"],
  [["browser"], "Open in the browser"],
  [["space"], "Go to the space on this PR's branch"],
  [["refresh"], "Refresh now (in a log: read it again)"],
  [["fold"], "Fold or unfold a stack; in the Actions, what passed"],
  [["merge", "approve"], "Merge, approve: press twice within 4 s"],
  [
    ["auto_merge", "update_branch", "draft"],
    "Merge when ready, update the branch, draft or ready (press twice)",
  ],
  [["delete_branch"], "Delete the branch after the merge"],
  [["comment"], "Comment (⌘/ctrl-enter sends)"],
  [["copy"], "In a log, copy it"],
  [["read"], "Mark read"],
  [["checkout"], "Check out into a worktree and open its space"],
  [["agent"], "Hand to your agent: review, fix CI, address comments, resolve conflicts, restack"],
  [
    ["retry", "cancel", "play"],
    "On a check or a workflow: re-run, cancel, start a manual job (press twice)",
  ],
  [["back"], "Step back; on the list, close the window"],
  [["help"], "Show or hide these keys"],
];

/** A row of the key list: its keys, its commands (to name in forge.json) and what they do. */
export interface HelpRow {
  readonly keys: string;
  readonly commands: string;
  readonly does: string;
}

/** The digits, which no config changes. */
const DIGITS: HelpRow = {
  keys: "1-9 / 0",
  commands: "",
  does: "Show only one account (press again for all) / show all",
};

/**
 * The key list `?` shows: each row's keys, a command's keys apart from the
 * next by ` / `. A row whose commands have no key is left out.
 */
export function helpRows(keys: Keys): HelpRow[] {
  const rows = HELP.flatMap(([commands, does]) => {
    const shown = commands
      .map((command) => keys[command].map(keyLabel).join(" "))
      .filter((one) => one !== "");
    const row: HelpRow = { keys: shown.join(" / "), commands: commands.join(", "), does };
    return shown.length === 0 ? [] : [row];
  });
  return [...rows, DIGITS];
}
