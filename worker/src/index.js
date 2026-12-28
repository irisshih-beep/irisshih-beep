/* Penelope 的後端：保管金鑰，轉接 Claude（自由對話）與 Azure 台灣中文神經語音 */
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM } from "./persona.js";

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
      "Access-Control-Allow-Methods": "POST, OPTIONS",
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

  if (!env.ANTHROPIC_API_KEY) return json({ error: "分身的 AI 還沒設定好。" }, 503, h);

  // 串流回覆：用 SSE 一段一段送出文字，前端邊收邊顯示
  //   data: {"t":"文字"}      一段文字
  //   data: {"refusal":"…"}   這題不回答（前端丟掉已顯示的部分，改顯示這句）
  //   data: {"error":"…"}     中途出錯
  //   data: {"done":true}     結束
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const stream = client.beta.messages.stream({
    model: "claude-opus-5-5",
    max_tokens: 2000,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages,
  });

  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const send = (o) => w.write(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
  ctx.waitUntil(
    (async () => {
      try {
        for await (const ev of stream) {
          if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") await send({ t: ev.delta.text });
        }
        const msg = await stream.finalMessage();
        if (msg.stop_reason === "refusal") await send({ refusal: "這題我不方便回答，換個問題聊聊吧。" });
        await send({ done: true });
      } catch (e) {
        stream.abort(); // 訪客關掉頁面或連線出錯時，別讓 Claude 繼續生成
        const error =
          e instanceof Anthropic.RateLimitError ? "現在問的人有點多，等一下再試。" : "分身暫時連不上，等一下再試。";
        await send({ error }).catch(() => {});
        if (!(e instanceof Anthropic.APIError)) console.error(e);
      } finally {
        await w.close().catch(() => {});
      }
    })()
  );
  return new Response(readable, {
    headers: { ...h, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
  });
}

const esc = (s) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);

async function tts(req, env, h, ctx) {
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
    if (req.method !== "POST") return json({ error: "只接受 POST" }, 405, headers);
    const path = new URL(req.url).pathname;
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
