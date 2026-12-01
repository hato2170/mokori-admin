/* ============================================================
   mokori-admin / 直接認証（本体が落ちているとき用）
   ・mokori01 / mokori02 / filterexit が全部落ちていても、
     Firestore の users/{uid}.passwordHash（bcrypt）を直接照合して
     管理者だけログインできるようにする。
   ・照合のしかたは repo_mokori/server.js の passwordMatches と同じ
     （全角英数・前後の空白を救済）。
   ・管理者は uid だけで判定する（名前は誰でも取れるため）。
   ============================================================ */
"use strict";

// bcrypt の照合に失敗したときも、ユーザーが居ないときと同じくらい時間をかける
// （ユーザー名の存在を応答時間から推測されないように）
const DUMMY_HASH = "$2b$12$Q.L/dLHiH3E/sYU0IPdqU.3uE.D8tCPIGTf5RkxJOMHz3ocnkiFda";

function normalizeUsernameKey(value) {
  return String(value == null ? "" : value).normalize("NFKC").trim().toLowerCase();
}

// Firestore のドキュメントIDとして使えない値（/ を含む・制御文字・予約語）
function isReservedUsernameKey(key) {
  const k = String(key == null ? "" : key);
  if (k === "." || k === "..") return true;
  if (/^__.*__$/.test(k)) return true;
  if (k.length === 0 || k.length > 200) return true;
  if (/[\u0000-\u001f\u007f/]/.test(k)) return true;
  return false;
}

function createDirectAuth({ firestore, bcrypt, adminUids = [], logger = console } = {}) {
  const adminSet = new Set(
    (Array.isArray(adminUids) ? adminUids : [])
      .map((u) => String(u || "").trim())
      .filter(Boolean)
  );

  function isAdminUid(uid) {
    if (!uid) return false;
    return adminSet.has(String(uid));
  }

  async function passwordMatches(password, hash) {
    if (!password || !hash) return false;
    if (await bcrypt.compare(password, hash)) return true;
    const nfkc = String(password).normalize("NFKC");
    if (nfkc !== password && (await bcrypt.compare(nfkc, hash))) return true;
    const trimmed = nfkc.trim();
    if (trimmed && trimmed !== nfkc && (await bcrypt.compare(trimmed, hash))) return true;
    return false;
  }

  // usernames 索引を「完全一致 → 正規化した名前」の順で引く。
  // 索引が欠けていても users から見つけられるようにする（本体と同じ順番）。
  async function findUserDoc(rawUsername) {
    const trimmed = String(rawUsername == null ? "" : rawUsername).trim();
    const exactKey = trimmed.toLowerCase();
    const normalizedKey = normalizeUsernameKey(trimmed);
    if (isReservedUsernameKey(exactKey)) return null;

    let doc = await firestore.collection("usernames").doc(exactKey).get();
    if (!doc.exists && normalizedKey !== exactKey && !isReservedUsernameKey(normalizedKey)) {
      doc = await firestore.collection("usernames").doc(normalizedKey).get();
    }
    if (doc.exists) return doc;

    // usernames 索引に無い場合の保険
    try {
      const snap = await firestore
        .collection("users")
        .where("username", "==", trimmed)
        .limit(1)
        .get();
      if (snap && !snap.empty) return snap.docs[0];
      if (normalizedKey !== exactKey) {
        const snap2 = await firestore
          .collection("users")
          .where("usernameLower", "==", normalizedKey)
          .limit(1)
          .get();
        if (snap2 && !snap2.empty) return snap2.docs[0];
      }
    } catch (e) {
      logger.warn("[direct-auth] users 検索に失敗:", e.message);
    }
    return doc;
  }

  function refParentId(doc) {
    return doc && doc.ref && doc.ref.parent && doc.ref.parent.id;
  }

  /**
   * @returns {Promise<{kind:'ok',uid:string,username:string}
   *                 | {kind:'rejected',status:number,error:string}
   *                 | {kind:'error',status:number,error:string,detail?:string}>}
   */
  async function login(username, password) {
    if (!firestore) {
      return { kind: "error", status: 503, error: "直接認証が設定されていません。" };
    }

    let usernameDoc;
    try {
      usernameDoc = await findUserDoc(username);
    } catch (e) {
      logger.warn("[direct-auth] Firestore 参照に失敗:", e.message);
      return {
        kind: "error",
        status: 503,
        error: "データベースに接続できませんでした。",
        detail: e.message
      };
    }

    if (!usernameDoc || !usernameDoc.exists) {
      await bcrypt.compare(String(password || ""), DUMMY_HASH).catch(() => {});
      return { kind: "rejected", status: 401, error: "ユーザー名またはパスワードが違います。" };
    }

    const isUserDoc = refParentId(usernameDoc) === "users";
    const uid = isUserDoc ? usernameDoc.id : (usernameDoc.data() || {}).uid;
    if (!uid) {
      await bcrypt.compare(String(password || ""), DUMMY_HASH).catch(() => {});
      return { kind: "rejected", status: 401, error: "ユーザー名またはパスワードが違います。" };
    }

    // 管理者以外は、パスワードを照合する前にここで止める（読み取りも減らす）
    if (!isAdminUid(uid)) {
      return {
        kind: "rejected",
        status: 403,
        error: "このアカウントは管理者ではありません。"
      };
    }

    let userDoc = usernameDoc;
    try {
      if (!isUserDoc) userDoc = await firestore.collection("users").doc(uid).get();
    } catch (e) {
      logger.warn("[direct-auth] users 参照に失敗:", e.message);
      return {
        kind: "error",
        status: 503,
        error: "データベースに接続できませんでした。",
        detail: e.message
      };
    }
    if (!userDoc || !userDoc.exists) {
      return { kind: "rejected", status: 401, error: "ユーザー名またはパスワードが違います。" };
    }

    const userData = userDoc.data() || {};
    if (!userData.passwordHash) {
      return { kind: "rejected", status: 401, error: "パスワードが違います。" };
    }

    const valid = await passwordMatches(String(password || ""), userData.passwordHash);
    if (!valid) {
      return { kind: "rejected", status: 401, error: "パスワードが違います。" };
    }

    return {
      kind: "ok",
      uid: String(uid),
      username: userData.username || String(username).trim()
    };
  }

  return { login, isAdminUid, findUserDoc, passwordMatches };
}

module.exports = { createDirectAuth, normalizeUsernameKey, isReservedUsernameKey };
