import { div } from "gpui-kit";
import type { Context, Element } from "gpui-kit";
import { Textarea, h_flex, v_flex } from "gpui-base";
import type { TextareaState, Theme } from "gpui-base";
import { actionId, actionLabel } from "../core/actions";
import type { Action, ActionStatus, ActionTarget, Offers } from "../core/actions";
import { AMBER, GREEN, button } from "./style";

export interface ActionHandlers {
  readonly press: (action: Action, cx: Context) => void;
  readonly open: (cx: Context) => void;
  readonly toggleDeleteBranch: (cx: Context) => void;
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

/** The writes a row offers, beside "Open". `armed` is the `actionId` waiting for its second press. */
export function actionBar(
  target: ActionTarget | null,
  offers: Offers,
  deleteBranch: boolean,
  armed: string | null,
  handlers: ActionHandlers,
  t: Theme,
): Element {
  const pr = target?.pr ?? null;
  const buttons: Element[] = [button("forge-open", "Open  o", handlers.open, t)];
  if (pr !== null && offers.approve)
    buttons.push(actionButton({ kind: "approve", pr }, "a", armed, handlers, t));
  const { merge } = offers;
  if (pr !== null && merge !== null) {
    for (const method of merge.methods)
      buttons.push(
        actionButton(
          { kind: "merge", pr, method, deleteBranch },
          method === merge.method ? "m" : null,
          armed,
          handlers,
          t,
        ),
      );
    if (merge.canDeleteBranch)
      buttons.push(
        button(
          "forge-delete-branch",
          `${deleteBranch ? "☑" : "☐"} delete branch  d`,
          handlers.toggleDeleteBranch,
          t,
        ),
      );
  }
  if (offers.read)
    buttons.push(
      actionButton({ kind: "read", threads: target?.unread ?? [] }, "x", armed, handlers, t),
    );
  return h_flex().flex_wrap().gap(6).children(buttons);
}

/** Re-run and cancel for the job under the cursor. */
export function jobButtons(
  actions: readonly (Action | null)[],
  armed: string | null,
  handlers: ActionHandlers,
  t: Theme,
): Element | null {
  const shown = actions.flatMap((action) => (action === null ? [] : [action]));
  if (shown.length === 0) return null;
  return h_flex()
    .gap(6)
    .children(
      shown.map((action) =>
        actionButton(action, action.kind === "retry" ? "R" : "C", armed, handlers, t),
      ),
    );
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
