/* 跟 Penelope 聊天時附上檔案（首頁和辦公室共用）
   - 圖片（JPG、PNG、WebP、HEIC 以外的常見格式）：在瀏覽器先縮到長邊 1280 像素，再直接給 Penelope 看
   - 文件（PDF、Word、Excel、CSV、純文字）：送到後端 /attach 轉成文字
   附件會一直跟著之後的提問，直到按 × 拿掉或換一個；網站不保存檔案。 */
(() => {
  const IMG = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  const DOC = ['pdf', 'docx', 'xlsx', 'xls', 'ods', 'odt', 'txt', 'md', 'csv', 'json', 'html', 'htm', 'xml'];
  const MAX = 5 * 1024 * 1024;
  const css = `
.att-btn{flex:none;width:48px;min-height:48px;border-radius:999px;border:1px solid var(--line,#ccc);background:transparent;color:inherit;font-size:20px;line-height:1;cursor:pointer;display:grid;place-items:center}
.att-btn:hover,.att-btn:focus-visible{border-color:var(--teal,#00796F)}
.att-btn:disabled{opacity:.55;cursor:wait}
.att-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:0 16px 8px;font-size:14px}
.att-bar[hidden]{display:none}
.att-chip{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-height:40px;padding:4px 4px 4px 10px;border-radius:12px;border:1px solid var(--line,#ccc);background:rgba(127,127,127,.08)}
.att-chip img{width:32px;height:32px;object-fit:cover;border-radius:6px}
.att-chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.att-chip button{width:32px;height:32px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:18px;cursor:pointer}
.att-chip button:hover,.att-chip button:focus-visible{background:rgba(127,127,127,.2)}
.att-msg{display:block;margin-top:6px;font-size:13px;opacity:.85}
.att-msg img{display:block;max-width:180px;max-height:140px;border-radius:8px;margin-top:6px}
.att-err{color:#C62828}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  function shrink(file) {
    return new Promise((ok, no) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        let q = 0.85, d = c.toDataURL('image/jpeg', q);
        while (d.length > 1400000 && q > 0.4) { q -= 0.15; d = c.toDataURL('image/jpeg', q); }
        d.length > 1400000 ? no(new Error('圖片太大了，請裁切後再試。')) : ok(d);
      };
      img.onerror = () => { URL.revokeObjectURL(url); no(new Error('這張圖片打不開，請改用 JPG 或 PNG。')); };
      img.src = url;
    });
  }

  /* setup({form, input, api})：在送出按鈕前加上「附加檔案」按鈕，回傳 {get, tag, busy} */
  window.PenelopeAttach = {
    setup({ form, input, api }) {
      let cur = null, working = false;
      const id = 'att' + Math.random().toString(36).slice(2, 7);
      const file = document.createElement('input');
      file.type = 'file'; file.id = id; file.hidden = true;
      file.accept = IMG.join(',') + ',' + DOC.map((e) => '.' + e).join(',');
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'att-btn'; btn.textContent = '📎';
      btn.setAttribute('aria-label', '附加圖片或檔案'); btn.title = '附加圖片或檔案（圖片、PDF、Word、Excel、CSV、純文字，5 MB 以內）';
      const bar = document.createElement('div');
      bar.className = 'att-bar'; bar.hidden = true; bar.setAttribute('aria-live', 'polite');
      form.insertBefore(btn, input.nextSibling); form.appendChild(file); form.parentNode.insertBefore(bar, form);
      btn.onclick = () => file.click();

      const status = (html, isErr) => { bar.hidden = false; bar.innerHTML = `<span class="${isErr ? 'att-err' : ''}">${html}</span>`; };
      const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      function render() {
        if (!cur) { bar.hidden = true; bar.innerHTML = ''; return; }
        bar.hidden = false;
        bar.innerHTML = `<span class="att-chip">${cur.kind === 'image' ? `<img src="${cur.data}" alt="">` : '📄'}<span>${esc(cur.name)}${cur.truncated ? '（只讀前面一部分）' : ''}</span><button type="button" aria-label="拿掉附件 ${esc(cur.name)}">×</button></span><small>之後的提問都會附上這個檔案</small>`;
        bar.querySelector('button').onclick = () => { cur = null; render(); input.focus(); };
      }

      file.onchange = async () => {
        const f = file.files[0]; file.value = '';
        if (!f) return;
        if (f.size > MAX * 2) { status('檔案超過 10 MB，請壓縮或只留需要的部分再上傳。', true); return; }
        const ext = (f.name.split('.').pop() || '').toLowerCase();
        working = true; btn.disabled = true; status('讀取中…');
        try {
          if (IMG.includes(f.type)) {
            cur = { kind: 'image', name: f.name, data: await shrink(f) };
          } else if (DOC.includes(ext)) {
            if (f.size > MAX) throw new Error('文件超過 5 MB，請只留需要的頁面再上傳。');
            const fd = new FormData(); fd.append('file', f, f.name);
            const r = await fetch(api + '/attach', { method: 'POST', body: fd });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(j.error || '這個檔案讀不出來。');
            cur = { kind: 'doc', name: j.name, text: j.text, truncated: j.truncated };
          } else {
            throw new Error('這種檔案還看不懂。可以傳圖片、PDF、Word、Excel、CSV 或純文字檔。');
          }
          render(); input.focus();
          if (!input.value) input.placeholder = cur.kind === 'image' ? '想問這張圖的什麼？例如：這個畫面長輩看得懂嗎？' : '想問這份文件的什麼？例如：幫我抓出最大的痛點';
        } catch (e) {
          status(esc(e.message || '讀取失敗，請再試一次。'), true);
        } finally { working = false; btn.disabled = false; }
      };

      return {
        get: () => (cur ? (cur.kind === 'image' ? { kind: 'image', name: cur.name, data: cur.data } : { kind: 'doc', name: cur.name, text: cur.text }) : null),
        /* 在使用者的訊息下面標示這次附了什麼（第一次附上時顯示縮圖） */
        tag(el) {
          if (!cur) return;
          const t = document.createElement('span'); t.className = 'att-msg';
          t.textContent = '📎 ' + cur.name;
          if (cur.kind === 'image' && !cur.shown) { const i = document.createElement('img'); i.src = cur.data; i.alt = '附上的圖片：' + cur.name; t.appendChild(i); }
          cur.shown = true; el.appendChild(t);
        },
        busy: () => working,
        lock(on) { btn.disabled = on || working; },
      };
    },
  };
})();
