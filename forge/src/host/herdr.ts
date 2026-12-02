import { exec } from "herdr";
import type { Exec, Fetch } from "../core/ports";
import { err, ok } from "../core/result";

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

let fetches = 0;

/** How many requests this build sent: the dev window shows it. */
export const fetchCount = (): number => fetches;

/** Herdr's `fetch` as a `Fetch`: a rejection is the error, any status a value. */
export const herdrFetch: Fetch = async ({ method, url, headers, body }) => {
  fetches += 1;
  try {
    const response = await fetch(
      url,
      body === undefined ? { method, headers } : { method, headers, body },
    );
    return ok({ status: response.status, text: await response.text() });
  } catch (error) {
    return err(message(error));
  }
};

/** Herdr's `exec` as an `Exec`: a rejection is the error, any exit a value. */
export const herdrExec: Exec = async (command, args, { on, timeout }) => {
  try {
    return ok(await exec(command, [...args], { on, timeout }));
  } catch (error) {
    return err(message(error));
  }
};
