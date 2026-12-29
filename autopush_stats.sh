#!/bin/zsh
# Iris 每打一則指令就重算網站數字；停下來 60 秒沒有新指令，就 commit 並 push，讓正式網站跟上。
# 只有在 index.html／README.md 的修改「全部都是數字更新」時才會推；有別的未提交修改就跳過，不會把半成品推上去。
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
cd "${0:A:h}" || exit 1
H=~/.claude/history.jsonl
QUIET=60
prev=$(wc -l < $H); dirty=0; last_change=0
log(){ echo "$(date '+%m/%d %H:%M:%S') $*"; }
while true; do
  n=$(wc -l < $H)
  if [ "$n" != "$prev" ]; then
    prev=$n; last_change=$(date +%s); dirty=1
    log "$(python3 update_stats.py 2>&1)"
  fi
  if [ $dirty = 1 ] && [ $(( $(date +%s) - last_change )) -ge $QUIET ]; then
    dirty=0
    # 常駐用的獨立副本（PENELOPE_CLONE=1）：先丟掉上次的數字、拉最新版再重算，避免蓋掉別處推上來的修改
    if [ "$PENELOPE_CLONE" = 1 ]; then
      git checkout -q -- index.html README.md && git pull -q --ff-only origin main || log "拉最新版失敗"
      python3 update_stats.py > /dev/null 2>&1
    fi
    tmp=$(mktemp -d)
    git show HEAD:index.html > $tmp/index.html && git show HEAD:README.md > $tmp/README.md
    python3 update_stats.py $tmp > /dev/null 2>&1
    others=$(git status --porcelain | grep -v -e ' index.html$' -e ' README.md$' -e ' update_stats.py$' -e ' autopush_stats.sh$' -e '^?? ')
    if [ "$(git branch --show-current)" != main ]; then
      log "略過：目前不在 main"
    elif ! cmp -s $tmp/index.html index.html || ! cmp -s $tmp/README.md README.md || [ -n "$others" ] || [ -n "$(git diff --cached --name-only)" ]; then
      log "略過：有數字以外的未提交修改，等那些先 commit"
    elif git diff --quiet -- index.html README.md; then
      :
    else
      line=$(python3 update_stats.py 2>&1 | cut -d'（' -f1)
      git add index.html README.md
      if git commit -q -m "網站數字自動更新：$line" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- index.html README.md \
         && git pull -q --rebase origin main && git push -q origin main; then
        log "已推上正式網站：$line"
      else
        log "推送失敗，下一則指令後再試"
      fi
    fi
    rm -rf $tmp
  fi
  sleep 2
done
