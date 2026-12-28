// 確保回答百分之百是繁體中文：開源模型偶爾會混進簡體字或大陸用語。
//  1. OpenCC 逐字轉換（cn → tw，不做詞彙轉換）：所有簡體字都會變成繁體，原本的繁體字不會被改動
//     唯一例外是它會把「台」改成「臺」：轉換前先把「台」保護起來，原本寫什麼就是什麼
//     （Iris 的用字規則是縣市名稱用「台」；痛點範例裡故意混用的「臺」也要留著）。
//  2. 只換確定是大陸用語、而且意思一樣的詞（不用 OpenCC 的 twp 詞庫：它會把繁體的
//     「文件、數據、打開、保存」也改成「檔案、資料、開啟、儲存」，意思會跑掉）。
import * as OpenCC from "opencc-js/cn2t";

const toTwChars = OpenCC.Converter({ from: "cn", to: "tw" });

const TERMS = [
  ["數據庫", "資料庫"], ["移動端", "行動版"], ["服務器", "伺服器"], ["分辨率", "解析度"], ["二維碼", "QR Code"],
  ["用戶", "使用者"], ["視頻", "影片"], ["軟件", "軟體"], ["硬件", "硬體"], ["信息", "資訊"],
  ["默認", "預設"], ["屏幕", "螢幕"], ["鼠標", "滑鼠"], ["網絡", "網路"], ["界面", "介面"],
  ["交互", "互動"], ["登錄", "登入"], ["菜單", "選單"], ["反饋", "回饋"], ["打印", "列印"],
  ["搜索", "搜尋"], ["設置", "設定"], ["激活", "啟用"], ["質量", "品質"], ["運營", "營運"],
  ["文檔", "文件"], ["圖標", "圖示"], ["彈窗", "彈出視窗"], ["渠道", "管道"], ["調研", "調查"],
  ["代碼", "程式碼"], ["博客", "部落格"], ["短信", "簡訊"], ["掃碼", "掃描"], ["字號", "字級"],
  ["兼容", "相容"], ["重覆", "重複"],
];
const TERM_RE = new RegExp(TERMS.map(([a]) => a).join("|"), "g");
const TERM_MAP = Object.fromEntries(TERMS);

const KEEP = "\uE000"; // 私用區字元，暫時代替「台」
export const toTrad = (s) =>
  toTwChars(s.replace(/台/g, KEEP)).replace(/\uE000/g, "台").replace(TERM_RE, (w) => TERM_MAP[w]);

// 串流時一個詞可能被切在兩段之間，所以累積到標點符號才轉換、送出
const BOUNDARY = /[，。！？、；：,.!?;:\n）)」』]/g;
export function tradStream() {
  let pend = "";
  return {
    push(t) {
      pend += t;
      let cut = -1;
      for (const m of pend.matchAll(BOUNDARY)) cut = m.index + 1;
      if (cut < 0 && pend.length > 40) cut = pend.length - 6; // 太久沒有標點，先送出前面的
      if (cut <= 0) return "";
      const out = pend.slice(0, cut);
      pend = pend.slice(cut);
      return toTrad(out);
    },
    flush() {
      const out = pend;
      pend = "";
      return out ? toTrad(out) : "";
    },
  };
}
