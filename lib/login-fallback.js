/* ============================================================
   mokori-admin / 本体の複数候補に順番に問い合わせる
   ・mokori01 が落ちていても mokori02 / filterexit でログインできるようにする。
   ・「パスワード違い」など確定的な返事はそのまま返し、通信不可・5xx のときだけ
     次の候補へ進む（無駄な試行と時間を増やさない）。
   ============================================================ */
"use strict";

const DEFINITIVE_STATUS = new Set([400, 401, 403, 404, 429]);

function createBaseClient({ bases = [], fetchImpl = fetch, timeoutMs = 8000, logger = console } = {}) {
  const list = [...new Set((bases || []).map((b) => String(b || "").replace(/\/+$/, "")).filter(Boolean))];

  async function raw(base, pathname, init = {}, timeout = timeoutMs) {
    const url = `${base}${pathname}`;
    return fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(timeout)
    });
  }

  // ログイン: 成功 or 確定的な失敗で止まる。全滅なら unreachable。
  async function login(username, password) {
    const attempts = [];
    for (const base of list) {
      try {
        const r = await raw(base, "/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, password })
        });
        const body = await r.json().catch(() => ({}));
        if (r.ok) return { kind: "ok", base, status: r.status, body };
        if (DEFINITIVE_STATUS.has(r.status)) {
          return { kind: "rejected", base, status: r.status, body };
        }
        attempts.push({ base, status: r.status, reason: body.error || `HTTP ${r.status}` });
        logger.warn(`[login] ${base} → HTTP ${r.status}。次の候補へ`);
      } catch (e) {
        attempts.push({ base, status: 0, reason: (e && e.name) || "network" });
        logger.warn(`[login] ${base} → ${(e && e.name) || e.message}。次の候補へ`);
      }
    }
    return { kind: "unreachable", attempts };
  }

  // 読み取り系（中継・状態確認）: 最初に成功した候補を返す。
  async function firstOk(pathname, init = {}, timeout = timeoutMs) {
    const attempts = [];
    for (const base of list) {
      try {
        const r = await raw(base, pathname, init, timeout);
        if (r.ok) return { ok: true, base, response: r };
        attempts.push({ base, status: r.status });
      } catch (e) {
        attempts.push({ base, status: 0, reason: (e && e.name) || "network" });
      }
    }
    return { ok: false, attempts };
  }

  return { bases: list, login, firstOk, raw };
}

module.exports = { createBaseClient, DEFINITIVE_STATUS };
