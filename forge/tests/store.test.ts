import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { Account, ForgeError, Listing } from "../src/core/model";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { COPY_TIMEOUT, createStore, nextRetry } from "../src/core/store";
import { account } from "./accounts";

type Answer = Result<Omit<Listing, "at">, ForgeError>;

const EMPTY: Omit<Listing, "at"> = { prs: [], inbox: [] };
const FAILED: Answer = err({ kind: "network", message: "down" });
const MINUTE = 60_000;

/** A store whose listings wait until the test answers them. */
function harness() {
  const calls: { account: Account; answer: (answer: Answer) => Promise<void> }[] = [];
  let clock = 0;
  const store = createStore({
    list: (target) =>
      new Promise((resolve) => {
        calls.push({
          account: target,
          answer: async (answer) => {
            resolve(answer);
            // Let the store's continuation run.
            await Bun.sleep(0);
          },
        });
      }),
    now: () => clock,
  });
  const at = (now: number) => {
    clock = now;
    return { now, pollMs: MINUTE, force: false };
  };
  return { store, calls, at };
}

const a = account("a");
const b = account("b");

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
  test("starts in loading and lists every account once", () => {
    const { store, calls, at } = harness();
    const copy = {};
    expect(store.state(a.id)).toEqual({ status: "loading" });
    store.poll(copy, [a, b], at(0));
    store.poll(copy, [a, b], at(10));
    expect(calls.map((call) => call.account.id)).toEqual([a.id, b.id]);
    expect([store.busy(a.id), store.busy(b.id)]).toEqual([true, true]);
  });

  test("keeps the listing with its time, and bumps the version", async () => {
    const { store, calls, at } = harness();
    store.poll({}, [a], at(0));
    const version = store.version;
    at(500);
    await calls[0]?.answer(ok(EMPTY));
    expect(store.state(a.id)).toEqual({ status: "ok", listing: { ...EMPTY, at: 500 } });
    expect(store.busy(a.id)).toBe(false);
    expect(store.version).toBeGreaterThan(version);
  });

  test("lists again once pollMs has passed since the last listing", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(ok(EMPTY));
    store.poll(copy, [a], at(MINUTE - 1));
    expect(calls).toHaveLength(1);
    store.poll(copy, [a], at(MINUTE));
    expect(calls).toHaveLength(2);
  });

  test("a forced poll lists right away, unless a listing is in flight", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    store.poll(copy, [a], { ...at(1), force: true });
    expect(calls).toHaveLength(1);
    await calls[0]?.answer(ok(EMPTY));
    store.poll(copy, [a], { ...at(2), force: true });
    expect(calls).toHaveLength(2);
  });

  test("backs off on failures in a row and keeps the last listing", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(ok(EMPTY));
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(FAILED);
    expect(store.state(a.id)).toEqual({
      status: "error",
      error: { kind: "network", message: "down" },
      last: { ...EMPTY, at: 0 },
      failures: 1,
      retryAt: 2 * MINUTE,
    });
    store.poll(copy, [a], at(2 * MINUTE - 1));
    expect(calls).toHaveLength(2);
    store.poll(copy, [a], at(2 * MINUTE));
    await calls[2]?.answer(FAILED);
    expect(store.state(a.id)).toMatchObject({ failures: 2, retryAt: 4 * MINUTE, last: { at: 0 } });
  });

  test("has no last listing when it never listed", async () => {
    const { store, calls, at } = harness();
    store.poll({}, [a], at(0));
    await calls[0]?.answer(FAILED);
    expect(store.state(a.id)).toMatchObject({ last: null, failures: 1 });
  });

  test("a forced poll resets the backoff", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(FAILED);
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(FAILED);
    store.poll(copy, [a], { ...at(MINUTE + 1), force: true });
    await calls[2]?.answer(FAILED);
    expect(store.state(a.id)).toMatchObject({ failures: 1, retryAt: 2 * MINUTE + 1 });
  });

  test("a success clears the error", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a], at(0));
    await calls[0]?.answer(FAILED);
    store.poll(copy, [a], at(MINUTE));
    await calls[1]?.answer(ok(EMPTY));
    expect(store.state(a.id)).toEqual({ status: "ok", listing: { ...EMPTY, at: MINUTE } });
  });

  test("forgets accounts that left the config, and drops their answers", async () => {
    const { store, calls, at } = harness();
    const copy = {};
    store.poll(copy, [a, b], at(0));
    await calls[0]?.answer(ok(EMPTY));
    store.poll(copy, [], at(1));
    expect([store.state(a.id), store.busy(b.id)]).toEqual([{ status: "loading" }, false]);
    const version = store.version;
    await calls[1]?.answer(ok(EMPTY));
    expect([store.state(b.id), store.version]).toEqual([{ status: "loading" }, version]);
  });

  test("leaves a live copy's flight alone", () => {
    const { store, calls, at } = harness();
    const first = {};
    store.poll(first, [a], at(0));
    store.tick(first, COPY_TIMEOUT);
    store.poll({}, [a], at(COPY_TIMEOUT + 1));
    expect(calls).toHaveLength(1);
  });

  test("restarts a gone copy's flight and ignores its late answer", async () => {
    const { store, calls, at } = harness();
    store.poll({}, [a], at(0));
    const second = {};
    store.poll(second, [a], at(COPY_TIMEOUT));
    expect(calls).toHaveLength(2);
    await calls[0]?.answer(ok({ prs: [], inbox: [] }));
    expect(store.state(a.id)).toEqual({ status: "loading" });
    expect(store.busy(a.id)).toBe(true);
    at(COPY_TIMEOUT + 5);
    await calls[1]?.answer(ok(EMPTY));
    expect(store.state(a.id)).toEqual({
      status: "ok",
      listing: { ...EMPTY, at: COPY_TIMEOUT + 5 },
    });
  });
});
