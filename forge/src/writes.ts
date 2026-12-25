import type { AsyncContext, Context, Element } from "gpui-kit";
import type { Theme } from "gpui-base";
import { run } from "herdr";
import {
  CONFIRM_MS,
  IDLE,
  NO_OFFERS,
  actionStatus,
  armedFor,
  disarm,
  offers,
  press,
  settle,
} from "./core/actions";
import type {
  Action,
  ActionError,
  ActionState,
  JobActions,
  OfferInput,
  Offers,
} from "./core/actions";
import { err } from "./core/result";
import type { Result } from "./core/result";
import { DEFAULT_KEYS } from "./core/keymap";
import type { Keys } from "./core/keymap";
import type { Detail } from "./core/model";
import type { PromptKind } from "./core/prompts";
import type { Target } from "./core/target";
import { runAction } from "./host/actions";
import { actionBar, jobButtons, statusLine } from "./ui/actions";
import type { ActionHandlers } from "./ui/actions";

/** Shows a space: a chip click or `s` on a row checked out in one. */
export const selectSpace = (id: string): void => {
  run("space.select", { id });
};

type Answered = (task: AsyncContext, target: Target, action: Action, ok: boolean) => void;

/**
 * One copy's writes on its selected row: what is offered, armed or
 * running, the delete-branch box and the agent menu. Another row starts
 * afresh.
 */
export class Writes {
  actions: ActionState = IDLE;
  /** Delete the branch with the merge. */
  deleteBranch = false;
  /** The highlighted prompt while the agent menu is open. */
  menu: number | null = null;
  target: Target | null = null;
  offered: Offers = NO_OFFERS;
  /** The keys the buttons name, from forge.json. */
  keys: Keys = DEFAULT_KEYS;
  /** Called once a write answered: refresh its row, clear the comment box. */
  private readonly answered: Answered;

  constructor(answered: Answered) {
    this.answered = answered;
  }

  /** Takes the selected row's target and what it offers. */
  show(target: Target | null, input: OfferInput): void {
    if (target?.key !== this.target?.key) {
      this.deleteBranch = false;
      this.menu = null;
      this.actions = disarm(this.actions);
    }
    this.target = target;
    this.offered = offers(target, input);
    if (this.menu !== null && (this.offered.handoff?.prompts.length ?? 0) === 0) this.menu = null;
  }

  /** Arms or runs a write on the target; once it answers, `answered` follows. */
  press(action: Action, cx: Context): void {
    const { target } = this;
    if (target === null) return;
    const before = this.actions;
    const after = press(before, target.key, action, Date.now());
    this.actions = after;
    this.redrawWhenAskingEnds(cx);
    if (after.kind === "running" && before.kind !== "running")
      cx.spawn(async (task) => this.run(task, target, after.action));
    cx.notify();
  }

  /** Checks the target out, and starts the agent on `prompt` when one is given. */
  handoff(prompt: PromptKind | null, detail: Detail | null, cx: Context): void {
    const offer = this.offered.handoff;
    if (offer === null) return;
    const { subject, stack } = offer;
    this.press({ kind: "handoff", subject, prompt, detail, stack, clone: null }, cx);
  }

  /** The `actionId` waiting for its second press on the target. */
  armed(): string | null {
    const { target } = this;
    return target === null ? null : armedFor(this.actions, target.key, Date.now());
  }

  bar(url: string | null, space: string | null, detail: () => Detail | null, t: Theme): Element {
    const bar = {
      deleteBranch: this.deleteBranch,
      armed: this.armed(),
      menu: this.menu,
      keys: this.keys,
    };
    return actionBar(this.target, this.offered, bar, this.handlers(url, space, detail), t);
  }

  status(t: Theme): Element | null {
    const { target } = this;
    return target === null
      ? null
      : statusLine(actionStatus(this.actions, target.key, Date.now()), t);
  }

  /** The buttons of a job or a run; `keyed` when the keys act on it. */
  jobButtons(actions: JobActions, keyed: boolean, t: Theme): Element | null {
    return jobButtons(
      actions,
      this.armed(),
      this.handlers(null, null, () => null),
      keyed ? this.keys : null,
      t,
    );
  }

  /** Redraw once an arming runs out, so its question goes away. */
  private redrawWhenAskingEnds(cx: Context): void {
    if (this.actions.kind === "armed") cx.timer.after(CONFIRM_MS + 50, (timer) => timer.notify());
  }

  private async run(task: AsyncContext, target: Target, action: Action): Promise<void> {
    const result = await runAction(target.account, action).catch(
      (error: unknown): Result<void, ActionError> =>
        err({ kind: "local", message: error instanceof Error ? error.message : String(error) }),
    );
    this.actions = settle(this.actions, action, result, Date.now());
    this.redrawWhenAskingEnds(task);
    if (result.ok && action.kind === "handoff") this.menu = null;
    this.answered(task, target, action, result.ok);
    task.notify();
  }

  private handlers(
    url: string | null,
    space: string | null,
    detail: () => Detail | null,
  ): ActionHandlers {
    return {
      press: (action, cx) => this.press(action, cx),
      open: (cx) => {
        if (url !== null) cx.open_url(url);
      },
      toggleDeleteBranch: (cx) => {
        this.deleteBranch = !this.deleteBranch;
        cx.notify();
      },
      handoff: (prompt, cx) => this.handoff(prompt, detail(), cx),
      toggleMenu: (cx) => {
        this.menu = this.menu === null ? 0 : null;
        cx.notify();
      },
      openSpace: space === null ? null : () => selectSpace(space),
    };
  }
}
