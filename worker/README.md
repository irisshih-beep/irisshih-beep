# Penelope 的後端（Cloudflare Worker）

用 Cloudflare Workers AI 聊天（`/chat`），轉接 Azure 台灣中文語音（`/tts`）。

- 網址：https://penelope.penelope-worker.workers.dev
- 模型：`@cf/google/gemma-4-26b-a4b-it`（寫在 `wrangler.toml` 的 `AI_MODEL`，換模型改這裡再部署）。
  2026-12-28 比較過 Qwen 3.8、DeepSeek V4.1 Flash、gpt-oss-120b、Gemma 4，Qwen 的繁體中文和台灣用語最穩、也最快；
  但 Qwen 3.8 27B 每題約用 500 單位，免費方案每天 10,000 單位大約 20 題就用完（12-30 上午用完），所以 12-30 改用 Gemma 4 26B（MoE，每次約動用 4B 參數），每題約 100 單位、一樣看得懂圖。回答一律再經 `tradStream` 轉成繁體。
  免費額度台灣時間每天早上 8 點重置；用完時前端會顯示「今天問的人太多了，明天再來聊」。

前端在 `index.html` 的 `<meta name="penelope-api">` 填上這個 Worker 的網址後才會啟用；留白就用事先寫好的回答。

## `/chat` 的回覆格式（串流）

送 `{"messages":[{"role":"user","content":"…"}, …]}`，回 `text/event-stream`，每段一行 `data: {JSON}`：

| 內容 | 意思 | 前端怎麼做 |
|---|---|---|
| `{"topic":"無障礙"}` | 第一則：這題歸到哪個主題 | 辦公室派一個小人帶著主題走向 Penelope |
| `{"t":"文字"}` | 一段回答 | 接在後面顯示 |
| `{"refusal":"…"}` | 這題不回答（目前後端不會送，前端保留處理） | 丟掉已顯示的部分，改顯示這句 |
| `{"error":"…"}` | 中途出錯 | 已說一半就保留並標示中斷；還沒說就改用事先寫好的回答 |
| `{"done":true}` | 結束 | 收完才念出來 |

開始串流之前的錯誤（格式不對、太頻繁、額度用完）回一般的 JSON 和 4xx／5xx。前端 20 秒沒收到新內容就當作斷線。

## UX 方法庫、計算工具和點子模式（`/chat` 每一題自動加上）

- **UX 方法庫**（`src/ux_methods.js`）：整理自 UX Skills 的 30 個方法（UX 法則、Nielsen 原則、JTBD、HMW、RICE、Kano、HEART、SUS、WCAG 2.2、錯誤訊息公式……）。
  依訪客這一題的關鍵字挑最相關的 3 則放進系統指示，附上 Iris 會怎麼套用；不會整包塞給模型。要加方法就在 `METHODS` 加一筆。
- **計算工具**（`src/tools.js`）：訊息裡有色碼就算 WCAG 對比（AA／AAA、大字、非文字元件）；提到按鈕、熱區的 px 就對照 24／44／48 px；提到字級就對照 14／16 px。
  結果以「工具結果」交給模型，避免模型自己心算出錯。
- **點子模式**：問題裡有「點子、想法、發想、怎麼改善、有什麼辦法」等字時，Penelope 會給三個層次的點子（馬上能做、多花點力氣、比較大膽），每個附驗證方法，並說明是分身想的、不是 Iris 做過的。

## 附件：圖片和文件（`POST /attach`、`/chat` 的 `attachment`）

- 聊天框的 📎（`attach.js`，首頁和辦公室共用）可以附一個檔案，之後的提問都會附上，按 × 拿掉。網站不保存檔案。
- **圖片**（JPG、PNG、WebP、GIF）：瀏覽器先縮到長邊 1280 像素、轉成 JPEG，用 `attachment: {kind:"image", name, data}` 跟著 `/chat` 送出，直接給模型看（它看得懂圖）。上限 1.5 MB。
- **文件**（PDF、Word、Excel、ODS／ODT、CSV、TXT、Markdown、JSON、HTML）：先 `POST /attach`（multipart，欄位 `file`，5 MB 以內），
  後端用 Workers AI 的 `toMarkdown` 轉成文字（純文字檔直接讀），去掉 PDF 的檔案資訊、把部首符號換回一般中文字，回 `{name, chars, truncated, text}`（最多 8000 字）；
  前端再用 `attachment: {kind:"doc", name, text}` 跟著 `/chat` 送出。
- 有附件時系統指示會加上看圖、讀文件的規則：先說看到什麼，再抓最影響使用者的問題；截圖看不出確切的像素和色碼；不複述檔案裡的個資。
- `/attach` 和 `/chat` 共用每分鐘次數限制。掃描的 PDF 沒有文字，會請訪客改傳截圖。

## 提問主題統計（`GET /stats`）

每一題只記「屬於哪個主題」和時間，**不保存問題內容**。主題由 `src/topics.js` 用關鍵字判斷，沒對到就算「其他」。

- 資料存在 D1 資料庫 `penelope-stats`：`topic_counts`（主題 × 台灣日期的次數）、`recent`（最近 50 筆主題和時間）。
- `GET /stats` 回傳各主題的累計和今天的次數、最近 20 筆主題；快取 20 秒。
- 3D 辦公室每 20 秒讀一次：統計面板顯示前 6 名，走動的小人會帶著主題去問 Penelope。
  - 粉紅色泡泡「你問了」＝你自己剛問的；黃色「剛剛有人問」＝別人最近真的問了；白色「大家常問」＝依累計次數重播。
- 資料表結構在 `migrations/`，改了之後跑 `npx wrangler d1 migrations apply penelope-stats --remote`。
- 想看原始數字：`npx wrangler d1 execute penelope-stats --remote --command "SELECT topic, SUM(n) FROM topic_counts GROUP BY topic"`

## 小人的提問（`GET /npc`）

- `GET /npc`：題庫（`src/topics.js` 的 `NPC_QS`，27 題）。只接受題庫裡的題目，不能拿來問任意問題。
- `GET /npc?id=3`：Penelope 對這題的回答（60 字以內），邊緣快取 7 天，每題一週最多叫一次模型；不算進統計。

## 整理成旅程圖＋User Story（`POST /ujm`）

- 送來和 `/chat` 一樣的 `messages`，回傳 JSON：`title`、`persona`、`scenario`、`stages`（4～6 個階段，含行為、想法、情緒 -2～2、痛點、機會）、`stories`（3～6 則，含優先順序和驗收條件）、`assumptions`（AI 補上的假設）。
- 對話裡沒有產品情境時回 422 和一句提示；和 `/chat` 共用每分鐘次數限制。不串流、不統計、不保存。
- 辦公室的聊天面板在 Penelope 回答過後會出現「把對話整理成旅程圖＋User Story」，可以下載 Markdown、User Story CSV（欄位 Summary／Description／Priority／Labels，可匯入 Jira 或 Excel），或列印／存成 PDF（A4 橫式）。

## 影子環境：換模型前先陪跑（`SHADOW_MODEL`、`GET /shadow`）

想換成新的模型時，不要直接改 `AI_MODEL`，先讓它在影子環境陪跑幾天：

- 正式模型照常回答訪客。抽中的題目（`SHADOW_RATE`，預設 0.2＝五題抽一題）會在背景同時交給候選模型（`SHADOW_MODEL`）回答一次。
- 候選模型的回答**不會送給訪客，也不保存**；只把比較數字寫進 D1 的 `shadow_runs`（主題、時間、兩邊的花費時間、長度、相似度、有沒有混簡體字、有沒有把思考過程講出來、有沒有答成英文、候選模型有沒有失敗）。和主題統計一樣不存問題和回答內容，只留最近 2000 筆。
- 附件題不陪跑；候選模型出錯、超時（45 秒）、額度用完，都只記一筆錯誤，不影響訪客。
- **額度**：每抽一題就多用一次模型。免費額度每天 10,000 neurons、早上 8 點重置；額度緊就把 `SHADOW_RATE` 調低，看完就把 `SHADOW_MODEL` 清空。

開始陪跑：

```sh
# 1. wrangler.toml 填候選模型，例如 SHADOW_MODEL = "@cf/…"（要先確認它在清單上：npx wrangler ai models list --json）
# 2. 第一次用要建資料表
npx wrangler d1 migrations apply penelope-stats --remote
# 3. 部署
npm run deploy
```

看結果：`GET /shadow`（最近 7 天，`?days=30` 看更久），依候選模型分組，`verdict` 會用白話列出擋上線的問題：
樣本不到 30 題、候選模型失敗超過 5%、把思考過程講出來、答成英文的比正式模型多、平均慢 1.5 倍以上、兩邊回答相似度低於 0.15（要抽題人工看）。
都沒有問題時，自己再問幾題確認，就把 `AI_MODEL` 換成候選模型、`SHADOW_MODEL` 清空，再部署一次。

```sh
curl -s https://penelope.penelope-worker.workers.dev/shadow -H "Origin: https://irisshih-beep.github.io"
```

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

## 回答風格參數

在 `wrangler.toml` 的 `[vars]` 調整，改完 `npm run deploy` 就生效，不用改程式。留空或填錯會用預設值，超出範圍會自動夾到範圍內。

| 參數 | 預設 | 範圍 | 作用 |
|---|---|---|---|
| `AI_TEMPERATURE` | 0.6 | 0–2 | 越低回答越穩定一致，越高越有變化 |
| `AI_TOP_P` | 0.9 | 0.05–1 | 越小用字越保守 |
| `AI_MAX_TOKENS` | 700 | 200–1500 | 一般回答長度上限，看圖自動多 200 |
| `AI_MEMORY_TURNS` | 12 | 2–30 | 記住最近幾則對話 |

後兩個調高會讓每題多用免費額度。影子環境會跟著用同一組參數，比較才公平。
