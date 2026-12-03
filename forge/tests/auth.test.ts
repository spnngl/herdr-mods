import { describe, expect, test } from "bun:test";
import { createTokens } from "../src/core/auth";
import type { Exec, ExecOutput } from "../src/core/ports";
import { err, ok } from "../src/core/result";
import type { Result } from "../src/core/result";
import { account } from "./accounts";

const gh = account("gh", { tokenCommand: ["pass", "show", "gh"] });

/** An `Exec` that answers from `replies` in order and records its calls. */
function fakeExec(...replies: Result<ExecOutput, string>[]) {
  const calls: { command: string; args: readonly string[]; on: string | null; timeout: number }[] =
    [];
  const exec: Exec = async (command, args, { on, timeout }) => {
    calls.push({ command, args, on, timeout });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("no reply left");
    return reply;
  };
  return { exec, calls };
}

const printed = (stdout: string, code = 0, stderr = ""): Result<ExecOutput, string> =>
  ok({ code, stdout, stderr });

describe("token", () => {
  test("runs token_command locally with a 10 s timeout, and trims", async () => {
    const { exec, calls } = fakeExec(printed("  secret-1\n"));
    expect(await createTokens(exec, Date.now).token(gh)).toEqual(ok("secret-1"));
    expect(calls).toEqual([{ command: "pass", args: ["show", "gh"], on: null, timeout: 10_000 }]);
  });

  test("runs the command once for concurrent and later calls", async () => {
    const { exec, calls } = fakeExec(printed("secret-1"));
    const tokens = createTokens(exec, Date.now);
    const all = await Promise.all([tokens.token(gh), tokens.token(gh)]);
    expect([...all, await tokens.token(gh)]).toEqual([
      ok("secret-1"),
      ok("secret-1"),
      ok("secret-1"),
    ]);
    expect(calls).toHaveLength(1);
  });

  test("gives up on a load that never answers, and ignores it if it does", async () => {
    const held: { answer?: (reply: Result<ExecOutput, string>) => void } = {};
    const lost = new Promise<Result<ExecOutput, string>>((resolve) => {
      held.answer = resolve;
    });
    const replies = [lost, Promise.resolve(printed("secret-2"))];
    let calls = 0;
    const exec: Exec = () => {
      calls += 1;
      return replies.shift() ?? Promise.reject(new Error("no reply left"));
    };
    let clock = 0;
    const tokens = createTokens(exec, () => clock);
    const first = tokens.token(gh);
    clock = 14_999;
    expect(tokens.token(gh)).toBe(first);
    expect(calls).toBe(1);
    clock = 15_000;
    expect(await tokens.token(gh)).toEqual(ok("secret-2"));
    held.answer?.(printed("secret-1"));
    expect(await first).toEqual(ok("secret-1"));
    clock = 100_000;
    expect(await tokens.token(gh)).toEqual(ok("secret-2"));
    expect(calls).toBe(2);
  });

  test("reruns the command after invalidate", async () => {
    const { exec } = fakeExec(printed("secret-1"), printed("secret-2"));
    const tokens = createTokens(exec, Date.now);
    await tokens.token(gh);
    tokens.invalidate(gh.id, "secret-1");
    expect(await tokens.token(gh)).toEqual(ok("secret-2"));
  });

  test("keeps one token per account", async () => {
    const { exec } = fakeExec(printed("secret-1"), printed("secret-2"));
    const tokens = createTokens(exec, Date.now);
    expect(await tokens.token(gh)).toEqual(ok("secret-1"));
    expect(await tokens.token(account("other"))).toEqual(ok("secret-2"));
    expect(await tokens.token(gh)).toEqual(ok("secret-1"));
  });

  test.each([
    [
      "a non-zero exit",
      printed("", 1, "gh: not logged in\n"),
      { exit: 1, stderr: "gh: not logged in" },
    ],
    ["empty output", printed(" \n", 0, ""), { exit: 0, stderr: "" }],
    [
      "a timeout",
      err("pass took longer than 10 s and was stopped"),
      { exit: null, stderr: "pass took longer than 10 s and was stopped" },
    ],
    [
      "a missing program",
      err("cannot run pass: No such file"),
      { exit: null, stderr: "cannot run pass: No such file" },
    ],
  ])("fails with auth_command on %s, and retries next time", async (_name, reply, expected) => {
    const { exec, calls } = fakeExec(reply, printed("secret-1"));
    const tokens = createTokens(exec, Date.now);
    expect(await tokens.token(gh)).toEqual(err({ kind: "auth_command", ...expected }));
    expect(await tokens.token(gh)).toEqual(ok("secret-1"));
    expect(calls).toHaveLength(2);
  });

  test("keeps what a failing command printed out of stderr", async () => {
    const { exec } = fakeExec(printed("leaked", 2, "bad leaked token"));
    expect(await createTokens(exec, Date.now).token(gh)).toEqual(
      err({ kind: "auth_command", exit: 2, stderr: "bad *** token" }),
    );
  });

  test("forgets only the rejected token: many 401s rerun the command once", async () => {
    const { exec, calls } = fakeExec(printed("secret-1"), printed("secret-2"));
    const tokens = createTokens(exec, Date.now);
    await tokens.token(gh);
    tokens.invalidate(gh.id, "secret-1");
    const fresh = tokens.token(gh);
    tokens.invalidate(gh.id, "secret-1");
    expect(await fresh).toEqual(ok("secret-2"));
    tokens.invalidate(gh.id, "secret-1");
    expect(await tokens.token(gh)).toEqual(ok("secret-2"));
    expect(calls).toHaveLength(2);
  });

  test("refuses output that is more than a token", async () => {
    const { exec } = fakeExec(printed("warning: old version\nsecret-1"));
    expect(await createTokens(exec, Date.now).token(gh)).toEqual(
      err({ kind: "auth_command", exit: 0, stderr: "it printed more than a token" }),
    );
  });
});

describe("redact", () => {
  test("replaces every token seen, even after invalidate", async () => {
    const { exec } = fakeExec(printed("secret-1"), printed("secret-2"));
    const tokens = createTokens(exec, Date.now);
    await tokens.token(gh);
    tokens.invalidate(gh.id, "secret-1");
    await tokens.token(gh);
    expect(tokens.redact("a secret-1 b secret-2 c secret-1")).toBe("a *** b *** c ***");
  });

  test("leaves text alone before any token", () => {
    expect(createTokens(fakeExec().exec, Date.now).redact("secret-1")).toBe("secret-1");
  });

  test("redacts a later command's stderr", async () => {
    const { exec } = fakeExec(printed("secret-1"), printed("", 1, "rejected secret-1"));
    const tokens = createTokens(exec, Date.now);
    await tokens.token(gh);
    expect(await tokens.token(account("other"))).toEqual(
      err({ kind: "auth_command", exit: 1, stderr: "rejected ***" }),
    );
  });
});
