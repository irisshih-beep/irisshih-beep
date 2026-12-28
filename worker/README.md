# Penelope 的後端（Cloudflare Worker）

保管金鑰，轉接 Claude（`/chat`）和 Azure 台灣中文語音（`/tts`）。前端在 `index.html` 的
`<meta name="penelope-api">` 填上這個 Worker 的網址後才會啟用；留白就用事先寫好的回答。

## `/chat` 的回覆格式（串流）

送 `{"messages":[{"role":"user","content":"…"}, …]}`，回 `text/event-stream`，每段一行 `data: {JSON}`：

| 內容 | 意思 | 前端怎麼做 |
|---|---|---|
| `{"t":"文字"}` | 一段回答 | 接在後面顯示 |
| `{"refusal":"…"}` | 這題不回答 | 丟掉已顯示的部分，改顯示這句 |
| `{"error":"…"}` | 中途出錯 | 已說一半就保留並標示中斷；還沒說就改用事先寫好的回答 |
| `{"done":true}` | 結束 | 收完才念出來 |

開始串流之前的錯誤（格式不對、太頻繁、沒設金鑰）仍然回一般的 JSON 和 4xx／5xx。
前端 20 秒沒收到新內容就當作斷線。

## 啟用步驟

```sh
cd worker
npm install
npx wrangler login                          # 登入 Cloudflare
npx wrangler secret put ANTHROPIC_API_KEY   # Claude Console 建立的 API key
npx wrangler secret put AZURE_SPEECH_KEY    # 沒有也可以，前端會改用裝置內建語音
npm run deploy                              # 會先重新產生 persona.js
```

部署完把印出的網址（例如 `https://penelope.<帳號>.workers.dev`）填進 `index.html`：

```html
<meta name="penelope-api" content="https://penelope.<帳號>.workers.dev">
```

## 本機測試

```sh
cp .dev.vars.example .dev.vars   # 填入金鑰
npm run dev                      # http://localhost:8787
```

前端用 `python3 -m http.server 8765 --bind 127.0.0.1` 開，meta 暫時填 `http://localhost:8787`。

## 改了網站內容之後

Penelope 的系統指示 `src/persona.js` 是從 `index.html` 的 `KB` 和 `PAINS` 產生的。
`npm run dev` / `npm run deploy` 會自動重建；手動是 `npm run persona`。

## 花費保護

- 每個 IP 每分鐘最多 8 次聊天、20 次語音（`wrangler.toml`）。
- 建議另外在 Claude Console 幫這把 key 所在的 workspace 設每月花費上限。
