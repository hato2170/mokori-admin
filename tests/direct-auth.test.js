/* mokori-admin の単体テスト
   ・lib/direct-auth.js : 本体が全滅したときの Firestore 直接照合
   ・lib/login-fallback.js : mokori01 → mokori02 → filterexit の順番と打ち切り
   実行: node tests/direct-auth.test.js
   本物のFirestore・本番データには一切触れません（すべて偽物のDB）。 */
"use strict";

const path = require("path");
const bcrypt = require("bcryptjs");
const { createDirectAuth } = require("../lib/direct-auth");
const { createBaseClient } = require("../lib/login-fallback");

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else {
    failures++;
    console.log("  FAIL " + name + (extra ? " → " + extra : ""));
  }
}
function section(t) {
  console.log("\n" + t);
}

const ADMIN_UID = "uaqnYMGGkjbgXWMauTxcrUXUOX13";
const OTHER_UID = "someoneelse0000000000000";

// 偽の Firestore（必要なメソッドだけ）
function fakeFirestore({ usernames = {}, users = {}, throwOnGet = false } = {}) {
  function snapshot(coll, id) {
    const store = coll === "usernames" ? usernames : users;
    const data = store[id];
    return {
      exists: Boolean(data),
      id,
      ref: { parent: { id: coll } },
      data: () => (data ? { ...data } : undefined)
    };
  }
  function ref(coll, id) {
    return {
      id,
      ref: { parent: { id: coll } },
      async get() {
        if (throwOnGet) throw new Error("permission-denied (fake)");
        return snapshot(coll, id);
      }
    };
  }
  return {
    collection(name) {
      return {
        doc(id) {
          return ref(name, id);
        },
        where(field, _op, value) {
          return {
            limit() {
              return this;
            },
            async get() {
              if (throwOnGet) throw new Error("permission-denied (fake)");
              const docs = Object.entries(users)
                .filter(([, d]) => d && d[field] === value)
                .map(([id]) => snapshot("users", id));
              return { empty: docs.length === 0, docs };
            }
          };
        }
      };
    }
  };
}

async function main() {
  const password = "Kamo-Test-1234";
  const hash = await bcrypt.hash(password, 4); // テストなので軽いコストで
  const otherHash = await bcrypt.hash("other-pass", 4);

  const db = fakeFirestore({
    usernames: {
      kamo: { uid: ADMIN_UID, username: "かも" },
      friend: { uid: OTHER_UID, username: "friend" }
    },
    users: {
      [ADMIN_UID]: { username: "かも", passwordHash: hash },
      [OTHER_UID]: { username: "friend", passwordHash: otherHash }
    }
  });

  const direct = createDirectAuth({
    firestore: db,
    bcrypt,
    adminUids: [ADMIN_UID],
    logger: { warn() {}, log() {} }
  });

  section("[1] 管理者 + 正しいパスワード → ログイン成功");
  const r1 = await direct.login("kamo", password);
  check("kind=ok", r1.kind === "ok", JSON.stringify(r1));
  check("uid が管理者", r1.uid === ADMIN_UID);
  check("username は保存されている表示名", r1.username === "かも");

  section("[2] 管理者 + 間違ったパスワード → 401");
  const r2 = await direct.login("kamo", "wrong-password");
  check("kind=rejected", r2.kind === "rejected");
  check("status=401", r2.status === 401);

  section("[3] 管理者以外 + 正しいパスワード → 403");
  const r3 = await direct.login("friend", "other-pass");
  check("kind=rejected", r3.kind === "rejected");
  check("status=403（管理者ではない）", r3.status === 403);

  section("[4] 存在しないユーザー名 → 401");
  const r4 = await direct.login("nobody", "whatever");
  check("kind=rejected", r4.kind === "rejected");
  check("status=401", r4.status === 401);

  section("[5] 全角英数で打ってしまったパスワードでも通る（NFKC）");
  const fullWidth = "Ｋａｍｏ－Ｔｅｓｔ－１２３４";
  const r5 = await direct.login("kamo", fullWidth);
  check("kind=ok", r5.kind === "ok", JSON.stringify(r5));

  section("[6] 全角・大文字のユーザー名でも索引を正規化して見つける");
  const r6 = await direct.login("ＫＡＭＯ", password);
  check("kind=ok", r6.kind === "ok", JSON.stringify(r6));

  section("[7] usernames 索引が欠けていても users から探せる");
  const db2 = fakeFirestore({
    usernames: {},
    users: { [ADMIN_UID]: { username: "kamo", usernameLower: "kamo", passwordHash: hash } }
  });
  const direct2 = createDirectAuth({ firestore: db2, bcrypt, adminUids: [ADMIN_UID] });
  const r7 = await direct2.login("kamo", password);
  check("kind=ok", r7.kind === "ok", JSON.stringify(r7));

  section("[8] Firestore の予約キーでも例外にせず 401");
  for (const key of [".", "..", "__x__", "a/b"]) {
    const r = await direct.login(key, "x");
    check(`「${key}」→ rejected 401`, r.kind === "rejected" && r.status === 401, JSON.stringify(r));
  }

  section("[9] Firestore に届かない → error 503（ログイン成功にしない）");
  const db3 = fakeFirestore({ throwOnGet: true });
  const direct3 = createDirectAuth({ firestore: db3, bcrypt, adminUids: [ADMIN_UID] });
  const r9 = await direct3.login("kamo", password);
  check("kind=error", r9.kind === "error");
  check("status=503", r9.status === 503);
  check("ok ではない", r9.ok !== true);

  section("[10] サービスアカウント未設定（firestore=null）→ 503");
  const direct4 = createDirectAuth({ firestore: null, bcrypt, adminUids: [ADMIN_UID] });
  const r10 = await direct4.login("kamo", password);
  check("kind=error / 503", r10.kind === "error" && r10.status === 503, JSON.stringify(r10));

  // ---------------- login-fallback ----------------
  section("[11] 本体の候補：落ちている mokori01 を飛ばして mokori02 でログイン");
  const calls = [];
  const fakeFetch = (url, init) => {
    calls.push(url);
    if (url.startsWith("https://mokori01.example")) return Promise.reject(Object.assign(new Error("conn"), { name: "TimeoutError" }));
    if (url.startsWith("https://mokori02.example")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ token: "custom-token", username: "かも" })
      });
    }
    return Promise.reject(new Error("should not reach filterexit"));
  };
  const client = createBaseClient({
    bases: ["https://mokori01.example", "https://mokori02.example", "https://filterexit.example"],
    fetchImpl: fakeFetch,
    timeoutMs: 1000,
    logger: { warn() {} }
  });
  const l11 = await client.login("kamo", password);
  check("kind=ok", l11.kind === "ok", JSON.stringify(l11));
  check("使ったのは mokori02", l11.base === "https://mokori02.example", l11.base);
  check("mokori01 を先に試している", calls[0].startsWith("https://mokori01.example"));
  check("filterexit までは行かない", !calls.some((u) => u.includes("filterexit")));

  section("[12] パスワード違い(401)は確定的 → 次の候補を試さない");
  const calls2 = [];
  const fakeFetch2 = (url) => {
    calls2.push(url);
    return Promise.resolve({ ok: false, status: 401, json: async () => ({ error: "パスワードが違います。" }) });
  };
  const client2 = createBaseClient({
    bases: ["https://mokori01.example", "https://mokori02.example"],
    fetchImpl: fakeFetch2,
    timeoutMs: 1000,
    logger: { warn() {} }
  });
  const l12 = await client2.login("kamo", "bad");
  check("kind=rejected", l12.kind === "rejected");
  check("status=401", l12.status === 401);
  check("mokori02 は呼ばれない（1回だけ）", calls2.length === 1, String(calls2.length));

  section("[13] 503/500 は次の候補へ → 全滅なら unreachable");
  const calls3 = [];
  const fakeFetch3 = (url) => {
    calls3.push(url);
    return Promise.resolve({ ok: false, status: url.includes("mokori02") ? 503 : 502, json: async () => ({}) });
  };
  const client3 = createBaseClient({
    bases: ["https://mokori01.example", "https://mokori02.example", "https://filterexit.example"],
    fetchImpl: fakeFetch3,
    timeoutMs: 1000,
    logger: { warn() {} }
  });
  const l13 = await client3.login("kamo", password);
  check("kind=unreachable", l13.kind === "unreachable", JSON.stringify(l13));
  check("3台とも試した", calls3.length === 3, String(calls3.length));
  check("attempts に3件", (l13.attempts || []).length === 3);

  section("[14] 候補の重複・末尾スラッシュを正規化");
  const client4 = createBaseClient({
    bases: ["https://mokori01.example/", "https://mokori01.example", "https://mokori02.example/"],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    logger: { warn() {} }
  });
  check("2台にまとまる", client4.bases.length === 2, JSON.stringify(client4.bases));
  check("スラッシュが取れている", client4.bases[0] === "https://mokori01.example");

  console.log("\n===== 結果: " + (failures === 0 ? "PASS" : "FAIL " + failures + "件") + " =====");
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
