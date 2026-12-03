// The core's ports on Bun, for the scripts.
import type { Exec, Fetch, HttpRequest } from "../src/core/ports";
import { err, ok } from "../src/core/result";

export const exec: Exec = async (command, args, { timeout }) => {
  const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe", timeout });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return ok({ code, stdout, stderr });
};

/** Bun's fetch, then `seen` with the request; never the headers, which carry the token. */
export const fetchThen =
  (seen: (request: HttpRequest, status: number, text: string) => void): Fetch =>
  async (request) => {
    try {
      const response = await globalThis.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body === undefined ? {} : { body: request.body }),
      });
      const text = await response.text();
      seen(request, response.status, text);
      return ok({ status: response.status, text });
    } catch (error) {
      return err(String(error));
    }
  };
