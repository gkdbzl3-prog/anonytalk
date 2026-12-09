'use strict';
// anonytalk — 익명 단톡 프런트엔드 (받은 글·파일 이름은 항상 textContent 로만 넣는다)
{
  const app = document.getElementById('app');

  const MAX_FILE = 15 * 1024 * 1024;
  const MAX_FILES = 10;
  const ATTACH_LABEL = '📎 첨부파일';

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
    let res;
    try { res = await fetch(path, opts); } catch { throw new Error('인터넷 연결을 확인해 주세요.'); }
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
  const formatSize = (n) => (n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${Math.round(n / 1024)}KB` : `${(n / 1024 / 1024).toFixed(1)}MB`);

  // 내가 보낸 메시지의 수정·삭제 키 (이 브라우저에만 있음)
  const TOKENS = 'askme.tokens';
  function loadTokens() {
    try { const v = JSON.parse(localStorage.getItem(TOKENS) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }
  function saveTokens(t) {
    const ids = Object.keys(t).sort((a, b) => b - a).slice(0, 500);
    try { localStorage.setItem(TOKENS, JSON.stringify(Object.fromEntries(ids.map((k) => [k, t[k]])))); } catch { /* 저장 불가 */ }
  }

  /* ---------- 답장·하트 알림 (웹 푸시) ---------- */
  // (아이폰은 사파리에서 "홈 화면에 추가"한 앱으로 열었을 때만 된다)
  const PUSH_ENABLED_MESSAGE = '내 말에 답장이나 하트가 달리면 알려 드릴게요.';
  const pushOK = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (pushOK) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  let pushSub = null; // 이 기기의 알림 주소 (알림을 허용했을 때만)
  async function getPushSub() {
    if (!pushOK || Notification.permission !== 'granted') return null;
    if (pushSub) return pushSub;
    try {
      const reg = await navigator.serviceWorker.ready;
      const key = fromB64u((await api('/api/push/key')).key);
      let sub = await reg.pushManager.getSubscription();
      const old = sub?.options?.applicationServerKey;
      if (sub && old && !sameBytes(new Uint8Array(old), key)) { await sub.unsubscribe(); sub = null; } // 서버 키가 바뀐 경우
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      pushSub = sub.toJSON();
      return pushSub;
    } catch { return null; }
  }
  /** 이 기기에서 보낸 최근 메시지들(수정 키로 증명)에 알림 주소를 잇는다 */
  async function watchMine(tokens) {
    const sub = await getPushSub();
    if (!sub) return false;
    const items = Object.keys(tokens).map(Number).sort((a, b) => b - a).slice(0, 50).map((id) => ({ id, token: tokens[id] }));
    if (items.length) {
      try { await api('/api/push/watch', { method: 'POST', body: { push: sub, items } }); } catch { return false; }
    }
    return true;
  }

  /* ---------- 첨부 올리기 ---------- */
  // 사진은 다시 그려서 올린다: 촬영 위치(GPS)·기기 정보가 빠지고, 회전 방향은 그대로 유지된다.
  async function prepareImage(file) {
    const jpegLike = /^image\/(jpeg|heic|heif)$/i.test(file.type) || /\.(jpe?g|heic|heif)$/i.test(file.name);
    if (!jpegLike || typeof createImageBitmap !== 'function') return file;
    try {
      let bmp;
      try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { bmp = await createImageBitmap(file); }
      const scale = Math.min(1, 2560 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * scale));
      c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
      return blob ? new File([blob], file.name.replace(/\.(heic|heif)$/i, '.jpg'), { type: 'image/jpeg' }) : file;
    } catch { return file; }
  }

  async function upload(file) {
    const blob = await prepareImage(file);
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        res = await fetch('/api/uploads', {
          method: 'POST',
          headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(blob.name || file.name) },
          body: blob,
        });
      } catch { throw new Error('파일을 올리지 못했어요. 다시 해 주세요.'); }
      let data = {};
      try { data = await res.json(); } catch { /* 본문 없음 */ }
      if (res.ok) return data.file;
      if (res.status === 503 && attempt < 6) { await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); continue; }
      throw new Error(data.error || '파일을 올리지 못했어요.');
    }
  }

  /* ---------- 사진 크게 보기 (Ask me 의 image-zoom-modal 과 같은 동작) ---------- */
  function openImageZoom(images, startIndex = 0) {
    let index = startIndex;
    let zoomScale = 1; let panX = 0; let panY = 0;
    let isPinching = false; let pinchStartDistance = null; let pinchStartScale = 1;
    let dragStartX = null; let dragStartY = null; let panStartX = 0; let panStartY = 0;
    let touchStartX = null; let touchEndX = null;
    let isDraggingZoom = false; let mouseStartX = 0; let mouseStartY = 0; let mousePanStartX = 0; let mousePanStartY = 0;

    const img = h('img', { class: 'zoom-img', draggable: 'false' });
    const counter = h('div', { class: 'image-zoom-counter' });
    const close = () => modal.remove();
    const go = (step) => { index = (index + step + images.length) % images.length; reset(); render(); };
    const content = h('div', { class: 'image-zoom-modal-content' },
      h('button', { type: 'button', class: 'image-zoom-close', 'aria-label': '닫기', onclick: close }, '×'),
      img,
      images.length > 1 && h('button', { type: 'button', class: 'image-zoom-nav prev', 'aria-label': '이전 사진', onclick: () => go(-1) }, '‹'),
      images.length > 1 && h('button', { type: 'button', class: 'image-zoom-nav next', 'aria-label': '다음 사진', onclick: () => go(1) }, '›'),
      counter);
    const modal = h('div', { class: 'image-zoom-modal', role: 'dialog', 'aria-modal': 'true', onclick: close }, content);
    content.addEventListener('click', (e) => e.stopPropagation());

    function reset() {
      zoomScale = 1; panX = 0; panY = 0; isPinching = false; pinchStartDistance = null; pinchStartScale = 1;
      dragStartX = null; dragStartY = null; touchStartX = null; touchEndX = null; isDraggingZoom = false;
    }
    function render() {
      const cur = images[index];
      if (img.getAttribute('src') !== cur.url) img.src = cur.url;
      img.alt = cur.name || `확대 이미지 ${index + 1}`;
      img.className = ['zoom-img', zoomScale > 1 ? 'zoomed' : '', isDraggingZoom ? 'dragging' : ''].join(' ').trim();
      img.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
      img.style.transition = isPinching || isDraggingZoom ? 'none' : 'transform 0.18s ease';
      img.style.cursor = zoomScale > 1 ? (isDraggingZoom ? 'grabbing' : 'grab') : 'zoom-in';
      counter.textContent = `${index + 1} / ${images.length}`;
    }
    const distance = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const clamp = (s) => Math.max(1, Math.min(s, 4));

    content.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) { isPinching = true; pinchStartDistance = distance(e.touches); pinchStartScale = zoomScale; return; }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (zoomScale > 1) { dragStartX = t.clientX; dragStartY = t.clientY; panStartX = panX; panStartY = panY; } else { touchEndX = null; touchStartX = t.clientX; }
    }, { passive: true });
    content.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && pinchStartDistance) {
        zoomScale = clamp((distance(e.touches) / pinchStartDistance) * pinchStartScale);
        if (zoomScale <= 1) { panX = 0; panY = 0; }
        render();
        return;
      }
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (zoomScale > 1 && dragStartX !== null) { panX = panStartX + t.clientX - dragStartX; panY = panStartY + t.clientY - dragStartY; render(); } else touchEndX = t.clientX;
    }, { passive: true });
    content.addEventListener('touchend', () => {
      if (isPinching) { isPinching = false; pinchStartDistance = null; render(); return; }
      if (zoomScale > 1) { dragStartX = null; dragStartY = null; return; }
      if (images.length <= 1 || touchStartX === null || touchEndX === null) return;
      const d = touchStartX - touchEndX;
      if (d > 50) go(1); else if (d < -50) go(-1);
      touchStartX = null; touchEndX = null;
    });
    content.addEventListener('wheel', (e) => {
      if (e.ctrlKey) return;
      e.preventDefault();
      zoomScale = clamp(e.deltaY < 0 ? zoomScale + 0.2 : zoomScale - 0.2);
      if (zoomScale <= 1) { panX = 0; panY = 0; }
      render();
    }, { passive: false });
    content.addEventListener('mousedown', (e) => {
      if (zoomScale <= 1) return;
      e.preventDefault();
      isDraggingZoom = true; mouseStartX = e.clientX; mouseStartY = e.clientY; mousePanStartX = panX; mousePanStartY = panY;
      render();
    });
    content.addEventListener('mousemove', (e) => {
      if (!isDraggingZoom) return;
      panX = mousePanStartX + e.clientX - mouseStartX; panY = mousePanStartY + e.clientY - mouseStartY;
      render();
    });
    const stopDrag = () => { if (isDraggingZoom) { isDraggingZoom = false; render(); } };
    content.addEventListener('mouseup', stopDrag);
    content.addEventListener('mouseleave', stopDrag);

    render();
    document.body.append(modal);
  }

  const fileTile = (file) => h('div', { class: 'file-tile' }, h('span', { class: 'file-tile-icon' }, '📄'), h('span', { class: 'file-tile-name' }, file.name));

  /* ---------- 대화방 (하나뿐, 들어오자마자 보임) ---------- */
  async function chat() {
    const list = h('div', { class: 'chat', role: 'log', 'aria-live': 'polite' });
    const empty = h('p', { class: 'empty' }, '아직 아무 말도 없어요.');

    // 입력칸: 답장/수정 중 표시 · 📎 · 글 · 보내기 · 고른 사진
    const ctxText = h('span', { class: 'replying-bar-text' });
    const ctx = h('div', { class: 'replying-bar', hidden: true }, ctxText,
      h('button', { type: 'button', class: 'replying-cancel', 'aria-label': '취소', onclick: () => cancelMode() }, '×'));
    const fileInput = h('input', { type: 'file', multiple: true, hidden: true });
    const clipBtn = h('button', { type: 'button', class: 'clip-btn', 'aria-label': '사진·파일 첨부', onclick: () => fileInput.click() }, '📎');
    const ta = h('textarea', { rows: 1, maxlength: 300, placeholder: '뭐해? 놀자🎈', 'aria-label': '메시지' });
    const sendBtn = h('button', { class: 'send', type: 'submit', disabled: true, 'aria-label': '보내기' }, plane());
    const form = h('form', null, h('div', { class: 'field' }, clipBtn, fileInput, ta), sendBtn);
    const card = h('div', { class: 'selected-file-card', hidden: true });
    // 내 메시지가 있는데 알림을 아직 안 정한 사람에게만: 새로 안 보내도 알림을 켤 수 있게
    const bell = h('div', { class: 'notify-row', hidden: true },
      h('button', { type: 'button', class: 'notify-btn', onclick: () => turnOnPush() }, '🔔 답장·하트 알림 받기'));
    app.replaceChildren(list, h('div', { class: 'composer' }, bell, ctx, form, card));

    const tokens = loadTokens();
    const msgs = new Map();   // id -> 메시지 데이터
    const rows = new Map();   // id -> 요소
    let liked = new Set();
    let lastId = 0;
    let mode = null;          // { type: 'reply' | 'edit', id }
    let selected = [];        // 보낼 첨부 [{ file, image, url }]
    let previewOpen = false;
    let sending = false;
    let pinned = true;        // 맨 아래를 보고 있는지

    const atBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const toBottom = () => { list.scrollTop = list.scrollHeight; };
    list.addEventListener('scroll', () => { pinned = atBottom(); });

    function canSend() {
      if (sending) return false;
      if (mode?.type === 'edit') return Boolean(ta.value.trim() || msgs.get(mode.id)?.files?.length);
      return Boolean(ta.value.trim() || selected.length);
    }
    const updateSend = () => { sendBtn.disabled = !canSend(); };

    function setMode(next) {
      mode = next;
      ctx.hidden = !mode;
      ctx.classList.toggle('is-editing', mode?.type === 'edit');
      clipBtn.hidden = mode?.type === 'edit';
      if (!mode) { ctxText.textContent = ''; updateSend(); return; }
      const m = msgs.get(mode.id);
      const label = m?.body || ATTACH_LABEL;
      if (mode.type === 'reply') ctxText.textContent = `"${label}"에 답하는 중`;
      else {
        ctxText.textContent = `"${label}" 수정 중`;
        ta.value = m?.body ?? '';
        if (selected.length) clearSelected();
      }
      ta.dispatchEvent(new Event('input'));
      ta.focus();
    }
    /** 알림 켜기 버튼: 허용·차단을 아직 안 골랐고, 화면에 내 메시지가 있을 때만 */
    function updateBell() {
      bell.hidden = !(pushOK && Notification.permission === 'default' && [...msgs.keys()].some((id) => tokens[id]));
    }
    async function turnOnPush() {
      const p = await Promise.resolve(Notification.requestPermission()).catch(() => Notification.permission);
      updateBell();
      if (p !== 'granted') return;
      if (await watchMine(tokens)) toast(PUSH_ENABLED_MESSAGE);
      else toast('이 브라우저에서는 알림을 켤 수 없어요.');
    }
    function cancelMode() {
      if (mode?.type === 'edit') { ta.value = ''; ta.dispatchEvent(new Event('input')); }
      setMode(null);
    }

    /* 말풍선 안 첨부: 사진은 Ask me 와 같은 그리드(누르면 크게 보기), 나머지는 내려받기 */
    function fileParts(files, kind) {
      const images = files.filter((f) => f.image);
      const others = files.filter((f) => !f.image);
      return [
        images.length > 0 && h('div', { class: `${kind}-file-grid ${images.length === 1 ? 'single' : 'multi'}` },
          images.map((f, i) => h('div', { class: `${kind}-file-item` },
            h('img', {
              src: f.url, alt: f.name || `첨부이미지-${i + 1}`,
              onclick: () => openImageZoom(images, i),
              onload: () => { if (pinned) toBottom(); },
              onerror: (e) => e.target.parentElement.remove(),
            })))),
        others.length > 0 && h('div', { class: 'file-list' },
          others.map((f) => h('a', { class: 'file-chip', href: f.url, download: f.name },
            h('span', { class: 'file-chip-name' }, `📄 ${f.name}`), h('span', { class: 'file-size' }, formatSize(f.size))))),
      ];
    }

    // 남이 보낸 건 Ask me 의 질문 말풍선(question-bubble), 내가 보낸 건 답변 말풍선(answer-box)
    function buildRow(m, still) {
      const mine = Boolean(tokens[m.id]);
      const kind = mine ? 'answer' : 'question';
      const text = m.body ? h('p', { class: `${kind}-text` }, m.body) : null;
      const quote = m.reply ? h('p', { class: 'quoted-question' }, m.reply.body == null ? '삭제된 메시지예요' : (m.reply.body || ATTACH_LABEL)) : null;
      const meta = h('p', { class: 'meta' }, stamp(m.at));
      const files = fileParts(m.files || [], kind);
      const bubble = mine
        ? h('div', { class: 'answer-box' }, text, files, quote, meta)
        : h('div', { class: 'question-bubble' }, text, quote, meta, files);
      const isLiked = liked.has(m.id);
      // 개수는 모두에게 보이고, 빨간 하트는 내가 누른 것만(누가 눌렀는지는 안 보임)
      const likeBtn = h('button', { class: 'like-btn', type: 'button', 'aria-label': m.likes > 0 ? `좋아요 ${m.likes}개` : '좋아요', 'aria-pressed': String(isLiked), onclick: () => toggleLike(m.id) },
        h('span', { class: 'heart' }, isLiked ? '❤️' : '🩶'),
        m.likes > 0 ? h('span', { class: 'like-count' }, String(m.likes)) : null);
      const side = mine
        ? h('div', { class: 'side' },
          h('button', { class: 'reply-btn', type: 'button', onclick: () => setMode({ type: 'edit', id: m.id }) }, '수정'),
          h('button', { class: 'delete-btn', type: 'button', 'aria-label': '삭제', onclick: () => remove(m.id) }, '×'))
        : h('div', { class: 'side' },
          h('button', { class: 'reply-btn', type: 'button', onclick: () => setMode({ type: 'reply', id: m.id }) }, '답장하기'));
      return h('div', { class: `row${mine ? ' me' : ''}${still ? ' still' : ''}` },
        h('div', { class: 'bubble-wrap' }, bubble, likeBtn), side);
    }

    function put(m) {
      msgs.set(m.id, m);
      const existing = rows.get(m.id);
      const el = buildRow(m, Boolean(existing)); // 다시 그릴 땐 등장 애니메이션 없이
      if (existing) existing.replaceWith(el);
      else { empty.remove(); list.append(el); if (pinned || tokens[m.id]) toBottom(); }
      rows.set(m.id, el);
      lastId = Math.max(lastId, m.id);
    }

    function applyEdit({ id: mid, body }) {
      const m = msgs.get(mid);
      if (m) put({ ...m, body });
      for (const r of msgs.values()) if (r.reply?.id === mid) put({ ...r, reply: { id: mid, body } });
    }
    function applyDelete({ id: mid }) {
      rows.get(mid)?.remove();
      rows.delete(mid);
      msgs.delete(mid);
      if (mode?.id === mid) cancelMode();
      for (const r of msgs.values()) if (r.reply?.id === mid) put({ ...r, reply: { id: mid, body: null } });
      if (!msgs.size) list.append(empty);
    }
    function dropRow(mid) {
      rows.get(mid)?.remove();
      rows.delete(mid);
      msgs.delete(mid);
    }
    function applyLike({ id: mid, likes }) {
      const m = msgs.get(mid);
      if (m) put({ ...m, likes });
    }

    async function load() {
      const data = await api('/api/messages');
      liked = new Set(data.liked);
      const keep = new Set(data.messages.map((m) => m.id));
      const from = data.messages.length ? data.messages[0].id : 0;
      for (const mid of [...msgs.keys()]) {
        if (keep.has(mid)) continue;
        if (mid >= from) applyDelete({ id: mid }); // 최근 범위 안에서 사라진 건 지워진 것
        else dropRow(mid); // 최근 범위보다 오래된 건 확인할 수 없으니 화면에서만 내린다(새로 들어온 사람과 같은 화면)
      }
      data.messages.forEach(put);
      if (!msgs.size) list.append(empty);
    }

    async function toggleLike(mid) {
      try {
        const headers = tokens[mid] ? { 'X-Edit-Token': tokens[mid] } : {};
        const r = await api(`/api/messages/${mid}/like`, { method: 'POST', headers });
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
        updateBell();
      } catch (e) { toast(e.message); }
    }

    /* ---------- 고른 첨부 (Ask me 의 preview-modal · selected-file-card) ---------- */
    function renderSelected() {
      card.hidden = !selected.length || previewOpen;
      if (!selected.length) { card.replaceChildren(); updateSend(); return; }
      const allImages = selected.every((s) => s.image);
      card.replaceChildren(
        h('div', { class: `selected-file-grid ${selected.length > 1 ? 'is-multi' : 'is-single'}` },
          selected.map((s, i) => h('div', { class: 'selected-file-grid-item' },
            h('div', { class: 'selected-file-preview' },
              s.image ? h('img', { src: s.url, alt: `보낼 이미지 ${i + 1}` }) : fileTile(s.file),
              h('button', { type: 'button', class: 'selected-file-remove-btn', 'aria-label': '빼기', onclick: () => unselect(i) }, '×'))))),
        h('div', { class: 'selected-file-preview-meta' },
          h('span', null, selected.length === 1 ? selected[0].file.name : `${selected.length}개의 ${allImages ? '이미지' : '파일'} 선택됨`)));
      updateSend();
    }
    function unselect(i) {
      const [s] = selected.splice(i, 1);
      if (s?.url) URL.revokeObjectURL(s.url);
      renderSelected();
    }
    function clearSelected() {
      for (const s of selected) if (s.url) URL.revokeObjectURL(s.url);
      selected = [];
      renderSelected();
    }
    function openPreview() {
      previewOpen = true;
      card.hidden = true;
      const closePreview = (keep) => {
        modal.remove();
        previewOpen = false;
        if (keep) renderSelected(); else clearSelected();
      };
      const content = h('div', { class: 'preview-modal-content' },
        h('div', { class: `preview-grid ${selected.length > 1 ? 'is-multi' : 'is-single'}` },
          selected.map((s, i) => h('div', { class: 'preview-grid-item' },
            s.image ? h('img', { src: s.url, alt: `선택한 이미지 ${i + 1}` }) : fileTile(s.file)))),
        h('div', { class: 'preview-modal-actions' },
          h('button', { type: 'button', onclick: () => closePreview(true) }, '확인'),
          h('button', { type: 'button', onclick: () => closePreview(false) }, '취소')));
      content.addEventListener('click', (e) => e.stopPropagation());
      const modal = h('div', { class: 'preview-modal', role: 'dialog', 'aria-modal': 'true', onclick: () => closePreview(true) }, content);
      document.body.append(modal);
    }
    fileInput.addEventListener('change', () => {
      const picked = Array.from(fileInput.files || []);
      fileInput.value = '';
      if (!picked.length) return;
      const room = MAX_FILES - selected.length;
      if (picked.length > room) toast(`사진·파일은 한 번에 ${MAX_FILES}개까지 보낼 수 있어요.`);
      for (const file of picked.slice(0, Math.max(0, room))) {
        if (file.size > MAX_FILE) { toast(`${file.name}: 15MB까지 올릴 수 있어요.`); continue; }
        if (!file.size) continue;
        const image = /^image\//.test(file.type) && !/svg/i.test(file.type);
        selected.push({ file, image, url: image ? URL.createObjectURL(file) : null });
      }
      renderSelected();
      if (selected.length) openPreview();
    });

    try { await load(); } catch (e) {
      list.replaceChildren(h('p', { class: 'empty' }, e.message));
      form.hidden = true;
      return;
    }
    toBottom();
    if (pushOK && Notification.permission === 'granted') watchMine(tokens); // 알림 주소가 바뀌었을 수도 있어서 다시 이어 둠
    updateBell();
    // 브라우저 설정에서 알림을 켜거나 막으면 버튼도 따라 바뀌게
    navigator.permissions?.query({ name: 'notifications' }).then((st) => { st.onchange = updateBell; }).catch(() => {});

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
    ta.addEventListener('input', () => { updateSend(); fit(); });
    ta.addEventListener('keydown', (e) => {
      // 한글 조합 중 Enter 는 무시. 모바일은 Enter = 줄바꿈
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer: fine)').matches) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!canSend()) return;
      // 처음 보낼 때 한 번만, 알림을 받을지 브라우저가 물어본다(버튼을 누른 순간에만 물어볼 수 있음)
      const asking = pushOK && mode?.type !== 'edit' && Notification.permission === 'default'
        ? Promise.resolve(Notification.requestPermission()).catch(() => 'default') : null;
      const text = ta.value;
      sending = true;
      updateSend();
      try {
        if (mode?.type === 'edit') {
          const r = await api(`/api/messages/${mode.id}`, { method: 'PATCH', body: { body: text }, headers: { 'X-Edit-Token': tokens[mode.id] } });
          applyEdit({ id: mode.id, body: r.body });
        } else {
          const ids = [];
          for (const s of selected) ids.push((await upload(s.file)).id);
          const body = { body: text };
          if (ids.length) body.files = ids;
          if (mode?.type === 'reply') body.replyTo = mode.id;
          if (pushSub) body.push = pushSub;
          const r = await api('/api/messages', { method: 'POST', body });
          tokens[r.message.id] = r.token;
          saveTokens(tokens);
          put(r.message);
          toBottom();
          clearSelected();
          if (asking) {
            asking.then(async (p) => {
              updateBell(); // 허용 창을 그냥 닫았으면 버튼이 남아서 나중에 켤 수 있음
              if (p === 'granted' && await watchMine(tokens)) toast(PUSH_ENABLED_MESSAGE);
            });
          } else {
            if (!pushSub && pushOK && Notification.permission === 'granted') watchMine(tokens);
            updateBell();
          }
        }
        ta.value = '';
        setMode(null);
        fit();
      } catch (ex) { toast(ex.message); }
      sending = false;
      updateSend();
      ta.focus();
    });
  }

  chat();
}
