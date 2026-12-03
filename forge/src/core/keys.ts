import { JOB_KEYS, jobActions, mergeAction } from "./actions";
import type { Action, ActionState, Offers } from "./actions";
import { prOf } from "./target";
import type { Target } from "./target";
import type { JobView } from "./detail";
import type { Job, PrKey } from "./model";
import type { PromptKind } from "./prompts";
import type { Row } from "./view";

/** Where the keys go. In the detail pane, up and down move through the jobs. */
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
  /** The detail pane's jobs, in their shown order. */
  readonly jobs: readonly JobView[];
  /** The job the detail pane's cursor is on. */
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
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cursor"; readonly id: string | null }
  | { readonly kind: "menu"; readonly at: number | null }
  | { readonly kind: "press"; readonly action: Action }
  /** Check out, and start the agent on `prompt`; `at` is the menu entry picked. */
  | { readonly kind: "handoff"; readonly prompt: PromptKind | null; readonly at: number | null }
  | { readonly kind: "delete_branch" }
  | { readonly kind: "comment" }
  | { readonly kind: "open"; readonly url: string }
  | { readonly kind: "pick_job"; readonly job: JobView }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "reload_log" }
  | { readonly kind: "enter_detail" }
  | { readonly kind: "open_detail" }
  | { readonly kind: "space"; readonly id: string }
  | { readonly kind: "refresh" }
  /** Folds or unfolds the stack whose bottom PR is `root`; the selection moves to `row`. */
  | { readonly kind: "fold"; readonly root: PrKey; readonly row: string }
  | { readonly kind: "filter" }
  | { readonly kind: "help" }
  /** Shows only the account at `index` in the header, or every account when `null`. */
  | { readonly kind: "accounts"; readonly index: number | null };

/**
 * The key as typed: with shift, the character it types (`?` for Shift-/),
 * else the key upper-cased. Shift+r arrives as "r" with shift on some
 * keyboards, "R" on others.
 */
export const keyName = (key: string, shift: boolean, char = ""): string => {
  if (!shift || key.length !== 1) return key;
  return char.length === 1 ? char : key.toUpperCase();
};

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

const UP = new Set(["up", "k"]);
const DOWN = new Set(["down", "j"]);

/** `P`, `R` and `C` on a job. A job key with nothing to do still counts as used. */
const jobKey = (key: string, job: Job, state: KeyState): KeyCommand | "used" | null => {
  const kind = JOB_KEYS.find(([, name]) => name === key)?.[0];
  if (state.target === null || kind === undefined) return null;
  const action = jobActions(job)[kind];
  return action === null ? "used" : { kind: "press", action };
};

/** Keys while the agent menu is open: up, down, a digit, Enter. */
const menuKey = (key: string, at: number, state: KeyState): KeyCommand | null => {
  const prompts = state.offered.handoff?.prompts ?? [];
  if (prompts.length === 0) return null;
  if (UP.has(key)) return { kind: "menu", at: Math.max(at - 1, 0) };
  if (DOWN.has(key)) return { kind: "menu", at: Math.min(at + 1, prompts.length - 1) };
  const index = key === "enter" ? at : /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  const prompt = prompts[index];
  return prompt === undefined ? null : { kind: "handoff", prompt, at: index };
};

/** Keys while a log is open. */
const logKey = (key: string, log: LogKeys, state: KeyState): KeyCommand | "used" | null => {
  if (key === "c" && log.copy !== null) return { kind: "copy", text: log.copy };
  if (key === "o") return { kind: "open", url: log.job.url };
  if (key === "r") return { kind: "reload_log" };
  return jobKey(key, log.job, state);
};

/** Keys while the detail pane has the keyboard: up and down go through the jobs. */
const detailKey = (key: string, selected: Row, state: KeyState): KeyCommand | "used" | null => {
  const { jobs } = state;
  const at = jobs.findIndex((job) => job.id === state.cursor);
  const cursor = jobs[at] ?? null;
  const moveBy = (delta: number): KeyCommand => ({
    kind: "cursor",
    id: jobs[Math.min(Math.max(at + delta, 0), jobs.length - 1)]?.id ?? null,
  });
  if (UP.has(key)) return moveBy(-1);
  if (DOWN.has(key)) return moveBy(1);
  if (key === "enter" && cursor !== null) return { kind: "pick_job", job: cursor };
  if (key === "o") return { kind: "open", url: cursor?.url ?? selected.url };
  const job = state.fetched.find((fetched) => fetched.id === cursor?.id);
  return job === undefined ? null : jobKey(key, job, state);
};

/** The writes on the selected row: approve, merge, check out, agent menu, delete branch, mark read, comment. */
const actionKey = (key: string, state: KeyState): KeyCommand | null => {
  const { target, offered, actions } = state;
  if (target === null) return null;
  const pr = prOf(target);
  const { merge, handoff } = offered;
  if (key === "a" && pr !== null && offered.approve)
    return { kind: "press", action: { kind: "approve", pr } };
  if (key === "m" && pr !== null && merge !== null) {
    // A second `m` runs the merge it armed, whichever method was clicked.
    const armed =
      actions.kind === "armed" && actions.target === target.key && actions.action.kind === "merge"
        ? actions.action
        : null;
    const action = armed ?? mergeAction(pr, merge, merge.method, state.deleteBranch);
    return { kind: "press", action };
  }
  if (key === "w" && handoff !== null) return { kind: "handoff", prompt: null, at: null };
  if (key === "g" && (handoff?.prompts.length ?? 0) > 0)
    return { kind: "menu", at: state.menu === null ? 0 : null };
  if (key === "d" && merge?.canDeleteBranch === true) return { kind: "delete_branch" };
  if (key === "x" && offered.read)
    return { kind: "press", action: { kind: "read", threads: target.unread } };
  if (key === "c" && offered.comment) return { kind: "comment" };
  return null;
};

/** Keys on the list. Up and down move it even while the filter has the keyboard. */
const listKey = (key: string, state: KeyState): KeyCommand | null => {
  const { selected } = state;
  if (key === "up" && !state.composing) return { kind: "move", delta: -1 };
  if (key === "down" && !state.composing) return { kind: "move", delta: 1 };
  if (state.typing || state.composing) return null;
  if (key === "tab" && state.focus === "detail") return { kind: "back", step: "leave_detail" };
  if (key === "tab" && selected !== null && selected.kind !== "inbox")
    return { kind: "enter_detail" };
  if (key === "k") return { kind: "move", delta: -1 };
  if (key === "j") return { kind: "move", delta: 1 };
  if (key === "enter") return { kind: "open_detail" };
  if (key === "o" && selected !== null) return { kind: "open", url: selected.url };
  const space = selected === null || selected.kind === "inbox" ? undefined : selected.spaces[0];
  if (key === "s" && space !== undefined) return { kind: "space", id: space.id };
  if (key === "r") return { kind: "refresh" };
  if (key === "z" && selected?.kind === "pr" && selected.stack !== null)
    return { kind: "fold", root: selected.stack.root, row: selected.stack.rootRow };
  if (key === "/") return { kind: "filter" };
  if (key === "0") return { kind: "accounts", index: null };
  const index = /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  if (index >= 0 && index < state.accounts) return { kind: "accounts", index };
  return null;
};

/**
 * What `key` asks for, or null when the copy leaves it alone. `"used"` keys
 * do nothing but are not passed on. Esc first, then the key list, the log,
 * the agent menu, the detail pane, the writes, and the list.
 */
export const keyCommand = (key: string, state: KeyState): KeyCommand | "used" | null => {
  if (key === "escape") return { kind: "back", step: backStep(state) };
  if (state.help) return key === "?" ? { kind: "help" } : "used";
  // Letters belong to the filter and the comment box while they have the keyboard.
  const typing = state.typing || state.composing;
  if (key === "?" && !typing) return { kind: "help" };
  if (state.log !== null) return typing ? null : logKey(key, state.log, state);
  if (typing) return listKey(key, state);
  const menu = state.menu === null ? null : menuKey(key, state.menu, state);
  if (menu !== null) return menu;
  const { selected } = state;
  const inDetail =
    state.focus === "detail" && selected !== null ? detailKey(key, selected, state) : null;
  return inDetail ?? actionKey(key, state) ?? listKey(key, state);
};
