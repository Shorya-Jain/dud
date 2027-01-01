// The production GitHub verifier gives the correct error for each cause.
// A fake fetch stands in for GitHub. No request leaves this computer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubVerifier } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
import { ApiError, message } from "../src/http.ts";

const ENV = { GITHUB_CLIENT_ID: "Ov23test", GITHUB_CLIENT_SECRET: "a".repeat(40) } as unknown as Env;
const USER = { id: 7, login: "octo", created_at: "2020-01-01T00:00:00Z" };

// check: status of the token check. user: status of the user read. Records the URLs.
function fakeGithub(check: number, user = 200, calls: string[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (String(url).endsWith("/user")) return new Response(JSON.stringify(USER), { status: user });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return new Response("{}", { status: check });
  }) as typeof fetch;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
  return "no error";
}

// The verifier writes to console.error for the registry owner. Keep the test output clean.
const quiet = <T>(f: () => Promise<T>) => async () => {
  const orig = console.error;
  console.error = () => {};
  try {
    return await f();
  } finally {
    console.error = orig;
  }
};

test("login: a valid token gives the user and revokes the GitHub token", quiet(async () => {
  const calls: string[] = [];
  const u = await githubVerifier(ENV, "tok", fakeGithub(200, 200, calls));
  assert.deepEqual(u, { id: 7, login: "octo", created_at: "2020-01-01T00:00:00Z" });
  assert.ok(calls.some((c) => c.startsWith("DELETE ")));
}));

test("login: an empty client secret is a registry setup error, and GitHub gets no request", quiet(async () => {
  const calls: string[] = [];
  const env = { ...ENV, GITHUB_CLIENT_SECRET: "" } as Env;
  assert.equal(await code(githubVerifier(env, "tok", fakeGithub(200, 200, calls))), "login_setup");
  assert.equal(calls.length, 0);
}));

test("login: GitHub rejects the app credentials (401) gives a registry setup error", quiet(async () => {
  assert.equal(await code(githubVerifier(ENV, "tok", fakeGithub(401))), "login_setup");
}));

test("login: GitHub rejects the token (404) gives null, so the user gets github_failed", quiet(async () => {
  assert.equal(await githubVerifier(ENV, "tok", fakeGithub(404)), null);
  assert.equal(await githubVerifier(ENV, "tok", fakeGithub(200, 401)), null);
}));

test("login: GitHub limits or errors give github_unavailable", quiet(async () => {
  for (const s of [403, 429, 500, 502]) {
    assert.equal(await code(githubVerifier(ENV, "tok", fakeGithub(s))), "github_unavailable", `check ${s}`);
    assert.equal(await code(githubVerifier(ENV, "tok", fakeGithub(200, s))), "github_unavailable", `user ${s}`);
  }
  const down = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
  assert.equal(await code(githubVerifier(ENV, "tok", down)), "github_unavailable");
}));

test("login: the messages do not blame GitHub for a registry problem", () => {
  assert.doesNotMatch(message("github_failed"), /GitHub did not accept/);
  assert.match(message("login_setup"), /not on your computer/);
});
