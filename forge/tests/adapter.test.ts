import { expect, test } from "bun:test";
import { adapterFor } from "../src/core/forges/adapter";
import { github } from "../src/core/forges/github";
import { gitlab } from "../src/core/forges/gitlab";

test("GitHub has an adapter", () => {
  expect(adapterFor("github")).toBe(github);
});

test("GitLab has an adapter", () => {
  expect(adapterFor("gitlab")).toBe(gitlab);
});

test("forgejo has none before M2", () => {
  expect(() => adapterFor("forgejo")).toThrow("no forgejo adapter before M2");
});
