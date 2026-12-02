import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { COPY_TIMEOUT, createStore, nextRetry } from "../src/core/store";
import type { Job } from "../src/core/store";

type Answer = Result<string, string>;

const FAILED: Answer = err("down");
const MINUTE = 60_000;

/** A store whose loads wait until the test answers them. */
function harness() {
  const calls: { key: string; answer: (answer: Answer) => Promise<void> }[] = [];
  let clock = 0;
  const store = createStore<string, string>(() => clock);
  const job = (key: string, signature = ""): Job<string, string> => ({
    key,
    signature,
    load: () =>
      new Promise((resolve) => {
        calls.push({
          key,
          answer: async (answer) => {
            resolve(answer);
            // Let the store's continuation run.
            await Bun.sleep(0);
          },
        });
      }),
  });
  const at = (now: number) => {
    clock = now;
    return { now, maxAgeMs: MINUTE, force: false };
  };
  return { store, calls, at, a: job("a"), b: job("b"), job };
}

describe("nextRetry", () => {
  test.each([
    [0, 1],
    [1, 1],
    [2, 2],
    [3, 4],
    [4, 8],
    [5, 15],
    [40, 15],
  ])("after %i failures waits %i min", (failures, minutes) => {
    expect(nextRetry(failures, 1000)).toBe(1000 + minutes * MINUTE);
  });

  test("never waits more than 15 min, never less than 1", () => {
    fc.assert(
      fc.property(fc.nat(10_000), fc.nat(1e12), (failures, now) => {
        const wait = nextRetry(failures, now) - now;
        return wait >= MINUTE && wait <= 15 * MINUTE;
      }),
    );
  });
});

describe("createStore", () => {
  test("starts in loading and loads every key once", () => {
    const { store, calls, at, a, b } = harness();
    const copy = {};
    expect(store.state("a")).toEqual({ status: "loading" });
    store.poll(copy, [a, b], at(0));
    store.poll(copy, [a, b], at(10));
    expect(calls.map((call) => call.key)).toEqual(["a", "b"]);
    expect([store.busy("a"), store.busy("b")]).toEqual([true, true]);
  });

  test("keeps the value with its time and signature, and bumps the version", async () => {
    const { store, calls, at, job } = harness();
    store.poll({}, [job("a", "s1")], at(0));
    const version = store.version;
    at(500);
    await calls[0]?.answer(ok("v"));
    expect(store.state("a")).toEqual({ status: "ok", value: "v", at: 500, signature: "s1" });
    expect(store.busy("a")).toBe(false);
    expect(store.version).toBeGreaterThan(version);
  });

  test("loads again once maxAgeMs has passed since the last load", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [a], at(MINUTE - 1));
    expect(calls).toHaveLength(1);
    store.poll(copy, [a], at(MINUTE));
    expect(calls).toHaveLength(2);
  });

  test("a job's own maxAgeMs wins over the poll's", async () => {
    const { store, calls, at, a } = harness();
    const forever = { ...a, maxAgeMs: Number.POSITIVE_INFINITY };
    const tenMinutes = { ...a, maxAgeMs: 10 * MINUTE };
    const copy = {};
    store.poll(copy, [forever], at(30 * MINUTE));
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [forever], at(90 * MINUTE));
    expect(calls).toHaveLength(1);
    store.poll(copy, [tenMinutes], at(39 * MINUTE));
    expect(calls).toHaveLength(1);
    store.poll(copy, [tenMinutes], at(40 * MINUTE));
    expect(calls).toHaveLength(2);
  });

  test("loads again at once when the signature changes", async () => {
    const { store, calls, at, job } = harness();
    const copy = {};
    store.poll(copy, [job("a", "s1")], at(0));
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [job("a", "s1")], at(1));
    expect(calls).toHaveLength(1);
    store.poll(copy, [job("a", "s2")], at(2));
    expect(calls).toHaveLength(2);
  });

  test("a changed signature skips the backoff", async () => {
    const { store, calls, at, job } = harness();
    const copy = {};
    store.poll(copy, [job("a", "s1")], at(0));
    await calls[0]?.answer(FAILED);
    store.poll(copy, [job("a", "s1")], at(1));
    expect(calls).toHaveLength(1);
    store.poll(copy, [job("a", "s2")], at(2));
    expect(calls).toHaveLength(2);
  });

  test("a forced poll loads right away, unless a load is in flight", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    store.poll(copy, [a], { ...at(1), force: true });
    expect(calls).toHaveLength(1);
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [a], { ...at(2), force: true });
    expect(calls).toHaveLength(2);
  });

  test("backs off on failures in a row and keeps the last value", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(FAILED);
    expect(store.state("a")).toEqual({
      status: "error",
      error: "down",
      last: "v",
      failures: 1,
      retryAt: 2 * MINUTE,
      signature: "",
    });
    store.poll(copy, [a], at(2 * MINUTE - 1));
    expect(calls).toHaveLength(2);
    store.poll(copy, [a], at(2 * MINUTE));
    await calls[2]?.answer(FAILED);
    expect(store.state("a")).toMatchObject({ failures: 2, retryAt: 4 * MINUTE, last: "v" });
  });

  test("has no last value when it never loaded", async () => {
    const { store, calls, at, a } = harness();
    store.poll({}, [a], at(0));
    await calls[0]?.answer(FAILED);
    expect(store.state("a")).toMatchObject({ last: null, failures: 1 });
  });

  test("a forced poll resets the backoff", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(FAILED);
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(FAILED);
    store.poll(copy, [a], { ...at(MINUTE + 1), force: true });
    await calls[2]?.answer(FAILED);
    expect(store.state("a")).toMatchObject({ failures: 1, retryAt: 2 * MINUTE + 1 });
  });

  test("a success clears the error", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(FAILED);
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(ok("v"));
    expect(store.state("a")).toEqual({ status: "ok", value: "v", at: MINUTE, signature: "" });
  });

  test("forgets keys no job names, and drops their answers", async () => {
    const { store, calls, at, a, b } = harness();
    const copy = {};
    store.poll(copy, [a, b], at(0));
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [], at(1));
    expect([store.state("a"), store.busy("b")]).toEqual([{ status: "loading" }, false]);
    const version = store.version;
    await calls[1]?.answer(ok("v"));
    expect([store.state("b"), store.version]).toEqual([{ status: "loading" }, version]);
  });

  test("leaves a live copy's flight alone", () => {
    const { store, calls, at, a } = harness();
    const first = {};
    store.poll(first, [a], at(0));
    store.tick(first, COPY_TIMEOUT);
    store.poll({}, [a], at(COPY_TIMEOUT + 1));
    expect(calls).toHaveLength(1);
  });

  test("restarts a gone copy's flight and ignores its late answer", async () => {
    const { store, calls, at, a } = harness();
    store.poll({}, [a], at(0));
    const second = {};
    store.poll(second, [a], at(COPY_TIMEOUT));
    expect(calls).toHaveLength(2);
    await calls[0]?.answer(ok("late"));
    expect(store.state("a")).toEqual({ status: "loading" });
    expect(store.busy("a")).toBe(true);
    at(COPY_TIMEOUT + 5);
    await calls[1]?.answer(ok("v"));
    expect(store.state("a")).toEqual({
      status: "ok",
      value: "v",
      at: COPY_TIMEOUT + 5,
      signature: "",
    });
  });
});
