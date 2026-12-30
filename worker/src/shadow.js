/* ===== 影子環境：新模型先在背景陪跑，訪客看不到 =====
 * 正式模型（AI_MODEL）照常回答訪客；抽中的題目同時也交給候選模型（SHADOW_MODEL）回答一次，
 * 候選模型的回答不送出、不保存，只把兩邊的比較數字寫進 D1 的 shadow_runs，
 * 累積夠了再看 GET /shadow 的報告，決定要不要把 AI_MODEL 換成它。
 *
 * - 關掉：SHADOW_MODEL 留空（預設）。
 * - 抽樣：SHADOW_RATE 0～1，預設 0.2（五題抽一題）。每抽一題就多用一次模型，會吃每天的免費額度。
 * - 不影響正式回答：候選模型在背景跑，出錯、超時、額度用完都只記一筆錯誤。
 * - 隱私：和主題統計一樣，不存問題和回答內容，只存主題、時間和數字。
 */
import { toTrad } from "./s2t.js";

const SHADOW_TIMEOUT = 45_000;

export function shadowOn(env, hasAttachment) {
  if (!env.SHADOW_MODEL || env.SHADOW_MODEL === env.AI_MODEL) return false;
  if (hasAttachment) return false; // 附件題不陪跑：候選模型不一定看得懂圖，也比較耗額度
  const rate = Math.min(1, Math.max(0, Number(env.SHADOW_RATE ?? 0.2) || 0));
  return Math.random() < rate;
}

// 正式模型串流時，邊收邊記：第一個字多久出來、總共花多久、原始文字
export function primaryRecorder() {
  const t0 = Date.now();
  let first = null;
  let raw = "";
  let resolve;
  const done = new Promise((r) => (resolve = r));
  return {
    push(t) {
      if (first === null) first = Date.now() - t0;
      raw += t;
    },
    finish(error) {
      resolve({ raw, firstMs: first, ms: Date.now() - t0, error: error || null });
    },
    done,
  };
}

// 背景跑候選模型，等正式模型講完再比較、寫入 D1
export async function runShadow(env, { input, topic, primary }) {
  const t0 = Date.now();
  let raw = "";
  let error = null;
  try {
    const r = await Promise.race([
      env.AI.run(env.SHADOW_MODEL, { ...input, stream: false }),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), SHADOW_TIMEOUT)),
    ]);
    raw = String(r?.choices?.[0]?.message?.content ?? r?.response ?? "");
    if (!raw.trim()) error = "empty";
  } catch (e) {
    error = /4006|limit|quota|429/i.test(e?.message || "") ? "quota" : String(e?.message || "error").slice(0, 60);
  }
  const shadowMs = Date.now() - t0;
  const p = await primary.done;
  if (p.error) return; // 正式模型自己出錯，這題不算
  const a = check(p.raw);
  const b = check(raw);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO shadow_runs (ts, topic, primary_model, shadow_model, primary_ms, primary_first_ms, shadow_ms,
           primary_len, shadow_len, similarity, primary_simp, shadow_simp, primary_think, shadow_think,
           primary_latin, shadow_latin, shadow_error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`
      ).bind(
        Date.now(), topic, env.AI_MODEL, env.SHADOW_MODEL, p.ms, p.firstMs, error ? null : shadowMs,
        a.len, error ? null : b.len, error ? null : similarity(toTrad(p.raw), toTrad(raw)),
        a.simp, error ? null : b.simp, a.think, error ? null : b.think,
        a.latin, error ? null : b.latin, error
      ),
      env.DB.prepare("DELETE FROM shadow_runs WHERE id <= (SELECT MAX(id) FROM shadow_runs) - 2000"), // 只留最近 2000 筆
    ]);
  } catch (e) {
    console.error("shadow write", e?.message);
  }
}

// 回答品質的簡單檢查（都是 0／1 或數字，不存文字本身）
function check(s) {
  const text = String(s || "");
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  return {
    len: [...text].length,
    simp: toTrad(text) !== text ? 1 : 0, // 需要繁簡轉換或換大陸用語才能上線
    think: /<\/?think>|思考過程|thinking process/i.test(text) ? 1 : 0, // 把思考過程講出來
    latin: letters > han ? 1 : 0, // 英文比中文多（訪客用中文問時通常是答錯語言）
  };
}

// 兩段回答有多像：中文字兩兩一組的重疊比例（0～1），只用來看候選模型有沒有大幅偏離
function similarity(x, y) {
  const grams = (s) => {
    const c = [...s.replace(/\s+/g, "")];
    const g = new Set();
    for (let i = 0; i < c.length - 1; i++) g.add(c[i] + c[i + 1]);
    return g;
  };
  const a = grams(x);
  const b = grams(y);
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const k of a) if (b.has(k)) inter++;
  return Math.round((inter / (a.size + b.size - inter)) * 1000) / 1000;
}

// GET /shadow：最近 N 天（預設 7，最多 30）兩邊的比較，依候選模型分組
export async function shadowReport(req, env, h, json) {
  if (!env.DB) return json({ error: "沒有資料庫" }, 500, h);
  const days = Math.min(30, Math.max(1, Number(new URL(req.url).searchParams.get("days")) || 7));
  const since = Date.now() - days * 86400e3;
  try {
    const { results } = await env.DB.prepare(
      `SELECT shadow_model, primary_model,
         COUNT(*) AS runs,
         SUM(shadow_error IS NOT NULL) AS shadow_errors,
         SUM(shadow_error = 'quota') AS shadow_quota,
         ROUND(AVG(primary_ms)) AS primary_ms, ROUND(AVG(shadow_ms)) AS shadow_ms,
         ROUND(AVG(primary_first_ms)) AS primary_first_ms,
         ROUND(AVG(primary_len)) AS primary_len, ROUND(AVG(shadow_len)) AS shadow_len,
         ROUND(AVG(similarity), 3) AS similarity,
         SUM(primary_simp) AS primary_simp, SUM(shadow_simp) AS shadow_simp,
         SUM(primary_think) AS primary_think, SUM(shadow_think) AS shadow_think,
         SUM(primary_latin) AS primary_latin, SUM(shadow_latin) AS shadow_latin,
         MIN(ts) AS first_ts, MAX(ts) AS last_ts
       FROM shadow_runs WHERE ts >= ?1 GROUP BY shadow_model, primary_model ORDER BY last_ts DESC`
    ).bind(since).all();
    return json({ enabled: Boolean(env.SHADOW_MODEL), shadow_model: env.SHADOW_MODEL || null, rate: Number(env.SHADOW_RATE ?? 0.2), days, models: results.map(verdict) }, 200, h);
  } catch (e) {
    console.error("shadow report", e?.message);
    return json({ error: "還沒有影子環境的資料表，先跑 migrations" }, 500, h);
  }
}

// 給一個白話的建議：資料夠不夠、有沒有擋上線的問題
function verdict(r) {
  const ok = r.runs - r.shadow_errors;
  const issues = [];
  if (r.runs < 30) issues.push(`樣本只有 ${r.runs} 題，至少累積 30 題再判斷`);
  if (r.shadow_errors / r.runs > 0.05) issues.push(`候選模型失敗 ${r.shadow_errors} 次（其中額度不足 ${r.shadow_quota} 次）`);
  if (ok && r.shadow_think > 0) issues.push(`候選模型有 ${r.shadow_think} 題把思考過程講出來`);
  if (ok && r.shadow_latin > r.primary_latin) issues.push(`候選模型有 ${r.shadow_latin} 題答成英文`);
  if (ok && r.shadow_ms > r.primary_ms * 1.5) issues.push(`候選模型慢很多（平均 ${r.shadow_ms} 毫秒，正式 ${r.primary_ms} 毫秒）`);
  if (ok && r.similarity !== null && r.similarity < 0.15) issues.push(`兩邊的回答差很多（相似度 ${r.similarity}），要抽題人工看`);
  return { ...r, verdict: issues.length ? issues : ["沒有擋上線的問題，可以抽幾題人工確認後換成正式模型"] };
}
