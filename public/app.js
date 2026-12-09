'use strict';
// Ask me — 익명 단톡 프런트엔드 (받은 글은 항상 textContent 로만 넣는다)
{
  const app = document.getElementById('app');

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
    return el;
  }
  function svg(viewBox, attrs, d) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', viewBox);
    s.setAttribute('aria-hidden', 'true');
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    s.append(p);
    return s;
  }
  const plane = () => svg('0 0 24 24', { width: '28', height: '28', fill: 'currentColor' },
    'M3.4 20.4 21 12 3.4 3.6 3.4 10.2 15 12 3.4 13.8z');

  // 브라우저마다 하나: 좋아요 중복 방지용(서버는 해시만 저장)
  function deviceKey() {
    try {
      let k = localStorage.getItem('askme.device');
      if (!k) { k = crypto.getRandomValues(new Uint8Array(24)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), ''); localStorage.setItem('askme.device', k); }
      return k;
    } catch { return ''; }
  }
  const device = deviceKey();

  async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const opts = { method, headers: { ...headers } };
    if (device) opts.headers['X-Device-Key'] = device;
    if (method !== 'GET') { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body || {}); }
    const res = await fetch(path, opts);
    let data = {};
    try { data = await res.json(); } catch { /* 본문 없음 */ }
    if (!res.ok) throw Object.assign(new Error(data.error || '문제가 생겼어요. 잠시 후 다시 해 주세요.'), { status: res.status });
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
  }

  const stamp = (ts) => new Date(ts).toLocaleString('ko-KR'); // 2026. 6. 17. 오전 8:34:28

  // 내가 보낸 메시지의 수정·삭제 키 (이 브라우저에만 있음)
  const TOKENS = 'askme.tokens';
  function loadTokens() {
    try { const v = JSON.parse(localStorage.getItem(TOKENS) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }
  function saveTokens(t) {
    const ids = Object.keys(t).sort((a, b) => b - a).slice(0, 500);
    try { localStorage.setItem(TOKENS, JSON.stringify(Object.fromEntries(ids.map((k) => [k, t[k]])))); } catch { /* 저장 불가 */ }
  }

  /* ---------- 대화방 (하나뿐, 들어오자마자 보임) ---------- */
  async function chat() {
    const list = h('div', { class: 'chat', role: 'log', 'aria-live': 'polite' });
    const empty = h('p', { class: 'empty' }, '아직 아무 말도 없어요.');
    const ctxText = h('span');
    const ctx = h('div', { class: 'ctx', hidden: true }, ctxText, h('button', { type: 'button', 'aria-label': '취소', onclick: () => setMode(null) }, '×'));
    const ta = h('textarea', { rows: 1, maxlength: 300, 'aria-label': '메시지' });
    const sendBtn = h('button', { class: 'send', type: 'submit', disabled: true, 'aria-label': '보내기' }, plane());
    const form = h('form', null, ta, sendBtn);
    app.replaceChildren(list, h('div', { class: 'composer' }, ctx, form));

    const tokens = loadTokens();
    const msgs = new Map();   // id -> 메시지 데이터
    const rows = new Map();   // id -> 요소
    let liked = new Set();
    let lastId = 0;
    let mode = null;          // { type: 'reply' | 'edit', id }

    const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const toBottom = () => { list.scrollTop = list.scrollHeight; };

    function setMode(next) {
      mode = next;
      ctx.hidden = !mode;
      if (!mode) { ctxText.textContent = ''; return; }
      const m = msgs.get(mode.id);
      if (mode.type === 'reply') ctxText.textContent = `답장: ${m?.body ?? ''}`;
      else { ctxText.textContent = '메시지 수정 중'; ta.value = m?.body ?? ''; }
      ta.dispatchEvent(new Event('input'));
      ta.focus();
    }

    function buildRow(m) {
      const mine = Boolean(tokens[m.id]);
      const quote = m.reply ? h('p', { class: 'quote' }, m.reply.body ?? '삭제된 메시지예요') : null;
      // 답장하기 · × · 하트는 Ask me 와 같은 모양
      const likeBtn = h('button', { class: 'like-btn', type: 'button', 'aria-label': '좋아요', 'aria-pressed': String(liked.has(m.id)) },
        liked.has(m.id) ? '❤️' : '🩶');
      likeBtn.addEventListener('click', () => toggleLike(m.id));
      const side = mine
        ? h('div', { class: 'side' },
          h('button', { class: 'pill', type: 'button', onclick: () => setMode({ type: 'edit', id: m.id }) }, '수정'),
          likeBtn,
          h('button', { class: 'delete-btn', type: 'button', 'aria-label': '삭제', onclick: () => remove(m.id) }, '×'))
        : h('div', { class: 'side' },
          h('button', { class: 'reply-btn', type: 'button', onclick: () => setMode({ type: 'reply', id: m.id }) }, '답장하기'),
          likeBtn);
      return h('div', { class: mine ? 'row me' : 'row' },
        h('div', { class: 'bubble' }, h('p', { class: 'text' }, m.body), quote, h('time', { class: 'time' }, stamp(m.at))),
        side);
    }

    function put(m) {
      const stick = atBottom();
      msgs.set(m.id, m);
      const el = buildRow(m);
      if (rows.has(m.id)) rows.get(m.id).replaceWith(el);
      else { empty.remove(); list.append(el); if (stick || tokens[m.id]) toBottom(); }
      rows.set(m.id, el);
      lastId = Math.max(lastId, m.id);
    }
    const redraw = (mid) => { const m = msgs.get(mid); if (m) put(m); };

    function applyEdit({ id: mid, body }) {
      const m = msgs.get(mid);
      if (m) put({ ...m, body });
      for (const r of msgs.values()) if (r.reply?.id === mid) put({ ...r, reply: { id: mid, body } });
    }
    function applyDelete({ id: mid }) {
      rows.get(mid)?.remove();
      rows.delete(mid);
      msgs.delete(mid);
      if (mode?.id === mid) setMode(null);
      for (const r of msgs.values()) if (r.reply?.id === mid) put({ ...r, reply: { id: mid, body: null } });
      if (!msgs.size) list.append(empty);
    }
    function applyLike({ id: mid, likes }) {
      const m = msgs.get(mid);
      if (m) put({ ...m, likes });
    }

    async function load() {
      const data = await api('/api/messages');
      liked = new Set(data.liked);
      const keep = new Set(data.messages.map((m) => m.id));
      const from = data.messages.length ? data.messages[0].id : 0; // 받아온 범위 안에서 사라진 것만 지움
      for (const mid of [...msgs.keys()]) if (mid >= from && !keep.has(mid)) applyDelete({ id: mid });
      data.messages.forEach(put);
      if (!msgs.size) list.append(empty);
    }

    async function toggleLike(mid) {
      try {
        const r = await api(`/api/messages/${mid}/like`, { method: 'POST' });
        if (r.liked) liked.add(mid); else liked.delete(mid);
        applyLike({ id: mid, likes: r.likes });
      } catch (e) { toast(e.message); }
    }

    async function remove(mid) {
      if (!confirm('이 메시지를 삭제할까요?')) return;
      try {
        await api(`/api/messages/${mid}`, { method: 'DELETE', headers: { 'X-Edit-Token': tokens[mid] } });
        applyDelete({ id: mid });
        delete tokens[mid];
        saveTokens(tokens);
      } catch (e) { toast(e.message); }
    }

    try { await load(); } catch (e) {
      list.replaceChildren(h('p', { class: 'empty' }, e.message));
      form.hidden = true;
      return;
    }
    toBottom();

    // 실시간 수신. 끊겼다 다시 붙으면 전체를 다시 맞춘다(그 사이 수정·삭제·좋아요 반영)
    let dropped = false;
    const stream = new EventSource(`/api/stream?after=${lastId}`);
    const on = (ev, fn) => stream.addEventListener(ev, (e) => { try { fn(JSON.parse(e.data)); } catch { /* 무시 */ } });
    on('msg', put);
    on('edit', applyEdit);
    on('delete', applyDelete);
    on('like', applyLike);
    stream.addEventListener('error', () => { dropped = true; });
    stream.addEventListener('open', () => { if (dropped) { dropped = false; load().catch(() => {}); } });

    const fit = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`; };
    ta.addEventListener('input', () => { sendBtn.disabled = !ta.value.trim(); fit(); });
    ta.addEventListener('keydown', (e) => {
      // 한글 조합 중 Enter 는 무시. 모바일은 Enter = 줄바꿈
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer: fine)').matches) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = ta.value;
      if (!text.trim() || sendBtn.disabled) return;
      sendBtn.disabled = true;
      try {
        if (mode?.type === 'edit') {
          const r = await api(`/api/messages/${mode.id}`, { method: 'PATCH', body: { body: text }, headers: { 'X-Edit-Token': tokens[mode.id] } });
          applyEdit({ id: mode.id, body: r.body });
        } else {
          const body = { body: text };
          if (mode?.type === 'reply') body.replyTo = mode.id;
          const r = await api('/api/messages', { method: 'POST', body });
          tokens[r.message.id] = r.token;
          saveTokens(tokens);
          put(r.message);
          toBottom();
        }
        ta.value = '';
        setMode(null);
        fit();
      } catch (ex) { toast(ex.message); }
      sendBtn.disabled = !ta.value.trim();
      ta.focus();
    });
  }

  chat();
}
