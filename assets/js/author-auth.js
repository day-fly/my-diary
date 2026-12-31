(() => {
  "use strict";
  const root = document.body;
  const owner = root.dataset.writerOwner;
  const repo = root.dataset.writerRepo;
  const branch = root.dataset.writerBranch || "main";
  if (!owner || !repo) return;
  const configKey = "myDiaryWriterConfigV3";
  const sessionKey = "myDiaryWriterSessionV1";
  const logoutKey = "myDiaryWriterLogoutV1";
  const googleWorker = (root.dataset.googleWorker || "").trim().replace(/\/+$/, "");
  const googleBase = /^https:\/\/[a-z0-9.-]+$/i.test(googleWorker) ? googleWorker + "/google" : "";
  const isGoogle = token => typeof token === "string" && token.startsWith("diary-google.");
  let connection = null;
  let state = { status: "guest", login: "", message: "작성자 계정으로 로그인해 주세요." };
  let version = 0;
  let lastCheck = 0;
  let retryAttempt = null;
  let verifiedBefore = false;

  function read(storage, key) {
    try {
      const value = JSON.parse(window[storage].getItem(key) || "null");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (_) { return {}; }
  }
  function matches(value) {
    return !!value && typeof value.owner === "string" && value.owner.toLowerCase() === owner.toLowerCase() && value.repo === repo && (value.branch || "main") === branch;
  }
  function storedConnection() {
    const session = read("sessionStorage", sessionKey);
    const config = read("localStorage", configKey);
    const saved = matches(session) && session.token ? session : matches(config) && config.token ? config : null;
    return saved && typeof saved.token === "string" ? { owner, repo, branch, token: saved.token.trim() } : null;
  }
  function render(next) {
    state = next;
    const active = state.status === "authenticated";
    root.dataset.authorState = state.status;
    document.querySelectorAll("[data-author-only]").forEach(el => { el.hidden = !active; });
    document.querySelectorAll("[data-guest-only]").forEach(el => { el.hidden = active; });
    document.querySelectorAll("[data-author-status]").forEach(el => { el.textContent = state.message; });
    document.querySelectorAll("[data-auth-retry]").forEach(el => { el.hidden = !state.temporary; });
    if (state.temporary && verifiedBefore) document.querySelectorAll("[data-author-logout]").forEach(el => { el.hidden = false; });
    window.dispatchEvent(new CustomEvent("diary:auth", { detail: { ...state } }));
  }
  function clearCredentials() {
    try { sessionStorage.removeItem(sessionKey); } catch (_) {}
    try {
      const config = read("localStorage", configKey);
      delete config.token;
      localStorage.setItem(configKey, JSON.stringify(config));
    } catch (_) {}
  }
  function persist(token, remember) {
    let saved = false;
    try {
      sessionStorage.setItem(sessionKey, JSON.stringify({ owner, repo, branch, token }));
      saved = true;
    } catch (_) {}
    try {
      const config = { ...read("localStorage", configKey), owner, repo, branch };
      delete config.token;
      if (remember) config.token = token;
      localStorage.setItem(configKey, JSON.stringify(config));
      if (remember) saved = true;
    } catch (_) {}
    return remember ? read("localStorage", configKey).token === token : saved;
  }
  // Google sessions are valid only at the configured Worker. GitHub credentials
  // continue to go directly to GitHub, never to the Google sign-in endpoint.
  function apiFetch(url, options) {
    const authorization = options?.headers?.Authorization || "";
    if (!authorization.startsWith("Bearer diary-google.")) return fetch(url, options);
    if (!googleBase || !url.startsWith("https://api.github.com/")) throw new Error("Google 로그인 설정을 확인해 주세요.");
    return fetch(googleBase + "/github" + url.slice("https://api.github.com".length), {
      ...options, redirect: "error", credentials: "omit",
    });
  }
  function revoke(token) {
    if (googleBase && isGoogle(token)) fetch(googleBase + "/session", {
      method: "DELETE", headers: { Authorization: "Bearer " + token },
      credentials: "omit", redirect: "error", keepalive: true,
    }).catch(() => {});
  }
  async function googleLogin(credential, remember) {
    if (!googleBase || !credential || connection) return false;
    const attempt = ++version;
    render({ status: "checking", login: "", message: "Google 계정을 확인하고 있어요…" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(googleBase + "/session", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential, remember }), signal: controller.signal,
        credentials: "omit", redirect: "error", cache: "no-store",
      });
      if (!response.ok) {
        if (attempt === version) render({ status: "error", login: "", message: response.status === 403
          ? "등록된 작성자 Google 계정으로 로그인해 주세요." : "Google 로그인을 완료하지 못했어요. 다시 시도해 주세요." });
        return false;
      }
      const { token } = await response.json();
      if (!isGoogle(token)) throw new Error();
      if (attempt !== version) { revoke(token); return false; }
      return login(token, { remember });
    } catch (_) {
      if (attempt === version) render({ status: "error", login: "", message: "Google 로그인 서버에 연결할 수 없어요. 다시 시도해 주세요." });
      return false;
    } finally { clearTimeout(timer); }
  }
  function remembered() {
    const config = read("localStorage", configKey);
    return !!connection && matches(config) && config.token === connection.token;
  }
  async function setRemember(remember) {
    if (!connection || state.status !== "authenticated") return false;
    if (connection.google) {
      const current = connection;
      try {
        const result = await fetch(googleBase + "/session", {
          method: "PATCH", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(10000),
          headers: { Authorization: "Bearer " + current.token, "Content-Type": "application/json" },
          body: JSON.stringify({ remember }),
        });
        if (connection !== current || !result.ok) return false;
      } catch (_) { return false; }
    }
    persist(connection.token, remember);
    return remembered() === remember;
  }
  async function request(path, token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await apiFetch("https://api.github.com" + path, {
        headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + token, "X-GitHub-Api-Version": "2022-11-28" },
        cache: "no-store", credentials: "omit", signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(response.status === 401 ? "로그인이 만료되었거나 로그인 키가 올바르지 않아요. 다시 로그인해 주세요." : "GitHub에서 계정을 확인하지 못했어요. 연결과 계정 권한을 확인한 뒤 다시 시도해 주세요.");
        error.invalid = response.status === 401;
        throw error;
      }
      return await response.json();
    } finally { clearTimeout(timer); }
  }
  async function login(token, options = {}) {
    token = typeof token === "string" ? token.trim() : "";
    retryAttempt = { token, options };
    const attempt = ++version;
    connection = null;
    lastCheck = Date.now();
    render({ status: "checking", login: "", message: "작성자 계정을 확인하고 있어요…" });
    try {
      if (!token) throw new Error("GitHub 로그인 키를 입력해 주세요.");
      if (isGoogle(token) && !googleBase) throw Object.assign(new Error("Google 로그인 설정이 없어 GitHub 로그인이 필요해요."), { invalid: true });
      const user = await request("/user", token);
      if (attempt !== version) return false;
      if (typeof user.login !== "string" || user.login.toLowerCase() !== owner.toLowerCase()) {
        const error = new Error("이 공간은 작성자 전용입니다. @" + owner + " 계정으로 로그인해 주세요.");
        error.invalid = true;
        throw error;
      }
      const repository = await request("/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo), token);
      if (repository.permissions?.push !== true) throw Object.assign(new Error("이 블로그를 수정할 수 있는 GitHub 계정 권한이 필요해요."), { invalid: true });
      if (attempt !== version) return false;
      connection = { owner, repo, branch, token, google: isGoogle(token) };
      verifiedBefore = true;
      retryAttempt = null;
      const saved = options.persist === false || persist(token, !!options.remember);
      render({ status: "authenticated", login: user.login, google: connection.google, message: (connection.google ? "Google 계정으로 " : "@" + user.login + " ") + "로그인됨" + (saved ? "" : " · 이 창에서만 유지됩니다") });
      return true;
    } catch (error) {
      if (attempt !== version) return false;
      if (error.invalid) { revoke(token); clearCredentials(); retryAttempt = null; verifiedBefore = false; }
      const temporary = !!token && !error.invalid;
      render({ status: "error", temporary, login: "", message: temporary
        ? "연결을 확인하지 못해 작성 화면을 잠시 잠갔어요. 임시글은 보존됩니다. 연결이 돌아오면 다시 확인해 주세요."
        : error.message });
      return false;
    }
  }
  async function check() {
    const saved = storedConnection();
    if (!saved) {
      ++version;
      connection = null;
      render({ status: "guest", login: "", message: "작성자 계정으로 로그인해 주세요." });
      return false;
    }
    return login(saved.token, { persist: false });
  }
  function logout(broadcast = true) {
    ++version;
    revoke(connection?.token || retryAttempt?.token || storedConnection()?.token);
    window.google?.accounts?.id?.disableAutoSelect?.();
    connection = null;
    retryAttempt = null;
    verifiedBefore = false;
    clearCredentials();
    try { sessionStorage.removeItem("myDiaryWriterOAuthPendingV1"); } catch (_) {}
    if (broadcast) {
      try { localStorage.setItem(logoutKey, String(Date.now())); } catch (_) {}
    }
    render({ status: "guest", login: "", message: "로그아웃했어요. 작성자 계정으로 다시 로그인할 수 있습니다." });
  }
  window.DiaryAuth = {
    login, logout, check, apiFetch, googleBase, googleLogin, remembered, setRemember,
    retry: () => retryAttempt ? login(retryAttempt.token, retryAttempt.options) : check(),
    getState: () => ({ ...state }),
    getConnection: () => connection && { ...connection },
    isAuthorized: info => !!connection && state.status === "authenticated" && matches(info) && info.token === connection.token,
  };
  document.querySelectorAll("[data-author-logout]").forEach(button => button.addEventListener("click", () => logout()));
  document.querySelectorAll("[data-auth-retry]").forEach(button => button.addEventListener("click", () => window.DiaryAuth.retry()));
  window.addEventListener("storage", event => {
    if (event.key === logoutKey) logout(false);
    else if (event.key === configKey) check();
  });
  window.addEventListener("pageshow", event => { if (event.persisted) check(); });
  window.addEventListener("diary:page-load", () => render(state));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - lastCheck > 300000) check();
  });
  window.DiaryAuth.ready = check();
})();
