import { expect, test } from "bun:test";
import { byTime, sorted } from "../src/core/sorted";

test("byTime compares times, not text: zones and fractions differ between forges", () => {
  const times = ["2026-12-02T21:00:00+01:00", "2026-12-02T20:30:00.5Z", "2026-12-02T19:59:59Z"];
  expect(sorted([...times], byTime)).toEqual([
    "2026-12-02T19:59:59Z",
    "2026-12-02T21:00:00+01:00",
    "2026-12-02T20:30:00.5Z",
  ]);
});
