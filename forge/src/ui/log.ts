import { div } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import type { ScrollHandle, Theme } from "gpui-base";
import type { Job } from "../core/model";
import type { LogTone, LogView } from "../core/log";
import type { Keys } from "../core/keymap";
import { AMBER, button, ciMark, withKey } from "./style";

export interface LogHandlers {
  /** Kept by the copy: the pane starts at the end, where failures are. */
  readonly scroll: ScrollHandle;
  readonly back: (cx: Context) => void;
  readonly open: (url: string, cx: Context) => void;
}

function toneColor(tone: LogTone, t: Theme): Color {
  switch (tone) {
    case "error":
      return t.destructive;
    case "warning":
      return AMBER;
    case "group":
      return t.muted_foreground;
    case "plain":
      return t.foreground;
    default:
      tone satisfies never;
      throw new Error("unknown log tone");
  }
}

function body(view: LogView, handlers: LogHandlers, keys: Keys, t: Theme): Element {
  switch (view.kind) {
    case "loading":
      return div().p(12).text_size(12).text_color(t.muted_foreground).child("Reading the log…");
    case "browser":
      return v_flex()
        .p(12)
        .gap(8)
        .text_size(12)
        .child(
          div()
            .text_color(t.muted_foreground)
            .child(
              view.message === null
                ? "The forge serves no log for this job."
                : `The log could not be read: ${view.message}`,
            ),
        )
        .child(
          h_flex().child(
            button(
              "forge-log-browser",
              withKey("Open in browser", keys, "browser"),
              (cx) => handlers.open(view.url, cx),
              t,
            ),
          ),
        );
    case "text":
      return v_flex()
        .id("forge-log-lines")
        .flex_1()
        .min_h(0)
        .overflow_y_scroll()
        .track_scroll(handlers.scroll)
        .p(12)
        .font_family(t.typography.mono)
        .text_size(11.5)
        .children(
          view.lines.map((line) =>
            div()
              .text_color(toneColor(line.tone, t))
              .when(line.tone === "group", (el) => el.font_semibold())
              .child(line.text === "" ? " " : line.text),
          ),
        );
    default:
      view satisfies never;
      throw new Error("unknown log view");
  }
}

/**
 * A job's log tail, in place of the list and detail. `actions` are its
 * re-run and cancel buttons, `status` what the last of them did.
 */
export function log(
  job: Pick<Job, "name" | "state" | "url">,
  view: LogView,
  handlers: LogHandlers,
  actions: Element | null,
  status: Element | null,
  keys: Keys,
  t: Theme,
): Element {
  const mark = ciMark(job.state, t);
  return v_flex()
    .flex_1()
    .min_h(0)
    .child(
      h_flex()
        .p(10)
        .gap(8)
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .child(button("forge-log-back", withKey("← Back", keys, "back"), handlers.back, t))
        .child(div().flex_none().text_color(mark.color).child(mark.glyph))
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(job.name))
        .children(
          view.kind === "text"
            ? [
                button(
                  "forge-log-copy",
                  withKey("Copy", keys, "copy"),
                  (cx) => cx.write_to_clipboard(view.copy),
                  t,
                ),
              ]
            : [],
        )
        .children(actions === null ? [] : [actions])
        .child(
          button(
            "forge-log-open",
            withKey("Open", keys, "browser"),
            (cx) => handlers.open(job.url, cx),
            t,
          ),
        ),
    )
    .children(status === null ? [] : [div().px(12).pt(8).child(status)])
    .child(body(view, handlers, keys, t));
}
