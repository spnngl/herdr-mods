import { expect, test } from "bun:test";
import { adapterFor } from "../src/core/forges/adapter";
import { forgejo } from "../src/core/forges/forgejo";
import { github } from "../src/core/forges/github";
import { gitlab } from "../src/core/forges/gitlab";

test.each([
  ["github", github],
  ["gitlab", gitlab],
  ["forgejo", forgejo],
] as const)("%s has its adapter", (forge, adapter) => {
  expect(adapterFor(forge)).toBe(adapter);
});

test.each([
  ["github", "refs/pull/12/head"],
  ["gitlab", "refs/merge-requests/12/head"],
  ["forgejo", "refs/pull/12/head"],
] as const)("%s fetches a PR's head from %s", (forge, ref) => {
  expect(adapterFor(forge).pullRef(12)).toBe(ref);
});
