/* mokori-admin のスモークテスト（サーバーを起動してAPIを実測する）
   実行: node tests/smoke.test.js  */
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");

const PORT = 8899 + Math.floor(Math.random() * 100);
const NOTICE_FILE = path.join(os.tmpdir(), `mokori-admin-test-${Date.now()}.json`);
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;

function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else {
    failures++;
    console.log("  FAIL " + name + (extra ? " → " + extra : ""));
  }
}

async function main() {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env,
      PORT: String(PORT),
      NOTICE_FILE,
      SESSION_SECRET: "test-secret",
      GITHUB_TOKEN: "",
      MOKORI_BASE: "http://127.0.0.1:1", // 届かない先（落ちている想定）
      MOKORI_MIRRORS: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => process.stderr.write(d));

  // 起動待ち
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }

  console.log("\n[1] /api/health");
  const h = await (await fetch(BASE + "/api/health")).json();
  check("ok:true", h.ok === true);
  check("service=mokori-admin", h.service === "mokori-admin");
  check("github未設定を報告", h.github && h.github.configured === false);
  check("直接認証は未設定（サービスアカウントなし）", h.auth && h.auth.direct === false);

  console.log("\n[2] トップページ");
  const home = await fetch(BASE + "/");
  const html = await home.text();
  check("HTML 200", home.status === 200);
  check("タイトルに mokori-admin", html.includes("mokori-admin"));

  console.log("\n[3] /api/notice（未設定時）");
  const n0 = await fetch(BASE + "/api/notice");
  const j0 = await n0.json();
  check("200", n0.status === 200);
  check("active=false", j0.active === false);
  check("CORS全許可", n0.headers.get("access-control-allow-origin") === "*");
  check("Cache-Control: no-store", n0.headers.get("cache-control") === "no-store");

  console.log("\n[4] OPTIONS /api/notice（プリフライト）");
  const pre = await fetch(BASE + "/api/notice", { method: "OPTIONS" });
  check("204", pre.status === 204);
  check("Allow-Methods", (pre.headers.get("access-control-allow-methods") || "").includes("POST"));

  console.log("\n[5] 保存はログイン必須");
  const post = await fetch(BASE + "/api/notice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ active: true, level: "down", message: "test" })
  });
  check("401", post.status === 401);

  console.log("\n[6] コード編集はログイン必須／トークン未設定なら501");
  const repos = await fetch(BASE + "/api/github/repos");
  check("401（未ログイン）", repos.status === 401);

  console.log("\n[7] 本体が落ちているときの状態");
  const st = await (await fetch(BASE + "/api/mokori/status")).json();
  check("up=false", st.up === false);
  check("候補を全部見た", Array.isArray(st.checks) && st.checks.length === 1, JSON.stringify(st.checks));

  console.log("\n[8] ログインは本体が落ちていると503で案内（直接認証も未設定）");
  const lg = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "kamo", password: "xxxxxxxx" })
  });
  const lj = await lg.json();
  check("503", lg.status === 503);
  check("案内文がある", /つながりません/.test(lj.error || ""), lj.error);
  check("直接認証が未設定と伝える", /FIREBASE_SERVICE_ACCOUNT/.test(lj.error || ""));

  console.log("\n[9] /full は本体が落ちていると案内ページ");
  const full = await fetch(BASE + "/full");
  const fullHtml = await full.text();
  check("503", full.status === 503);
  check("戻るリンクがある", fullHtml.includes("mokori-admin"));

  child.kill();

  // ---- 落ちているときの本命：保存済みのお知らせが配られるか（別プロセスで再起動して確認）----
  console.log("\n[10] 再起動後もお知らせが残って配られる（ファイル保存）");
  fs.writeFileSync(
    NOTICE_FILE,
    JSON.stringify({
      active: true,
      level: "down",
      title: "サーバー停止中",
      message: "いまもこりがつながりません。少し待ってから開き直してください。",
      updatedAt: "2026-11-30T14:00:00.000Z",
      by: "kamo"
    })
  );
  const PORT2 = PORT + 1;
  const child2 = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT2), NOTICE_FILE, SESSION_SECRET: "test-secret", GITHUB_TOKEN: "", MOKORI_BASE: "http://127.0.0.1:1", MOKORI_MIRRORS: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child2.stdout.on("data", () => {});
  child2.stderr.on("data", (d) => process.stderr.write(d));
  let up2 = false;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT2}/api/health`);
      if (r.ok) { up2 = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  check("2つ目のサーバー起動", up2);
  const n2 = await (await fetch(`http://127.0.0.1:${PORT2}/api/notice`)).json();
  check("active=true", n2.active === true);
  check("level=down（赤）", n2.level === "down");
  check("本文がそのまま", n2.message === "いまもこりがつながりません。少し待ってから開き直してください。");
  check("title=サーバー停止中", n2.title === "サーバー停止中");
  child2.kill();

  // ---- 本体の予備（ミラー）へのフォールバックを実HTTPで確認 ----
  console.log("\n[11] mokori01が死んでいても予備（MOKORI_MIRRORS）でログインを試す");
  const http = require("http");
  const stubPort = PORT + 2;
  const stubHits = [];
  const stub = http.createServer((req, res) => {
    stubHits.push(req.url);
    if (req.url === "/api/health") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    if (req.url === "/api/login") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let u = "";
        try { u = JSON.parse(body || "{}").username || ""; } catch (_) {}
        if (u === "kamo") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "処理が混み合っています" }));
        } else {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "ユーザー名またはパスワードが違います。" }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => stub.listen(stubPort, "127.0.0.1", r));

  const PORT3 = PORT + 3;
  const child3 = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env,
      PORT: String(PORT3),
      NOTICE_FILE: NOTICE_FILE + ".3",
      SESSION_SECRET: "test-secret",
      GITHUB_TOKEN: "",
      MOKORI_BASE: "http://127.0.0.1:1",
      MOKORI_MIRRORS: `http://127.0.0.1:${stubPort}`
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child3.stdout.on("data", () => {});
  child3.stderr.on("data", (d) => process.stderr.write(d));
  let up3 = false;
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT3}/api/health`);
      if (r.ok) { up3 = true; break; }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  check("3つ目のサーバー起動", up3);

  const h3 = await (await fetch(`http://127.0.0.1:${PORT3}/api/health`)).json();
  check("ログイン候補が2台", (h3.loginBases || []).length === 2, JSON.stringify(h3.loginBases));
  check("予備が候補に入っている", JSON.stringify(h3.loginBases).includes(String(stubPort)));

  const m1 = await fetch(`http://127.0.0.1:${PORT3}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "tester", password: "xx" })
  });
  const m1j = await m1.json();
  check("予備が401を返したら401（503にしない）", m1.status === 401, String(m1.status));
  check("予備に届いている", m1j.via && m1j.via.includes(String(stubPort)), JSON.stringify(m1j.via));

  const m2 = await fetch(`http://127.0.0.1:${PORT3}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "kamo", password: "xx" })
  });
  check("全部ダメ + 直接認証なし → 503", m2.status === 503, String(m2.status));

  console.log("\n[12] 連打対策（同じ相手・同じ名前で10回失敗 → 429）");
  let lastStatus = 0;
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`http://127.0.0.1:${PORT3}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "brute", password: "bad" + i })
    });
    lastStatus = r.status;
  }
  check("10回目までは401", lastStatus === 401, String(lastStatus));
  const blocked = await fetch(`http://127.0.0.1:${PORT3}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "brute", password: "bad-final" })
  });
  check("11回目は429", blocked.status === 429, String(blocked.status));
  check("Retry-After がある", Boolean(blocked.headers.get("retry-after")));
  const otherUser = await fetch(`http://127.0.0.1:${PORT3}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "another", password: "bad" })
  });
  check("別の名前はブロックされない", otherUser.status === 401, String(otherUser.status));

  child3.kill();
  await new Promise((r) => stub.close(r));
  try { fs.unlinkSync(NOTICE_FILE + ".3"); } catch (_) {}

  try { fs.unlinkSync(NOTICE_FILE); } catch (_) {}

  console.log("\n===== 結果: " + (failures === 0 ? "PASS" : "FAIL " + failures + "件") + " =====");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
