// Penelope 的計算工具：模型自己心算對比、尺寸常出錯，所以由程式先算好，再把結果交給模型。
// 只從訪客這一則訊息裡抓數字，算完的結果用「工具結果」放進系統指示。

const NAMED = { 白: "#ffffff", 白色: "#ffffff", 黑: "#000000", 黑色: "#000000", white: "#ffffff", black: "#000000" };

function hexToRgb(h) {
  let s = h.replace("#", "").toLowerCase();
  if (s.length === 3) s = s.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}$/.test(s)) return null;
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
}
function luminance([r, g, b]) {
  const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// 依出現順序抓顏色：#RGB、#RRGGBB、白／黑
function colors(text) {
  const out = [];
  const re = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b|白色|黑色|白|黑|\bwhite\b|\bblack\b/g;
  let m;
  while ((m = re.exec(text))) {
    const hex = m[0].startsWith("#") ? m[0] : NAMED[m[0].toLowerCase()];
    if (hexToRgb(hex)) out.push(hex.toLowerCase());
  }
  return out;
}

const fmt = (n) => (Math.floor(n * 100) / 100).toFixed(2).replace(/\.?0+$/, "");

export function runTools(text) {
  const t = String(text || "");
  const notes = [];

  // 1. 顏色對比（WCAG 2.2）：至少要有一個 # 色碼，才當作在問配色
  const cs = colors(t);
  if (cs.length >= 2 && /#/.test(t)) {
    const [a, b] = cs;
    const r = contrast(hexToRgb(a), hexToRgb(b));
    const pass = (x) => (r >= x ? "通過" : "不通過");
    notes.push(
      `顏色對比：${a} 和 ${b} 的對比是 ${fmt(r)} 比 1。` +
      `一般文字 AA（4.5）${pass(4.5)}、AAA（7）${pass(7)}；` +
      `大字（24 px 以上，或 18.66 px 以上粗體）AA（3）${pass(3)}、AAA（4.5）${pass(4.5)}；` +
      `圖示、邊框等非文字元件（3）${pass(3)}。`
    );
  }

  // 2. 點擊目標大小：提到按鈕、熱區、圖示時的 px
  const tap = t.match(/(按鈕|熱區|點擊|觸控|圖示|icon|連結|checkbox|勾選)[^。？?！!\n]{0,20}?(\d{1,3})\s*(?:px|像素)?\s*[x×*]\s*(\d{1,3})\s*(?:px|像素)|(按鈕|熱區|點擊|觸控|圖示|icon|連結|checkbox|勾選)[^。？?！!\n]{0,20}?(\d{1,3})\s*(?:px|像素)/i);
  if (tap) {
    const w = Number(tap[2] || tap[5]), h = Number(tap[3] || tap[5]);
    const min = Math.min(w, h);
    notes.push(
      `點擊目標：${w} × ${h} 像素（px），較短邊 ${min} 像素。` +
      `WCAG 2.2 AA 最小 24 像素 ${min >= 24 ? "通過" : "不通過"}；AAA 44 像素 ${min >= 44 ? "通過" : "不通過"}；` +
      `Iris 的標準 48 像素 ${min >= 48 ? "通過" : "不通過"}。`
    );
  }

  // 3. 字級：提到字、字級、內文時的 px
  const font = t.match(/(字級|字體|字型|文字|內文|字)[^。？?！!\n]{0,10}?(\d{1,2}(?:\.\d)?)\s*(?:px|像素|pt)/i);
  if (font && !tap) {
    const pt = /pt/i.test(font[0]);
    const px = pt ? Number(font[2]) * 4 / 3 : Number(font[2]);
    notes.push(
      `字級：${font[2]}${pt ? " pt（約 " + fmt(px) + " px）" : " px"}。` +
      `Iris 的底線是最小 14 px、內文 16 px：${px >= 16 ? "內文也夠" : px >= 14 ? "可當輔助文字，內文建議 16 px" : "太小了，至少 14 px"}。` +
      `24 px 以上（或 18.66 px 以上粗體）算 WCAG 的大字，對比只要 3 比 1。`
    );
  }
  return notes;
}
