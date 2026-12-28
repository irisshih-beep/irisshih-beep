/* Penelope 的後端：用 Cloudflare Workers AI 自由對話，轉接 Azure 台灣中文神經語音 */
import { SYSTEM } from "./persona.js";
import { tradStream, toTrad } from "./s2t.js";
import { topicOf, TOPICS, OTHER, NPC_LIST } from "./topics.js";

const MAX_TURNS = 12;      // 只帶最近 12 則對話
const MAX_CHARS = 500;     // 每則訊息最多 500 字
const MAX_TTS = 400;       // 每次轉語音最多 400 字

function cors(req, env) {
  const origin = req.headers.get("Origin") || "";
  const ok = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).includes(origin);
  return {
    ok,
    headers: {
      "Access-Control-Allow-Origin": ok ? origin : "null",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  };
}
const json = (data, status, headers) =>
  new Response(JSON.stringify(data), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });

async function chat(req, env, h, ctx) {
  const body = await req.json().catch(() => null);
  const msgs = Array.isArray(body?.messages) ? body.messages : null;
  if (!msgs || !msgs.length) return json({ error: "沒有訊息" }, 400, h);
  const messages = msgs
    .slice(-MAX_TURNS)
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== "user") return json({ error: "最後一則要是使用者的訊息" }, 400, h);

  // 串流回覆：用 SSE 一段一段送出文字，前端邊收邊顯示
  //   data: {"t":"文字"}      一段文字
  //   data: {"error":"…"}     中途出錯
  //   data: {"done":true}     結束
  let upstream;
  try {
    upstream = await env.AI.run(env.AI_MODEL, {
      messages: [{ role: "system", content: SYSTEM }, ...messages],
      stream: true,
      max_tokens: 600,
      chat_template_kwargs: { enable_thinking: false }, // 聊天不需要長考，回得快比較重要
    });
  } catch (e) {
    console.error("Workers AI", env.AI_MODEL, e?.message);
    const busy = /4006|limit|quota|capacity|429/i.test(e?.message || "");
    return json({ error: busy ? "今天問的人太多了，明天再來聊。" : "分身暫時連不上，等一下再試。" }, busy ? 429 : 502, h);
  }

  // 統計：只記這一題屬於哪個主題，不存問題內容
  const topic = topicOf(messages[messages.length - 1].content);
  ctx.waitUntil(recordTopic(env, topic));

  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const send = (o) => w.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
  send({ topic }); // 先告訴前端這題的主題，辦公室裡的小人會帶著它走向 Penelope
  ctx.waitUntil(
    (async () => {
      const rd = upstream.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const trad = tradStream(); // 百分之百繁體中文
      try {
        for (;;) {
          const { value, done } = await rd.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") continue;
            let m;
            try { m = JSON.parse(data); } catch { continue; }
            // 新模型是 OpenAI 格式（choices[0].delta.content），舊模型是 { response }
            const t = m.choices?.[0]?.delta?.content ?? m.response;
            if (typeof t === "string" && t) {
              const out = trad.push(t);
              if (out) await send({ t: out });
            }
          }
        }
        const rest = trad.flush();
        if (rest) await send({ t: rest });
        await send({ done: true });
      } catch (e) {
        rd.cancel().catch(() => {}); // 訪客關掉頁面或出錯時，停止生成
        console.error("Workers AI stream", e?.message);
        await send({ error: "分身暫時連不上，等一下再試。" }).catch(() => {});
      } finally {
        await w.close().catch(() => {});
      }
    })()
  );
  return new Response(readable, {
    headers: { ...h, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

/* ===== 提問主題統計（D1）===== */
const twDay = (ts = Date.now()) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10); // 台灣日期

async function recordTopic(env, topic) {
  if (!env.DB) return;
  const now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO topic_counts (topic, day, n) VALUES (?1, ?2, 1) ON CONFLICT(topic, day) DO UPDATE SET n = n + 1").bind(topic, twDay(now)),
      env.DB.prepare("INSERT INTO recent (topic, ts) VALUES (?1, ?2)").bind(topic, now),
      env.DB.prepare("DELETE FROM recent WHERE id <= (SELECT MAX(id) FROM recent) - 50"), // 只留最近 50 筆
    ]);
  } catch (e) {
    console.error("stats write", e?.message);
  }
}

// GET /stats：各主題累計與今天的次數、最近的提問主題。快取 20 秒，不會每次都查資料庫。
async function stats(env, h, ctx) {
  const key = new Request("https://cache.penelope/stats");
  const hit = await caches.default.match(key);
  if (hit) return new Response(hit.body, { headers: { ...h, "Content-Type": "application/json; charset=utf-8", "X-Cache": "HIT" } });
  if (!env.DB) return json({ error: "統計還沒設定好" }, 503, h);
  try {
    const today = twDay();
    const [all, day, rec] = await env.DB.batch([
      env.DB.prepare("SELECT topic, SUM(n) AS n FROM topic_counts GROUP BY topic"),
      env.DB.prepare("SELECT topic, n FROM topic_counts WHERE day = ?1").bind(today),
      env.DB.prepare("SELECT topic, ts FROM recent ORDER BY id DESC LIMIT 20"),
    ]);
    const todayMap = Object.fromEntries(day.results.map((r) => [r.topic, r.n]));
    const allMap = Object.fromEntries(all.results.map((r) => [r.topic, r.n]));
    const topics = [...TOPICS.map(([t]) => t), OTHER]
      .map((t) => ({ topic: t, total: allMap[t] || 0, today: todayMap[t] || 0 }))
      .sort((a, b) => b.total - a.total);
    const body = JSON.stringify({
      total: topics.reduce((s, t) => s + t.total, 0),
      today: topics.reduce((s, t) => s + t.today, 0),
      topics,
      recent: rec.results,
      at: Date.now(),
    });
    ctx.waitUntil(caches.default.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=20" } })));
    return new Response(body, { headers: { ...h, "Content-Type": "application/json; charset=utf-8", "X-Cache": "MISS" } });
  } catch (e) {
    console.error("stats read", e?.message);
    return json({ error: "統計暫時讀不到" }, 502, h);
  }
}

/* ===== 辦公室小人的提問（GET /npc）=====
   GET /npc        → 題庫 [{id, topic, q}]
   GET /npc?id=3   → {id, topic, q, a}：Penelope 的回答，快取 7 天，每題一週最多叫一次模型；不算進統計 */
const NPC_NOTE = "\n\n# 這一題的情境\n這是路過辦公室的訪客隨口問的，你要在他面前用對話泡泡回答：1～2 句、60 個字以內，口語、直接給重點，不要列點，不要反問。";
async function npc(req, env, h, ctx) {
  const idParam = new URL(req.url).searchParams.get("id");
  const ok = (body, maxAge) => new Response(body, { headers: { ...h, "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${maxAge}` } });
  if (idParam === null) return ok(JSON.stringify(NPC_LIST), 3600);
  const item = NPC_LIST[Number(idParam)];
  if (!item || !/^\d+$/.test(idParam)) return json({ error: "沒有這一題" }, 404, h);

  const key = new Request(`https://cache.penelope/npc/${item.id}?v=${encodeURIComponent(item.q)}`);
  const hit = await caches.default.match(key);
  if (hit) return ok(await hit.text(), 600);
  try {
    const r = await env.AI.run(env.AI_MODEL, {
      messages: [{ role: "system", content: SYSTEM + NPC_NOTE }, { role: "user", content: item.q }],
      max_tokens: 200,
      chat_template_kwargs: { enable_thinking: false },
    });
    const raw = r?.choices?.[0]?.message?.content ?? r?.response ?? "";
    const a = toTrad(String(raw).replace(/<think>[\s\S]*?<\/think>/g, "").trim());
    if (!a) throw new Error("空的回答");
    const body = JSON.stringify({ ...item, a });
    ctx.waitUntil(caches.default.put(key, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=604800" } })));
    return ok(body, 600);
  } catch (e) {
    console.error("npc", item.id, e?.message);
    return json({ error: "Penelope 現在沒空回答" }, 502, h);
  }
}

const esc = (s) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);

async function tts(req, env, h, ctx) {
  // 沒設 Azure 金鑰就直接說「沒有雲端語音」，前端記住後改用裝置內建的聲音，不用每次白等
  if (!env.AZURE_SPEECH_KEY) return json({ error: "雲端語音沒有設定", off: true }, 503, h);
  const body = await req.json().catch(() => null);
  const text = typeof body?.text === "string" ? body.text.trim().slice(0, MAX_TTS) : "";
  if (!text) return json({ error: "沒有文字" }, 400, h);
  const rate = Math.min(1.5, Math.max(0.6, Number(body?.rate) || 1));

  // 同一句話只合成一次，之後從快取拿（省錢也比較快）
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${env.AZURE_VOICE}|${rate}|${text}`));
  const key = new Request(`https://cache.penelope/tts/${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: { ...h, "Content-Type": "audio/mpeg", "X-Cache": "HIT" } });

  const pct = Math.round((rate - 1) * 100);
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-TW"><voice name="${env.AZURE_VOICE}"><mstts:express-as style="cheerful" styledegree="0.6"><prosody rate="${pct >= 0 ? "+" : ""}${pct}%">${esc(text)}</prosody></mstts:express-as></voice></speak>`;
  const r = await fetch(`https://${env.AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": env.AZURE_SPEECH_KEY,
      "Content-Type": "application/ssml+xml",
      "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
      "User-Agent": "penelope-worker",
    },
    body: ssml,
  });
  if (!r.ok) return json({ error: "語音暫時無法使用" }, 502, h);
  const audio = await r.arrayBuffer();
  ctx.waitUntil(cache.put(key, new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=2592000" } })));
  return new Response(audio, { headers: { ...h, "Content-Type": "audio/mpeg", "X-Cache": "MISS" } });
}

export default {
  async fetch(req, env, ctx) {
    const { ok, headers } = cors(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: ok ? 204 : 403, headers });
    if (!ok) return json({ error: "不允許的來源" }, 403, headers);
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/stats") return stats(env, headers, ctx);
    if (req.method === "GET" && path === "/npc") return npc(req, env, headers, ctx);
    if (req.method !== "POST") return json({ error: "只接受 POST" }, 405, headers);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    if (path === "/chat") {
      if (!(await env.CHAT_LIMIT.limit({ key: ip })).success) return json({ error: "問太快了，休息一下再問。" }, 429, headers);
      return chat(req, env, headers, ctx);
    }
    if (path === "/tts") {
      if (!(await env.TTS_LIMIT.limit({ key: ip })).success) return json({ error: "語音太多次了，等一下再聽。" }, 429, headers);
      return tts(req, env, headers, ctx);
    }
    return json({ error: "找不到" }, 404, headers);
  },
};
