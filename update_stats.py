"""從 ~/.claude/history.jsonl（Iris 在 Claude Code 打的每一則指令）重算網站上的對話數字，更新 index.html 和 README.md。
可以重複執行：每次都從紀錄重算，再把頁面上的舊數字換成新數字。"""
import json, os, re, pathlib, collections, datetime as dt

TZ = dt.timezone(dt.timedelta(hours=8))
FIRST = dt.date(2026, 9, 23)
# 網站初版（3,487 則）算到這一則為止；之後的指令用來累加關鍵字次數
CUT_MS = 1798096862361
BASE_WORDS = [["Figma",748],["更新",241],["繼續",231],["修正",172],["push",161],["commit",155],["同步",147],["畫布",124],["檢查",95],["新增",93],["正式站",81],["快照站",81],["確認",75],["設計系統",73],["Vercel",65],["深色",61],["操作手冊",55],["元件",55],["刪除",51],["中文",50],["規格",48],["截圖",47],["UAT",45],["易用性",43],["跑版",40],["簡報",36],["無障礙",30],["頁框",27],["使用者",19],["對齊",18],["Prototype",15]]

import sys
root = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent
rows = [json.loads(l) for l in open(os.path.expanduser('~/.claude/history.jsonl'), encoding='utf-8') if l.strip()]
rows.sort(key=lambda o: o['timestamp'])
ts = [dt.datetime.fromtimestamp(o['timestamp'] / 1000, TZ) for o in rows]

total = len(rows)
daily = collections.Counter(t.date().isoformat() for t in ts)
hours = collections.Counter(t.hour for t in ts)
last = max(t.date() for t in ts)
span = (last - FIRST).days
work_days = len(daily)
top_day, top_n = max(daily.items(), key=lambda kv: (kv[1], kv[0]))
top_m, top_d = int(top_day[5:7]), int(top_day[8:10])
night = sum(n for h, n in hours.items() if h >= 18 or h < 8)
pct = f'{(total - night) / total * 100:.1f}'
new = [o['display'].lower() for o in rows if o['timestamp'] > CUT_MS]
words = sorted([[w, n + sum(w.lower() in d for d in new)] for w, n in BASE_WORDS], key=lambda x: -x[1])
W = dict(words)

p = root / 'index.html'
s = p.read_text(encoding='utf-8')
old_total = int(re.search(r'data-count="(\d+)">0</b><span>次輸入', s).group(1))
old_span = int(re.search(r'<h2>(\d+) 天，', s).group(1))
old_fig = int(re.search(r'data-count="(\d+)">0</b><span>次提到 Figma', s).group(1))
old_sync = int(re.search(r'「同步」(\d+) 次', s).group(1))

def sub(pat, rep, s, count=0):
    out, n = re.subn(pat, rep, s, count=count)
    if not n:
        raise SystemExit(f'找不到：{pat}')
    return out

s = s.replace(f'{old_total:,} 次', f'{total:,} 次')
for sep in ('，', '、', '來'):
    s = s.replace(f'{old_span} 天{sep}', f'{span} 天{sep}')
s = sub(r'data-count="\d+">0</b><span>次輸入', f'data-count="{total}">0</b><span>次輸入', s)
s = sub(r'data-count="\d+">0</b><span>個工作天', f'data-count="{work_days}">0</b><span>個工作天', s)
s = sub(r'data-count="\d+">0</b><span>次提到 Figma', f'data-count="{W["Figma"]}">0</b><span>次提到 Figma', s)
s = sub(r'data-count="\d+">0</b><span>次：單日最高紀錄（\d+ / \d+）', f'data-count="{top_n}">0</b><span>次：單日最高紀錄（{top_m} / {top_d}）', s)
s = s.replace(f'Figma 被提到了 {old_fig} 次', f'Figma 被提到了 {W["Figma"]} 次')
s = s.replace(f'Figma 被我提到 {old_fig} 次', f'Figma 被我提到 {W["Figma"]} 次')
s = s.replace(f'Figma 就提了 {old_fig} 次', f'Figma 就提了 {W["Figma"]} 次')
s = s.replace(f'「同步」{old_sync} 次', f'「同步」{W["同步"]} 次')
s = sub(r'晚上 6 點以後只有 \d+ 次', f'晚上 6 點以後只有 {night} 次', s)
s = sub(r'[\d.]+%(</span><br>在上班時間)', pct + r'%\1', s)
s = sub(r"[\d.]+%( 的對話在早上 8 點)", pct + r'%\1', s)
s = sub(r'const DAILY = \{.*?\};', 'const DAILY = ' + json.dumps(dict(sorted(daily.items())), separators=(',', ':')) + ';', s)
s = sub(r'const HOURS = \{.*?\};', 'const HOURS = {' + ','.join(f'{h}:{hours.get(h, 0)}' for h in range(8, 23)) + '};', s)
s = sub(r'const WORDS = \[.*?\];', 'const WORDS = ' + json.dumps(words, ensure_ascii=False, separators=(',', ':')) + ';', s)
s = sub(r'end=new Date\(\d+,\d+,\d+\)', f'end=new Date({last.year},{last.month - 1},{last.day})', s)
s = sub(r'(9 月 2\d 日到 )\d+ 月 \d+ 日(每日對話次數熱度圖)', rf'\g<1>{last.month} 月 {last.day} 日\2', s)
p.write_text(s, encoding='utf-8')

r = root / 'README.md'
t = r.read_text(encoding='utf-8').replace(f'{old_span} 天、{old_total:,} 次', f'{span} 天、{total:,} 次')
r.write_text(t, encoding='utf-8')

print(f'{span} 天、{total:,} 次（+{total - old_total}），工作天 {work_days}，Figma {W["Figma"]}，'
      f'單日最高 {top_n}（{top_m}/{top_d}），晚上 {night} 次，上班時間 {pct}%，最後一天 {last}')
