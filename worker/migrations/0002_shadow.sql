-- 影子環境：候選模型陪跑的比較數字（不存問題和回答內容）
CREATE TABLE IF NOT EXISTS shadow_runs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ts               INTEGER NOT NULL,      -- 毫秒
  topic            TEXT NOT NULL,
  primary_model    TEXT NOT NULL,
  shadow_model     TEXT NOT NULL,
  primary_ms       INTEGER,               -- 正式模型總時間
  primary_first_ms INTEGER,               -- 正式模型第一個字出來的時間
  shadow_ms        INTEGER,               -- 候選模型總時間（失敗時是 NULL）
  primary_len      INTEGER,
  shadow_len       INTEGER,
  similarity       REAL,                  -- 兩邊回答的相似度 0～1
  primary_simp     INTEGER, shadow_simp  INTEGER,   -- 原始回答需要繁簡轉換
  primary_think    INTEGER, shadow_think INTEGER,   -- 把思考過程講出來
  primary_latin    INTEGER, shadow_latin INTEGER,   -- 英文比中文多
  shadow_error     TEXT                   -- NULL＝成功；quota／timeout／empty／其他
);
CREATE INDEX IF NOT EXISTS shadow_runs_ts ON shadow_runs (ts);
