import { div } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { Textarea, h_flex, v_flex } from "gpui-base";
import type { TextareaState, Theme } from "gpui-base";
import { JOB_ORDER, actionId, actionLabel, handoffId, mergeAction } from "../core/actions";
import { CHANGE_COMMAND, keyHint } from "../core/keymap";
import type { Keys } from "../core/keymap";
import type { Action, ActionStatus, HandoffOffer, JobActions, Offers } from "../core/actions";
import { PROMPT_LABEL } from "../core/prompts";
import type { PromptKind } from "../core/prompts";
import { prOf } from "../core/target";
import type { Target } from "../core/target";
import { AMBER, GREEN, button, withKey } from "./style";

export interface ActionHandlers {
  readonly press: (action: Action, cx: Context) => void;
  readonly open: (cx: Context) => void;
  readonly toggleDeleteBranch: (cx: Context) => void;
  /** Checks out (`null`), or starts the agent on a prompt. */
  readonly handoff: (prompt: PromptKind | null, cx: Context) => void;
  readonly toggleMenu: (cx: Context) => void;
  /** `null` when no space has the row's branch. */
  readonly openSpace: ((cx: Context) => void) | null;
}

/** A handoff's button; the status line asks the question in full. */
function handoffButton(
  prompt: PromptKind | null,
  label: string,
  armed: string | null,
  handlers: ActionHandlers,
  t: Theme,
): Element {
  const id = handoffId(prompt);
  const asking = id === armed;
  return button(
    `forge-action:${id}`,
    asking ? "Clone?" : label,
    (cx) => handlers.handoff(prompt, cx),
    t,
    asking,
  );
}

/** The prompts `g` opens: up, down, a digit or a click picks one. */
function agentMenu(
  offer: HandoffOffer,
  at: number,
  armed: string | null,
  handlers: ActionHandlers,
  t: Theme,
): Element {
  return v_flex()
    .gap(4)
    .p(6)
    .rounded(6)
    .border_1()
    .border_color(t.ring)
    .children(
      offer.prompts.map((prompt, index) =>
        div()
          .rounded(6)
          .when(index === at, (el) => el.bg(t.secondary))
          .child(
            handoffButton(prompt, `${index + 1}  ${PROMPT_LABEL[prompt]}`, armed, handlers, t),
          ),
      ),
    );
}

/** One write's button, with its key while it is the one the key presses. */
function actionButton(
  action: Action,
  key: string | null,
  armed: string | null,
  handlers: ActionHandlers,
  t: Theme,
): Element {
  const id = actionId(action);
  const asking = id === armed;
  const label = actionLabel(action, asking);
  return button(
    `forge-action:${id}`,
    key === null || asking ? label : `${label}  ${key}`,
    (cx) => handlers.press(action, cx),
    t,
    asking,
  );
}

/** What the action bar shows besides the offers. */
export interface BarState {
  readonly deleteBranch: boolean;
  /** The `actionId` waiting for its second press. */
  readonly armed: string | null;
  /** The highlighted prompt while the agent menu is open. */
  readonly menu: number | null;
  /** The keys the buttons name. */
  readonly keys: Keys;
}

/** The writes a row offers, beside "Open", and the agent menu when open. */
export function actionBar(
  target: Target | null,
  offers: Offers,
  { deleteBranch, armed, menu, keys }: BarState,
  handlers: ActionHandlers,
  t: Theme,
): Element {
  const pr = prOf(target);
  const buttons: Element[] = [
    button("forge-open", withKey("Open", keys, "browser"), handlers.open, t),
  ];
  if (handlers.openSpace !== null)
    buttons.push(
      button("forge-open-space", withKey("Open space", keys, "space"), handlers.openSpace, t),
    );
  const { handoff } = offers;
  if (handoff !== null) {
    buttons.push(handoffButton(null, withKey("Check out", keys, "checkout"), armed, handlers, t));
    if (handoff.prompts.length > 0)
      buttons.push(
        button(
          "forge-agent",
          withKey(`Agent ${menu === null ? "▸" : "▾"}`, keys, "agent"),
          handlers.toggleMenu,
          t,
        ),
      );
  }
  if (pr !== null && offers.approve)
    buttons.push(
      actionButton({ kind: "approve", pr }, keyHint(keys, "approve"), armed, handlers, t),
    );
  const { merge } = offers;
  if (pr !== null && merge !== null) {
    for (const method of merge.methods)
      buttons.push(
        actionButton(
          mergeAction(pr, merge, method, deleteBranch),
          method === merge.method ? keyHint(keys, "merge") : null,
          armed,
          handlers,
          t,
        ),
      );
    if (merge.canDeleteBranch)
      buttons.push(
        button(
          "forge-delete-branch",
          withKey(`${deleteBranch ? "☑" : "☐"} delete branch`, keys, "delete_branch"),
          handlers.toggleDeleteBranch,
          t,
        ),
      );
  }
  if (pr !== null)
    for (const change of offers.changes)
      buttons.push(
        actionButton(
          { kind: "change", pr, change },
          keyHint(keys, CHANGE_COMMAND[change.kind]),
          armed,
          handlers,
          t,
        ),
      );
  if (offers.read)
    buttons.push(
      actionButton(
        { kind: "read", threads: target?.unread ?? [] },
        keyHint(keys, "read"),
        armed,
        handlers,
        t,
      ),
    );
  const bar = h_flex().flex_wrap().gap(6).children(buttons);
  if (handoff === null || menu === null || handoff.prompts.length === 0) return bar;
  return v_flex()
    .gap(6)
    .child(bar)
    .child(agentMenu(handoff, menu, armed, handlers, t));
}

/** Start, re-run and cancel for a job or a run; `keys` is `null` where the keys act on another. */
export function jobButtons(
  actions: JobActions,
  armed: string | null,
  handlers: ActionHandlers,
  keys: Keys | null,
  t: Theme,
): Element | null {
  const shown = JOB_ORDER.flatMap((kind) => {
    const action = actions[kind];
    const hint = keys === null ? null : keyHint(keys, kind);
    return action === null ? [] : [actionButton(action, hint, armed, handlers, t)];
  });
  return shown.length === 0 ? null : h_flex().gap(6).children(shown);
}

/** The line that says what the last press did. */
export function statusLine(status: ActionStatus | null, t: Theme): Element | null {
  if (status === null) return null;
  const color =
    status.tone === "error"
      ? t.destructive
      : status.tone === "done"
        ? GREEN
        : status.tone === "prompt"
          ? AMBER
          : t.muted_foreground;
  return div().text_size(12).text_color(color).child(status.text);
}

/** The comment box under the conversation; `c` focuses it, Cmd/Ctrl-Enter sends. */
export function composer(
  box: TextareaState,
  focused: boolean,
  send: (cx: Context) => void,
  t: Theme,
): Element {
  return v_flex()
    .gap(6)
    .child(
      div()
        .p(6)
        .rounded(6)
        .border_1()
        .border_color(focused ? t.ring : t.border)
        .child(Textarea.new(box).w_full().text_size(12.5)),
    )
    .child(h_flex().child(button("forge-comment-send", "Comment  ⌘↵", send, t)));
}
