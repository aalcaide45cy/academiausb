'use strict';
/* AulaPortátil – interfaz web (sin dependencias, funciona sin internet) */

// Marcas de las notas (color y/o emoji + nombre). Se cargan de la configuración del pendrive.
let COLORS = [
  { k: 'amarillo', n: 'Amarillo', c: '#e9b10a', e: '' }, { k: 'rojo', n: 'Rojo', c: '#e5484d', e: '' }, { k: 'verde', n: 'Verde', c: '#30a46c', e: '' },
  { k: 'azul', n: 'Azul', c: '#3b82f6', e: '' }, { k: 'morado', n: 'Morado', c: '#9b59d0', e: '' },
];
function applyMarks(marks) {
  if (marks && marks.length) COLORS = marks.map(m => ({ k: m.id, n: m.name, c: m.color, e: m.emoji || '' }));
  let st = document.getElementById('markVars');
  if (!st) { st = document.createElement('style'); st.id = 'markVars'; document.head.appendChild(st); }
  st.textContent = ':root{' + COLORS.map(c => `--c-${c.k}:${c.c};`).join('') + '}';
}
applyMarks();
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

const S = {
  state: null,      // /api/state
  cid: null, course: null, lessons: [], byId: {},
  lid: null, lesson: null, notes: [], comments: [],
  tab: 'notas', noteFilter: { q: '', color: '', tag: '' }, commentFilter: '',
  composeTime: null, composeColor: '', editing: null, attachShot: false, composing: false, pendingShot: null, wasPlaying: false, organize: false,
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
  if (name !== 'curso' && !$('#miniSlot video') && !minimizePlayer()) leaveCourse();
  $('#toast').classList.add('hidden');
  try {
    if (!S.state) await loadState();
    if (name === 'curso') return await showCourse(parts[1], parts[2] ? +parts[2] : null, q.get('t'));
    if (name === 'buscar') return await showSearch(q);
    if (name === 'ajustes') return await showSettings();
    if (name === 'lista') return await showLists();
    if (name === 'estadisticas') return await showStats();
    if (name === 'repaso') return await showReview(q);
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
  applyMarks(S.state.marks);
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
        <div class="info"><div class="muted" style="font-size:.87em">${esc(recent.name)}${r.module ? ' · ' + esc(r.module) : ''}</div>
          <h2 style="font-size:1.27em;margin:2px 0 8px">${esc(r.name)}</h2>
          <div class="progress"><span style="width:${recent.percent.toFixed(1)}%"></span></div>
          <small class="muted">${recent.completed} de ${recent.total} lecciones · ${Math.round(recent.percent)}%</small></div>
        <a class="btn primary" href="#/curso/${recent.id}/${r.lessonId}">▶ ${label}</a>
      </div>`;
  }
  html += `<div class="row" style="justify-content:space-between;margin:1.6rem 0 .6rem"><div class="section-title" style="margin:0">Cursos (${courses.length})</div>
    <div class="row">${st.remote ? '' : `<button class="btn small" id="addCourses">＋ Añadir cursos</button>`}
    ${courses.length > 1 ? `<button class="btn small ${S.homeOrganize ? 'on' : ''}" id="orgCourses">${S.homeOrganize ? '✓ Listo' : '⇅ Organizar'}</button>` : ''}</div></div>
    ${S.homeOrganize ? `<div class="alert">Arrastra las tarjetas o usa ↑ ↓ para ordenar los cursos. El orden se guarda en el pendrive.</div>` : ''}`;
  if (!courses.length) {
    html += `<div class="card empty"><h3>No hay cursos todavía</h3>
      <p>Copia cada curso en su propia carpeta dentro de<br><span class="path" style="display:inline-block;margin-top:6px">${esc(st.root || 'la carpeta de cursos')}</span></p>
      <p>Dentro puedes usar subcarpetas para los secciones. Después pulsa <b>Reescanear</b>.</p>
      <button class="btn primary" id="rescanBtn">Reescanear</button></div>`;
  } else {
    html += `<div class="grid sortable ${S.homeOrganize ? 'organizing' : ''}" id="courseGrid">` + courses.map(courseCard).join('') + `</div>
      <p class="muted" style="margin-top:1.1rem"><button class="btn small" id="rescanBtn">↻ Reescanear</button>
      ${st.remote ? '' : `<span style="margin-left:.5rem">${(st.sources || []).length} carpeta(s) de cursos · <a href="#/ajustes">gestionar</a></span>`}</p>`;
  }
  html += `</div>`;
  $('#view').innerHTML = html;
  homeExtras(st);
  const ac = $('#addCourses'); if (ac) ac.onclick = () => browseFolder(st.base);
  const oc = $('#orgCourses'); if (oc) oc.onclick = () => { S.homeOrganize = !S.homeOrganize; showHome(); };
  if (S.homeOrganize && $('#courseGrid')) makeSortable($('#courseGrid'), async c => {
    try { await api('api/course-order', { method: 'POST', body: { ids: keysOf(c) } }); S.state = null; } catch (e) { fail(e); }
  });
  const rb = $('#rescanBtn');
  if (rb) rb.onclick = async () => { rb.disabled = true; try { S.state = await api('api/rescan', { method: 'POST' }); showHome(); toast('Carpeta escaneada'); } catch (e) { fail(e); rb.disabled = false; } };
}

function courseCard(c) {
  const target = c.resume || c.next;
  const done = c.total > 0 && c.completed === c.total;
  const org = S.homeOrganize;
  return `<div class="card course-card ${org ? 'sort-item' : ''}" ${org ? `draggable="true" data-key="${c.id}"` : ''}>
    <a class="cover" href="#/curso/${c.id}" style="--h:${hueOf(c.name)}">${c.cover ? `<img src="api/cover/${c.id}?v=${Date.now() >> 16}" alt="" loading="lazy">` : `<span>${esc(initials(c.name))}</span>`}</a>
    ${org ? `<div class="card-mv"><span class="grip muted">⠿</span><span style="flex:1"></span><button class="btn small mv" data-move="-1" title="Subir">↑</button><button class="btn small mv" data-move="1" title="Bajar">↓</button></div>` : ''}
    <h3>${esc(c.name)}</h3>
    <div class="progress"><span style="width:${c.percent.toFixed(1)}%"></span></div>
    <div class="stats"><span>${c.completed}/${c.total} lecciones · ${Math.round(c.percent)}%</span>
      ${c.notes ? `<span>📝 ${c.notes}</span>` : ''}${c.comments ? `<span>💬 ${c.comments}</span>` : ''}
      ${c.colors ? `<a class="cdots" href="#/buscar?curso=${c.id}&tipo=notas" title="Ver las notas de este curso">${colorDots2(c.colors, true)}</a>` : ''}</div>
    ${c.incompat ? `<span class="badge warn" title="Formatos como MKV o AVI no se reproducen en iPhone, iPad ni Apple TV. Conviértelos a MP4.">⚠ ${c.incompat} vídeo(s) pueden no verse en iPhone/iPad</span>` : ''}
    ${c.err ? `<span class="badge warn" title="${esc(c.err)}">⚠ Sin base de datos (solo lectura)</span>` : ''}
    ${target ? `<div class="next-line">${c.resume ? 'Continuar' : 'Siguiente'}: ${esc(target.name)}</div>` : done ? '<span class="badge ok">✓ Curso completado</span>' : ''}
    <div class="actions">
      ${target ? `<a class="btn primary small" href="#/curso/${c.id}/${target.lessonId}">▶ ${c.resume ? 'Continuar' : c.completed ? 'Siguiente' : 'Empezar'}</a>` : ''}
      <a class="btn small" href="#/curso/${c.id}">Temario</a>
    </div></div>`;
}

/* ---------- Curso ---------- */
// Al salir de la lección con un vídeo en marcha, el reproductor pasa a una ventanita flotante
// abajo a la derecha y sigue sonando mientras miras notas, estadísticas, etc.
function minimizePlayer() {
  const wrap = $('#playerWrap'), v = $('#video');
  if (!wrap || !v || !v.getAttribute('src') || v.ended || !S.cid || S.lid == null) return false;
  if (!store.get('mini', true)) return false;
  const mini = $('#mini');
  $('#miniTitle').textContent = (S.byId[S.lid] || {}).name || '';
  $('#miniSlot').appendChild(wrap);
  mini.classList.remove('hidden');
  document.removeEventListener('keydown', onKey, true);
  return true;
}
function closeMini() {
  const v = $('#mini video');
  if (v) { saveProgress(true); v.pause(); v.removeAttribute('src'); v.load(); }
  $('#miniSlot').innerHTML = '';
  $('#mini').classList.add('hidden');
}
function leaveCourse() {
  closeMini();
  if (S.cid) saveProgress(true);
  clearInterval(S.saveTimer);
  cancelNext();
  S.cid = null; S.course = null; S.lid = null;
  document.removeEventListener('keydown', onKey, true);
}

async function showCourse(cid, lid, t) {
  const fromMini = S.cid === cid && !!$('#miniSlot video') && !$('.course-view');
  if (fromMini) {
    // Volver del mini reproductor: se reconstruye la vista y se reutiliza el mismo vídeo (sigue sonando).
    renderCourseShell();
    document.addEventListener('keydown', onKey, true);
    $('#mini').classList.add('hidden');
    if (!lid || lid === S.lid) {
      history.replaceState(null, '', `#/curso/${cid}/${S.lid}`);
      await selectLesson(S.lid, t, true);
      return;
    }
  }
  if (S.cid !== cid || !$('.course-view')) {
    leaveCourse();
    const data = await api(`api/courses/${cid}`);
    S.organize = false;
    S.cid = cid; S.course = data; S.lessons = data.lessons; S.byId = {};
    S.lessons.forEach(l => S.byId[l.id] = l);
    renderCourseShell();
    document.addEventListener('keydown', onKey, true);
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
  <div class="course-view ${store.get('sideHidden', false) ? 'side-hidden' : ''}">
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
        <button class="btn small" id="orgTree" title="Ordenar lecciones y secciones">⇅ Organizar</button>
        ${st.remote ? '' : `<button class="btn small" id="xferBtn" title="Copiar o mover este curso a otra carpeta o unidad">📦 Copiar / mover</button>`}
        <button class="btn small ghost" id="resetProg" title="Reiniciar progreso: marcar todo como no visto">↺</button>
      </div>
    </aside>
    <section class="main-col">
      <div class="player-wrap" id="playerWrap">
        <video id="video" controls playsinline webkit-playsinline x-webkit-airplay="allow" preload="metadata"></video>
        <div class="note-track empty" id="noteTrack" title="Tus notas en la línea de tiempo"></div>
        <div class="video-msg hidden" id="videoMsg"></div>
        <div class="next-overlay hidden" id="nextOverlay"></div>
        <div class="osd hidden" id="osd"></div>
        <div class="key-hints ${store.get('hints', true) ? '' : 'off'}" id="keyHints" aria-hidden="true">
          <span><b>Espacio</b> pausa</span><span><b>Intro</b> pantalla completa</span><span><b>← →</b> ±5 s</span>
          <span><b>C</b> +0,1×</span><span><b>Z</b> −0,1×</span><span><b>X</b> 1×</span>
          <span><b>N</b> nota</span><span><b>S</b> nota con captura</span><span><b>L</b> temario</span><span><b>M</b> silencio</span>
        </div>
      </div>
      <div class="lesson-bar">
        <button class="btn small side-toggle" id="openSide" title="Mostrar / ocultar el temario (L)">☰ Temario</button>
        <div class="titles"><div class="module" id="lessonModule"></div><h1 id="lessonTitle"></h1></div>
        <div class="ctrls">
          <button class="btn small" id="prevBtn" title="Lección anterior">⏮</button>
          <button class="btn small" id="nextBtn" title="Lección siguiente (Mayús+N)">⏭</button>
          <span class="speed"><button class="btn small" id="spDown" title="Más lento (Z)">−</button><button class="btn small" id="spVal" title="Velocidad. Pulsa para volver a 1× (X)">${speed.toFixed(1)}×</button><button class="btn small" id="spUp" title="Más rápido (C)">+</button></span>
          <button class="btn small" id="loopBtn" title="Bucle A‑B: tecla A marca el inicio, B el final; B otra vez lo quita">A‑B</button>
          <button class="btn small" id="favBtn" title="Lección favorita">☆</button>
          <button class="btn small" id="revBtn" title="Repasar más tarde">🕒</button>
          <button class="btn small" id="doneBtn">✓ Completada</button>
          <button class="btn small" id="shotBtn" title="Nota con captura de pantalla">📷</button>
          <div class="menu"><button class="btn small" data-menu="moreMenu">⋯</button>
            <div class="menu-list hidden" id="moreMenu">
              <button id="autoNext"></button>
              <button id="copyLink">Copiar enlace del vídeo (VLC, Apple TV…)</button>
              <a id="vlcLink" href="#">Abrir en VLC (iPhone/iPad)</a>
              <a id="dlLink" href="#">Descargar vídeo</a>
              <button id="restartBtn">Empezar la lección desde el principio</button>
              <button id="coverBtn">Usar este fotograma como portada del curso</button>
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
  const kept = $('#miniSlot #playerWrap');
  if (kept) $('#playerWrap').replaceWith(kept);
  renderTree();
  updateCourseProgress();
  const v = $('#video');
  if (!v.dataset.bound) {
  v.dataset.bound = '1';
  v.playbackRate = speed; v.defaultPlaybackRate = speed;
  v.addEventListener('pause', () => saveProgress());
  v.addEventListener('ended', onEnded);
  v.addEventListener('error', onVideoError);
  v.addEventListener('timeupdate', () => { const c = $('#liveTime'); if (c) c.textContent = fmtTime(v.currentTime); onTick(v); });
  v.addEventListener('durationchange', renderNoteTrack);
  v.addEventListener('loadedmetadata', () => { const sp = store.get('speed', 1); v.playbackRate = sp; v.defaultPlaybackRate = sp; });
  v.addEventListener('ratechange', () => { if (Math.abs(v.playbackRate - store.get('speed', 1)) > 0.001 && v.readyState > 0) setSpeed(v.playbackRate, true); });
  const pw = $('#playerWrap'); let idle;
  const wake = () => { pw.classList.add('active'); clearTimeout(idle); idle = setTimeout(() => pw.classList.remove('active'), 2500); };
  pw.addEventListener('mousemove', wake); pw.addEventListener('mouseenter', wake);
  pw.addEventListener('mouseleave', () => { clearTimeout(idle); pw.classList.remove('active'); });
  }
  // Que ningún botón se quede con el foco: así Espacio e Intro siempre controlan el vídeo.
  $$('.ctrls button, .lesson-bar button').forEach(b => b.addEventListener('click', () => setTimeout(() => b.blur(), 0)));
  $('#spDown').onclick = () => setSpeed(store.get('speed', 1) - 0.1);
  $('#spUp').onclick = () => setSpeed(store.get('speed', 1) + 0.1);
  $('#spVal').onclick = () => setSpeed(1);
  $('#spVal').textContent = store.get('speed', 1).toFixed(1) + '×';
  $('#prevBtn').onclick = () => goRelative(-1);
  $('#nextBtn').onclick = () => goRelative(1);
  $('#doneBtn').onclick = toggleDone;
  $('#shotBtn').onclick = () => { switchTab('notas'); startNote(true); };
  $('#restartBtn').onclick = () => { v.currentTime = 0; v.play(); closeMenus(); };
  $('#keysBtn').onclick = () => { closeMenus(); showKeys(); };
  $('#coverBtn').onclick = () => { closeMenus(); setCoverFromVideo(false); };
  $('#favBtn').onclick = () => toggleFlag('favorite');
  $('#revBtn').onclick = () => toggleFlag('review');
  $('#loopBtn').onclick = () => { if (S.loopB != null) clearLoop(); else if (S.loopA == null) setLoopA(); else setLoopB(); };
  setupCourseExtras();
  $('#copyLink').onclick = () => { copyText(videoURL(true)); closeMenus(); };
  $('#autoNext').onclick = () => { store.set('autonext', !store.get('autonext', true)); updateAutoNext(); };
  updateAutoNext();
  $('#lessonFilter').oninput = e => renderTree(e.target.value);
  $('#openSide').onclick = toggleSidebar;
  $('#closeSide').onclick = () => $('#sidebar').classList.remove('open');
  $('#orgTree').onclick = () => { S.organize = !S.organize; $('#orgTree').classList.toggle('on', S.organize); $('#lessonFilter').value = ''; renderTree(); };
  if ($('#xferBtn')) $('#xferBtn').onclick = () => openTransfer(c.summary.id);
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

function renderOrganize() {
  const render = node => `<div class="sortable" data-parent="${esc(node.rel)}">` + node.items.map(it => {
    const name = it.type === 'dir' ? it.dir.name : it.type === 'lesson' ? it.lesson.name : it.material.name;
    const icon = it.type === 'dir' ? '📁' : it.type === 'lesson' ? '▶' : '📄';
    return `<div class="sort-item" draggable="true" data-key="${esc(it.key)}">
      <div class="sort-head ${it.type === 'dir' ? 'dir' : ''}"><span class="grip">⠿</span><span>${icon}</span><span class="nm">${esc(name)}</span>
        <button class="btn ghost small mv" data-move="-1" title="Subir">↑</button><button class="btn ghost small mv" data-move="1" title="Bajar">↓</button></div>
      ${it.type === 'dir' ? render(it.dir) : ''}</div>`;
  }).join('') + `</div>`;
  $('#tree').innerHTML = `<div class="organize-bar"><div>Arrastra los elementos o usa ↑ ↓. Cada uno se mueve dentro de su carpeta. El orden se guarda en la base de datos del curso y decide cuál es la «siguiente lección».</div>
    <div class="row"><button class="btn small" id="orgReset">Volver al orden por nombre</button><button class="btn small primary" id="orgDone">✓ Listo</button></div></div>` + render(S.course.tree);
  $('#orgDone').onclick = () => { S.organize = false; $('#orgTree').classList.remove('on'); renderTree(); };
  $('#orgReset').onclick = async () => {
    if (!confirm('¿Quitar el orden manual de este curso y volver al orden por nombre?')) return;
    applyCourseData(await api(`api/order/${S.cid}`, { method: 'POST', body: { reset: true } }));
  };
  makeSortable($('#tree'), async c => {
    try { applyCourseData(await api(`api/order/${S.cid}`, { method: 'POST', body: { parent: c.dataset.parent, names: keysOf(c) } }), true); }
    catch (e) { fail(e); }
  });
}

function applyCourseData(data, keepDom) {
  S.course = data; S.lessons = data.lessons; S.byId = {};
  S.lessons.forEach(l => S.byId[l.id] = l);
  updateCourseProgress();
  if (S.lid) {
    const idx = S.lessons.findIndex(x => x.id === S.lid);
    $('#prevBtn').disabled = idx <= 0; $('#nextBtn').disabled = idx >= S.lessons.length - 1;
  }
  if (!keepDom) renderTree();
}

// Arrastrar y soltar (ratón) + botones ↑ ↓ (táctil). Cada elemento solo se mueve dentro de su contenedor.
function makeSortable(root, onChange) {
  let drag = null;
  root.addEventListener('dragstart', e => {
    const it = e.target.closest && e.target.closest('.sort-item');
    if (!it || !root.contains(it)) return;
    e.stopPropagation();
    drag = it; it.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', it.dataset.key); } catch {}
  });
  root.addEventListener('dragover', e => {
    if (!drag) return;
    let over = e.target.closest && e.target.closest('.sort-item');
    while (over && over.parentElement !== drag.parentElement) over = over.parentElement.closest('.sort-item');
    if (!over) return;
    e.preventDefault();
    if (over === drag) return;
    const r = over.getBoundingClientRect();
    const grid = getComputedStyle(drag.parentElement).display === 'grid';
    const after = grid ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
    over.parentElement.insertBefore(drag, after ? over.nextSibling : over);
  });
  root.addEventListener('drop', e => { if (drag) e.preventDefault(); });
  root.addEventListener('dragend', () => {
    if (!drag) return;
    const c = drag.parentElement;
    drag.classList.remove('dragging'); drag = null;
    onChange(c);
  });
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-move]');
    if (!b || !root.contains(b)) return;
    e.preventDefault(); e.stopPropagation();
    const it = b.closest('.sort-item'), d = +b.dataset.move;
    const sib = d < 0 ? it.previousElementSibling : it.nextElementSibling;
    if (!sib || !sib.classList.contains('sort-item')) return;
    it.parentElement.insertBefore(it, d < 0 ? sib : sib.nextSibling);
    onChange(it.parentElement);
  });
}
const keysOf = c => [...c.children].filter(x => x.classList.contains('sort-item')).map(x => x.dataset.key);

function renderTree(filter = '') {
  if (S.organize) return renderOrganize();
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
        const notes = (l.state.notes ? `<span title="notas">📝${l.state.notes}</span>` : '') + colorDots2(l.state.colors);
        const com = l.state.comments ? `<span title="comentarios">💬${l.state.comments}</span>` : '';
        const warn = l.compat !== 'ok' ? `<span title="${esc(compatMsg(l))}">⚠</span>` : '';
        const subs = (l.subs && l.subs.length ? `<span title="Tiene subtítulos">CC</span>` : '') + (l.state.favorite ? '<span title="Favorita" class="fav-on">★</span>' : '') + (l.state.review ? '<span title="Repasar más tarde">🕒</span>' : '');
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
  applyCourseData(await api(`api/courses/${S.cid}`), true);
  renderTree($('#lessonFilter').value); updateDoneBtn();
}

function videoURL(absolute) {
  let base = location.origin + location.pathname.replace(/[^/]*$/, '');
  if (absolute && !S.state.remote && S.state.lan.enabled && S.state.lan.urls.length) base = S.state.lan.urls[0];
  let u = `${base}api/video/${S.cid}/${S.lid}`;
  if (S.state.token) u += `?k=${S.state.token}`;
  return u;
}

async function selectLesson(lid, t, keepVideo) {
  const l = S.byId[lid];
  if (!l) { toast('Lección no encontrada'); return; }
  if (S.lid && S.lid !== lid) saveProgress(true);
  cancelNext();
  S.lid = lid; S.lesson = l; S.composeTime = null; S.editing = null; S.composing = false; S.pendingShot = null;
  S.loopA = null; S.loopB = null; updateLoopBtn(); updateFlagBtns();
  const v = $('#video');
  if (keepVideo) {
    if (t != null) v.currentTime = +t;
  } else {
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
  }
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
  if (l) {
    l.state.notes = S.notes.length; l.state.comments = S.comments.length;
    l.state.colors = {}; S.notes.forEach(n => { if (n.color) l.state.colors[n.color] = (l.state.colors[n.color] || 0) + 1; });
  }
  renderTab();
  renderNoteTrack();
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
  const body = { position: v.currentTime, duration: v.duration, watched: S.watchAcc || 0 };
  S.watchAcc = 0;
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
    <button class="btn small" onclick="copyText(videoURL(true))">Copiar enlace para VLC</button>
    ${S.state.remote ? '' : `<button class="btn small primary" onclick="convertLessons([${l.id}])">Convertir a MP4 desde la app</button>`}</div>`;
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
    COLORS.map(c => `<button class="dot ${c.e ? 'emo' : ''} ${sel === c.k ? 'sel' : ''}" data-${prefix}="${c.k}" title="${esc(colorLabel(c.k))}" style="--nc:var(--c-${c.k})">${esc(c.e)}</button>`).join('');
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
  const open = ed || S.composing;
  const t = ed ? ed.time : S.composeTime;
  const composer = !open ? `
    <div class="note-bar">
      <button class="btn primary" id="addNoteBtn" title="Fija el momento actual y escribe la nota (N)">＋ Nota en <span id="liveTime">${fmtTime(($('#video') || {}).currentTime)}</span></button>
      <button class="btn" id="addShotBtn" title="Nota con captura de pantalla (S)">📷 Nota con captura</button>
      <small class="muted">Atajos: <span class="kbd">N</span> nota · <span class="kbd">S</span> con captura</small>
    </div>` : `
    <div class="card compose">
      <div class="compose-row">
        <button class="time-chip" id="composeTime" title="Momento guardado. Pulsa para cambiarlo al momento actual del vídeo.">⏱ ${fmtTime(t)}</button>
        <span class="muted" style="font-size:.85em">${ed ? 'Editando nota' : 'Nota en este momento del vídeo'} · <span class="kbd">Intro</span> guarda · <span class="kbd">Mayús+Intro</span> nueva línea · <span class="kbd">Esc</span> cancela</span>
      </div>
      ${!ed && S.pendingShot ? `<img class="shot" src="${S.pendingShot}" alt="captura" style="max-width:220px;margin:0">` : ''}
      <textarea id="noteText" placeholder="Escribe tu nota…">${ed ? esc(ed.text) : ''}</textarea>
      <div class="compose-row">
        <div class="colors" id="noteColors">${colorDots(ed ? ed.color : S.composeColor, 'c')}</div>
        <span class="muted color-name" id="colorName">${esc((ed ? ed.color : S.composeColor) ? colorLabel(ed ? ed.color : S.composeColor) : '')}</span>
        <input type="text" id="noteTags" list="tagList" placeholder="Etiquetas, separadas por comas" value="${ed ? esc(ed.tags.join(', ')) : ''}">
        <datalist id="tagList">${tags.map(t => `<option value="${esc(t)}">`).join('')}</datalist>
      </div>
      <div class="compose-row">
        ${ed && ed.hasShot ? `<label class="muted"><input type="checkbox" id="removeShot"> Quitar captura</label>` : ''}
        ${!ed && S.pendingShot ? `<label class="muted"><input type="checkbox" id="dropShot"> Sin captura</label>` : ''}
        <span style="flex:1"></span>
        <button class="btn small" id="cancelNote">Cancelar</button>
        <button class="btn primary small" id="saveNote">${ed ? 'Guardar cambios' : 'Guardar nota'}</button>
      </div>
    </div>`;
  body.innerHTML = `
    ${composer}
    ${S.notes.length ? `<div class="filters">
      <input type="search" id="nf" placeholder="Buscar en las notas de esta lección…" value="${esc(f.q)}">
      <div class="colors" id="nfColors">${colorDots(f.color, 'f')}</div>
      ${usedTags.length ? `<select id="nfTag"><option value="">Todas las etiquetas</option>${usedTags.map(t => `<option ${f.tag === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>` : ''}
    </div>` : ''}
    <div class="list">${list.map(noteItem).join('') || (S.notes.length ? '<div class="empty">Ninguna nota coincide con el filtro</div>' : '<div class="empty">Aún no hay notas. Pulsa <b>＋ Nota</b> (o la tecla <span class="kbd">N</span>) en el momento que quieras: se guarda ese minuto y escribes el texto.</div>')}</div>`;

  if (!open) {
    $('#addNoteBtn').onclick = () => startNote(false);
    $('#addShotBtn').onclick = () => startNote(true);
  } else {
    $('.compose', body).addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !['saveNote', 'cancelNote'].includes(e.target.id)) { e.preventDefault(); e.stopPropagation(); saveNote(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelNote(); }
    });
    $('#composeTime').onclick = () => {
      const now = $('#video').currentTime;
      if (ed) ed.time = now; else S.composeTime = now;
      $('#composeTime').textContent = '⏱ ' + fmtTime(now);
    };
    $$('#noteColors .dot').forEach(d => d.onclick = () => {
      if (ed) ed.color = d.dataset.c; else S.composeColor = d.dataset.c;
      $$('#noteColors .dot').forEach(x => x.classList.toggle('sel', x === d));
      $('#colorName').textContent = d.dataset.c ? colorLabel(d.dataset.c) : '';
      $('#noteText').focus();
    });
    $('#saveNote').onclick = saveNote;
    $('#cancelNote').onclick = cancelNote;
  }
  const nf = $('#nf');
  if (nf) {
    nf.oninput = () => { f.q = nf.value; const pos = nf.selectionStart; renderNotes(); const n2 = $('#nf'); n2.focus(); n2.setSelectionRange(pos, pos); };
    $$('#nfColors .dot').forEach(d => d.onclick = () => { f.color = d.dataset.f; renderNotes(); });
    const nt = $('#nfTag'); if (nt) nt.onchange = () => { f.tag = nt.value; renderNotes(); };
  }
  bindItemActions(body);
}

// Clase y estilo para que el color de la nota se vea en toda la tarjeta.
const colorAttr = c => c ? `class="card item colored" style="--nc:var(--c-${c})"` : `class="card item"`;
// Puntos de color con el número de notas de cada color (temario, tarjetas de curso).
function colorDots2(colors, withCount) {
  if (!colors) return '';
  return COLORS.filter(c => colors[c.k]).map(c => `<span class="cd ${c.e ? 'emo' : ''}" style="--nc:var(--c-${c.k})" title="${colors[c.k]} nota(s): ${esc(colorLabel(c.k))}">${c.e ? esc(c.e) : ''}${withCount ? colors[c.k] : ''}</span>`).join('');
}

// Marcas de colores en una barra bajo el vídeo: una por nota, en su minuto. Pulsar = saltar ahí.
function renderNoteTrack() {
  const tr = $('#noteTrack'), v = $('#video');
  if (!tr || !v) return;
  const dur = v.duration || (S.byId[S.lid] && S.byId[S.lid].state.duration) || 0;
  if (!dur || !S.notes.length) { tr.innerHTML = ''; tr.classList.add('empty'); return; }
  tr.classList.remove('empty');
  tr.innerHTML = S.notes.map(n => `<button class="mark" style="left:${Math.min(100, n.time / dur * 100)}%;${n.color ? `--nc:var(--c-${n.color})` : ''}" data-seek="${n.time}"
    title="${fmtTime(n.time)} · ${esc(n.text.slice(0, 80))}"></button>`).join('');
  $$('.mark', tr).forEach(m => m.onclick = () => { v.currentTime = +m.dataset.seek; v.play().catch(() => {}); m.blur(); });
}

function noteItem(n) {
  return `<div ${colorAttr(n.color)}>
    <div><button class="time-chip" data-seek="${n.time}" title="Ir a este momento">▶ ${fmtTime(n.time)}</button></div>
    <div class="body">
      <div class="text">${richText(n.text) || '<span class="muted">(sin texto)</span>'}</div>
      ${n.hasShot ? `<img class="shot" loading="lazy" src="api/shot/${S.cid}/${n.id}?v=${esc(n.updatedAt)}" data-img alt="captura">` : ''}
      <div class="meta">${colorBadge(n.color)}${n.tags.map(t => `<span class="tag" data-tag="${esc(t)}">#${esc(t)}</span>`).join('')}
        <span title="${esc(fmtDate(n.createdAt))}">${relDate(n.createdAt)}</span>${n.updatedAt !== n.createdAt ? '<span>· editada</span>' : ''}</div>
    </div>
    <div class="acts"><button class="btn ghost small ${n.favorite ? 'fav-on' : ''}" data-fav-note="${n.id}" data-fav="${n.favorite ? 0 : 1}" title="${n.favorite ? 'Quitar de favoritas' : 'Marcar como favorita'}">${n.favorite ? '★' : '☆'}</button><button class="btn ghost small" data-edit-note="${n.id}" title="Editar">✎</button><button class="btn ghost small danger" data-del-note="${n.id}" title="Borrar">🗑</button></div>
  </div>`;
}

function bindItemActions(root) {
  $$('[data-seek]', root).forEach(b => b.onclick = () => { const v = $('#video'); v.currentTime = +b.dataset.seek; v.play().catch(() => {}); window.scrollTo({ top: 0, behavior: 'smooth' }); $('.main-col').scrollTo({ top: 0, behavior: 'smooth' }); });
  $$('[data-img]', root).forEach(i => i.onclick = () => showImage(i.src));
  $$('[data-tag]', root).forEach(t => t.onclick = () => { S.noteFilter.tag = t.dataset.tag; renderNotes(); });
  $$('[data-fav-note]', root).forEach(b => b.onclick = async () => {
    try { await api(`api/notefav/${S.cid}/${b.dataset.favNote}`, { method: 'POST', body: { favorite: b.dataset.fav === '1' } }); await loadLessonData(); } catch (e) { fail(e); }
  });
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
  try {
    if (ed) {
      const rs = $('#removeShot');
      await api(`api/notes/${S.cid}/${ed.id}`, { method: 'PUT', body: { time: ed.time, text, color: ed.color, tags, removeShot: rs ? rs.checked : false } });
    } else {
      const ds = $('#dropShot');
      const shot = S.pendingShot && !(ds && ds.checked) ? S.pendingShot : '';
      if (!text && !shot) { toast('Escribe algo en la nota'); return; }
      await api(`api/notes/${S.cid}/${S.lid}`, { method: 'POST', body: { time: S.composeTime, text, color: S.composeColor, tags, shot } });
    }
    store.set('tags', [...new Set([...store.get('tags', []), ...tags.map(t => t.toLowerCase())])].slice(-200));
    toast('Nota guardada');
    finishNote();
    await loadLessonData(); renderTree($('#lessonFilter').value);
  } catch (e) { fail(e); }
}

// Al terminar una nota se vuelve al vídeo: se quita el foco y se reanuda si estaba reproduciéndose.
function finishNote() {
  S.editing = null; S.composing = false; S.composeTime = null; S.pendingShot = null;
  if (document.activeElement) document.activeElement.blur();
  const v = $('#video');
  if (S.wasPlaying && v) v.play().catch(() => {});
  S.wasPlaying = false;
}
function cancelNote() { finishNote(); renderNotes(); }

function startNote(withShot) {
  const v = $('#video');
  if (S.tab !== 'notas') switchTab('notas');
  S.editing = null;
  if (v) { S.wasPlaying = !v.paused; v.pause(); S.composeTime = v.currentTime; }
  S.pendingShot = withShot ? captureFrame() : null;
  if (withShot && !S.pendingShot) toast('No se pudo hacer la captura (¿vídeo cargado?)');
  S.composing = true;
  renderNotes();
  const ta = $('#noteText');
  ta.focus({ preventScroll: true });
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
      <div class="compose-row"><span class="muted" style="font-size:.87em">Los comentarios se acumulan con su fecha; puedes volver cuando quieras y añadir más.</span><span style="flex:1"></span>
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
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); post(); } if (e.key === 'Escape') ta.blur(); });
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
  const t = e.target, tag = (t.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!$('#modal').classList.contains('hidden')) return;
  const v = $('#video');
  if (!v) return;
  const k = e.key.length === 1 && !e.shiftKey ? e.key.toLowerCase() : (e.key === 'L' ? 'l' : e.key);
  const act = {
    ' ': togglePlay, k: togglePlay,
    ArrowLeft: () => seekBy(e.shiftKey ? -10 : -5), ArrowRight: () => seekBy(e.shiftKey ? 10 : 5),
    l: toggleSidebar,
    n: () => startNote(false), s: () => startNote(true),
    N: () => goRelative(1), P: () => goRelative(-1),
    c: () => setSpeed(store.get('speed', 1) + 0.1), z: () => setSpeed(store.get('speed', 1) - 0.1), x: () => setSpeed(1),
    ']': () => setSpeed(store.get('speed', 1) + 0.1), '[': () => setSpeed(store.get('speed', 1) - 0.1),
    Enter: toggleFullscreen, f: toggleFullscreen,
    m: () => { v.muted = !v.muted; osd(v.muted ? '🔇 Silencio' : '🔊 Sonido'); },
    a: setLoopA, b: () => { if (S.loopB != null) clearLoop(); else setLoopB(); },
  }[k];
  if (act) {
    // Fase de captura + preventDefault: así ni los controles del vídeo ni un botón con foco
    // reciben también la tecla (eso hacía que Espacio pausara y reanudara a la vez).
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat || k === 'ArrowLeft' || k === 'ArrowRight' || k === 'c' || k === 'z') act();
  }
}
// L: mostrar u ocultar el temario (lista de lecciones). Se recuerda en este dispositivo.
function toggleSidebar() {
  const sb = $('#sidebar'), cv = $('.course-view');
  if (!sb) return;
  if (window.matchMedia('(max-width: 900px)').matches) { sb.classList.toggle('open'); return; }
  const hidden = !cv.classList.contains('side-hidden');
  cv.classList.toggle('side-hidden', hidden);
  store.set('sideHidden', hidden);
  osd(hidden ? 'Temario oculto (L)' : 'Temario visible (L)');
}
function togglePlay() {
  const v = $('#video');
  if (v.paused || v.ended) { v.play().then(() => osd('▶'), err => toast('No se pudo reproducir: ' + err.message)); }
  else { v.pause(); osd('❚❚'); }
}
function seekBy(d) {
  const v = $('#video');
  v.currentTime = Math.max(0, Math.min((v.duration || 1e9) - 0.1, v.currentTime + d));
  osd((d > 0 ? '+' : '−') + Math.abs(d) + ' s');
}
function toggleFullscreen() {
  const v = $('#video'), wrap = $('#playerWrap');
  const fs = document.fullscreenElement || document.webkitFullscreenElement;
  if (fs) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
  if (wrap.requestFullscreen) wrap.requestFullscreen().catch(() => {});
  else if (wrap.webkitRequestFullscreen) wrap.webkitRequestFullscreen();
  else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
}
function setSpeed(n, fromVideo) {
  n = Math.round(Math.max(0.1, Math.min(4, n)) * 10) / 10;
  store.set('speed', n);
  const v = $('#video');
  if (v && !fromVideo) { v.playbackRate = n; v.defaultPlaybackRate = n; }
  const l = $('#spVal'); if (l) l.textContent = n.toFixed(1) + '×';
  osd('Velocidad ' + n.toFixed(1) + '×');
}
let osdTimer;
function osd(text) {
  const o = $('#osd');
  if (!o) return;
  o.textContent = text; o.classList.remove('hidden');
  clearTimeout(osdTimer); osdTimer = setTimeout(() => o.classList.add('hidden'), 900);
}
function showKeys() {
  const rows = [['Espacio / K', 'Reproducir / pausar'], ['Intro / F', 'Pantalla completa'], ['← →', '5 s atrás / adelante'], ['Mayús + ← →', '10 s atrás / adelante'], ['L', 'Mostrar / ocultar el temario'],
    ['C', 'Velocidad +0,1'], ['Z', 'Velocidad −0,1'], ['X', 'Velocidad normal (1×)'],
    ['N', 'Nueva nota: fija el momento actual y escribes'], ['S', 'Nota con captura de pantalla'],
    ['Intro (escribiendo una nota)', 'Guardar la nota y volver al vídeo'], ['Mayús + Intro', 'Nueva línea en la nota'], ['Esc', 'Cancelar la nota'],
    ['A / B', 'Bucle: inicio / final (B otra vez lo quita)'], ['Ctrl + K', 'Buscador rápido'],
    ['Mayús + N / P', 'Lección siguiente / anterior'], ['M', 'Silenciar'], ['Ctrl + Intro', 'Publicar comentario']];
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
        <label>Marca<div class="colors" id="sfColors">${colorDots(f.color, 'c')}</div></label>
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
  return `<div ${colorAttr(r.color)}>
    <div>${seek}</div>
    <div class="body">
      <div class="where">${esc(r.courseName)} › ${r.module ? esc(r.module) + ' › ' : ''}${link ? `<a href="${link}">${esc(r.lessonName)}</a>` : `${esc(r.lessonName)} <span class="badge warn">ya no está en el disco</span>`}</div>
      <div class="text">${richText(r.text)}</div>
      ${r.hasShot ? `<img class="shot" loading="lazy" src="api/shot/${r.courseId}/${r.id}" data-img alt="captura">` : ''}
      <div class="meta">${r.kind === 'comentario' ? '<span>Comentario</span>' : ''}${colorBadge(r.color)}${r.favorite ? '<span title="Nota favorita">★</span>' : ''}${r.tags.map(t => `<span class="tag">#${esc(t)}</span>`).join('')}<span>${esc(fmtDate(r.createdAt))}</span></div>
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
    html += `<div class="pnote" ${r.color ? `style="border-left-color:var(--c-${r.color})"` : ''}>${r.kind === 'nota' ? `<span class="ptime">${fmtTime(r.time)}</span>` : `<span class="ptime">💬 ${esc(fmtDate(r.createdAt, false))}</span>`}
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
      <h3>Carpetas de cursos</h3>
      <p class="muted">Jerarquía: <b>Curso › Sección › Lección</b>. Normalmente añades la carpeta de un curso (sus subcarpetas son secciones). Si una carpeta contiene varios cursos, márcala como «carpeta con varios cursos». Las carpetas que están en el pendrive se guardan de forma relativa, así funcionan aunque cambie la letra de la unidad o el ordenador.</p>
      ${(st.sources || []).map(sc => `<div class="src-row"><span>${sc.kind === 'curso' ? '🎬 Curso' : '📚 Varios cursos'}</span><span class="path">${esc(sc.path)}</span>
        ${!sc.exists ? '<span class="badge warn">no encontrada</span>' : sc.portable ? '<span class="badge ok">en el pendrive</span>' : '<span class="badge warn" title="Esta carpeta no está dentro del pendrive: no viajará contigo a otro ordenador.">fuera del pendrive</span>'}
        <button class="btn small" data-kind-src="${esc(sc.path)}" data-kind="${sc.kind === 'curso' ? 'biblioteca' : 'curso'}" title="${sc.kind === 'curso' ? 'Tratar cada subcarpeta como un curso distinto' : 'Tratar esta carpeta como un único curso con secciones'}">${sc.kind === 'curso' ? 'Es una carpeta con varios cursos' : 'Es un solo curso'}</button>
        <button class="btn small danger" data-rm-src="${esc(sc.path)}">Quitar</button></div>`).join('') || '<p class="muted">No hay carpetas.</p>'}
      <div class="row" style="margin-top:.6rem"><button class="btn primary" id="addSrc">＋ Añadir curso…</button><button class="btn" id="rescan">↻ Reescanear</button><button class="btn" id="xferSet" title="Copia o mueve un curso completo (vídeos, notas y progreso) a otra carpeta o unidad">📦 Copiar o mover un curso…</button></div>
      <small class="muted">Quitar una carpeta no borra nada: los vídeos y sus notas siguen en el disco.</small>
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
      <h3>Tamaño</h3>
      <p class="muted">Ajusta por separado el tamaño de toda la interfaz y el del texto. También desde el botón <b>Aa</b> de arriba.</p>
      <div id="scaleBox">${scaleControls()}</div>
      <label class="switch" style="margin-top:.6rem"><input type="checkbox" id="hintsOn" ${store.get('hints', true) ? 'checked' : ''}> Mostrar los atajos al pasar el ratón por el vídeo</label>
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
  settingsExtras(st);
  bindScale($('#scaleBox'));
  $('#hintsOn').onchange = e => store.set('hints', e.target.checked);
  $('#backupNow').onclick = async () => { try { const r = await api('api/backup', { method: 'POST' }); toast(`Copia hecha de ${r.count} curso(s)`); } catch (e) { fail(e); } };
  if (st.remote) return;
  $('#rescan').onclick = async () => { S.state = await api('api/rescan', { method: 'POST' }); toast(`${S.state.courses.length} curso(s) encontrados`); };
  $('#addSrc').onclick = () => browseFolder(st.base);
  $('#xferSet').onclick = () => openTransfer();
  $$('[data-kind-src]').forEach(b => b.onclick = async () => {
    try { S.state = await api('api/sources', { method: 'POST', body: { action: 'add', path: b.dataset.kindSrc, kind: b.dataset.kind } }); showSettings(); toast('Cambiado'); } catch (e) { fail(e); }
  });
  $$('[data-rm-src]').forEach(b => b.onclick = async () => {
    if (!confirm('¿Quitar esta carpeta de la app? No se borra ningún archivo.')) return;
    try { S.state = await api('api/sources', { method: 'POST', body: { action: 'remove', path: b.dataset.rmSrc } }); showSettings(); } catch (e) { fail(e); }
  });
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

// Explorador para añadir cursos. Por defecto la carpeta elegida ES el curso
// (sus subcarpetas son secciones y dentro están las lecciones).
async function browseFolder(path) {
  let d;
  try { d = await api('api/browse?ruta=' + encodeURIComponent(path || '')); } catch (e) { fail(e); return; }
  const b = openModal(`<h3>Añadir un curso</h3>
    <p class="muted" style="margin:.3rem 0 0">Elige la carpeta del curso. Sus subcarpetas serán las <b>secciones</b> y los vídeos, las <b>lecciones</b>. Para que todo viaje contigo, mejor que esté dentro del pendrive.</p>
    <div class="row" style="margin-top:.5rem">${d.roots.map(r => `<button class="btn small" data-go="${esc(r)}">${esc(r)}</button>`).join('')}<button class="btn small" data-go="${esc(d.base)}">Pendrive</button></div>
    <div class="path" style="margin-top:.6rem">${esc(d.path)}</div>
    <div class="dir-list">${d.parent ? `<div class="dir-row"><button class="dir-open" data-go="${esc(d.parent)}">⬆ Subir</button></div>` : ''}${d.dirs.map(x => `
      <div class="dir-row"><button class="dir-open" data-go="${esc(x.path)}" title="Abrir para ver lo que hay dentro">📁 ${esc(x.name)} <span class="muted">›</span></button>
      <button class="btn small primary" data-add="${esc(x.path)}" title="Añadir esta carpeta como un curso">＋ Añadir como curso</button></div>`).join('') || '<div class="empty">Sin subcarpetas</div>'}</div>
    <div class="row" style="justify-content:space-between">
      <button class="btn small ghost" id="bLib" title="Úsalo si esta carpeta contiene varios cursos, cada uno en su subcarpeta">Esta carpeta contiene varios cursos…</button>
      <span class="row"><button class="btn" id="bCancel">Cancelar</button>
      <button class="btn primary" id="bCourse">＋ Añadir «${esc(d.path.split(/[\\/]/).filter(Boolean).pop() || d.path)}» como curso</button></span></div>`);
  $$('[data-go]', b).forEach(x => x.onclick = () => browseFolder(x.dataset.go));
  $('#bCancel').onclick = closeModal;
  const add = async (path, kind) => {
    try {
      const before = (S.state && S.state.courses.length) || 0;
      S.state = await api('api/sources', { method: 'POST', body: { action: 'add', path, kind } });
      const diff = S.state.courses.length - before;
      closeModal(); toast(kind === 'curso' ? 'Curso añadido' : `Añadidos ${diff} curso(s)`);
      route();
    } catch (e) { fail(e); }
  };
  $$('[data-add]', b).forEach(x => x.onclick = () => add(x.dataset.add, 'curso'));
  $('#bCourse').onclick = () => add(d.path, 'curso');
  $('#bLib').onclick = () => { if (confirm('Se añadirá CADA subcarpeta de esta carpeta como un curso distinto. ¿Seguro?')) add(d.path, 'biblioteca'); };
}

/* ---------- Tamaño de interfaz y de texto (por dispositivo) ---------- */
function applyScale() {
  const ui = store.get('ui', 1), ts = store.get('ts', 1);
  document.documentElement.style.setProperty('--ui', ui);
  document.documentElement.style.setProperty('--ts', ts);
  requestAnimationFrame(() => document.documentElement.style.setProperty('--top', $('.topbar').offsetHeight + 'px'));
}
function scaleControls() {
  const ui = store.get('ui', 1), ts = store.get('ts', 1);
  return `<div class="scale-row"><span>Interfaz</span><input type="range" min="0.6" max="1.8" step="0.05" value="${ui}" data-scale="ui"><span id="uiVal">${Math.round(ui * 100)}%</span></div>
    <div class="scale-row"><span>Texto</span><input type="range" min="0.7" max="2" step="0.05" value="${ts}" data-scale="ts"><span id="tsVal">${Math.round(ts * 100)}%</span></div>
    <div class="row"><button class="btn small" data-scale-reset>Restablecer (100%)</button><small class="muted">Se guarda en este dispositivo.</small></div>`;
}
function bindScale(root) {
  // Mientras arrastras solo cambia el porcentaje; al soltar se aplica 0,6 s después.
  let t;
  $$('[data-scale]', root).forEach(r => {
    r.oninput = () => { $('#' + r.dataset.scale + 'Val', root).textContent = Math.round(r.value * 100) + '%'; clearTimeout(t); };
    r.onchange = () => { clearTimeout(t); t = setTimeout(() => { store.set(r.dataset.scale, +r.value); applyScale(); }, 600); };
  });
  $('[data-scale-reset]', root).onclick = () => { store.set('ui', 1); store.set('ts', 1); applyScale(); root.innerHTML = scaleControls(); bindScale(root); };
}
$('#scaleBtn').onclick = e => {
  e.stopPropagation();
  let pop = $('#scalePop');
  if (pop && !pop.classList.contains('hidden')) { pop.remove(); return; }
  if (pop) pop.remove();
  pop = document.createElement('div');
  pop.id = 'scalePop'; pop.className = 'card scale-pop menu-list';
  pop.innerHTML = scaleControls();
  $('.topbar').appendChild(pop);
  bindScale(pop);
};
window.addEventListener('resize', applyScale);
applyScale();

/* ---------- Salir ---------- */
$('#quitBtn').onclick = async () => {
  if (!confirm('¿Cerrar AulaPortátil? Se guardará todo. Después podrás quitar el pendrive con seguridad (expúlsalo desde el sistema).')) return;
  saveProgress(true);
  try { await api('api/quit', { method: 'POST' }); } catch {}
  document.body.innerHTML = `<div class="card login"><h2>AulaPortátil se ha cerrado</h2><p class="muted">Todo está guardado. Ya puedes cerrar esta ventana y expulsar el pendrive.</p></div>`;
  setTimeout(() => window.close(), 800);
};

