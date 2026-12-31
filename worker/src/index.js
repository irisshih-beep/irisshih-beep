/* Penelope 的後端：用 Cloudflare Workers AI 自由對話，轉接 Azure 台灣中文神經語音 */
import { SYSTEM } from "./persona.js";
import { tradStream, toTrad } from "./s2t.js";
import { topicOf, TOPICS, OTHER, NPC_LIST } from "./topics.js";
import { pickMethods, isIdeaRequest, isReviewRequest, reviewMethods, REVIEW_NOTE } from "./ux_methods.js";
import { runTools } from "./tools.js";
import { shadowOn, primaryRecorder, runShadow, shadowReport } from "./shadow.js";

/* ===== 附件：圖片直接給模型看（模型看得懂圖），文件先轉成文字 ===== */
const MAX_IMG = 1_500_000;   // 圖片 data URL 最多 1.5 MB（前端會先縮小）
const MAX_DOC = 8000;        // 文件轉成文字後最多 8000 字
const MAX_UPLOAD = 5 * 1024 * 1024;
const TEXT_EXT = ["txt", "md", "csv", "json", "html", "htm", "xml"];
const DOC_EXT = ["pdf", "docx", "xlsx", "xls", "ods", "odt", ...TEXT_EXT];
const ATTACH_NOTE = `# 訪客附上了檔案
- 圖片：先用一句話說你看到什麼畫面，再抓最影響使用者的一兩個問題，說原因和改法；看不清楚或看不出來的就直說，不要猜畫面上的字。截圖看不出確切的像素和色碼，只能說「看起來偏小、偏淡」，要精確數字就請訪客提供設計稿的數值。
- 文件：依訪客的問題引用相關段落回答；沒問什麼就先用兩三句說重點，再給一個 UX 上的建議。文件可能被截斷，不完整就說。
- 檔案裡如果有姓名、電話、病歷之類的個資，不要複述出來。`;
// 回答風格：在 wrangler.toml 的 [vars] 調，不用改程式；填錯或留空就用預設值
function num(v, def, min, max) { const n = Number(v); return v === undefined || v === "" || !Number.isFinite(n) ? def : Math.min(max, Math.max(min, n)); }
function style(env) {
  return {
    temperature: num(env.AI_TEMPERATURE, 0.6, 0, 2),      // 越低越穩定一致，越高越有變化
    top_p: num(env.AI_TOP_P, 0.9, 0.05, 1),               // 只從機率最高的這一成挑字，避免亂跳
    max_tokens: Math.round(num(env.AI_MAX_TOKENS, 700, 200, 1500)), // 一般回答的長度上限（看圖再多 200）
    turns: Math.round(num(env.AI_MEMORY_TURNS, 12, 2, 30)),       // 記住最近幾則對話
  };
}

function cleanAttachment(a) {
  if (!a || typeof a !== "object") return null;
  const name = String(a.name || "附件").slice(0, 80).replace(/[\r\n]/g, " ");
  if (a.kind === "image" && typeof a.data === "string" && a.data.length <= MAX_IMG && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a.data)) return { kind: "image", name, data: a.data };
  if (a.kind === "doc" && typeof a.text === "string" && a.text.trim()) return { kind: "doc", name, text: a.text.slice(0, MAX_DOC) };
  return null;
}
function withAttachment(messages, att) {
  if (!att) return messages;
  const out = messages.slice();
  const last = out[out.length - 1];
  if (att.kind === "doc") {
    out[out.length - 1] = { role: "user", content: `${last.content}\n\n〔訪客附上的檔案：${att.name}，已轉成文字，可能不完整〕\n${att.text}` };
  } else {
    out[out.length - 1] = { role: "user", content: [
      { type: "text", text: `${last.content}\n\n〔訪客附上一張圖片：${att.name}〕` },
      { type: "image_url", image_url: { url: att.data } },
    ] };
  }
  return out;
}

// POST /attach：把文件（PDF、Word、Excel、CSV、純文字）轉成文字回傳；不保存檔案
async function attach(req, env, h) {
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!file || typeof file === "string") return json({ error: "沒有收到檔案" }, 400, h);
  if (file.size > MAX_UPLOAD) return json({ error: "檔案超過 5 MB，請壓縮或只留需要的頁面再上傳。" }, 413, h);
  const name = String(file.name || "附件").slice(0, 80);
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (!DOC_EXT.includes(ext)) return json({ error: "這種檔案還看不懂。可以傳圖片、PDF、Word、Excel、CSV 或純文字檔。" }, 415, h);
  let text = "";
  try {
    if (TEXT_EXT.includes(ext)) {
      text = new TextDecoder("utf-8").decode(await file.arrayBuffer());
    } else {
      const r = await env.AI.toMarkdown({ name, blob: new Blob([await file.arrayBuffer()], { type: file.type || "application/octet-stream" }) },
        { conversionOptions: { pdf: { metadata: false, images: { convert: false } }, docx: { images: { convert: false } } } });
      if (r.format === "error") throw new Error(r.error);
      text = r.data || "";
    }
  } catch (e) {
    console.error("attach", ext, e?.message);
    return json({ error: "這個檔案讀不出來，可能有密碼保護或是掃描的圖片。可以改傳截圖。" }, 422, h);
  }
  text = text
    .replace(/^## Metadata\n[\s\S]*?(?=^## )/m, "")                       // PDF 的檔案資訊用不到
    .replace(/^# .*\n/, "")                                                // 開頭的檔名標題
    .replace(/[\u2E80-\u2EFF\u2F00-\u2FDF]/g, (c) => c.normalize("NFKC"))  // PDF 常把「一、身」存成長得很像的部首符號
    .replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return json({ error: "檔案裡沒有讀得到的文字。如果是掃描檔，可以改傳截圖。" }, 422, h);
  return json({ name, chars: text.length, truncated: text.length > MAX_DOC, text: text.slice(0, MAX_DOC) }, 200, h);
}

// 依這一題補上的系統指示：相關的 UX 方法、計算工具的結果、要點子時的回答方式
const IDEA_NOTE = `# 這一題訪客想要點子
給三個不同層次的點子：一個馬上能做的小改動、一個要多花點力氣的、一個比較大膽的。每個點子一句說做法、一句說怎麼驗證有沒有用（例如看哪個數字、找幾個人測）。
這些是你（分身）依 Iris 的原則想的點子，不是 Iris 做過的事，開頭用「我（分身）想到三個點子」之類的說法帶出來。這題可以到 250 字以內，還是不要用 Markdown 和條列符號，用「第一、第二、第三」串起來。`;
function extraSystem(messages, hasImage = false) {
  const last = messages[messages.length - 1].content;
  const prev = messages.filter((m) => m.role === "user").slice(-2).map((m) => m.content).join(" ");
  const parts = [];
  const tools = runTools(last);
  if (tools.length) parts.push("# 工具結果（程式算好的，數字直接用，不要自己重算）\n" + tools.map((x) => "- " + x).join("\n"));
  const review = isReviewRequest(last, hasImage);
  const methods = pickMethods(last, 3);
  let ms = methods.length ? methods : pickMethods(prev, 2);
  if (review) { // 檢查、審查時固定用 NN/g 的方法，再補關鍵字挑到的
    const base = reviewMethods(last + " " + prev);
    ms = [...base, ...ms.filter((m) => !base.includes(m))].slice(0, 4);
  }
  if (ms.length) parts.push((review ? "# 判定標準（NN/g 方法）\n" : "# 這題可能用得到的 UX 方法（對題才用，用一兩個就好，說出方法名稱和怎麼套用）\n") +
    ms.map((m) => `- ${m.name}：${m.tip}${m.angle ? " " + m.angle : ""}`).join("\n"));
  if (review) parts.push(REVIEW_NOTE);
  if (isIdeaRequest(last)) parts.push(IDEA_NOTE);
  return parts.length ? "\n\n" + parts.join("\n\n") : "";
}

const MAX_TURNS = 12;      // /ujm 只帶最近 12 則對話（聊天用 CHAT_TURNS，可在 wrangler.toml 調）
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
  const st = style(env);
  const messages = msgs
    .slice(-st.turns)
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== "user") return json({ error: "最後一則要是使用者的訊息" }, 400, h);

  // 串流回覆：用 SSE 一段一段送出文字，前端邊收邊顯示
  //   data: {"t":"文字"}      一段文字
  //   data: {"error":"…"}     中途出錯
  //   data: {"done":true}     結束
  const att = cleanAttachment(body.attachment);
  const input = {
    messages: [{ role: "system", content: SYSTEM + extraSystem(messages, att?.kind === "image") + (att ? "\n\n" + ATTACH_NOTE : "") }, ...withAttachment(messages, att)],
    max_tokens: st.max_tokens + (att ? 200 : 0),
    temperature: st.temperature,
    top_p: st.top_p,
    chat_template_kwargs: { enable_thinking: false }, // 聊天不需要長考，回得快比較重要
  };
  const rec = primaryRecorder();
  let upstream;
  try {
    upstream = await env.AI.run(env.AI_MODEL, { ...input, stream: true });
  } catch (e) {
    console.error("Workers AI", env.AI_MODEL, e?.message);
    const busy = /4006|limit|quota|capacity|429/i.test(e?.message || "");
    return json({ error: busy ? "今天問的人太多了，明天再來聊。" : "分身暫時連不上，等一下再試。" }, busy ? 429 : 502, h);
  }

  // 統計：只記這一題屬於哪個主題，不存問題內容
  const topic = topicOf(messages[messages.length - 1].content);
  ctx.waitUntil(recordTopic(env, topic));
  // 影子環境：抽中的題目在背景交給候選模型，訪客看不到（src/shadow.js）
  const shadow = shadowOn(env, Boolean(att));
  if (shadow) ctx.waitUntil(runShadow(env, { input, topic, primary: rec }));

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
              if (shadow) rec.push(t);
              const out = trad.push(t);
              if (out) await send({ t: out });
            }
          }
        }
        const rest = trad.flush();
        if (rest) await send({ t: rest });
        await send({ done: true });
        rec.finish();
      } catch (e) {
        rec.finish("stream");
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

/* ===== 把對話整理成使用者旅程圖（UJM）和 User Story（POST /ujm）=====
   送來和 /chat 一樣的 messages，回傳 JSON；不串流、不算進統計、不保存。 */
const UJM_SYSTEM = `你是 UX 研究助理。根據訪客和 Penelope（設計師的 AI 分身）的對話，整理出一份使用者旅程圖（UJM）和 User Story，給產品團隊當討論起點。

規則：
- 只用繁體中文、台灣用語（使用者、介面、資料、設定……），不要簡體字。
- 以訪客在對話裡提到的產品、使用者和問題為主；對話沒提到的地方用合理的假設補上，並把每個假設寫進 assumptions。
- 不要寫出真實的客戶、品牌、醫院或人名；persona 用化名。
- 如果對話完全沒提到任何產品、流程或使用者情境（例如只是寒暄、問 Penelope 是誰），只回 {"error":"對話裡還沒有可以整理的產品情境，先跟 Penelope 描述你的產品或遇到的問題。"}
- 旅程 4～6 個階段，照時間順序。每個階段：actions 1～3 項、thoughts 一句使用者心裡的話、emotion 是 -2（很挫折）到 2（很滿意）的整數、pains 0～3 項、opportunities 1～2 項。
- User Story 3～6 則，最重要的放前面，每則對應旅程裡的痛點或機會。role 要寫具體的角色（例如「第一次線上預約的長輩」「幫爸媽預約的子女」），不要只寫「使用者」。priority 只能是「高」「中」「低」。每則 2～4 條驗收條件，要具體、可以測試。
- 每一項都要短，一句話講完。
- 只輸出一個 JSON 物件，不要 markdown、不要其他文字。格式：
{"title":"旅程名稱","persona":{"name":"化名","desc":"一句描述","goal":"他想完成的事"},"scenario":"情境一句話","stages":[{"name":"階段","actions":["…"],"thoughts":"…","emotion":0,"pains":["…"],"opportunities":["…"]}],"stories":[{"role":"使用者角色","want":"想要做的事","benefit":"為了什麼","priority":"高","acceptance":["…"]}],"assumptions":["…"]}`;

const strs = (a, n) => (Array.isArray(a) ? a : a ? [a] : []).map((x) => toTrad(String(x).trim())).filter(Boolean).slice(0, n);
const str = (x) => toTrad(String(x ?? "").trim());
function normalizeUjm(o) {
  if (o?.error) return { error: str(o.error) };
  const stages = (Array.isArray(o?.stages) ? o.stages : []).slice(0, 7).map((s) => ({
    name: str(s?.name), actions: strs(s?.actions, 4), thoughts: str(s?.thoughts),
    emotion: Math.max(-2, Math.min(2, Math.round(Number(s?.emotion) || 0))),
    pains: strs(s?.pains, 4), opportunities: strs(s?.opportunities, 3),
  })).filter((s) => s.name);
  const stories = (Array.isArray(o?.stories) ? o.stories : []).slice(0, 8).map((s) => ({
    role: str(s?.role), want: str(s?.want), benefit: str(s?.benefit).replace(/^(以便|為了|好讓|讓我)\s*/, "").replace(/。$/, ""),
    priority: ["高", "中", "低"].includes(str(s?.priority)) ? str(s?.priority) : "中",
    acceptance: strs(s?.acceptance, 5),
  })).filter((s) => s.want);
  if (stages.length < 2 || !stories.length) throw new Error("格式不完整");
  return {
    title: str(o.title) || "使用者旅程",
    persona: { name: str(o.persona?.name), desc: str(o.persona?.desc), goal: str(o.persona?.goal) },
    scenario: str(o.scenario), stages, stories, assumptions: strs(o.assumptions, 8),
  };
}
function parseJsonLoose(t) {
  t = String(t).replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(?:json)?/g, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("沒有 JSON");
  return JSON.parse(t.slice(a, b + 1));
}

async function ujm(req, env, h) {
  const body = await req.json().catch(() => null);
  const messages = (Array.isArray(body?.messages) ? body.messages : [])
    .slice(-MAX_TURNS)
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
  if (!messages.some((m) => m.role === "user")) return json({ error: "先跟 Penelope 聊聊你的產品，再來整理。" }, 400, h);
  const transcript = messages.map((m) => (m.role === "user" ? "訪客：" : "Penelope：") + m.content).join("\n");
  const call = () => env.AI.run(env.AI_MODEL, {
    messages: [{ role: "system", content: UJM_SYSTEM }, { role: "user", content: "對話內容：\n" + transcript + "\n\n請輸出 JSON。" }],
    max_tokens: 2000,
    chat_template_kwargs: { enable_thinking: false },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await call();
      const raw = r?.choices?.[0]?.message?.content ?? r?.response ?? "";
      const data = normalizeUjm(typeof raw === "object" ? raw : parseJsonLoose(raw));
      return json(data, data.error ? 422 : 200, h);
    } catch (e) {
      console.error("ujm", attempt, e?.message);
      if (/4006|limit|quota|capacity|429/i.test(e?.message || "")) return json({ error: "今天整理的人太多了，明天再來。" }, 429, h);
    }
  }
  return json({ error: "這次整理失敗了，再按一次試試。" }, 502, h);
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
    if (req.method === "GET" && path === "/shadow") return shadowReport(req, env, headers, json);
    if (req.method !== "POST") return json({ error: "只接受 POST" }, 405, headers);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    if (path === "/chat") {
      if (!(await env.CHAT_LIMIT.limit({ key: ip })).success) return json({ error: "問太快了，休息一下再問。" }, 429, headers);
      return chat(req, env, headers, ctx);
    }
    if (path === "/attach") {
      if (!(await env.CHAT_LIMIT.limit({ key: ip })).success) return json({ error: "傳得太快了，休息一下再試。" }, 429, headers);
      return attach(req, env, headers);
    }
    if (path === "/ujm") {
      if (!(await env.CHAT_LIMIT.limit({ key: ip })).success) return json({ error: "整理得太快了，休息一下再試。" }, 429, headers);
      return ujm(req, env, headers);
    }
    if (path === "/tts") {
      if (!(await env.TTS_LIMIT.limit({ key: ip })).success) return json({ error: "語音太多次了，等一下再聽。" }, 429, headers);
      return tts(req, env, headers, ctx);
    }
    return json({ error: "找不到" }, 404, headers);
  },
};
