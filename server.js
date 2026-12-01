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

// 本体が落ちているときの直接認証に使う（install に失敗してもお知らせ・コード編集は動かす）
let admin = null;
let bcrypt = null;
try {
  admin = require("firebase-admin");
} catch (e) {
  console.warn("[mokori-admin] firebase-admin を読み込めません:", e.message);
}
try {
  bcrypt = require("bcryptjs");
} catch (e) {
  console.warn("[mokori-admin] bcryptjs を読み込めません:", e.message);
}
const { createDirectAuth } = require("./lib/direct-auth");
const { createBaseClient } = require("./lib/login-fallback");

const PORT = process.env.PORT || 10000;
const MOKORI_BASE = (process.env.MOKORI_BASE || "https://mokori01.onrender.com").replace(/\/+$/, "");
// ログイン・中継の候補（先頭から順に試す）。MOKORI_BASE のあとに MOKORI_MIRRORS。
// MOKORI_MIRRORS を空文字で設定すると予備なし（既定は mokori02 / filterexit）。
const MOKORI_MIRRORS_RAW = process.env.MOKORI_MIRRORS;
const MOKORI_MIRRORS = MOKORI_MIRRORS_RAW === undefined
  ? "https://mokori02.onrender.com,https://filterexit.onrender.com"
  : MOKORI_MIRRORS_RAW;
const MOKORI_BASES = [
  MOKORI_BASE,
  ...String(MOKORI_MIRRORS)
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean)
].filter((b, i, arr) => b && arr.indexOf(b) === i);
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

// ------------------------------------------------------------
// 🆘 本体が落ちているときの直接認証（Firestore の users/{uid}.passwordHash を照合）
//    FIREBASE_SERVICE_ACCOUNT が無いときは何もせず、これまで通り 503 を返す。
// ------------------------------------------------------------
let directAuth = null;
let firebaseAuth = null;
if (admin && bcrypt && process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    const firestore = admin.firestore();
    firebaseAuth = admin.auth();
    directAuth = createDirectAuth({
      firestore,
      bcrypt,
      adminUids: [KAMO_ADMIN_UID, ...ADMIN_UIDS]
    });
    console.log("[mokori-admin] 直接認証: 有効（本体が全滅しても管理者はログインできます）");
  } catch (e) {
    directAuth = null;
    firebaseAuth = null;
    console.warn("[mokori-admin] 直接認証の設定に失敗:", e.message);
  }
} else {
  console.warn("[mokori-admin] 直接認証: 無効（FIREBASE_SERVICE_ACCOUNT 未設定、またはモジュール不足）");
}

const baseClient = createBaseClient({ bases: MOKORI_BASES, timeoutMs: 8000 });

// 直接認証が「設定されているだけ」でなく「実際にDBに届く」かを起動時に1回だけ確かめる。
// （管理画面の「使えます」を本当の状態にする。読み取り1回だけ・何も書き換えない）
let directAuthStatus = { enabled: Boolean(directAuth), dbReachable: null, checkedAt: null };
async function probeDirectAuth() {
  if (!directAuth) return;
  try {
    const snap = await admin.firestore().collection("users").doc(KAMO_ADMIN_UID).get();
    directAuthStatus = {
      enabled: true,
      dbReachable: true,
      checkedAt: new Date().toISOString()
    };
    console.log(
      `[mokori-admin] 直接認証の自己診断: DBに届きます（管理者ドキュメント ${snap.exists ? "あり" : "なし"} / パスワード ${snap.exists && (snap.data() || {}).passwordHash ? "あり" : "なし"}）`
    );
  } catch (e) {
    directAuthStatus = {
      enabled: true,
      dbReachable: false,
      checkedAt: new Date().toISOString()
    };
    console.warn("[mokori-admin] 直接認証の自己診断: DBに届きません:", String(e.message || e).slice(0, 120));
  }
}

console.log("[mokori-admin] boot");
console.log(`[mokori-admin] ログイン候補 = ${MOKORI_BASES.join(" → ")}`);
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
function setSessionCookie(req, res, sid) {
  res.setHeader(
    "Set-Cookie",
    `mka_session=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(
      SESSION_TTL_MS / 1000
    )}${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`
  );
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

function uidFromIdToken(idToken) {
  // Googleから受け取ったIDトークンの payload から uid を読む（自分で交換したもの）
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"));
    return payload.user_id || payload.sub || null;
  } catch (_) {
    return null;
  }
}

// 本体側の管理者判定も一応見る。ただし「通信できない」だけなら uid 判定を信じる
// （filterexit には /api/admin/summary が無いため）。
async function remoteAdminCheck(base, idToken) {
  try {
    const r = await fetch(`${base}/api/admin/summary`, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(6000)
    });
    return { status: r.status, forbidden: r.status === 403 };
  } catch (_) {
    return { status: 0, forbidden: false };
  }
}

// --- ログインの連打対策（同じ相手・同じ名前で10分に10回まで） ---
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const loginFailures = new Map(); // `${ip}|${username}` -> [timestamp, ...]

function loginAttemptKey(req, username) {
  return `${req.ip || req.socket.remoteAddress || "?"}|${String(username).toLowerCase()}`;
}
function loginRateLimited(req, username) {
  const key = loginAttemptKey(req, username);
  const now = Date.now();
  const times = (loginFailures.get(key) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (times.length) loginFailures.set(key, times);
  else loginFailures.delete(key);
  return times.length >= LOGIN_MAX_FAILURES ? times : null;
}
function noteLoginFailure(req, username) {
  const key = loginAttemptKey(req, username);
  const now = Date.now();
  const times = (loginFailures.get(key) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  times.push(now);
  loginFailures.set(key, times);
  if (loginFailures.size > 2000) {
    const oldest = loginFailures.keys().next().value;
    loginFailures.delete(oldest);
  }
}
function clearLoginFailures(req, username) {
  loginFailures.delete(loginAttemptKey(req, username));
}

async function refreshIdToken(s) {
  // 本体の署名セッションから、ログイントークンをもらい直す（mokori01 → 予備の順）
  if (!s || !s.sessionBlob) throw new Error("セッションがありません。");
  const r = await baseClient.firstOk(
    "/api/session/refresh",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: s.sessionBlob })
    },
    15000
  );
  const j = r.ok ? await r.response.json().catch(() => ({})) : {};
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
app.set("trust proxy", 1); // Render の背後で req.ip を正しく取る（連打対策のため）
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "mokori-admin",
    mokoriBase: MOKORI_BASE,
    loginBases: MOKORI_BASES,
    auth: {
      direct: Boolean(directAuth),
      directDbReachable: directAuthStatus.dbReachable,
      directCheckedAt: directAuthStatus.checkedAt,
      bases: MOKORI_BASES.length
    },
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

// --- ログイン（1) mokori01 → 2) mokori02 / filterexit → 3) このサイトが直接Firestore照合） ---
app.post("/api/login", async (req, res) => {
  const username = String((req.body && req.body.username) || "").trim();
  const password = String((req.body && req.body.password) || "");
  if (!username || !password) return res.status(400).json({ error: "ユーザー名とパスワードを入れてください。" });

  const limited = loginRateLimited(req, username);
  if (limited) {
    const waitSec = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (Date.now() - limited[0])) / 1000));
    res.setHeader("Retry-After", String(waitSec));
    return res.status(429).json({
      error: `ログインの失敗が続いています。${Math.ceil(waitSec / 60)}分後にもう一度試してください。`
    });
  }

  const baseResult = await baseClient.login(username, password);

  // ① 本体（mokori01 / mokori02 / filterexit）が答えた
  if (baseResult.kind === "rejected") {
    noteLoginFailure(req, username);
    return res
      .status(baseResult.status)
      .json({ error: baseResult.body.error || "ログインに失敗しました。", via: baseResult.base });
  }

  if (baseResult.kind === "ok") {
    let tok;
    try {
      tok = await exchangeCustomToken(baseResult.body.token);
    } catch (e) {
      return res.status(500).json({ error: "IDトークンの取得に失敗しました。", detail: e.message, via: baseResult.base });
    }

    const uid = uidFromIdToken(tok.idToken);
    if (!uid || !(await isAdminUid(uid))) {
      noteLoginFailure(req, username);
      return res.status(403).json({ error: "このアカウントは管理者ではありません。", via: baseResult.base });
    }

    const remote = await remoteAdminCheck(baseResult.base, tok.idToken);
    if (remote.forbidden) {
      noteLoginFailure(req, username);
      return res.status(403).json({ error: "このアカウントは管理者ではありません。", via: baseResult.base });
    }

    clearLoginFailures(req, username);
    const sid = issueSid({ u: baseResult.body.username });
    const rec = {
      uid,
      username: (baseResult.body && baseResult.body.username) || username,
      sessionBlob: baseResult.body.session,
      idToken: tok.idToken,
      idTokenExp: Date.now() + (tok.expiresIn - 120) * 1000,
      authSource: baseResult.base,
      exp: Date.now() + SESSION_TTL_MS
    };
    sessions.set(sid.split(".")[0], rec);
    setSessionCookie(req, res, sid);
    return res.json({ ok: true, username: rec.username, admin: true, via: baseResult.base });
  }

  // ② 全部の本体につながらない → このサイトが直接 Firestore を照合する
  if (directAuth) {
    const d = await directAuth.login(username, password);

    if (d.kind === "ok") {
      // 本体が戻ってきたときのために IDトークンも作っておく（できなくてもログインは成立）
      let idToken = null;
      let idTokenExp = 0;
      try {
        const customToken = await firebaseAuth.createCustomToken(d.uid, { username: d.username });
        const t = await exchangeCustomToken(customToken);
        idToken = t.idToken;
        idTokenExp = Date.now() + (t.expiresIn - 120) * 1000;
      } catch (e) {
        console.warn("[login] 直接認証の IDトークン作成をスキップ:", e.message);
      }

      clearLoginFailures(req, username);
      const sid = issueSid({ u: d.username });
      sessions.set(sid.split(".")[0], {
        uid: d.uid,
        username: d.username,
        sessionBlob: null,
        idToken,
        idTokenExp,
        authSource: "direct",
        exp: Date.now() + SESSION_TTL_MS
      });
      setSessionCookie(req, res, sid);
      return res.json({ ok: true, username: d.username, admin: true, via: "direct" });
    }

    if (d.kind === "rejected") {
      noteLoginFailure(req, username);
      return res.status(d.status).json({ error: d.error, via: "direct" });
    }

    return res.status(503).json({
      error:
        "いまはログインできません。もこり本体が停止中で、直接の認証もデータベースに届きませんでした。少し待ってからもう一度試してください。",
      detail: d.detail,
      attempts: baseResult.attempts
    });
  }

  // ③ 直接認証の設定が無い
  return res.status(503).json({
    error:
      "もこり本体（" +
      MOKORI_BASES.join(" / ") +
      "）につながりません。直接認証（FIREBASE_SERVICE_ACCOUNT）が未設定のため、いまはログインできません。お知らせの配信は動いています。",
    attempts: baseResult.attempts
  });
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
  res.json({ ok: true, username: s.username, admin: await isAdminUid(s.uid), via: s.authSource || null });
});

// --- 本体の状態（候補を順に見て、起きているものを報告） ---
app.get("/api/mokori/status", async (req, res) => {
  const t0 = Date.now();
  const checks = [];
  for (const base of MOKORI_BASES) {
    try {
      const r = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(8000) });
      const j = await r.json().catch(() => null);
      checks.push({ base, up: r.ok, status: r.status, health: r.ok ? j : null });
      if (r.ok) {
        return res.json({ ok: true, up: true, base, status: r.status, ms: Date.now() - t0, checks });
      }
    } catch (e) {
      checks.push({ base, up: false, status: 0, error: e.name });
    }
  }
  res.json({ ok: true, up: false, base: null, status: 0, ms: Date.now() - t0, checks });
});

// --- 本体への管理API中継（/admin 相当の全機能） ---
app.use("/api/admin", requireAdmin, async (req, res) => {
  const s = req.admin && req.admin.sessionBlob !== undefined ? sessions.get(req.admin.sid) : null;
  let token = s ? await validIdToken(s) : null;
  if (!token) token = (String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")) || null;
  if (!token) {
    return res.status(401).json({
      error:
        req.admin && req.admin.authSource === "direct"
          ? "いまは本体が停止中のため、この機能は使えません。本体が戻ってから、もう一度ログインしてください。"
          : "ログインし直してください。",
      needLogin: !(req.admin && req.admin.authSource === "direct")
    });
  }

  const init = {
    method: req.method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body || {})
  };
  const r = await baseClient.firstOk(req.originalUrl, init, 25000);
  if (!r.ok) {
    return res.status(503).json({
      error: "もこり本体に届きませんでした。",
      attempts: r.attempts
    });
  }
  const text = await r.response.text();
  res
    .status(r.response.status)
    .type(r.response.headers.get("content-type") || "application/json")
    .send(text);
});

// /admin 相当の画面（本体が生きているとき）
app.get("/full", async (req, res) => {
  const r = await baseClient.firstOk("/admin.html", {}, 15000);
  if (!r.ok) {
    return res
      .status(503)
      .type("html")
      .send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
         <body style="font-family:-apple-system,sans-serif;padding:24px;background:#0f172a;color:#e2e8f0">
         <h2>いまもこり本体につながりません</h2>
         <p>全機能の管理画面は本体（mokori01 / mokori02 / filterexit）が動いているときだけ開けます。<br>
         緊急のお知らせとコード編集は、このサイトのトップからそのまま使えます。</p>
         <p><a href="/" style="color:#7dd3fc">← mokori-admin に戻る</a></p></body>`
      );
  }
  res.type("html").send(await r.response.text());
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
  probeDirectAuth();
});

module.exports = app;
