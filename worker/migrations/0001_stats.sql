-- 訪客問 Penelope 的問題：只記主題分類和時間，不存問題內容
CREATE TABLE IF NOT EXISTS topic_counts (
  topic TEXT NOT NULL,
  day   TEXT NOT NULL,          -- 台灣日期 YYYY-MM-DD
  n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (topic, day)
);
CREATE TABLE IF NOT EXISTS recent (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  ts    INTEGER NOT NULL        -- 毫秒
);
