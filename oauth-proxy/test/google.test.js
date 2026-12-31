import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const origin = "https://diary.example";
const audience = "test.apps.googleusercontent.com";
const email = "author@gmail.com";
const repo = "github/repos/day-fly/my-diary";

async function fixture(t) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const key = { ...await exportJWK(publicKey), kid: "test", alg: "RS256", use: "sig" };
  const github = [];
  const bundle = await build({ entryPoints: ["google.js"], format: "esm", bundle: true, write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: "2026-02-28",
    bindings: { GOOGLE_CLIENT_ID: audience, GOOGLE_AUTHOR_EMAIL: email, ALLOWED_ORIGIN: origin, DIARY_GITHUB_TOKEN: "github-mock" },
    durableObjects: { WRITER_SESSIONS: { className: "WriterSessions", useSQLite: true } },
    async outboundService(req) {
      if (req.url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [key] });
      github.push({ url: req.url, auth: req.headers.get("Authorization"), method: req.method });
      if (req.url === "https://api.github.com/user") return Response.json({ login: "day-fly", email: "hidden" });
      if (req.url.endsWith("/my-diary-private")) return Response.json({ private: true });
      return Response.json({ permissions: { push: true } });
    },
  }));
  t.after(() => mf.dispose());
  const sign = (claims = {}) => new SignJWT({
    email, email_verified: true, sub: "original", aud: audience, iss: "https://accounts.google.com",
    exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuedAt().setJti(crypto.randomUUID()).sign(privateKey);
  const call = (path, method = "GET", token, body, from = origin) => mf.dispatchFetch("https://worker.example/google/" + path, {
    method, headers: { Origin: from, "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body && JSON.stringify(body),
  });
  const login = credential => call("session", "POST", null, { credential, remember: true });
  return { github, sign, call, login };
}

test("Google sign-in verifies the issuer, signature, audience, expiration and author before issuing a session", async t => {
  const { call, sign, login, github } = await fixture(t);
  assert.equal((await call("config", "GET", null, null, "https://elsewhere.example")).status, 403);
  const preflight = await call("github/user", "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
  assert.match(preflight.headers.get("Access-Control-Allow-Headers"), /X-GitHub-Api-Version/i);
  assert.deepEqual(await (await call("config")).json(), { clientId: audience });
  const valid = await sign();
  assert.equal((await login(valid.split(".").slice(0, 2).join(".") + ".AAAA")).status, 401);
  for (const claims of [{ iss: "elsewhere" }, { aud: "other" }, { exp: 1 }])
    assert.equal((await login(await sign(claims))).status, 401);
  for (const claims of [{ email_verified: false }, { email: "other@gmail.com" }])
    assert.equal((await login(await sign(claims))).status, 403);
  assert.equal((await login(valid)).status, 200);
  assert.equal((await login(await sign({ sub: "replacement" }))).status, 403);
  assert.equal(github.length, 0);
});

test("session proxy scopes writes, hides the GitHub token, revokes on logout and rejects replay", async t => {
  const { call, sign, login, github } = await fixture(t);
  const credential = await sign();
  const { token } = await (await login(credential)).json();
  assert.match(token, /^diary-google\./);
  assert.equal((await call("github/user")).status, 401);
  assert.equal((await call("session", "PATCH", token, { remember: false })).status, 200);
  assert.deepEqual(await (await call("github/user", "GET", token)).json(), { login: "day-fly" });
  const write = { branch: "main", content: "YWJj", message: "test" };
  for (const path of [repo + "/contents/_config.yml", repo + "/contents/_diary_drafts/test.json", repo + "/actions", "github/repos/other/other/contents/_posts/test.md"])
    assert.equal((await call(path, "PUT", token, write)).status, 403);
  const post = repo + "/contents/_posts/test.md";
  assert.equal((await call(post, "PUT", token, { ...write, branch: "other" })).status, 400);
  assert.equal(github.length, 1);
  assert.equal((await call(post, "PUT", token, write)).status, 200);
  assert.equal((await call(repo + "-private/contents/_diary_drafts/test.json", "PUT", token, write)).status, 200);
  assert.equal(github.length, 4);
  assert.ok(github.every(req => req.auth === "Bearer github-mock" && req.url.startsWith("https://api.github.com/")));
  assert.equal((await call("session", "DELETE", token)).status, 204);
  assert.equal((await call("session", "PATCH", token, { remember: true })).status, 401);
  assert.equal((await call("github/user", "GET", token)).status, 401);
  assert.equal((await login(credential)).status, 401);
});
