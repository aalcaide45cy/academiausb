'use strict';
/* AulaPortátil – interfaz web (sin dependencias, funciona sin internet) */

const COLORS = [
  { k: 'amarillo', n: 'Amarillo' }, { k: 'rojo', n: 'Rojo' }, { k: 'verde', n: 'Verde' },
  { k: 'azul', n: 'Azul' }, { k: 'morado', n: 'Morado' },
];
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

const S = {
  state: null,      // /api/state
  cid: null, course: null, lessons: [], byId: {},
  lid: null, lesson: null, notes: [], comments: [],
  tab: 'notas', noteFilter: { q: '', color: '', tag: '' }, commentFilter: '',
  composeTime: null, composeColor: '', editing: null, attachShot: false,
  saveTimer: null, nextTimer: null,
};

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem('aula.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('aula.' + k, JSON.stringify(v)); } catch {} },
};
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  const p = n => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}
function fmtDate(ts, withTime = true) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d)) return ts;
  const o = { day: '2-digit', month: '2-digit', year: 'numeric' };
  if (withTime) Object.assign(o, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('es-ES', o);
}
function relDate(ts) {
  const d = new Date(ts), diff = (Date.now() - d) / 1000;
  if (diff < 60) return 'hace un momento';
  if (diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `hace ${Math.floor(diff / 3600)} h`;
  if (diff < 86400 * 7) return `hace ${Math.floor(diff / 86400)} d`;
  return fmtDate(ts, false);
}
function richText(t) {
  return esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}
function fmtSize(b) {
  if (b > 1e9) return (b / 1e9).toFixed(1) + ' GB';
  if (b > 1e6) return (b / 1e6).toFixed(0) + ' MB';
  return Math.max(1, Math.round(b / 1e3)) + ' KB';
}

async function api(url, opts = {}) {
  const o = { ...opts };
  if (o.body !== undefined && typeof o.body !== 'string') {
    o.body = JSON.stringify(o.body);
    o.headers = { 'Content-Type': 'application/json' };
  }
  const r = await fetch(url, o);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (r.status === 401 && data && data.needPin) { showLogin(); throw new Error('Se necesita el PIN'); }
  if (!r.ok) throw new Error((data && data.error) || r.statusText);
  return data;
}

let toastTimer;
function toast(msg, action, fn, ms = 3500) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button>${esc(action)}</button>` : '');
  t.classList.remove('hidden');
  if (action) t.querySelector('button').onclick = () => { t.classList.add('hidden'); fn(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function fail(e) { console.error(e); toast('⚠ ' + (e.message || e)); }

function openModal(html, cls = '') {
  const m = $('#modal'), b = $('#modalBox');
  b.className = 'modal-box ' + cls;
  b.innerHTML = html;
  m.classList.remove('hidden');
  return b;
}
function closeModal() { $('#modal').classList.add('hidden'); $('#modalBox').innerHTML = ''; }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
function showImage(src) { openModal(`<img src="${esc(src)}" alt="captura">`, 'img').onclick = closeModal; }

/* ---------- Router ---------- */
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [p, qs] = h.split('?');
  return { parts: p ? p.split('/').map(decodeURIComponent) : [], q: new URLSearchParams(qs || '') };
}

async function route() {
  const { parts, q } = parseHash();
  const name = parts[0] || '';
  $$('.topbar nav a').forEach(a => a.classList.toggle('active',
    (a.dataset.nav === 'home' && (name === '' || name === 'curso')) || a.dataset.nav === name));
  if (name !== 'curso') leaveCourse();
  $('#toast').classList.add('hidden');
  try {
    if (!S.state) await loadState();
    if (name === 'curso') return await showCourse(parts[1], parts[2] ? +parts[2] : null, q.get('t'));
    if (name === 'buscar') return await showSearch(q);
    if (name === 'ajustes') return await showSettings();
    if (name === 'imprimir') return await showPrint(parts[1], q);
    await showHome();
  } catch (e) {
    if (String(e.message).includes('PIN')) return;
    $('#view').innerHTML = `<div class="page"><div class="alert err">${esc(e.message)}</div></div>`;
  }
}
window.addEventListener('hashchange', route);

async function loadState() {
  S.state = await api('api/state');
  $('#lanPill').classList.toggle('hidden', !S.state.lan.enabled);
  $('#quitBtn').classList.toggle('hidden', S.state.remote);
  return S.state;
}

/* ---------- PIN (modo servidor) ---------- */
function showLogin() {
  $('#view').innerHTML = `
    <form class="card login" id="loginForm">
      <img src="icon.svg" width="56" style="margin:0 auto" alt="">
      <h2>AulaPortátil</h2>
      <p class="muted">Introduce el PIN que aparece en Ajustes del equipo que tiene el pendrive.</p>
      <input type="password" inputmode="numeric" id="pin" placeholder="PIN" autofocus>
      <button class="btn primary" style="justify-content:center">Entrar</button>
    </form>`;
  $('#loginForm').onsubmit = async e => {
    e.preventDefault();
    try { await api('api/login', { method: 'POST', body: { pin: $('#pin').value } }); S.state = null; route(); }
    catch (err) { toast(err.message); }
  };
}

/* ---------- Inicio ---------- */
async function showHome() {
  const st = await loadState();
  const courses = st.courses;
  const recent = courses.filter(c => c.lastWatched).sort((a, b) => b.lastWatched.localeCompare(a.lastWatched))[0];
  let html = `<div class="page">`;
  if (st.libError) html += `<div class="alert err">${esc(st.libError)} ${st.remote ? '' : '<a href="#/ajustes">Cambiar carpeta</a>'}</div>`;
  if (recent && (recent.resume || recent.next)) {
    const r = recent.resume || recent.next;
    const label = recent.resume ? `Continuar en ${fmtTime(r.position)}` : 'Siguiente lección';
    html += `<div class="section-title">Seguir viendo</div>
      <div class="card continue">
        <div class="info"><div class="muted" style="font-size:13px">${esc(recent.name)}${r.module ? ' · ' + esc(r.module) : ''}</div>
          <h2 style="font-size:19px;margin:2px 0 8px">${esc(r.name)}</h2>
          <div class="progress"><span style="width:${recent.percent.toFixed(1)}%"></span></div>
          <small class="muted">${recent.completed} de ${recent.total} lecciones · ${Math.round(recent.percent)}%</small></div>
        <a class="btn primary" href="#/curso/${recent.id}/${r.lessonId}">▶ ${label}</a>
      </div>`;
  }
  html += `<div class="section-title">Cursos (${courses.length})</div>`;
  if (!courses.length) {
    html += `<div class="card empty"><h3>No hay cursos todavía</h3>
      <p>Copia cada curso en su propia carpeta dentro de<br><span class="path" style="display:inline-block;margin-top:6px">${esc(st.root || 'la carpeta de cursos')}</span></p>
      <p>Dentro puedes usar subcarpetas para los módulos. Después pulsa <b>Reescanear</b>.</p>
      <button class="btn primary" id="rescanBtn">Reescanear</button></div>`;
  } else {
    html += `<div class="grid">` + courses.map(courseCard).join('') + `</div>
      <p class="muted" style="margin-top:18px"><button class="btn small" id="rescanBtn">↻ Reescanear carpeta</button>
      ${st.remote ? '' : `<span style="margin-left:8px">Carpeta: ${esc(st.root)}</span>`}</p>`;
  }
  html += `</div>`;
  $('#view').innerHTML = html;
  const rb = $('#rescanBtn');
  if (rb) rb.onclick = async () => { rb.disabled = true; try { S.state = await api('api/rescan', { method: 'POST' }); showHome(); toast('Carpeta escaneada'); } catch (e) { fail(e); rb.disabled = false; } };
}

function courseCard(c) {
  const target = c.resume || c.next;
  const done = c.total > 0 && c.completed === c.total;
  return `<div class="card course-card">
    <h3>${esc(c.name)}</h3>
    <div class="progress"><span style="width:${c.percent.toFixed(1)}%"></span></div>
    <div class="stats"><span>${c.completed}/${c.total} lecciones · ${Math.round(c.percent)}%</span>
      ${c.notes ? `<span>📝 ${c.notes}</span>` : ''}${c.comments ? `<span>💬 ${c.comments}</span>` : ''}</div>
    ${c.incompat ? `<span class="badge warn" title="Formatos como MKV o AVI no se reproducen en iPhone, iPad ni Apple TV. Conviértelos a MP4.">⚠ ${c.incompat} vídeo(s) pueden no verse en iPhone/iPad</span>` : ''}
    ${c.err ? `<span class="badge warn" title="${esc(c.err)}">⚠ Sin base de datos (solo lectura)</span>` : ''}
    ${target ? `<div class="next-line">${c.resume ? 'Continuar' : 'Siguiente'}: ${esc(target.name)}</div>` : done ? '<span class="badge ok">✓ Curso completado</span>' : ''}
    <div class="actions">
      ${target ? `<a class="btn primary small" href="#/curso/${c.id}/${target.lessonId}">▶ ${c.resume ? 'Continuar' : c.completed ? 'Siguiente' : 'Empezar'}</a>` : ''}
      <a class="btn small" href="#/curso/${c.id}">Temario</a>
    </div></div>`;
}

/* ---------- Curso ---------- */
function leaveCourse() {
  if (S.cid) saveProgress(true);
  clearInterval(S.saveTimer);
  cancelNext();
  S.cid = null; S.course = null; S.lid = null;
  document.removeEventListener('keydown', onKey);
}

async function showCourse(cid, lid, t) {
  if (S.cid !== cid || !$('#video')) {
    leaveCourse();
    const data = await api(`api/courses/${cid}`);
    S.cid = cid; S.course = data; S.lessons = data.lessons; S.byId = {};
    S.lessons.forEach(l => S.byId[l.id] = l);
    renderCourseShell();
    document.addEventListener('keydown', onKey);
    clearInterval(S.saveTimer);
    S.saveTimer = setInterval(() => { const v = $('#video'); if (v && !v.paused) saveProgress(); }, 5000);
  }
  if (!lid) {
    const sm = S.course.summary;
    lid = (sm.resume || sm.next || {}).lessonId || (S.lessons[0] || {}).id;
    if (lid) { history.replaceState(null, '', `#/curso/${cid}/${lid}`); }
  }
  if (lid && (lid !== S.lid || t != null)) await selectLesson(lid, t);
}

function renderCourseShell() {
  const c = S.course, sm = c.summary, st = S.state;
  const speed = store.get('speed', 1);
  $('#view').innerHTML = `
  <div class="course-view">
    <aside class="sidebar" id="sidebar">
      <div class="side-head">
        <div class="row" style="justify-content:space-between"><a href="#/">← Cursos</a>
          <button class="btn ghost small side-toggle" id="closeSide">✕</button></div>
        <h2>${esc(sm.name)}</h2>
        <div class="progress"><span id="cprog" style="width:${sm.percent}%"></span></div>
        <small class="muted" id="cprogTxt"></small>
        <input type="search" id="lessonFilter" placeholder="Buscar lección…">
      </div>
      ${c.error ? `<div class="alert" style="margin:8px">${esc(c.error)}</div>` : ''}
      <div class="tree" id="tree"></div>
      <div class="side-foot">
        <div class="menu"><button class="btn small" data-menu="exportMenu">⇩ Exportar notas</button>
          <div class="menu-list hidden" id="exportMenu" style="left:0;right:auto;top:auto;bottom:calc(100% + 4px)">
            <a href="api/export/${c.summary.id}">Descargar Markdown (.md)</a>
            ${st.remote ? '' : `<button id="saveMd">Guardar .md en la carpeta del curso</button>`}
            <a href="#/imprimir/${c.summary.id}">PDF / imprimir</a>
          </div></div>
        <a class="btn small" href="#/buscar?curso=${c.summary.id}">🔎 Notas del curso</a>
        <button class="btn small ghost" id="resetProg" title="Marcar todo como no visto">↺</button>
      </div>
    </aside>
    <section class="main-col">
      <div class="player-wrap" id="playerWrap">
        <video id="video" controls playsinline webkit-playsinline x-webkit-airplay="allow" preload="metadata"></video>
        <div class="video-msg hidden" id="videoMsg"></div>
        <div class="next-overlay hidden" id="nextOverlay"></div>
      </div>
      <div class="lesson-bar">
        <button class="btn small side-toggle" id="openSide">☰ Temario</button>
        <div class="titles"><div class="module" id="lessonModule"></div><h1 id="lessonTitle"></h1></div>
        <div class="ctrls">
          <button class="btn small" id="prevBtn" title="Lección anterior">⏮</button>
          <button class="btn small" id="nextBtn" title="Lección siguiente (Mayús+N)">⏭</button>
          <select id="speed" title="Velocidad ([ y ])">${SPEEDS.map(s => `<option value="${s}" ${s == speed ? 'selected' : ''}>${s}×</option>`).join('')}</select>
          <button class="btn small" id="doneBtn">✓ Completada</button>
          <button class="btn small" id="shotBtn" title="Nota con captura de pantalla">📷</button>
          <div class="menu"><button class="btn small" data-menu="moreMenu">⋯</button>
            <div class="menu-list hidden" id="moreMenu">
              <button id="autoNext"></button>
              <button id="copyLink">Copiar enlace del vídeo (VLC, Apple TV…)</button>
              <a id="vlcLink" href="#">Abrir en VLC (iPhone/iPad)</a>
              <a id="dlLink" href="#">Descargar vídeo</a>
              <button id="restartBtn">Empezar la lección desde el principio</button>
              <button id="keysBtn">Atajos de teclado</button>
            </div></div>
        </div>
      </div>
      <div class="panel">
        <div class="tabs"><button data-tab="notas">📝 Notas <span id="nCount"></span></button><button data-tab="comentarios">💬 Comentarios <span id="cCount"></span></button></div>
        <div id="tabBody"></div>
      </div>
    </section>
  </div>`;
  renderTree();
  updateCourseProgress();
  const v = $('#video');
  v.playbackRate = speed;
  v.addEventListener('ratechange', () => { $('#speed').value = String(v.playbackRate); store.set('speed', v.playbackRate); });
  v.addEventListener('pause', () => saveProgress());
  v.addEventListener('ended', onEnded);
  v.addEventListener('error', onVideoError);
  v.addEventListener('timeupdate', () => { if (S.composeTime === null) { const c = $('#composeTime'); if (c) c.textContent = '⏱ ' + fmtTime(v.currentTime); } });
  v.addEventListener('loadedmetadata', () => { v.playbackRate = +$('#speed').value; });
  $('#speed').onchange = e => { v.playbackRate = +e.target.value; };
  $('#prevBtn').onclick = () => goRelative(-1);
  $('#nextBtn').onclick = () => goRelative(1);
  $('#doneBtn').onclick = toggleDone;
  $('#shotBtn').onclick = () => { S.attachShot = true; switchTab('notas'); startNote(); };
  $('#restartBtn').onclick = () => { v.currentTime = 0; v.play(); closeMenus(); };
  $('#keysBtn').onclick = () => { closeMenus(); showKeys(); };
  $('#copyLink').onclick = () => { copyText(videoURL(true)); closeMenus(); };
  $('#autoNext').onclick = () => { store.set('autonext', !store.get('autonext', true)); updateAutoNext(); };
  updateAutoNext();
  $('#lessonFilter').oninput = e => renderTree(e.target.value);
  $('#openSide').onclick = () => $('#sidebar').classList.add('open');
  $('#closeSide').onclick = () => $('#sidebar').classList.remove('open');
  $('#resetProg').onclick = async () => {
    if (!confirm('¿Reiniciar el progreso de este curso? Las notas y comentarios no se borran.')) return;
    await api(`api/courses/${S.cid}/reset`, { method: 'POST' }); await refreshCourse(); toast('Progreso reiniciado');
  };
  const sm2 = $('#saveMd');
  if (sm2) sm2.onclick = async () => { closeMenus(); try { const r = await api(`api/export/${S.cid}?guardar=1`); toast('Guardado en ' + r.path, null, null, 6000); } catch (e) { fail(e); } };
  $$('[data-menu]').forEach(b => b.onclick = e => { e.stopPropagation(); const m = $('#' + b.dataset.menu); const was = m.classList.contains('hidden'); closeMenus(); m.classList.toggle('hidden', !was); });
  $$('.tabs button').forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  switchTab(S.tab, true);
}
document.addEventListener('click', e => { if (!e.target.closest('.menu-list')) closeMenus(); });
function closeMenus() { $$('.menu-list').forEach(m => m.classList.add('hidden')); }
function updateAutoNext() { const b = $('#autoNext'); if (b) b.textContent = (store.get('autonext', true) ? '☑' : '☐') + ' Pasar a la siguiente lección al terminar'; }

function lessonIcon(l) {
  if (l.state.completed) return '✓';
  if (l.state.position > 5) return '◐';
  return '○';
}

function renderTree(filter = '') {
  const f = fold(filter.trim());
  const tree = S.course.tree;
  const many = S.lessons.length > 60;
  const cur = S.byId[S.lid];
  const curRel = cur ? cur.rel : '';
  const countDone = node => {
    let t = 0, d = 0;
    for (const it of node.items) {
      if (it.type === 'lesson') { t++; const l = S.byId[it.lesson.id]; if (l && l.state.completed) d++; }
      else if (it.type === 'dir') { const r = countDone(it.dir); t += r[0]; d += r[1]; }
    }
    return [t, d];
  };
  const render = node => {
    let html = '';
    for (const it of node.items) {
      if (it.type === 'dir') {
        const inner = render(it.dir);
        if (!inner) continue;
        const [t, d] = countDone(it.dir);
        const open = f || !many || curRel.startsWith(it.dir.rel + '/');
        html += `<details ${open ? 'open' : ''}><summary>${esc(it.dir.name)}<span class="cnt">${t ? `${d}/${t}` : ''}</span></summary><div class="children">${inner}</div></details>`;
      } else if (it.type === 'lesson') {
        const l = S.byId[it.lesson.id] || { ...it.lesson, state: {} };
        if (f && !fold(l.name).includes(f)) continue;
        const notes = l.state.notes ? `<span title="notas">📝${l.state.notes}</span>` : '';
        const com = l.state.comments ? `<span title="comentarios">💬${l.state.comments}</span>` : '';
        const warn = l.compat !== 'ok' ? `<span title="${esc(compatMsg(l))}">⚠</span>` : '';
        const subs = l.subs && l.subs.length ? `<span title="Tiene subtítulos">CC</span>` : '';
        html += `<a class="lesson-row ${l.id === S.lid ? 'active' : ''} ${l.state.completed ? 'done' : ''}" data-lid="${l.id}" href="#/curso/${S.cid}/${l.id}">
          <span class="ck">${lessonIcon(l)}</span><span class="ln">${esc(l.name)}</span><span class="meta">${subs}${notes}${com}${warn}</span></a>`;
      } else if (it.type === 'material' && !f) {
        html += `<a class="material-row" href="api/material/${S.cid}?rel=${encodeURIComponent(it.material.rel)}" target="_blank" title="${fmtSize(it.material.size)}">📄 ${esc(it.material.name)}</a>`;
      }
    }
    return html;
  };
  let html = render(tree);
  if (S.course.missing && S.course.missing.length && !f) {
    html += `<details><summary>Lecciones que ya no están en el disco<span class="cnt">${S.course.missing.length}</span></summary><div class="children">` +
      S.course.missing.map(m => `<a class="material-row" href="#/buscar?curso=${S.cid}&leccion=${m.id}">🗂 ${esc(m.rel)} (📝${m.notes} 💬${m.comments})</a>`).join('') + `</div></details>`;
  }
  $('#tree').innerHTML = html || `<div class="empty">Sin resultados</div>`;
  const a = $('#tree .lesson-row.active');
  if (a && !filter) a.scrollIntoView({ block: 'nearest' });
  $$('#tree .lesson-row').forEach(r => r.addEventListener('click', () => $('#sidebar').classList.remove('open')));
}

function compatMsg(l) {
  if (l.compat === 'no') return `Formato ${l.ext.toUpperCase()}: no se reproduce en iPhone, iPad ni Apple TV, y en el ordenador solo en algunos navegadores. Conviértelo a MP4.`;
  return `Formato ${l.ext.toUpperCase()}: puede no reproducirse en iPhone, iPad o Apple TV. Mejor MP4.`;
}

function updateCourseProgress() {
  const total = S.lessons.length, done = S.lessons.filter(l => l.state.completed).length;
  const pct = total ? done * 100 / total : 0;
  $('#cprog').style.width = pct + '%';
  $('#cprogTxt').textContent = `${done} de ${total} lecciones completadas · ${Math.round(pct)}%`;
}

async function refreshCourse() {
  const data = await api(`api/courses/${S.cid}`);
  S.course = data; S.lessons = data.lessons; S.byId = {};
  S.lessons.forEach(l => S.byId[l.id] = l);
  renderTree($('#lessonFilter').value); updateCourseProgress(); updateDoneBtn();
}

function videoURL(absolute) {
  let base = location.origin + location.pathname.replace(/[^/]*$/, '');
  if (absolute && !S.state.remote && S.state.lan.enabled && S.state.lan.urls.length) base = S.state.lan.urls[0];
  let u = `${base}api/video/${S.cid}/${S.lid}`;
  if (S.state.token) u += `?k=${S.state.token}`;
  return u;
}

async function selectLesson(lid, t) {
  const l = S.byId[lid];
  if (!l) { toast('Lección no encontrada'); return; }
  if (S.lid && S.lid !== lid) saveProgress(true);
  cancelNext();
  S.lid = lid; S.lesson = l; S.composeTime = null; S.editing = null;
  const v = $('#video');
  $('#videoMsg').classList.add('hidden');
  $$('track', v).forEach(tr => tr.remove());
  v.src = `api/video/${S.cid}/${lid}`;
  (l.subs || []).forEach((s, i) => {
    const tr = document.createElement('track');
    tr.kind = 'subtitles'; tr.label = s.label; tr.srclang = (s.lang || 'es').slice(0, 2).toLowerCase();
    tr.src = `api/subs/${S.cid}/${lid}/${i}`;
    if (i === 0 && store.get('subs', true)) tr.default = true;
    v.appendChild(tr);
  });
  const start = t != null ? +t : (l.state.position > 5 && (!l.state.duration || l.state.position < l.state.duration - 10) ? l.state.position : 0);
  v.addEventListener('loadedmetadata', () => {
    if (start) {
      v.currentTime = start;
      if (t == null) toast(`Continuando desde ${fmtTime(start)}`, 'Empezar de nuevo', () => { v.currentTime = 0; });
    }
    v.play().catch(() => {});
  }, { once: true });
  $('#lessonTitle').textContent = l.name;
  $('#lessonModule').textContent = l.module || S.course.summary.name;
  document.title = l.name + ' · AulaPortátil';
  $('#vlcLink').href = 'vlc-x-callback://x-callback-url/stream?url=' + encodeURIComponent(videoURL(true));
  $('#dlLink').href = `api/video/${S.cid}/${lid}?descargar=1`;
  const idx = S.lessons.findIndex(x => x.id === lid);
  $('#prevBtn').disabled = idx <= 0;
  $('#nextBtn').disabled = idx >= S.lessons.length - 1;
  $$('#tree .lesson-row').forEach(r => r.classList.toggle('active', +r.dataset.lid === lid));
  const a = $('#tree .lesson-row.active');
  if (a) { const d = a.closest('details'); if (d) d.open = true; a.scrollIntoView({ block: 'nearest' }); }
  updateDoneBtn();
  if (l.compat !== 'ok') toast('⚠ ' + compatMsg(l), null, null, 7000);
  await loadLessonData();
}

async function loadLessonData() {
  if (S.lid < 0) { S.notes = []; S.comments = []; renderTab(); return; }
  const d = await api(`api/lesson/${S.cid}/${S.lid}`);
  S.notes = d.notes; S.comments = d.comments;
  const l = S.byId[S.lid];
  if (l) { l.state.notes = S.notes.length; l.state.comments = S.comments.length; }
  renderTab();
}

function updateDoneBtn() {
  const l = S.byId[S.lid], b = $('#doneBtn');
  if (!l || !b) return;
  b.classList.toggle('on', !!l.state.completed);
  b.textContent = l.state.completed ? '✓ Completada' : '○ Marcar completada';
}

async function toggleDone() {
  const l = S.byId[S.lid];
  if (!l) return;
  try {
    await api(`api/completed/${S.cid}/${l.id}`, { method: 'POST', body: { completed: !l.state.completed } });
    l.state.completed = !l.state.completed;
    updateDoneBtn(); renderTree($('#lessonFilter').value); updateCourseProgress();
  } catch (e) { fail(e); }
}

function saveProgress(beacon) {
  const v = $('#video'), l = S.byId[S.lid];
  if (!v || !l || l.id < 0 || !v.duration || isNaN(v.duration)) return;
  const body = { position: v.currentTime, duration: v.duration };
  l.state.position = v.currentTime; l.state.duration = v.duration;
  const wasDone = l.state.completed;
  if (v.duration && v.currentTime >= v.duration * 0.92) l.state.completed = true;
  const url = `api/progress/${S.cid}/${l.id}`;
  if (beacon && navigator.sendBeacon) navigator.sendBeacon(url, new Blob([JSON.stringify(body)], { type: 'application/json' }));
  else fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => {});
  if (!wasDone && l.state.completed && $('#tree')) { updateDoneBtn(); renderTree($('#lessonFilter').value); updateCourseProgress(); }
}
window.addEventListener('pagehide', () => saveProgress(true));
document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(true); });

function goRelative(d) {
  const idx = S.lessons.findIndex(x => x.id === S.lid);
  const n = S.lessons[idx + d];
  if (n) location.hash = `#/curso/${S.cid}/${n.id}`;
}

function onEnded() {
  saveProgress();
  const l = S.byId[S.lid];
  if (l && !l.state.completed) { l.state.completed = true; updateDoneBtn(); renderTree($('#lessonFilter').value); updateCourseProgress(); }
  const idx = S.lessons.findIndex(x => x.id === S.lid);
  const n = S.lessons[idx + 1];
  if (!n || !store.get('autonext', true)) return;
  let secs = 6;
  const ov = $('#nextOverlay');
  const draw = () => { ov.innerHTML = `<div>Siguiente en ${secs}s:<br><b>${esc(n.name)}</b></div><button class="btn small primary" id="goNow">▶</button><button class="btn small" id="stayHere">Cancelar</button>`;
    $('#goNow').onclick = () => { cancelNext(); goRelative(1); }; $('#stayHere').onclick = cancelNext; };
  ov.classList.remove('hidden'); draw();
  S.nextTimer = setInterval(() => { secs--; if (secs <= 0) { cancelNext(); goRelative(1); } else draw(); }, 1000);
}
function cancelNext() { clearInterval(S.nextTimer); S.nextTimer = null; const ov = $('#nextOverlay'); if (ov) ov.classList.add('hidden'); }

function onVideoError() {
  const l = S.byId[S.lid], v = $('#video');
  if (!l || !v.getAttribute('src')) return;
  const isApple = /iPad|iPhone|iPod|Macintosh/.test(navigator.userAgent) && 'ontouchend' in document || /Safari/.test(navigator.userAgent) && !/Chrome|Chromium|Edg/.test(navigator.userAgent);
  const name = l.rel.split('/').pop();
  const out = name.replace(/\.[^.]+$/, '') + '.mp4';
  const m = $('#videoMsg');
  m.innerHTML = `<h3>No se puede reproducir este vídeo aquí</h3>
    <div>${l.compat !== 'ok' ? esc(compatMsg(l)) : 'El códec del vídeo no es compatible con este navegador.'}
    ${isApple ? '<br>En Apple solo funcionan bien los MP4 (H.264/AAC).' : '<br>Prueba con Chrome o Edge, o conviértelo a MP4.'}</div>
    <div>Para convertirlo puedes usar HandBrake (gratis) o ffmpeg:</div>
    <code>ffmpeg -i "${esc(name)}" -c:v libx264 -crf 20 -c:a aac "${esc(out)}"</code>
    <div class="row" style="justify-content:center"><a class="btn small" href="api/video/${S.cid}/${l.id}?descargar=1">Descargar el archivo</a>
    <button class="btn small" onclick="copyText(videoURL(true))">Copiar enlace para VLC</button></div>`;
  m.classList.remove('hidden');
}

function copyText(t) {
  const done = () => toast('Enlace copiado: ' + t, null, null, 5000);
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).then(done, () => prompt('Copia el enlace:', t));
  else prompt('Copia el enlace:', t);
}

/* ---------- Pestañas: notas y comentarios ---------- */
function switchTab(tab, silent) {
  S.tab = tab;
  $$('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  if (!silent || S.lid) renderTab();
}

function renderTab() {
  const nC = $('#nCount'), cC = $('#cCount');
  if (!nC) return;
  nC.textContent = S.notes.length ? `(${S.notes.length})` : '';
  cC.textContent = S.comments.length ? `(${S.comments.length})` : '';
  if (S.tab === 'notas') renderNotes(); else renderComments();
}

function allTags() {
  const set = new Set(store.get('tags', []));
  S.notes.forEach(n => n.tags.forEach(t => set.add(t)));
  return [...set].sort();
}

function colorDots(sel, prefix) {
  return `<button class="dot none ${!sel ? 'sel' : ''}" data-${prefix}="" title="Sin color"></button>` +
    COLORS.map(c => `<button class="dot ${sel === c.k ? 'sel' : ''}" data-${prefix}="${c.k}" title="${c.n}" style="background:var(--c-${c.k})"></button>`).join('');
}

function renderNotes() {
  const body = $('#tabBody');
  if (S.lid < 0 || (S.course && S.course.error)) { body.innerHTML = `<div class="alert">Las notas necesitan poder escribir en la carpeta del curso.</div>`; return; }
  const f = S.noteFilter;
  const tags = allTags();
  const usedTags = [...new Set(S.notes.flatMap(n => n.tags))].sort();
  const words = fold(f.q).split(/\s+/).filter(Boolean);
  const list = S.notes.filter(n => (!f.color || n.color === f.color) && (!f.tag || n.tags.includes(f.tag)) &&
    words.every(w => fold(n.text + ' ' + n.tags.join(' ')).includes(w)));
  const ed = S.editing && S.editing.kind === 'nota' ? S.notes.find(n => n.id === S.editing.id) : null;
  const t = ed ? ed.time : S.composeTime;
  body.innerHTML = `
    <div class="card compose">
      <div class="compose-row">
        <button class="time-chip" id="composeTime" title="Momento del vídeo de la nota. Pulsa para usar el momento actual.">⏱ ${fmtTime(t ?? ($('#video') || {}).currentTime)}</button>
        <span class="muted" style="font-size:13px">${ed ? 'Editando nota' : 'Nueva nota en este momento del vídeo'}</span>
      </div>
      <textarea id="noteText" placeholder="Escribe tu nota…  (Ctrl+Intro para guardar)">${ed ? esc(ed.text) : ''}</textarea>
      <div class="compose-row">
        <div class="colors" id="noteColors">${colorDots(ed ? ed.color : S.composeColor, 'c')}</div>
        <input type="text" id="noteTags" list="tagList" placeholder="Etiquetas, separadas por comas" value="${ed ? esc(ed.tags.join(', ')) : ''}">
        <datalist id="tagList">${tags.map(t => `<option value="${esc(t)}">`).join('')}</datalist>
      </div>
      <div class="compose-row">
        ${ed ? (ed.hasShot ? `<label class="muted"><input type="checkbox" id="removeShot"> Quitar captura</label>` : '') :
          `<label class="${S.attachShot ? '' : 'muted'}"><input type="checkbox" id="attachShot" ${S.attachShot ? 'checked' : ''}> 📷 Adjuntar captura del vídeo</label>`}
        <span style="flex:1"></span>
        ${ed ? `<button class="btn small" id="cancelEdit">Cancelar</button>` : ''}
        <button class="btn primary small" id="saveNote">${ed ? 'Guardar cambios' : 'Guardar nota'}</button>
      </div>
    </div>
    ${S.notes.length ? `<div class="filters">
      <input type="search" id="nf" placeholder="Buscar en las notas de esta lección…" value="${esc(f.q)}">
      <div class="colors" id="nfColors">${colorDots(f.color, 'f')}</div>
      ${usedTags.length ? `<select id="nfTag"><option value="">Todas las etiquetas</option>${usedTags.map(t => `<option ${f.tag === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>` : ''}
    </div>` : ''}
    <div class="list">${list.map(noteItem).join('') || (S.notes.length ? '<div class="empty">Ninguna nota coincide con el filtro</div>' : '<div class="empty">Aún no hay notas. Pausa el vídeo donde quieras y escribe: la nota guarda el minuto exacto.<br><small>Atajo: tecla <span class="kbd">N</span></small></div>')}</div>`;

  const ta = $('#noteText');
  ta.addEventListener('input', () => { if (S.composeTime === null && !ed) { S.composeTime = ($('#video') || {}).currentTime || 0; } });
  $('.compose', body).addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveNote(); } if (e.key === 'Escape') { e.target.blur(); } });
  $('#composeTime').onclick = () => {
    const v = $('#video'); const now = v.currentTime;
    if (ed) ed.time = now; else S.composeTime = now;
    $('#composeTime').textContent = '⏱ ' + fmtTime(now);
  };
  $$('#noteColors .dot').forEach(d => d.onclick = () => {
    if (ed) ed.color = d.dataset.c; else S.composeColor = d.dataset.c;
    $$('#noteColors .dot').forEach(x => x.classList.toggle('sel', x === d));
  });
  const as = $('#attachShot'); if (as) as.onchange = () => { S.attachShot = as.checked; };
  $('#saveNote').onclick = saveNote;
  const ce = $('#cancelEdit'); if (ce) ce.onclick = () => { S.editing = null; renderNotes(); };
  const nf = $('#nf');
  if (nf) {
    nf.oninput = () => { f.q = nf.value; const pos = nf.selectionStart; renderNotes(); const n2 = $('#nf'); n2.focus(); n2.setSelectionRange(pos, pos); };
    $$('#nfColors .dot').forEach(d => d.onclick = () => { f.color = d.dataset.f; renderNotes(); });
    const nt = $('#nfTag'); if (nt) nt.onchange = () => { f.tag = nt.value; renderNotes(); };
  }
  bindItemActions(body);
}

function noteItem(n) {
  return `<div class="card item" style="border-left-color:${n.color ? `var(--c-${n.color})` : 'transparent'}">
    <div><button class="time-chip" data-seek="${n.time}" title="Ir a este momento">▶ ${fmtTime(n.time)}</button></div>
    <div class="body">
      <div class="text">${richText(n.text) || '<span class="muted">(sin texto)</span>'}</div>
      ${n.hasShot ? `<img class="shot" loading="lazy" src="api/shot/${S.cid}/${n.id}?v=${esc(n.updatedAt)}" data-img alt="captura">` : ''}
      <div class="meta">${n.tags.map(t => `<span class="tag" data-tag="${esc(t)}">#${esc(t)}</span>`).join('')}
        <span title="${esc(fmtDate(n.createdAt))}">${relDate(n.createdAt)}</span>${n.updatedAt !== n.createdAt ? '<span>· editada</span>' : ''}</div>
    </div>
    <div class="acts"><button class="btn ghost small" data-edit-note="${n.id}" title="Editar">✎</button><button class="btn ghost small danger" data-del-note="${n.id}" title="Borrar">🗑</button></div>
  </div>`;
}

function bindItemActions(root) {
  $$('[data-seek]', root).forEach(b => b.onclick = () => { const v = $('#video'); v.currentTime = +b.dataset.seek; v.play().catch(() => {}); window.scrollTo({ top: 0, behavior: 'smooth' }); $('.main-col').scrollTo({ top: 0, behavior: 'smooth' }); });
  $$('[data-img]', root).forEach(i => i.onclick = () => showImage(i.src));
  $$('[data-tag]', root).forEach(t => t.onclick = () => { S.noteFilter.tag = t.dataset.tag; renderNotes(); });
  $$('[data-edit-note]', root).forEach(b => b.onclick = () => { S.editing = { kind: 'nota', id: +b.dataset.editNote }; renderNotes(); $('#noteText').focus(); $('#tabBody').scrollIntoView({ block: 'start', behavior: 'smooth' }); });
  $$('[data-del-note]', root).forEach(b => b.onclick = async () => {
    if (!confirm('¿Borrar esta nota?')) return;
    await api(`api/notes/${S.cid}/${b.dataset.delNote}`, { method: 'DELETE' }).catch(fail);
    await loadLessonData(); renderTree($('#lessonFilter').value);
  });
  $$('[data-edit-com]', root).forEach(b => b.onclick = () => { S.editing = { kind: 'com', id: +b.dataset.editCom }; renderComments(); });
  $$('[data-del-com]', root).forEach(b => b.onclick = async () => {
    if (!confirm('¿Borrar este comentario?')) return;
    await api(`api/comments/${S.cid}/${b.dataset.delCom}`, { method: 'DELETE' }).catch(fail);
    await loadLessonData(); renderTree($('#lessonFilter').value);
  });
}

function captureFrame() {
  const v = $('#video');
  if (!v || !v.videoWidth) return null;
  const scale = Math.min(1, 1280 / v.videoWidth);
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
  try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', 0.85); }
  catch { return null; }
}

async function saveNote() {
  const text = $('#noteText').value.trim();
  const tags = $('#noteTags').value.split(',').map(s => s.trim()).filter(Boolean);
  const ed = S.editing && S.editing.kind === 'nota' ? S.notes.find(n => n.id === S.editing.id) : null;
  const v = $('#video');
  try {
    if (ed) {
      const rs = $('#removeShot');
      await api(`api/notes/${S.cid}/${ed.id}`, { method: 'PUT', body: { time: ed.time, text, color: ed.color, tags, removeShot: rs ? rs.checked : false } });
      S.editing = null;
    } else {
      const shot = S.attachShot ? captureFrame() : null;
      if (!text && !shot) { toast('Escribe algo en la nota'); return; }
      if (S.attachShot && !shot) toast('No se pudo hacer la captura (¿vídeo cargado?)');
      const time = S.composeTime ?? v.currentTime;
      await api(`api/notes/${S.cid}/${S.lid}`, { method: 'POST', body: { time, text, color: S.composeColor, tags, shot: shot || '' } });
      S.composeTime = null; S.attachShot = false;
    }
    store.set('tags', [...new Set([...store.get('tags', []), ...tags.map(t => t.toLowerCase())])].slice(-200));
    await loadLessonData(); renderTree($('#lessonFilter').value);
    toast('Nota guardada');
  } catch (e) { fail(e); }
}

function startNote() {
  const v = $('#video');
  if (v) { v.pause(); S.composeTime = v.currentTime; }
  S.editing = null;
  renderNotes();
  const ta = $('#noteText');
  ta.focus();
  ta.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function renderComments() {
  const body = $('#tabBody');
  if (S.lid < 0 || (S.course && S.course.error)) { body.innerHTML = `<div class="alert">Los comentarios necesitan poder escribir en la carpeta del curso.</div>`; return; }
  const words = fold(S.commentFilter).split(/\s+/).filter(Boolean);
  const list = S.comments.filter(c => words.every(w => fold(c.text).includes(w)));
  const edId = S.editing && S.editing.kind === 'com' ? S.editing.id : null;
  body.innerHTML = `
    <div class="card compose">
      <textarea id="comText" placeholder="Escribe un comentario sobre esta lección: dudas, ideas, lo que has aplicado…  (Ctrl+Intro para publicar)"></textarea>
      <div class="compose-row"><span class="muted" style="font-size:13px">Los comentarios se acumulan con su fecha; puedes volver cuando quieras y añadir más.</span><span style="flex:1"></span>
        <button class="btn primary small" id="saveCom">Añadir comentario</button></div>
    </div>
    ${S.comments.length > 2 ? `<div class="filters"><input type="search" id="cf" placeholder="Buscar en los comentarios…" value="${esc(S.commentFilter)}"></div>` : ''}
    <div class="list">${list.map(c => c.id === edId ? `
      <div class="card compose"><textarea id="comEdit">${esc(c.text)}</textarea>
        <div class="compose-row"><span style="flex:1"></span><button class="btn small" id="comCancel">Cancelar</button><button class="btn small primary" id="comSave" data-id="${c.id}">Guardar</button></div></div>` : `
      <div class="card item"><div class="body">
        <div class="text">${richText(c.text)}</div>
        <div class="meta"><span>${esc(fmtDate(c.createdAt))}</span>${c.updatedAt !== c.createdAt ? `<span>· editado ${esc(relDate(c.updatedAt))}</span>` : ''}</div></div>
        <div class="acts"><button class="btn ghost small" data-edit-com="${c.id}" title="Editar">✎</button><button class="btn ghost small danger" data-del-com="${c.id}" title="Borrar">🗑</button></div>
      </div>`).join('') || (S.comments.length ? '<div class="empty">Ningún comentario coincide</div>' : '<div class="empty">Sin comentarios todavía.</div>')}</div>`;
  const ta = $('#comText');
  const post = async () => {
    const text = ta.value.trim();
    if (!text) return;
    try { await api(`api/comments/${S.cid}/${S.lid}`, { method: 'POST', body: { text } }); await loadLessonData(); renderTree($('#lessonFilter').value); toast('Comentario añadido'); } catch (e) { fail(e); }
  };
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); post(); } });
  $('#saveCom').onclick = post;
  const cf = $('#cf');
  if (cf) cf.oninput = () => { S.commentFilter = cf.value; const p = cf.selectionStart; renderComments(); const c2 = $('#cf'); c2.focus(); c2.setSelectionRange(p, p); };
  const cs = $('#comSave');
  if (cs) {
    $('#comEdit').focus();
    cs.onclick = async () => { await api(`api/comments/${S.cid}/${cs.dataset.id}`, { method: 'PUT', body: { text: $('#comEdit').value } }).catch(fail); S.editing = null; loadLessonData(); };
    $('#comCancel').onclick = () => { S.editing = null; renderComments(); };
  }
  bindItemActions(body);
}

/* ---------- Teclado ---------- */
function onKey(e) {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey) return;
  const v = $('#video');
  if (!v) return;
  const k = e.key;
  const act = {
    ' ': () => v.paused ? v.play() : v.pause(), k: () => v.paused ? v.play() : v.pause(),
    ArrowLeft: () => v.currentTime -= 5, ArrowRight: () => v.currentTime += 5,
    j: () => v.currentTime -= 10, l: () => v.currentTime += 10,
    n: () => { switchTab('notas'); startNote(); }, N: () => goRelative(1), P: () => goRelative(-1),
    c: () => { switchTab('comentarios'); $('#comText').focus(); },
    s: () => { S.attachShot = true; switchTab('notas'); startNote(); },
    '[': () => stepSpeed(-1), ']': () => stepSpeed(1),
    f: () => document.fullscreenElement ? document.exitFullscreen() : (v.requestFullscreen || v.webkitEnterFullscreen).call(v),
    m: () => v.muted = !v.muted,
  }[k];
  if (act) { e.preventDefault(); act(); }
}
function stepSpeed(d) {
  const v = $('#video');
  const i = SPEEDS.indexOf(v.playbackRate);
  const n = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 2 : i) + d))];
  v.playbackRate = n; toast(`Velocidad ${n}×`, null, null, 1200);
}
function showKeys() {
  const rows = [['Espacio / K', 'Reproducir / pausar'], ['← →', '5 s atrás / adelante'], ['J / L', '10 s atrás / adelante'], ['N', 'Nueva nota en el momento actual'],
    ['S', 'Nota con captura de pantalla'], ['C', 'Escribir comentario'], ['[ ]', 'Bajar / subir velocidad'], ['Mayús + N / P', 'Lección siguiente / anterior'],
    ['F', 'Pantalla completa'], ['M', 'Silenciar'], ['Ctrl + Intro', 'Guardar nota o comentario']];
  openModal(`<h3>Atajos de teclado</h3><table style="width:100%;margin-top:10px">${rows.map(r => `<tr><td style="padding:4px 10px 4px 0"><span class="kbd">${r[0]}</span></td><td>${r[1]}</td></tr>`).join('')}</table>
    <div style="text-align:right;margin-top:12px"><button class="btn" onclick="closeModal()">Cerrar</button></div>`);
}

/* ---------- Vista global: notas y comentarios ---------- */
async function showSearch(q) {
  const st = S.state;
  const f = { q: q.get('q') || '', tipo: q.get('tipo') || '', curso: q.get('curso') || '', etiqueta: q.get('etiqueta') || '', color: q.get('color') || '',
    desde: q.get('desde') || '', hasta: q.get('hasta') || '', captura: q.get('captura') || '', orden: q.get('orden') || '', leccion: q.get('leccion') || '' };
  const params = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
  const data = await api('api/search?' + params);
  const res = data.results;
  const nNotes = res.filter(r => r.kind === 'nota').length, nCom = res.length - nNotes;
  $('#view').innerHTML = `
  <div class="page">
    <h1>Notas y comentarios</h1>
    <p class="muted">Todo lo que has anotado en todos los cursos. Pulsa el minuto de una nota para ir a ese momento del vídeo.</p>
    <div class="search-layout" style="margin-top:16px">
      <form class="card search-filters" id="sf">
        <input type="search" name="q" placeholder="Buscar texto…" value="${esc(f.q)}">
        <label>Mostrar<select name="tipo"><option value="">Notas y comentarios</option><option value="notas" ${f.tipo === 'notas' ? 'selected' : ''}>Solo notas</option><option value="comentarios" ${f.tipo === 'comentarios' ? 'selected' : ''}>Solo comentarios</option></select></label>
        <label>Curso<select name="curso"><option value="">Todos los cursos</option>${st.courses.map(c => `<option value="${c.id}" ${f.curso === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
        <label>Color<div class="colors" id="sfColors">${colorDots(f.color, 'c')}</div></label>
        <label>Desde<input type="date" name="desde" value="${esc(f.desde)}"></label>
        <label>Hasta<input type="date" name="hasta" value="${esc(f.hasta)}"></label>
        <label style="flex-direction:row;gap:6px;align-items:center"><input type="checkbox" name="captura" value="1" ${f.captura ? 'checked' : ''}> Solo notas con captura</label>
        <label>Ordenar<select name="orden"><option value="">Por orden del curso</option><option value="recientes" ${f.orden === 'recientes' ? 'selected' : ''}>Más recientes primero</option><option value="antiguas" ${f.orden === 'antiguas' ? 'selected' : ''}>Más antiguas primero</option></select></label>
        ${data.tags.length ? `<label>Etiquetas</label><div class="tag-cloud">${data.tags.map(t => `<span class="tag ${f.etiqueta === t.tag ? 'sel' : ''}" data-ftag="${esc(t.tag)}">#${esc(t.tag)} <small>${t.count}</small></span>`).join('')}</div>` : ''}
        <div class="row"><button type="button" class="btn small" id="clearF">Limpiar filtros</button></div>
      </form>
      <div>
        <div class="row" style="justify-content:space-between;margin-bottom:10px">
          <span class="muted">${res.length} resultado(s) · ${nNotes} notas · ${nCom} comentarios${f.leccion ? ' · en una lección' : ''}</span>
          <span class="row"><button class="btn small" id="expMd">⇩ Markdown</button><button class="btn small" id="expPdf">PDF / imprimir</button></span>
        </div>
        <div class="list">${res.map(hitItem).join('') || '<div class="card empty">No hay resultados.</div>'}</div>
      </div>
    </div>
  </div>`;
  const form = $('#sf');
  const apply = (extra = {}) => {
    const fd = new FormData(form);
    const p = new URLSearchParams();
    for (const [k, v] of fd) if (v) p.set(k, v);
    if (f.etiqueta) p.set('etiqueta', f.etiqueta);
    if (f.color) p.set('color', f.color);
    if (f.leccion) p.set('leccion', f.leccion);
    for (const [k, v] of Object.entries(extra)) v ? p.set(k, v) : p.delete(k);
    location.hash = '#/buscar?' + p;
  };
  let deb;
  form.querySelector('[name=q]').addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(() => apply(), 350); });
  form.onchange = e => { if (e.target.name !== 'q') apply(); };
  form.onsubmit = e => { e.preventDefault(); apply(); };
  $$('#sfColors .dot').forEach(d => d.onclick = e => { e.preventDefault(); apply({ color: d.dataset.c }); });
  $$('[data-ftag]').forEach(t => t.onclick = () => apply({ etiqueta: f.etiqueta === t.dataset.ftag ? '' : t.dataset.ftag }));
  $('#clearF').onclick = () => { location.hash = '#/buscar'; };
  $('#expMd').onclick = () => downloadText('notas-aula.md', resultsToMarkdown(res));
  $('#expPdf').onclick = () => { location.hash = '#/imprimir/_busqueda?' + params; };
  const qi = form.querySelector('[name=q]');
  if (f.q) { qi.focus(); qi.setSelectionRange(f.q.length, f.q.length); }
  $$('[data-img]').forEach(i => i.onclick = () => showImage(i.src));
}

function hitItem(r) {
  const link = r.missing ? '' : `#/curso/${r.courseId}/${r.lessonId}`;
  const seek = r.kind === 'nota' ? (r.missing ? `<span class="time-chip">${fmtTime(r.time)}</span>` : `<a class="time-chip" href="${link}?t=${Math.floor(r.time)}" title="Ir a este momento">▶ ${fmtTime(r.time)}</a>`) : '<span class="badge">💬</span>';
  return `<div class="card item" style="border-left-color:${r.color ? `var(--c-${r.color})` : 'transparent'}">
    <div>${seek}</div>
    <div class="body">
      <div class="where">${esc(r.courseName)} › ${r.module ? esc(r.module) + ' › ' : ''}${link ? `<a href="${link}">${esc(r.lessonName)}</a>` : `${esc(r.lessonName)} <span class="badge warn">ya no está en el disco</span>`}</div>
      <div class="text">${richText(r.text)}</div>
      ${r.hasShot ? `<img class="shot" loading="lazy" src="api/shot/${r.courseId}/${r.id}" data-img alt="captura">` : ''}
      <div class="meta">${r.kind === 'comentario' ? '<span>Comentario</span>' : ''}${r.tags.map(t => `<span class="tag">#${esc(t)}</span>`).join('')}<span>${esc(fmtDate(r.createdAt))}</span></div>
    </div></div>`;
}

function resultsToMarkdown(res) {
  let md = `# Notas y comentarios\n\n_Exportado el ${fmtDate(new Date().toISOString())} desde AulaPortátil._\n`;
  let course = null, lesson = null;
  for (const r of res) {
    if (r.courseName !== course) { course = r.courseName; lesson = null; md += `\n## ${course}\n`; }
    const lk = r.courseId + r.lessonId;
    if (lk !== lesson) { lesson = lk; md += `\n### ${r.module ? r.module + ' › ' : ''}${r.lessonName}\n\n`; }
    const text = r.text.replace(/\n/g, '\n  ');
    if (r.kind === 'nota') md += `- **[${fmtTime(r.time)}]** ${text}${r.tags.length ? '  `#' + r.tags.join('` `#') + '`' : ''}\n`;
    else md += `- 💬 _${fmtDate(r.createdAt)}_: ${text}\n`;
  }
  return md;
}

function downloadText(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ---------- Imprimir / PDF ---------- */
async function showPrint(cid, q) {
  let res, title;
  if (cid === '_busqueda') { res = (await api('api/search?' + q)).results; title = 'Notas y comentarios'; }
  else { res = (await api('api/search?curso=' + encodeURIComponent(cid))).results; title = (S.state.courses.find(c => c.id === cid) || {}).name || 'Curso'; }
  let html = `<div class="print-bar"><button class="btn" onclick="history.back()">← Volver</button><button class="btn primary" onclick="window.print()">Guardar como PDF / imprimir</button></div>
    <article class="print-doc"><h1>${esc(title)}</h1><p class="muted">Exportado el ${esc(fmtDate(new Date().toISOString()))} · ${res.length} elementos</p>`;
  let course = null, lesson = null;
  for (const r of res) {
    if (cid === '_busqueda' && r.courseName !== course) { course = r.courseName; lesson = null; html += `<h2>${esc(course)}</h2>`; }
    const lk = r.courseId + r.lessonId;
    if (lk !== lesson) { lesson = lk; html += `<h3>${r.module ? esc(r.module) + ' › ' : ''}${esc(r.lessonName)}</h3>`; }
    html += `<div class="pnote">${r.kind === 'nota' ? `<span class="ptime">${fmtTime(r.time)}</span>` : `<span class="ptime">💬 ${esc(fmtDate(r.createdAt, false))}</span>`}
      <span style="white-space:pre-wrap">${esc(r.text)}</span>${r.tags.length ? ` <small class="muted">#${r.tags.map(esc).join(' #')}</small>` : ''}
      ${r.hasShot ? `<br><img src="api/shot/${r.courseId}/${r.id}" alt="">` : ''}</div>`;
  }
  if (!res.length) html += `<p>No hay notas ni comentarios.</p>`;
  $('#view').innerHTML = html + `</article>`;
  document.title = title + ' – notas';
}

/* ---------- Ajustes ---------- */
async function showSettings() {
  const st = await loadState();
  const lan = st.lan;
  const isApp = st.browser !== 'normal';
  $('#view').innerHTML = `
  <div class="page settings">
    <h1>Ajustes</h1>
    ${st.remote ? `<div class="alert">Estás conectado a otro equipo por la red. Los ajustes se cambian en el equipo que tiene el pendrive.</div>` : `
    <div class="card">
      <h3>Carpeta de cursos</h3>
      <p class="muted">Cada subcarpeta es un curso; dentro puede tener módulos (subcarpetas) y vídeos. Si la carpeta está en el pendrive se guarda de forma relativa, así funciona aunque cambie la letra de la unidad o el ordenador.</p>
      <div class="row"><span class="path">${esc(st.root)}</span><button class="btn" id="chRoot">Cambiar…</button><button class="btn" id="rescan">↻ Reescanear</button></div>
    </div>
    <div class="card">
      <h3>Ventana</h3>
      <label class="switch"><input type="checkbox" id="appMode" ${isApp ? 'checked' : ''}> Abrir como aplicación (ventana sin barras de Edge/Chrome)</label>
    </div>`}
    <div class="card">
      <h3>Modo servidor (iPhone, iPad, Apple TV y otros ordenadores)</h3>
      <p class="muted">Comparte los cursos del pendrive con cualquier dispositivo de tu misma red Wi‑Fi. Las notas, comentarios y progreso se guardan en el pendrive igual que si estuvieras en este equipo.</p>
      ${st.remote ? '' : `<div class="row" style="margin:8px 0 12px"><label class="switch"><input type="checkbox" id="lanOn" ${lan.enabled ? 'checked' : ''}> Compartir en la red</label>
        <input type="text" id="lanPin" placeholder="PIN opcional" value="" style="width:150px" inputmode="numeric" title="${lan.hasPin ? 'Hay un PIN configurado. Escribe uno nuevo para cambiarlo.' : 'Sin PIN'}">
        <input type="number" id="lanPort" value="${lan.port}" style="width:100px" title="Puerto"><button class="btn small" id="lanApply">Aplicar</button></div>
        <small class="muted">${lan.hasPin ? 'PIN activo. Deja el campo vacío y pulsa Aplicar para mantenerlo, o escribe "-" para quitarlo.' : 'Sin PIN: cualquiera en tu red podría ver los cursos.'} La primera vez, Windows o macOS pueden preguntar si permites conexiones: acepta (red privada).</small>`}
      ${lan.error ? `<div class="alert err">${esc(lan.error)}</div>` : ''}
      ${lan.enabled && lan.urls.length && !st.remote ? `<div class="qr">${lan.urls.map(u => `<figure><img src="api/qr?texto=${encodeURIComponent(u)}" alt="QR"><figcaption><b>${esc(u)}</b></figcaption></figure>`).join('')}</div>
        <p>Escanea el código con la cámara del iPhone/iPad o escribe la dirección en Safari.</p>` : ''}
      ${lan.enabled && !lan.urls.length ? `<div class="alert">No se ha detectado ninguna red local. Conecta este equipo a la Wi‑Fi.</div>` : ''}
      <ul class="help">
        <li><b>iPhone / iPad:</b> abre la dirección en Safari y pulsa Compartir → <i>Añadir a pantalla de inicio</i>. Quedará como una app.</li>
        <li><b>Apple TV:</b> reproduce la lección en el iPhone, iPad o Mac y pulsa el botón <b>AirPlay</b> del vídeo. También puedes usar <i>Copiar enlace del vídeo</i> (menú ⋯ de la lección) y abrirlo en VLC para Apple TV → Red → Abrir URL.</li>
        <li><b>Otro ordenador o tablet Android:</b> abre la dirección en el navegador.</li>
        <li>Para arrancar directamente en modo servidor usa el lanzador <i>«Modo servidor»</i> del pendrive.</li>
      </ul>
    </div>
    <div class="card">
      <h3>Copias de seguridad</h3>
      <p class="muted">Cada curso guarda su base de datos en <span class="kbd">.curso.db</span>, junto a sus vídeos. Se hace una copia automática en <span class="kbd">.curso-backups</span> (al abrir, cada pocos minutos si hay cambios y al salir), conservando las 15 últimas. Para restaurar, copia una de ellas encima de <span class="kbd">.curso.db</span> con la app cerrada.</p>
      <button class="btn" id="backupNow">Hacer copia ahora</button>
    </div>
    <div class="card">
      <h3>Formatos de vídeo</h3>
      <p class="muted">El formato universal es <b>MP4 (H.264 + AAC)</b>: funciona en Windows, Mac, iPhone, iPad y Apple TV. MKV, AVI o WMV solo se ven en algunos navegadores de ordenador; la app los marca con ⚠. Puedes convertirlos con HandBrake (gratis) usando el ajuste «Fast 1080p30».</p>
    </div>
    <p class="muted">AulaPortátil ${esc(st.version)} · <a href="#" id="keysLink">Atajos de teclado</a></p>
  </div>`;
  $('#keysLink').onclick = e => { e.preventDefault(); showKeys(); };
  $('#backupNow').onclick = async () => { try { const r = await api('api/backup', { method: 'POST' }); toast(`Copia hecha de ${r.count} curso(s)`); } catch (e) { fail(e); } };
  if (st.remote) return;
  $('#rescan').onclick = async () => { S.state = await api('api/rescan', { method: 'POST' }); toast(`${S.state.courses.length} curso(s) encontrados`); };
  $('#chRoot').onclick = () => browseFolder(st.root);
  $('#appMode').onchange = async e => { await api('api/config', { method: 'POST', body: { browser: e.target.checked ? 'app' : 'normal' } }); toast('Se aplicará la próxima vez que abras la app'); };
  const applyLan = async () => {
    const pinVal = $('#lanPin').value.trim();
    const body = { enabled: $('#lanOn').checked, port: +$('#lanPort').value };
    if (pinVal === '-') body.pin = ''; else if (pinVal) body.pin = pinVal;
    try { S.state = await api('api/lan', { method: 'POST', body }); showSettings(); $('#lanPill').classList.toggle('hidden', !S.state.lan.enabled); } catch (e) { fail(e); showSettings(); }
  };
  $('#lanOn').onchange = applyLan;
  $('#lanApply').onclick = applyLan;
}

async function browseFolder(path) {
  let d;
  try { d = await api('api/browse?ruta=' + encodeURIComponent(path || '')); } catch (e) { fail(e); return; }
  const b = openModal(`<h3>Elegir carpeta de cursos</h3>
    <div class="row" style="margin-top:8px">${d.roots.map(r => `<button class="btn small" data-go="${esc(r)}">${esc(r)}</button>`).join('')}<button class="btn small" data-go="${esc(d.base)}">Pendrive (carpeta de la app)</button></div>
    <div class="path" style="margin-top:10px">${esc(d.path)}</div>
    <div class="dir-list">${d.parent ? `<button data-go="${esc(d.parent)}">⬆ ..</button>` : ''}${d.dirs.map(x => `<button data-go="${esc(x.path)}">📁 ${esc(x.name)}</button>`).join('') || '<div class="empty">Sin subcarpetas</div>'}</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="bCancel">Cancelar</button><button class="btn primary" id="bChoose">Usar esta carpeta</button></div>`);
  $$('[data-go]', b).forEach(x => x.onclick = () => browseFolder(x.dataset.go));
  $('#bCancel').onclick = closeModal;
  $('#bChoose').onclick = async () => {
    try { S.state = await api('api/config', { method: 'POST', body: { root: d.path } }); closeModal(); toast(`${S.state.courses.length} curso(s) encontrados`); showSettings(); }
    catch (e) { fail(e); }
  };
}

/* ---------- Salir ---------- */
$('#quitBtn').onclick = async () => {
  if (!confirm('¿Cerrar AulaPortátil? Se guardará todo. Después podrás quitar el pendrive con seguridad (expúlsalo desde el sistema).')) return;
  saveProgress(true);
  try { await api('api/quit', { method: 'POST' }); } catch {}
  document.body.innerHTML = `<div class="card login"><h2>AulaPortátil se ha cerrado</h2><p class="muted">Todo está guardado. Ya puedes cerrar esta ventana y expulsar el pendrive.</p></div>`;
  setTimeout(() => window.close(), 800);
};

route();
