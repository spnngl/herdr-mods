import { JOB_ORDER, jobActions, mergeAction, runActions } from "./actions";
import type { Action, ActionState, JobActions, Offers } from "./actions";
import { prOf } from "./target";
import type { Target } from "./target";
import type { JobView, Stop } from "./detail";
import { CHANGE_COMMAND } from "./keymap";
import type { Command, Keys } from "./keymap";
import type { Job, PrKey } from "./model";
import type { PromptKind } from "./prompts";
import type { Row } from "./view";

/** Where the keys go. In the detail pane, up and down move through the checks. */
export type KeyFocus = "list" | "detail";

/** The open log, as the keys see it. */
export interface LogKeys {
  /** The job, as last fetched. */
  readonly job: Job;
  /** The text `c` copies, once the log is read. */
  readonly copy: string | null;
}

/** What a key press may act on: a snapshot of one copy. */
export interface KeyState {
  /** The filter has the keyboard. */
  readonly typing: boolean;
  /** The comment box has the keyboard. */
  readonly composing: boolean;
  /** The filter holds text. */
  readonly filtered: boolean;
  readonly focus: KeyFocus;
  readonly actions: ActionState;
  readonly target: Target | null;
  readonly offered: Offers;
  readonly deleteBranch: boolean;
  /** The highlighted prompt while the agent menu is open. */
  readonly menu: number | null;
  readonly selected: Row | null;
  /** The list has a section that folds: what passed, in the Actions tab. */
  readonly folds: boolean;
  /** The detail pane's checks, in their shown order. */
  readonly stops: readonly Stop[];
  /** The `Stop.id` the detail pane's cursor is on. */
  readonly cursor: string | null;
  /** The selected row's jobs, as last fetched. */
  readonly fetched: readonly Job[];
  readonly log: LogKeys | null;
  /** The key list is shown. */
  readonly help: boolean;
  /** How many accounts the header lists: `1`…`9` pick one. */
  readonly accounts: number;
  /** Esc with nothing left to step back from closes this copy: a window showing its list. */
  readonly closes: boolean;
  /** The keys of every command. */
  readonly keys: Keys;
  /** How many rows half a page holds, for `half_down` and `half_up`. */
  readonly halfPage: number;
}

/** What Esc closes, first match wins. */
export type BackStep =
  | "close_help"
  | "disarm"
  | "close_menu"
  | "blur_comment"
  | "close_log"
  | "leave_detail"
  | "clear_filter"
  | "show_list"
  | "close";

/** What a key asks the copy to do. */
export type KeyCommand =
  | { readonly kind: "back"; readonly step: BackStep }
  /** Rows, either way; an infinite delta goes to that end. */
  | { readonly kind: "move"; readonly delta: number }
  | { readonly kind: "cursor"; readonly id: string | null }
  | { readonly kind: "menu"; readonly at: number | null }
  | { readonly kind: "press"; readonly action: Action }
  /** Check out, and start the agent on `prompt`; `at` is the menu entry picked. */
  | { readonly kind: "handoff"; readonly prompt: PromptKind | null; readonly at: number | null }
  | { readonly kind: "delete_branch" }
  | { readonly kind: "comment" }
  | { readonly kind: "open"; readonly url: string }
  | { readonly kind: "pick_job"; readonly job: JobView }
  /** Folds or opens a group of checks: its `toggle`. */
  | { readonly kind: "toggle"; readonly id: string }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "reload_log" }
  | { readonly kind: "enter_detail" }
  | { readonly kind: "open_detail" }
  | { readonly kind: "space"; readonly id: string }
  | { readonly kind: "refresh" }
  /** Folds or unfolds the stack whose bottom PR is `root`; the selection moves to `row`. */
  | { readonly kind: "fold"; readonly root: PrKey; readonly row: string }
  /** Folds or opens the list's section that folds. */
  | { readonly kind: "fold_section" }
  | { readonly kind: "filter" }
  /** The other tab: PRs, or Actions. */
  | { readonly kind: "view" }
  | { readonly kind: "help" }
  /** Shows only the account at `index` in the header, or every account when `null`. */
  | { readonly kind: "accounts"; readonly index: number | null };

/** Esc: the key list, an armed write, the agent menu, the comment box, the log, the detail pane, the filter. */
export const backStep = (state: KeyState): BackStep => {
  if (state.help) return "close_help";
  if (state.actions.kind === "armed") return "disarm";
  if (state.menu !== null) return "close_menu";
  if (state.composing) return "blur_comment";
  if (state.log !== null) return "close_log";
  if (state.focus === "detail") return "leave_detail";
  if (state.typing || state.filtered) return "clear_filter";
  return state.closes ? "close" : "show_list";
};

/** `key` is one of `command`'s. */
const is = (state: KeyState, command: Command, key: string): boolean =>
  state.keys[command].includes(key);

/** A key that edits text: the filter and the comment box keep it. */
const types = (key: string): boolean =>
  key.length === 1 || key === "space" || key === "backspace" || key === "delete";

/** How far `key` moves a list (rows, either way), or null when it is no move. */
const moveBy = (key: string, state: KeyState): number | null => {
  if (is(state, "up", key)) return -1;
  if (is(state, "down", key)) return 1;
  if (is(state, "half_up", key)) return -state.halfPage;
  if (is(state, "half_down", key)) return state.halfPage;
  if (is(state, "top", key)) return Number.NEGATIVE_INFINITY;
  if (is(state, "bottom", key)) return Number.POSITIVE_INFINITY;
  return null;
};

/** `1`…`9` as an index from 0; anything else is not one (`-1` or `NaN`). */
const digit = (key: string): number => (key.length === 1 ? Number(key) - 1 : -1);

/** `index` moved by `delta`, kept within `size` items. */
const clamp = (index: number, delta: number, size: number): number =>
  Math.min(Math.max(index + delta, 0), size - 1);

/** Start, re-run and cancel on a job or a run. Their keys with nothing to do still count as used. */
const jobKey = (key: string, actions: JobActions, state: KeyState): KeyCommand | "used" | null => {
  const kind = JOB_ORDER.find((command) => is(state, command, key));
  if (state.target === null || kind === undefined) return null;
  const action = actions[kind];
  return action === null ? "used" : { kind: "press", action };
};

/** Keys while the agent menu is open: the moves, a digit, open. */
const menuKey = (key: string, at: number, state: KeyState): KeyCommand | "used" | null => {
  const prompts = state.offered.handoff?.prompts ?? [];
  if (prompts.length === 0) return null;
  const delta = moveBy(key, state);
  if (delta !== null) return { kind: "menu", at: clamp(at, delta, prompts.length) };
  const index = is(state, "open", key) ? at : digit(key);
  const prompt = prompts[index];
  if (prompt !== undefined) return { kind: "handoff", prompt, at: index };
  // Digits belong to the menu while it is open, even past its prompts.
  return /^[0-9]$/.test(key) ? "used" : null;
};

/** Keys while a log is open. */
const logKey = (key: string, log: LogKeys, state: KeyState): KeyCommand | "used" | null => {
  if (is(state, "copy", key) && log.copy !== null) return { kind: "copy", text: log.copy };
  if (is(state, "browser", key)) return { kind: "open", url: log.job.url };
  if (is(state, "refresh", key)) return { kind: "reload_log" };
  if (is(state, "left", key)) return { kind: "back", step: "close_log" };
  return jobKey(key, jobActions(log.job), state);
};

/** Keys while the detail pane has the keyboard: the moves go through the checks. */
const detailKey = (key: string, selected: Row, state: KeyState): KeyCommand | "used" | null => {
  const { stops } = state;
  const at = stops.findIndex((stop) => stop.id === state.cursor);
  const cursor = stops[at];
  const delta = moveBy(key, state);
  if (delta !== null)
    return { kind: "cursor", id: stops[clamp(at, delta, stops.length)]?.id ?? null };
  const opens = is(state, "open", key);
  const browses = is(state, "browser", key);
  if (cursor === undefined) return browses ? { kind: "open", url: selected.url } : null;
  if (cursor.kind === "group") {
    const { group } = cursor;
    if (opens) return { kind: "toggle", id: group.toggle };
    if (browses) return { kind: "open", url: group.run?.url ?? selected.url };
    return jobKey(key, runActions(group), state);
  }
  if (opens) return { kind: "pick_job", job: cursor.job };
  if (browses) return { kind: "open", url: cursor.job.url };
  const job = state.fetched.find((fetched) => fetched.id === cursor.id);
  return job === undefined ? null : jobKey(key, jobActions(job), state);
};

/** The writes on the selected row: approve, merge, change, check out, agent menu, delete branch, mark read, comment. */
const actionKey = (key: string, state: KeyState): KeyCommand | null => {
  const { target, offered, actions } = state;
  if (target === null) return null;
  const pr = prOf(target);
  const { merge, handoff } = offered;
  if (is(state, "approve", key) && pr !== null && offered.approve)
    return { kind: "press", action: { kind: "approve", pr } };
  if (is(state, "merge", key) && pr !== null && merge !== null) {
    // A second press runs the method it armed, whichever was clicked, with the box as it is
    // now: a box changed since asks again.
    const armed =
      actions.kind === "armed" && actions.target === target.key && actions.action.kind === "merge"
        ? actions.action.method
        : null;
    return {
      kind: "press",
      action: mergeAction(pr, merge, armed ?? merge.method, state.deleteBranch),
    };
  }
  const change = offered.changes.find(({ kind }) => is(state, CHANGE_COMMAND[kind], key));
  if (pr !== null && change !== undefined)
    return { kind: "press", action: { kind: "change", pr, change } };
  if (is(state, "checkout", key) && handoff !== null)
    return { kind: "handoff", prompt: null, at: null };
  if (is(state, "agent", key) && (handoff?.prompts.length ?? 0) > 0)
    return { kind: "menu", at: state.menu === null ? 0 : null };
  if (is(state, "delete_branch", key) && merge?.canDeleteBranch === true)
    return { kind: "delete_branch" };
  if (is(state, "read", key) && offered.read)
    return { kind: "press", action: { kind: "read", threads: target.unread } };
  if (is(state, "comment", key) && offered.comment) return { kind: "comment" };
  return null;
};

/** Keys on the list. Up and down that type no character move it even while the filter has the keyboard. */
const listKey = (key: string, state: KeyState): KeyCommand | null => {
  if (state.composing) return null;
  if (state.typing) {
    if (is(state, "up", key)) return { kind: "move", delta: -1 };
    return is(state, "down", key) ? { kind: "move", delta: 1 } : null;
  }
  const delta = moveBy(key, state);
  if (delta !== null) return { kind: "move", delta };
  const { selected } = state;
  const leaving = is(state, "left", key) || is(state, "switch", key);
  if (leaving && state.focus === "detail") return { kind: "back", step: "leave_detail" };
  if (is(state, "left", key)) return { kind: "back", step: "show_list" };
  const entering = is(state, "right", key) || is(state, "switch", key);
  if (entering && selected !== null && selected.kind !== "inbox") return { kind: "enter_detail" };
  if (is(state, "open", key)) return { kind: "open_detail" };
  if (is(state, "browser", key) && selected !== null) return { kind: "open", url: selected.url };
  const space = selected === null || selected.kind === "inbox" ? undefined : selected.spaces[0];
  if (is(state, "space", key) && space !== undefined) return { kind: "space", id: space.id };
  if (is(state, "refresh", key)) return { kind: "refresh" };
  const stack = selected?.kind === "pr" ? selected.stack : null;
  if (is(state, "fold", key) && stack !== null && stack.rootRow !== null)
    return { kind: "fold", root: stack.root, row: stack.rootRow };
  if (is(state, "fold", key) && state.folds) return { kind: "fold_section" };
  if (is(state, "filter", key)) return { kind: "filter" };
  if (is(state, "view", key)) return { kind: "view" };
  if (key === "0") return { kind: "accounts", index: null };
  const index = digit(key);
  if (index >= 0 && index < state.accounts) return { kind: "accounts", index };
  return null;
};

/**
 * What `key` asks for, or null when the copy leaves it alone. `"used"` keys
 * do nothing but are not passed on. Back first, then the key list, the log,
 * the agent menu, the detail pane, the writes, and the list.
 */
export const keyCommand = (key: string, state: KeyState): KeyCommand | "used" | null => {
  // Characters belong to the filter and the comment box while they have the keyboard.
  const typing = state.typing || state.composing;
  const typed = typing && types(key);
  if (!typed && is(state, "back", key)) return { kind: "back", step: backStep(state) };
  if (state.help) return is(state, "help", key) ? { kind: "help" } : "used";
  if (typed) return null;
  if (is(state, "help", key) && !typing) return { kind: "help" };
  if (state.log !== null) return typing ? null : logKey(key, state.log, state);
  if (typing) return listKey(key, state);
  const menu = state.menu === null ? null : menuKey(key, state.menu, state);
  if (menu !== null) return menu;
  const { selected } = state;
  const inDetail =
    state.focus === "detail" && selected !== null ? detailKey(key, selected, state) : null;
  return inDetail ?? actionKey(key, state) ?? listKey(key, state);
};
