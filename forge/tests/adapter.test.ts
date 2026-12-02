import { expect, test } from "bun:test";
import { adapterFor } from "../src/core/forges/adapter";
import { github } from "../src/core/forges/github";

test("GitHub has an adapter", () => {
  expect(adapterFor("github")).toBe(github);
});

test.each(["gitlab", "forgejo"] as const)("%s has none before M2", (forge) => {
  expect(() => adapterFor(forge)).toThrow(`no ${forge} adapter before M2`);
});
