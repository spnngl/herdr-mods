import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { numberLabel, repoKey, rollupCi } from "../src/core/model";
import type { CiState } from "../src/core/model";

const ORDER: readonly CiState[] = [
  "failure",
  "canceled",
  "running",
  "queued",
  "manual",
  "success",
  "neutral",
  "skipped",
];

describe("rollupCi", () => {
  test("gives null for no jobs", () => {
    expect(rollupCi([])).toBeNull();
  });

  test.each([
    [["success", "failure", "running"], "failure"],
    [["success", "canceled", "running"], "canceled"],
    [["success", "queued", "running"], "running"],
    [["manual", "queued"], "queued"],
    [["success", "manual"], "manual"],
    [["skipped", "success", "neutral"], "success"],
    [["skipped", "neutral"], "neutral"],
    [["skipped"], "skipped"],
  ] satisfies [CiState[], CiState][])("%p gives %s", (states, expected) => {
    expect(rollupCi(states)).toBe(expected);
  });

  test("gives the first state of the priority order present, whatever the job order", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...ORDER), { minLength: 1 }), (states) => {
        expect(rollupCi(states)).toBe(ORDER.find((s) => states.includes(s)) ?? null);
      }),
    );
  });
});

test("repoKey", () => {
  expect(repoKey({ host: "gitlab.example.io:8443", path: "a/b/c" })).toBe(
    "gitlab.example.io:8443/a/b/c",
  );
});

describe("numberLabel", () => {
  test.each([
    ["github", "#12"],
    ["gitlab", "!12"],
    ["forgejo", "#12"],
  ] as const)("%s writes %s", (forge, label) => {
    expect(numberLabel({ forge, number: 12 })).toBe(label);
  });
});
