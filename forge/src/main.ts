import { View, div } from "gpui-kit";
import type { AsyncContext, Element } from "gpui-kit";
import { props } from "herdr";
import { parseProps } from "./core/props";
import type { ForgeProps } from "./core/props";

type ViewState =
  | { readonly kind: "booting" }
  | { readonly kind: "ready"; readonly props: ForgeProps };

export default class Forge extends View {
  state: ViewState = { kind: "booting" };

  // A tab's copy gets no `given` props, only `props()`. Read them once, here:
  // a later `props()` can answer for another copy (docs/platform.md, Props).
  override init(given: unknown, _cx: AsyncContext): void {
    const raw: unknown = given ?? props();
    this.state = { kind: "ready", props: parseProps(raw) };
  }

  override render(): Element {
    const root = div().size_full().p(16).child("forge");
    switch (this.state.kind) {
      case "booting":
        return root;
      case "ready": {
        const { select } = this.state.props;
        return select === undefined ? root : root.child(`select: ${select}`);
      }
      default:
        this.state satisfies never;
        throw new Error("unknown view state");
    }
  }
}
