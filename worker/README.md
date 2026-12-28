# Penelope 的後端（Cloudflare Worker）

用 Cloudflare Workers AI 聊天（`/chat`），轉接 Azure 台灣中文語音（`/tts`）。

- 網址：https://penelope.penelope-worker.workers.dev
- 模型：`@cf/qwen/qwen3.8-27b`（寫在 `wrangler.toml` 的 `AI_MODEL`，換模型改這裡再部署）。
  2026-12-28 比較過 Qwen 3.8、DeepSeek V4.1 Flash、gpt-oss-120b、Gemma 4，Qwen 的繁體中文和台灣用語最穩、也最快。

前端在 `index.html` 的 `<meta name="penelope-api">` 填上這個 Worker 的網址後才會啟用；留白就用事先寫好的回答。

## `/chat` 的回覆格式（串流）

送 `{"messages":[{"role":"user","content":"…"}, …]}`，回 `text/event-stream`，每段一行 `data: {JSON}`：

| 內容 | 意思 | 前端怎麼做 |
|---|---|---|
| `{"t":"文字"}` | 一段回答 | 接在後面顯示 |
| `{"refusal":"…"}` | 這題不回答（目前後端不會送，前端保留處理） | 丟掉已顯示的部分，改顯示這句 |
| `{"error":"…"}` | 中途出錯 | 已說一半就保留並標示中斷；還沒說就改用事先寫好的回答 |
| `{"done":true}` | 結束 | 收完才念出來 |

開始串流之前的錯誤（格式不對、太頻繁、額度用完）回一般的 JSON 和 4xx／5xx。前端 20 秒沒收到新內容就當作斷線。

## 部署

```sh
cd worker
npm install
npx wrangler login     # 登入 Cloudflare（第一次）
npm run deploy         # 會先重新產生 persona.js
```

Workers AI 不用另外申請金鑰。語音要用 Azure 的話再存一次：`npx wrangler secret put AZURE_SPEECH_KEY`
（`!` 指令沒有輸入框，請在自己的終端機跑，或先複製金鑰再跑 `pbpaste | npx wrangler secret put AZURE_SPEECH_KEY`）。

## 本機測試

```sh
npm run dev            # http://localhost:8787，AI 會連到你帳號上的 Workers AI（會用到額度）
```

前端用 `python3 -m http.server 8765 --bind 127.0.0.1` 開，meta 暫時改成 `http://localhost:8787`。
看正式環境的錯誤紀錄：`npx wrangler tail`。

## 改了網站內容之後

Penelope 的系統指示 `src/persona.js` 是從 `index.html` 的 `KB` 和 `PAINS` 產生的。
`npm run dev` / `npm run deploy` 會自動重建；手動是 `npm run persona`。

## 花費保護

- 每個 IP 每分鐘最多 8 次聊天、20 次語音（`wrangler.toml`）。
- Workers AI 免費方案每天有固定額度，用完當天會回「今天問的人太多了」，前端改用事先寫好的回答，不會產生費用。
  升級成 Workers 付費方案後超過額度才會計費，可以在 Cloudflare 後台看用量。
