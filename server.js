/* ============================================================
   mokori-admin
   ・「かも」でログインできる、もこりの管理サイト
   ・mokori01 が生きているとき … /admin 相当の全機能をここから使える（本体へ中継）
   ・mokori01 が落ちているとき … このサイト単体で緊急お知らせ（青/黄/赤・本文・ON/OFF）を
     保存して GET /api/notice（CORS全許可）で配る
   ・学校からコード編集＆デプロイ（GitHub API。トークンはサーバー側だけで使い、ブラウザには出さない）
   ============================================================ */
"use strict";

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 10000;
const MOKORI_BASE = (process.env.MOKORI_BASE || "https://mokori01.onrender.com").replace(/\/+$/, "");
const FIREBASE_API_KEY = process.env.MOKORI_FIREBASE_API_KEY || "AIzaSyAXv7r2M0q22JLa0s4XcpPomf-KW19CPPE";
const KAMO_ADMIN_UID = process.env.KAMO_ADMIN_UID || "uaqnYMGGkjbgXWMauTxcrUXUOX13";
// ⚠ 2026-12-01: 名前（かも/hato2170）で管理者を判定するのをやめた。
//   名前は誰でも取れるので、mokori-admin は GitHub への書き込み（＝デプロイ）が
//   できる危険な権限。管理者は uid だけで決める。
const ADMIN_UIDS = String(process.env.ADMIN_UIDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (process.env.ADMIN_NAMES) {
  console.warn("[mokori-admin] ADMIN_NAMES は無視されます（管理者は uid のみで判定）");
}

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14日

const GITHUB_TOKEN = String(process.env.GITHUB_TOKEN || "").trim();
const GITHUB_OWNER = process.env.GITHUB_OWNER || "hato2170";
const GITHUB_REPOS = String(
  process.env.GITHUB_REPOS || "mokori,myyajuu,radiation-quiz,mokori-admin"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const NOTICE_FILE = process.env.NOTICE_FILE || path.join("/tmp", "mokori-admin-notice.json");

console.log("[mokori-admin] boot");
console.log(`[mokori-admin] mokori01 = ${MOKORI_BASE}`);
console.log(`[mokori-admin] GITHUB_TOKEN = ${GITHUB_TOKEN ? "設定済み" : "未設定（コード編集は使えません）"}`);

// ------------------------------------------------------------
// 緊急お知らせ（メモリ → ファイル → GitHub の順で保持）
// ------------------------------------------------------------
const NOTICE_DEFAULT = {
  active: false,
  level: "info", // info(青) / warn(黄) / down(赤)
  message: "",
  title: "",
  updatedAt: null,
  by: null
};
let notice = { ...NOTICE_DEFAULT };
let noticeLoaded = false;

function normalizeNotice(input) {
  const level = ["info", "warn", "down"].includes(input.level) ? input.level : "info";
  return {
    active: input.active === true,
    level,
    message: String(input.message || "").slice(0, 600),
    title: String(input.title || "").slice(0, 80),
    updatedAt: input.updatedAt || new Date().toISOString(),
    by: input.by || null
  };
}

function loadNoticeFromFile() {
  try {
    if (fs.existsSync(NOTICE_FILE)) {
      const j = JSON.parse(fs.readFileSync(NOTICE_FILE, "utf8"));
      notice = normalizeNotice(j);
      noticeLoaded = true;
      console.log("[notice] ファイルから読み込みました", notice.updatedAt);
    }
  } catch (e) {
    console.warn("[notice] ファイル読み込み失敗:", e.message);
  }
}

function saveNoticeToFile() {
  try {
    fs.mkdirSync(path.dirname(NOTICE_FILE), { recursive: true });
    fs.writeFileSync(NOTICE_FILE, JSON.stringify(notice, null, 2));
  } catch (e) {
    console.warn("[notice] ファイル保存失敗:", e.message);
  }
}

// GitHubに残しておくと、Renderの再起動でも消えない
async function loadNoticeFromGitHub() {
  if (!GITHUB_TOKEN) return;
  try {
    const r = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/mokori-admin/contents/notice.json`, {
      headers: ghHeaders()
    });
    if (!r.ok) return;
    const j = await r.json();
    const text = Buffer.from(j.content || "", "base64").toString("utf8");
    const parsed = normalizeNotice(JSON.parse(text));
    if (!notice.updatedAt || (parsed.updatedAt && parsed.updatedAt > notice.updatedAt)) {
      notice = parsed;
      noticeLoaded = true;
      console.log("[notice] GitHubから読み込みました", notice.updatedAt);
    }
  } catch (e) {
    console.warn("[notice] GitHub読み込み失敗:", e.message);
  }
}

async function saveNoticeToGitHub() {
  if (!GITHUB_TOKEN) return { ok: false, reason: "GITHUB_TOKEN未設定" };
  try {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/mokori-admin/contents/notice.json`;
    let sha = null;
    const cur = await fetch(url, { headers: ghHeaders() });
    if (cur.ok) {
      const j = await cur.json();
      sha = j.sha || null;
    }
    const body = {
      message: "chore(notice): 緊急お知らせを更新",
      content: Buffer.from(JSON.stringify(notice, null, 2), "utf8").toString("base64"),
      branch: "main"
    };
    if (sha) body.sha = sha;
    const r = await fetch(url, { method: "PUT", headers: ghHeaders(), body: JSON.stringify(body) });
    if (!r.ok) {
      const t = await r.text();
      console.warn("[notice] GitHub保存失敗:", r.status, t.slice(0, 200));
      return { ok: false, reason: `GitHub ${r.status}` };
    }
    return { ok: true };
  } catch (e) {
    console.warn("[notice] GitHub保存失敗:", e.message);
    return { ok: false, reason: e.message };
  }
}

// ------------------------------------------------------------
// セッション（Cookie + メモリ）と Firebase
// ------------------------------------------------------------
const sessions = new Map(); // sid -> { uid, username, sessionBlob, idToken, idTokenExp }

function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}
function issueSid(payload) {
  const sid = crypto.randomBytes(18).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${sid}.${body}.${sign(body)}`;
}
function readSid(cookieHeader) {
  const m = /(?:^|;\s*)mka_session=([^;]+)/.exec(String(cookieHeader || ""));
  if (!m) return null;
  const raw = decodeURIComponent(m[1]);
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [, body, sig] = parts;
  if (sign(body) !== sig) return null;
  try {
    return { sid: parts[0], payload: JSON.parse(Buffer.from(body, "base64url").toString("utf8")) };
  } catch (_) {
    return null;
  }
}
function currentSession(req) {
  const c = readSid(req.headers.cookie);
  if (!c) return null;
  const s = sessions.get(c.sid);
  if (!s) return null;
  if (Date.now() > s.exp) {
    sessions.delete(c.sid);
    return null;
  }
  return { sid: c.sid, ...s };
}

async function exchangeCustomToken(customToken) {
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: customToken, returnSecureToken: true })
    }
  );
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `IDトークン交換に失敗（HTTP ${r.status}）`);
  return { idToken: j.idToken, expiresIn: Number(j.expiresIn || 3600) };
}

async function mokoriLogin(username, password) {
  const r = await fetch(`${MOKORI_BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}

async function refreshIdToken(s) {
  // mokori01 の署名セッションから、ログイントークンをもらい直す
  const r = await fetch(`${MOKORI_BASE}/api/session/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session: s.sessionBlob }),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(j.error || "セッションの復帰に失敗しました。");
  const t = await exchangeCustomToken(j.token);
  s.idToken = t.idToken;
  s.idTokenExp = Date.now() + (t.expiresIn - 120) * 1000;
  return s.idToken;
}

async function validIdToken(s) {
  if (!s) return null;
  if (s.idToken && Date.now() < s.idTokenExp) return s.idToken;
  try {
    return await refreshIdToken(s);
  } catch (e) {
    return null;
  }
}

async function isAdminUid(uid) {
  if (!uid) return false;
  const id = String(uid);
  if (id === KAMO_ADMIN_UID) return true;
  return ADMIN_UIDS.includes(id);
}

async function verifyBearerIdToken(req) {
  const h = String(req.headers.authorization || "");
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) return null;
  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: m[1] })
      }
    );
    const j = await r.json().catch(() => ({}));
    const u = j.users && j.users[0];
    if (!u) return null;
    return { uid: u.localId, username: u.displayName || "" };
  } catch (_) {
    return null;
  }
}

async function requireAdmin(req, res, next) {
  const s = currentSession(req);
  if (s && (await isAdminUid(s.uid))) {
    req.admin = s;
    return next();
  }
  const t = await verifyBearerIdToken(req);
  if (t && (await isAdminUid(t.uid))) {
    req.admin = t;
    return next();
  }
  return res.status(401).json({ error: "「かも」でログインしてください。", needLogin: true });
}

// ------------------------------------------------------------
// GitHub
// ------------------------------------------------------------
function ghHeaders() {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "mokori-admin"
  };
}

const ALLOWED_EXT = /\.(html?|css|js|mjs|cjs|json|md|txt|yml|yaml|svg|webmanifest)$/i;

async function ghGet(repo, p) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/contents/${encodeURI(p)}`;
  const r = await fetch(url, { headers: ghHeaders() });
  if (!r.ok) {
    const t = await r.text();
    throw Object.assign(new Error(`GitHub ${r.status}`), { status: r.status, detail: t.slice(0, 300) });
  }
  return r.json();
}

// ------------------------------------------------------------
// アプリ
// ------------------------------------------------------------
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "mokori-admin",
    mokoriBase: MOKORI_BASE,
    noticeAt: notice.updatedAt,
    github: { configured: Boolean(GITHUB_TOKEN), owner: GITHUB_OWNER, repos: GITHUB_REPOS },
    time: new Date().toISOString()
  });
});

// --- 緊急お知らせ（読み取りは誰でも・CORS全許可） ---
app.use("/api/notice", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

app.get("/api/notice", (req, res) => {
  res.json({
    ok: true,
    active: notice.active,
    level: notice.level,
    message: notice.message,
    title: notice.title,
    updatedAt: notice.updatedAt,
    by: notice.by,
    source: "mokori-admin"
  });
});

app.post("/api/notice", requireAdmin, async (req, res) => {
  const b = req.body || {};
  notice = normalizeNotice({
    active: b.active === true,
    level: b.level,
    message: b.message,
    title: b.title,
    updatedAt: new Date().toISOString(),
    by: (req.admin && req.admin.username) || "admin"
  });
  saveNoticeToFile();
  const gh = await saveNoticeToGitHub();
  res.json({ ok: true, notice, saved: { file: true, github: gh.ok, githubReason: gh.reason || null } });
});

// --- ログイン（mokori01 の認証を通してから、このサイトのセッションを発行） ---
app.post("/api/login", async (req, res) => {
  const username = String((req.body && req.body.username) || "").trim();
  const password = String((req.body && req.body.password) || "");
  if (!username || !password) return res.status(400).json({ error: "ユーザー名とパスワードを入れてください。" });

  let lr;
  try {
    lr = await mokoriLogin(username, password);
  } catch (e) {
    return res.status(503).json({
      error: "mokori01 につながりません（いま落ちている可能性があります）。一度ログインできていれば、そのままログイン状態を使えます。",
      detail: e.message
    });
  }
  if (!lr.ok) {
    return res.status(lr.status === 500 ? 503 : lr.status).json({ error: lr.body.error || "ログインに失敗しました。" });
  }

  let tok;
  try {
    tok = await exchangeCustomToken(lr.body.token);
  } catch (e) {
    return res.status(500).json({ error: "IDトークンの取得に失敗しました。", detail: e.message });
  }

  // 管理者かどうかを mokori01 に確かめる
  let summary = null;
  try {
    const r = await fetch(`${MOKORI_BASE}/api/admin/summary`, {
      headers: { Authorization: `Bearer ${tok.idToken}` },
      signal: AbortSignal.timeout(15000)
    });
    summary = { ok: r.ok, status: r.status };
  } catch (_) {
    summary = { ok: false, status: 0 };
  }
  const uidOk = true; // ここでは uid を直接使わない（mokori01 の判定を優先）
  if (!summary.ok) {
    return res.status(403).json({
      error: "このアカウントは管理者ではありません（mokori01 の判定：" + (summary.status || "通信不可") + "）。"
    });
  }

  // Googleから受け取ったIDトークンの payload から uid を読む（署名検証は不要：自分で交換したもの）
  let payload = {};
  try {
    payload = JSON.parse(Buffer.from(String(tok.idToken).split(".")[1], "base64url").toString("utf8"));
  } catch (_) {}
  const uid = payload.user_id || payload.sub || null;
  // ⚠ 以前は uid が読めないと KAMO_ADMIN_UID にフォールバックしていた（＝管理者になれた）
  if (!uid || !(await isAdminUid(uid))) {
    return res.status(403).json({ error: "このアカウントは管理者ではありません。" });
  }

  const sid = issueSid({ u: lr.body.username });
  const rec = {
    uid,
    username: payload.name || lr.body.username,
    sessionBlob: lr.body.session,
    idToken: tok.idToken,
    idTokenExp: Date.now() + (tok.expiresIn - 120) * 1000,
    exp: Date.now() + SESSION_TTL_MS
  };
  sessions.set(sid.split(".")[0], rec);

  res.setHeader(
    "Set-Cookie",
    `mka_session=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${
      req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""
    }`
  );
  res.json({ ok: true, username: lr.body.username, admin: true });
});

app.post("/api/logout", (req, res) => {
  const s = currentSession(req);
  if (s) sessions.delete(s.sid);
  res.setHeader("Set-Cookie", "mka_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/whoami", async (req, res) => {
  const s = currentSession(req);
  if (!s) return res.json({ ok: false });
  res.json({ ok: true, username: s.username, admin: await isAdminUid(s.uid) });
});

// --- mokori01 の状態 ---
app.get("/api/mokori/status", async (req, res) => {
  const t0 = Date.now();
  try {
    const r = await fetch(`${MOKORI_BASE}/api/health`, { signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => null);
    res.json({ ok: true, up: r.ok, status: r.status, ms: Date.now() - t0, health: j });
  } catch (e) {
    res.json({ ok: true, up: false, status: 0, ms: Date.now() - t0, error: e.name });
  }
});

// --- mokori01 への管理API中継（/admin 相当の全機能） ---
app.use("/api/admin", requireAdmin, async (req, res) => {
  const s = req.admin && req.admin.sessionBlob !== undefined ? sessions.get(req.admin.sid) : null;
  let token = s ? await validIdToken(s) : null;
  if (!token) token = (String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")) || null;
  if (!token) return res.status(401).json({ error: "ログインし直してください。" });

  try {
    const r = await fetch(`${MOKORI_BASE}${req.originalUrl}`, {
      method: req.method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(25000)
    });
    const text = await r.text();
    res.status(r.status).type(r.headers.get("content-type") || "application/json").send(text);
  } catch (e) {
    res.status(503).json({ error: "mokori01 に届きませんでした。", detail: e.message });
  }
});

// /admin 相当の画面（本体が生きているとき）
app.get("/full", async (req, res) => {
  try {
    const r = await fetch(`${MOKORI_BASE}/admin.html`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(String(r.status));
    const html = await r.text();
    // 管理画面のAPIはこのサイト経由（/api/admin/*）に向ける
    res.type("html").send(html);
  } catch (e) {
    res
      .status(503)
      .type("html")
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
         <body style="font-family:-apple-system,sans-serif;padding:24px;background:#0f172a;color:#e2e8f0">
         <h2>いま mokori01 につながりません</h2>
         <p>全機能の管理画面は mokori01 が動いているときだけ開けます。<br>
         緊急のお知らせは、このサイトのトップから出せます。</p>
         <p><a href="/" style="color:#7dd3fc">← mokori-admin に戻る</a></p></body>`
      );
  }
});

// --- コード編集（GitHub） ---
function requireGithub(res) {
  if (GITHUB_TOKEN) return true;
  res.status(501).json({
    error: "サーバーに GITHUB_TOKEN が設定されていません。",
    howTo: [
      "Render の mokori-admin → Environment で GITHUB_TOKEN を追加してください。",
      "値は GitHub の細かい権限つきトークン（Fine-grained）で、対象リポジトリの Contents: Read and write を許可したものです。",
      "手元のPCでは `gh auth token` の値を使えます。"
    ]
  });
  return false;
}

app.get("/api/github/repos", requireAdmin, async (req, res) => {
  if (!requireGithub(res)) return;
  const out = [];
  for (const repo of GITHUB_REPOS) {
    try {
      const r = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${repo}`, { headers: ghHeaders() });
      if (!r.ok) {
        out.push({ repo, ok: false, error: `GitHub ${r.status}` });
        continue;
      }
      const j = await r.json();
      out.push({ repo, ok: true, defaultBranch: j.default_branch, private: j.private, updatedAt: j.updated_at });
    } catch (e) {
      out.push({ repo, ok: false, error: e.message });
    }
  }
  res.json({ ok: true, owner: GITHUB_OWNER, repos: out });
});

app.get("/api/github/tree", requireAdmin, async (req, res) => {
  if (!requireGithub(res)) return;
  const repo = String(req.query.repo || "");
  const p = String(req.query.path || "");
  if (!GITHUB_REPOS.includes(repo)) return res.status(400).json({ error: "このリポジトリは対象外です。" });
  try {
    const j = await ghGet(repo, p);
    const items = (Array.isArray(j) ? j : [j])
      .map((it) => ({
        name: it.name,
        path: it.path,
        type: it.type,
        size: it.size,
        editable: it.type === "file" && ALLOWED_EXT.test(it.name)
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    res.json({ ok: true, repo, path: p, items });
  } catch (e) {
    res.status(e.status === 404 ? 404 : 500).json({ error: e.message, detail: e.detail });
  }
});

app.get("/api/github/file", requireAdmin, async (req, res) => {
  if (!requireGithub(res)) return;
  const repo = String(req.query.repo || "");
  const p = String(req.query.path || "");
  if (!GITHUB_REPOS.includes(repo)) return res.status(400).json({ error: "このリポジトリは対象外です。" });
  if (!ALLOWED_EXT.test(p)) return res.status(400).json({ error: "この種類のファイルは編集できません。" });
  try {
    const j = await ghGet(repo, p);
    if (j.type !== "file") return res.status(400).json({ error: "ファイルではありません。" });
    const content = Buffer.from(j.content || "", "base64").toString("utf8");
    if (content.length > 400000) return res.status(413).json({ error: "大きすぎるファイルです。" });
    res.json({ ok: true, repo, path: p, sha: j.sha, size: j.size, content });
  } catch (e) {
    res.status(e.status === 404 ? 404 : 500).json({ error: e.message, detail: e.detail });
  }
});

app.post("/api/github/commit", requireAdmin, async (req, res) => {
  if (!requireGithub(res)) return;
  const { repo, path: filePath, content, message, sha } = req.body || {};
  if (!GITHUB_REPOS.includes(repo)) return res.status(400).json({ error: "このリポジトリは対象外です。" });
  if (!filePath || typeof content !== "string") return res.status(400).json({ error: "path と content が必要です。" });
  if (!ALLOWED_EXT.test(filePath)) return res.status(400).json({ error: "この種類のファイルは保存できません。" });
  if (!message || String(message).trim().length < 3) {
    return res.status(400).json({ error: "コミットメッセージを入れてください。" });
  }
  try {
    const body = {
      message: String(message).slice(0, 200),
      content: Buffer.from(content, "utf8").toString("base64"),
      branch: req.body.branch || "main"
    };
    if (sha) body.sha = sha;
    const r = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${repo}/contents/${encodeURI(filePath)}`,
      { method: "PUT", headers: ghHeaders(), body: JSON.stringify(body) }
    );
    const text = await r.text();
    if (!r.ok) {
      return res.status(r.status).json({ error: `GitHub ${r.status}`, detail: text.slice(0, 300) });
    }
    const j = JSON.parse(text);
    res.json({
      ok: true,
      repo,
      path: filePath,
      commit: j.commit && j.commit.sha,
      htmlUrl: j.commit && j.commit.html_url,
      note: "GitHubに保存しました。Render は自動デプロイ（Auto-Deploy）が ON ならこのあと数十秒〜数分で反映されます。"
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 起動時: お知らせを読み出す
loadNoticeFromFile();
loadNoticeFromGitHub();

app.listen(PORT, () => {
  console.log(`[mokori-admin] listening on ${PORT}`);
});

module.exports = app;
