import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element, FocusHandle, KeyEvent } from "gpui-kit";
import { Input, InputState, ScrollHandle, h_flex, v_flex } from "gpui-base";
import type { Theme } from "gpui-base";
import {
  appHome,
  checking,
  focused,
  nextCommand,
  props,
  run,
  settings,
  watchFolder,
  window,
} from "herdr";
import type { Config } from "./core/config";
import { pipelineRefs } from "./core/listing";
import { parseProps } from "./core/props";
import { NO_SELECTION, current, move, select } from "./core/selection";
import type { Selection } from "./core/selection";
import { detailView, listView } from "./core/view";
import type { ListInput, ListView, Row } from "./core/view";
import { sharedForge } from "./host/forge";
import { fetchCount } from "./host/herdr";
import { detail } from "./ui/detail";
import { chips, sections } from "./ui/list";

/** Under this width (logical px) the detail replaces the list instead of sitting beside it. */
const NARROW = 520;
/** Redraw at least this often, for ages and retry countdowns. */
const REDRAW_MS = 30_000;

const EXAMPLE = JSON.stringify(
  {
    accounts: [
      { id: "gh", forge: "github", host: "github.com", token_command: ["gh", "auth", "token"] },
    ],
  },
  null,
  2,
);

/** Retained UI state, which only `init` can create. */
interface Handles {
  readonly input: InputState;
  readonly focus: FocusHandle;
  readonly scroll: ScrollHandle;
}

/** What this copy shows once the config is read. A narrow copy drills down. */
type Screen = { readonly kind: "list" } | { readonly kind: "detail" };

const zoom = (): number => {
  const value = settings()["zoom"];
  return typeof value === "number" && value > 0 ? value : 1;
};

/** Shows a space: a chip click or `s` on a row checked out in one. */
const selectSpace = (id: string): void => {
  run("space.select", { id });
};

const message = (text: string, t: Theme): Element =>
  div().p(16).text_color(t.muted_foreground).child(text);

export default class Forge extends View {
  private handles: Handles | null = null;
  private screen: Screen = { kind: "list" };
  private selection: Selection = NO_SELECTION;
  /** A PR to select once the store lists it, from the `select` prop. */
  private pending: string | null = null;
  private filter = "";
  private typing = false;
  private width = Number.POSITIVE_INFINITY;
  private seenVersion = -1;
  private seenConfig = -1;
  private seenSpace: string | null = null;
  private drawnAt = 0;
  /** The `just forge dev` window: shows the fetch counter. */
  private dev = false;

  // A tab's copy gets no `given` props, only `props()`. Read them once, here:
  // a later `props()` can answer for another copy (docs/platform.md, Props).
  override init(given: unknown, cx: AsyncContext): void {
    const raw: unknown = given ?? props();
    this.pending = parseProps(raw).select ?? null;
    this.dev = appHome().endsWith("/.dev/home");
    this.handles = {
      input: this.filterInput(),
      focus: cx.focus_handle(),
      scroll: ScrollHandle.new(),
    };
    if (checking()) return;

    cx.spawn(async (task) => this.watchConfig(task));
    cx.spawn(async (task) => this.listenCommands(task));
    cx.timer.every(1000, (timer) => this.tick(timer, false));
    this.handles.focus.focus();
  }

  /** Reads forge.json, then again on each change. Ends with the copy. */
  private async watchConfig(task: AsyncContext): Promise<never> {
    const forge = sharedForge();
    await forge.reloadConfig();
    this.tick(task, false);
    for (;;) {
      const changed = await watchFolder(appHome());
      // An empty batch is a cancelled or reclaimed watch: read again, gently.
      if (changed.length === 0) await task.sleep(1000);
      if (changed.length === 0 || changed.some((path) => path.endsWith("/forge.json"))) {
        await forge.reloadConfig();
        this.tick(task, false);
      }
    }
  }

  /** Handles `forge.refresh`. Ends with the copy. */
  private async listenCommands(task: AsyncContext): Promise<never> {
    for (;;) if ((await nextCommand()) === "refresh") this.tick(task, true);
  }

  private filterInput(): InputState {
    const input = InputState.new({ placeholder: "Filter: repo, title, author, #N" });
    input.on("change", (_event, cx) => {
      this.filter = input.value();
      cx.notify();
    });
    input.on("focus", (_event, cx) => {
      this.typing = true;
      cx.notify();
    });
    input.on("blur", (_event, cx) => {
      this.typing = false;
      cx.notify();
    });
    input.on("submit", (_event, cx) => {
      this.handles?.focus.focus();
      this.openDetail(cx);
    });
    return input;
  }

  /** Marks this copy alive, polls what is due, and redraws when something changed. */
  private tick(cx: Context, force: boolean): void {
    const forge = sharedForge();
    const now = Date.now();
    const config = forge.config();
    const configChanged = forge.configVersion() !== this.seenConfig;
    this.seenConfig = forge.configVersion();
    if (config.kind === "ok") {
      const visible = window()?.visible ?? false;
      forge.poll(this, config.config, { now, visible, force: force || configChanged });
    }
    const space = focused()?.space ?? null;
    const spaceChanged = space !== this.seenSpace;
    this.seenSpace = space;
    if (
      configChanged ||
      spaceChanged ||
      forge.version() !== this.seenVersion ||
      now - this.drawnAt >= REDRAW_MS
    ) {
      cx.notify();
    }
  }

  private listInput(config: Config): ListInput {
    const forge = sharedForge();
    const spaces = forge.spaces();
    const repos = spaces.flatMap((space) => (space.repos === null ? [] : [space.repos]));
    return {
      accounts: config.accounts.map((account) => ({
        account,
        state: forge.accounts.state(account.id),
        busy: forge.accounts.busy(account.id),
      })),
      sections: config.sections,
      spaces,
      focusedSpace: focused()?.space ?? null,
      pipelines: pipelineRefs(config, repos),
      filter: this.filter,
      now: Date.now(),
    };
  }

  private narrow(): boolean {
    return this.width < NARROW;
  }

  private openDetail(cx: Context): void {
    if (this.narrow()) this.screen = { kind: "detail" };
    cx.notify();
  }

  private clearFilter(handles: Handles): void {
    handles.input.set_value("");
    this.filter = "";
    handles.focus.focus();
  }

  private keyDown(
    event: KeyEvent,
    cx: Context,
    handles: Handles,
    view: ListView,
    selected: Row | null,
  ): void {
    const moveBy = (delta: number) => {
      this.selection = move(view.rows, this.selection, delta);
    };
    const { key } = event;
    if (key === "up") moveBy(-1);
    else if (key === "down") moveBy(1);
    else if (key === "escape" && (this.typing || this.filter !== "")) this.clearFilter(handles);
    else if (key === "escape") this.screen = { kind: "list" };
    // Letters belong to the filter while it has focus.
    else if (this.typing) return;
    else if (key === "k") moveBy(-1);
    else if (key === "j") moveBy(1);
    else if (key === "enter") this.openDetail(cx);
    else if (key === "o" && selected !== null) cx.open_url(selected.url);
    else if (key === "s" && selected !== null && selected.kind !== "inbox") {
      const [space] = selected.spaces;
      if (space === undefined) return;
      selectSpace(space.id);
    } else if (key === "r") this.tick(cx, true);
    else if (key === "/") handles.input.focus();
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  override render(cx: Context): Element {
    const t = cx.theme();
    const now = Date.now();
    this.drawnAt = now;
    const forge = sharedForge();
    this.seenVersion = forge.version();
    const config = forge.config();
    const root = v_flex()
      .id("forge")
      .size_full()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .on_size_change((size, sizeCx) => {
        const width = size.width / zoom();
        if (width === this.width) return;
        this.width = width;
        sizeCx.notify();
      });
    if (this.handles === null) return root;
    switch (config.kind) {
      case "loading":
        return root.child(message("Reading forge.json…", t));
      case "missing":
        return root.child(
          v_flex()
            .p(16)
            .gap(8)
            .child(`No forge.json yet. Create ${forge.configPath}, for example:`)
            .child(
              div()
                .font_family("monospace")
                .text_size(12)
                .text_color(t.muted_foreground)
                .child(EXAMPLE),
            ),
        );
      case "invalid":
        return root.child(
          v_flex()
            .p(16)
            .gap(8)
            .child(`${forge.configPath} is not valid:`)
            .child(
              div()
                .font_family("monospace")
                .text_size(12)
                .text_color(t.destructive)
                .child(config.message),
            ),
        );
      case "ok":
        return root.child(this.main(config.config, this.handles, cx, t, now));
      default:
        config satisfies never;
        throw new Error("unknown config state");
    }
  }

  private main(config: Config, handles: Handles, cx: Context, t: Theme, now: number): Element {
    if (config.accounts.length === 0) return message("forge.json lists no accounts.", t);
    const input = this.listInput(config);
    const view = listView(input);
    if (this.pending !== null) {
      const wanted = view.rows.find((row) => row.kind === "pr" && row.key === this.pending);
      if (wanted !== undefined) {
        this.selection = select(view.rows, wanted);
        this.pending = null;
        if (this.narrow()) this.screen = { kind: "detail" };
      }
    }
    const selected = current(view.rows, this.selection);
    const pane = detail(
      selected === null ? null : detailView(input.accounts, selected, now),
      (url, clickCx) => clickCx.open_url(url),
      t,
    );
    const body =
      this.narrow() && this.screen.kind === "detail"
        ? pane
        : this.listPane(view, selected, handles, t);
    const layout = this.narrow()
      ? body
      : h_flex()
          .flex_1()
          .min_h(0)
          .child(body)
          .child(div().w(380).flex_none().h_full().border_l(1).border_color(t.border).child(pane));

    return v_flex()
      .flex_1()
      .min_h(0)
      .track_focus(handles.focus)
      .on_key_down((event, keyCx) => this.keyDown(event, keyCx, handles, view, selected))
      .child(
        h_flex()
          .p(10)
          .gap(10)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(chips(view.accounts, t))
          .child(div().flex_1())
          .when(this.dev, (el) =>
            el.child(
              div().text_size(11).text_color(t.muted_foreground).child(`fetches ${fetchCount()}`),
            ),
          ),
      )
      .child(layout);
  }

  private listPane(view: ListView, selected: Row | null, handles: Handles, t: Theme): Element {
    const click = (row: Row, cx: Context) => {
      this.selection = select(view.rows, row);
      this.openDetail(cx);
    };
    const { children, selectedChild } = sections(view, { selected, click, space: selectSpace }, t);
    if (selectedChild >= 0) handles.scroll.scroll_to_item(selectedChild);
    return v_flex()
      .flex_1()
      .min_w(0)
      .h_full()
      .child(
        h_flex()
          .mx(10)
          .my(8)
          .h(30)
          .px(8)
          .items_center()
          .rounded(6)
          .border_1()
          .border_color(this.typing ? t.ring : t.border)
          .child(Input.new(handles.input).flex_1().h_full().text_size(12.5)),
      )
      .child(
        v_flex()
          .id("forge-rows")
          .flex_1()
          .min_h(0)
          .overflow_y_scroll()
          .track_scroll(handles.scroll)
          .pb(8)
          .children(children),
      );
  }
}
