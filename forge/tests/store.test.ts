import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import {
  COPY_TIMEOUT,
  FLIGHT_TIMEOUT,
  FORCED_TIMEOUT,
  createStore,
  nextRetry,
} from "../src/core/store";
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

  test("shows a seeded value until its key loads, and loads it as its signature says", async () => {
    const { store, calls, at, a, job } = harness();
    store.seed("a", "cached", -5, "old");
    store.seed("b", "cached", -5, "");
    expect(store.state("a")).toEqual({ status: "ok", value: "cached", at: -5, signature: "old" });
    store.poll({}, [a, job("b")], at(0));
    expect(calls.map((call) => call.key)).toEqual(["a"]);
    expect(store.state("a")).toMatchObject({ value: "cached" });
    await calls[0]?.answer(ok("v"));
    expect(store.state("a")).toMatchObject({ value: "v" });
  });

  test("a seed never replaces what a key has", async () => {
    const { store, calls, at, a } = harness();
    store.poll({}, [a], at(0));
    await calls[0]?.answer(ok("v"));
    const version = store.version;
    store.seed("a", "cached", -5, "");
    expect([store.state("a"), store.version]).toEqual([
      { status: "ok", value: "v", at: 0, signature: "" },
      version,
    ]);
  });

  test("starts background jobs only while there is room, and keeps those waiting", async () => {
    const { store, calls, at, job } = harness();
    const copy = {};
    const ahead = (key: string) => ({ ...job(key), background: true });
    const jobs = [job("now"), ahead("a"), ahead("b"), ahead("c")];
    store.poll(copy, jobs, { ...at(0), background: 1 });
    expect(calls.map((call) => call.key)).toEqual(["now", "a"]);
    store.poll(copy, jobs, { ...at(1), background: 1 });
    expect(calls).toHaveLength(2);
    await calls[1]?.answer(ok("v"));
    store.poll(copy, jobs, { ...at(2), background: 1 });
    expect(calls.map((call) => call.key)).toEqual(["now", "a", "b"]);
    store.poll(copy, jobs, { ...at(3), background: 0 });
    expect([store.state("a").status, store.busy("b"), store.state("c").status]).toEqual([
      "ok",
      true,
      "loading",
    ]);
  });

  test("a background flight whose copy is gone leaves room", () => {
    const { store, calls, at, job } = harness();
    const ahead = (key: string) => ({ ...job(key), background: true });
    store.poll({}, [ahead("a"), ahead("b")], { ...at(0), background: 1 });
    store.poll({}, [ahead("a"), ahead("b")], { ...at(COPY_TIMEOUT), background: 1 });
    expect(calls.map((call) => call.key)).toEqual(["a", "a"]);
  });

  test("restarts a live copy's flight that never answers", async () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    // Late in the clock: a flight's age is a difference.
    const start = 100 * FLIGHT_TIMEOUT;
    store.poll(copy, [a], at(start));
    store.poll(copy, [a], at(start + FLIGHT_TIMEOUT - 1));
    expect(calls).toHaveLength(1);
    store.poll(copy, [a], at(start + FLIGHT_TIMEOUT));
    expect(calls).toHaveLength(2);
    await calls[0]?.answer(ok("late"));
    expect(store.busy("a")).toBe(true);
    await calls[1]?.answer(ok("v"));
    expect(store.state("a")).toMatchObject({ status: "ok", value: "v" });
  });

  test("a forced poll restarts a flight that a fetch would have given up on", () => {
    const { store, calls, at, a } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    store.poll(copy, [a], { ...at(FORCED_TIMEOUT - 1), force: true });
    store.poll(copy, [a], at(FORCED_TIMEOUT));
    expect(calls).toHaveLength(1);
    store.poll(copy, [a], { ...at(FORCED_TIMEOUT), force: true });
    expect(calls).toHaveLength(2);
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

  test("commits only the answer it keeps", async () => {
    const { store, calls, at, job } = harness();
    const kept: string[] = [];
    const a = { ...job("a"), commit: (value: string) => kept.push(value) };
    store.poll({}, [a], at(0));
    store.poll({}, [a], at(COPY_TIMEOUT));
    await calls[0]?.answer(ok("late"));
    await calls[1]?.answer(ok("v"));
    expect(kept).toEqual(["v"]);
  });

  test("a commit that throws still leaves the value in, and the version moved", async () => {
    const { store, calls, at, job } = harness();
    const a = {
      ...job("a"),
      commit: () => {
        throw new Error("bug");
      },
    };
    store.poll({}, [a], at(0));
    const version = store.version;
    await calls[0]?.answer(ok("v"));
    expect(store.state("a")).toMatchObject({ status: "ok", value: "v" });
    expect(store.version).toBe(version + 1);
  });

  test("a load that throws frees its key, and waits a minute before it runs again", async () => {
    const { store, at } = harness();
    let runs = 0;
    const crash = {
      key: "a",
      signature: "",
      load: async (): Promise<Answer> => {
        runs += 1;
        throw new Error("bug");
      },
    };
    const copy = {};
    store.poll(copy, [crash], at(0));
    await Bun.sleep(0);
    expect(store.busy("a")).toBe(false);
    store.poll(copy, [crash], at(MINUTE - 1));
    expect(runs).toBe(1);
    store.poll(copy, [crash], at(MINUTE));
    await Bun.sleep(0);
    expect(runs).toBe(2);
    store.poll(copy, [crash], { ...at(MINUTE + 1), force: true });
    await Bun.sleep(0);
    expect(runs).toBe(3);
    store.poll(copy, [], at(MINUTE + 2));
    store.poll(copy, [crash], at(MINUTE + 2));
    expect(runs).toBe(4);
  });

  test("a load that recovers clears the wait, and a stale crash leaves the new load be", async () => {
    const { store, calls, at, job } = harness();
    let crash = true;
    const flaky = {
      ...job("a"),
      load: async (): Promise<Answer> => {
        if (crash) throw new Error("bug");
        return job("a").load();
      },
    };
    const copy = {};
    const before = store.version;
    store.poll(copy, [flaky], at(0));
    await Bun.sleep(0);
    expect(store.version).toBe(before + 2);
    crash = false;
    store.poll(copy, [flaky], { ...at(1), force: true });
    await calls[0]?.answer(ok("v"));
    store.poll(copy, [{ ...flaky, signature: "new" }], at(2));
    expect(store.busy("a")).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("a gone copy's load that throws late leaves the new one in flight", async () => {
    const { store, at, job } = harness();
    const fails: ((error: Error) => void)[] = [];
    const first = {
      ...job("a"),
      load: () => new Promise<Answer>((_, reject) => fails.push(reject)),
    };
    store.poll({}, [first], at(0));
    store.poll({}, [job("a")], at(COPY_TIMEOUT));
    fails[0]?.(new Error("bug"));
    await Bun.sleep(0);
    expect(store.busy("a")).toBe(true);
  });
});
