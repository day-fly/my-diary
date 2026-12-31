import { createRemoteJWKSet, errors, jwtVerify } from "jose";

const keys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const hour = 3600000;
const owner = "day-fly";
const publicRepo = "my-diary";
const privateRepo = "my-diary-private";

function json(status, body) {
  return Response.json(body, { status });
}
async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

// One Durable Object per configured author. Only the Worker can call it.
// Pin the Google subject on first verified sign-in, even if an address is reassigned.
export class WriterSessions {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS author (subject TEXT PRIMARY KEY)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (proof TEXT PRIMARY KEY, id TEXT UNIQUE, created INTEGER, expires INTEGER)");
  }
  async fetch(request) {
    const { proof, subject, id, remember } = await request.json();
    const now = Date.now();
    this.sql.exec("DELETE FROM sessions WHERE expires <= ?", now);
    if (request.method === "POST") {
      const [author] = this.sql.exec("SELECT subject FROM author");
      if (author && author.subject !== subject) return new Response(null, { status: 403 });
      if (!author) this.sql.exec("INSERT INTO author VALUES (?)", subject);
      // Keep used proofs until well after the Google credential expires, including on logout.
      const expires = now + (remember ? 30 * 24 : 12) * hour;
      const result = this.sql.exec("INSERT OR IGNORE INTO sessions VALUES (?, ?, ?, ?)", proof, id, now, expires);
      return new Response(null, { status: result.rowsWritten ? 201 : 401 });
    }
    if (request.method === "DELETE") {
      this.sql.exec("UPDATE sessions SET id = NULL WHERE id = ?", id);
      return new Response(null, { status: 204 });
    }
    const [session] = this.sql.exec("SELECT created FROM sessions WHERE id = ?", id);
    if (session && request.method === "PATCH") {
      const limit = session.created + 30 * 24 * hour;
      this.sql.exec("UPDATE sessions SET expires = ? WHERE id = ?", remember ? limit : Math.min(limit, now + 12 * hour), id);
    }
    return new Response(null, { status: session ? 200 : 401 });
  }
}

async function authenticate(request, env, sessions, jwks) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) return json(415, {});
  const data = await request.json().catch(() => null);
  if (typeof data?.credential !== "string" || data.credential.length > 8192) return json(400, {});
  let payload;
  try {
    ({ payload } = await jwtVerify(data.credential, jwks, {
      algorithms: ["RS256"], issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: env.GOOGLE_CLIENT_ID, requiredClaims: ["exp", "iat", "sub", "email"],
      maxTokenAge: "5m",
    }));
  } catch (error) {
    if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout) throw error;
    return json(401, {});
  }
  if (typeof payload.sub !== "string" || !payload.sub || payload.email_verified !== true ||
      typeof payload.email !== "string" || payload.email.toLowerCase() !== env.GOOGLE_AUTHOR_EMAIL.trim().toLowerCase() ||
      (!payload.email.toLowerCase().endsWith("@gmail.com") && !payload.hd) ||
      (payload.azp && payload.azp !== env.GOOGLE_CLIENT_ID)) return json(403, {});
  const token = "diary-google." + crypto.randomUUID();
  const result = await sessions.fetch("https://sessions.local/", {
    method: "POST", body: JSON.stringify({
      subject: payload.sub, proof: await digest(data.credential.slice(0, data.credential.lastIndexOf("."))),
      id: await digest(token), remember: data.remember === true,
    }),
  });
  return result.ok ? json(200, { token }) : json(result.status, {});
}

function allowed(path, method, isPrivate) {
  if (method === "GET") {
    return path === "" || /^\/contents\/[A-Za-z0-9_./-]+$/.test(path) ||
      /^\/commits(?:\/(?:main|[a-f0-9]{40}))?$/.test(path) ||
      /^\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/.test(path) ||
      /^\/git\/(?:trees|blobs)\/[a-f0-9]{40}$/.test(path);
  }
  if (method !== "PUT" && method !== "DELETE") return false;
  if (/^\/contents\/_posts\/[A-Za-z0-9_.-]+\.md$/.test(path)) return true;
  if (isPrivate && /^\/contents\/_diary_(drafts|trash)\/[a-z0-9-]+\.json$/.test(path)) return true;
  return method === "PUT" && ((!isPrivate && path === "/contents/_data/profile.json") ||
    /^\/contents\/assets\/photos\/[A-Za-z0-9_.-]+\.(?:png|jpe?g|webp|gif)$/i.test(path));
}

async function github(request, env, url) {
  const path = url.pathname.slice("/google/github".length);
  const method = request.method;
  const [, repo, resource] = path.match(/^\/repos\/day-fly\/([^/]+)(.*)$/) || [];
  const user = method === "GET" && path === "/user";
  if (!user && (![publicRepo, privateRepo].includes(repo) || !allowed(resource, method, repo === privateRepo)))
    return json(403, { message: "허용되지 않은 저장소 작업입니다." });

  const headers = {
    Authorization: "Bearer " + env.DIARY_GITHUB_TOKEN, "User-Agent": "my-diary-writer",
    "X-GitHub-Api-Version": "2022-11-28",
    Accept: request.headers.get("Accept") === "application/vnd.github.raw+json" ? "application/vnd.github.raw+json" : "application/vnd.github+json",
  };
  const call = (route, options = {}) => fetch("https://api.github.com" + route, { headers, redirect: "manual", ...options });
  let body;
  if (method !== "GET") {
    const data = await request.json().catch(() => null);
    if (url.search || data?.branch !== "main" || typeof data.message !== "string" ||
        (method === "PUT" && typeof data.content !== "string") ||
        ((method === "DELETE" || data.sha !== undefined) && !/^[a-f0-9]{40}$/.test(data.sha)))
      return json(400, { message: "저장 요청을 확인해 주세요." });
    if (repo === privateRepo) {
      const meta = await call("/repos/" + owner + "/" + privateRepo);
      if (!meta.ok || (await meta.json()).private !== true) return json(403, { message: "비공개 저장소를 확인하지 못했어요." });
    }
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({ branch: "main", message: data.message, sha: data.sha, content: method === "PUT" ? data.content : undefined });
  }
  const upstream = await call(path + url.search, { method, body });
  if ((upstream.status >= 300 && upstream.status < 400) || upstream.status === 401) return json(502, { message: "서버의 GitHub 연결을 확인해 주세요." });
  if (user && upstream.ok) return json(200, { login: (await upstream.json()).login });
  return new Response(upstream.body, { status: upstream.status, headers: {
    "Content-Type": upstream.headers.get("Content-Type") || "application/octet-stream",
  } });
}

async function handle(request, env, jwks) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_AUTHOR_EMAIL || !env.DIARY_GITHUB_TOKEN || !env.WRITER_SESSIONS)
    return json(503, { message: "Google 로그인 설정을 확인해 주세요." });
  if (url.pathname === "/google/config" && request.method === "GET") return json(200, { clientId: env.GOOGLE_CLIENT_ID });
  const name = env.GOOGLE_CLIENT_ID + ":" + env.GOOGLE_AUTHOR_EMAIL.trim().toLowerCase();
  const sessions = env.WRITER_SESSIONS.getByName(await digest(name));
  if (url.pathname === "/google/session" && request.method === "POST") return authenticate(request, env, sessions, jwks);
  const token = request.headers.get("Authorization")?.match(/^Bearer (diary-google\.[a-f0-9-]{36})$/)?.[1];
  if (!token) return json(401, {});
  const logout = url.pathname === "/google/session" && request.method === "DELETE";
  const update = url.pathname === "/google/session" && request.method === "PATCH";
  const remember = update && (await request.json().catch(() => null))?.remember;
  if (update && typeof remember !== "boolean") return json(400, {});
  const result = await sessions.fetch("https://sessions.local/", {
    method: logout || update ? request.method : "PUT", body: JSON.stringify({ id: await digest(token), remember }),
  });
  if (logout || update || !result.ok) return result;
  if (url.pathname.startsWith("/google/github/")) return github(request, env, url);
  return json(404, {});
}

async function googleRequest(request, env) {
  if (!env.ALLOWED_ORIGIN || request.headers.get("Origin") !== env.ALLOWED_ORIGIN) return json(403, {});
  const response = await handle(request, env, keys).catch(() => json(502, { message: "로그인 서버 연결을 확인해 주세요." }));
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", env.ALLOWED_ORIGIN);
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, X-GitHub-Api-Version");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, { status: response.status, headers });
}

export default { fetch: googleRequest };
