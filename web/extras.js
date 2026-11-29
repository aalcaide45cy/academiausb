'use strict';
/* AulaPortátil – funciones extra: colores con nombre, bucle A‑B, favoritos y «repasar más tarde»,
   estadísticas, portadas, conversión a MP4, buscador rápido (Ctrl+K) y modo repaso. */

/* ---------- Colores con nombre ---------- */
function colorLabel(k) {
  const c = COLORS.find(x => x.k === k);
  return c ? (c.e ? c.e + ' ' : '') + c.n : '';
}
function colorBadge(k) {
  if (!k || !COLORS.find(x => x.k === k)) return '';
  return `<span class="cbadge" style="--nc:var(--c-${k})">${esc(colorLabel(k))}</span>`;
}

/* ---------- Mini reproductor ---------- */
$('#miniBack').onclick = () => { if (S.cid && S.lid != null) location.hash = `#/curso/${S.cid}/${S.lid}`; };
$('#miniClose').onclick = () => { leaveCourse(); };
function hueOf(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
function initials(s) { return s.replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '▶'; }

/* ---------- Curso: tics del reproductor (estadísticas, bucle, portada automática) ---------- */
let lastTick = 0;
function onTick(v) {
  const now = performance.now();
  if (!v.paused && lastTick) S.watchAcc = (S.watchAcc || 0) + Math.min(2, (now - lastTick) / 1000) * 1;
  lastTick = v.paused ? 0 : now;
  if (S.loopA != null && S.loopB != null && v.currentTime >= S.loopB) v.currentTime = S.loopA;
  if (!S.coverTried && S.course && !S.course.summary.cover && !S.state.remote && v.currentTime > 4 && !v.paused) {
    S.coverTried = true;
    setCoverFromVideo(true);
  }
}

async function setCoverFromVideo(auto) {
  const img = captureFrame();
  if (!img) { if (!auto) toast('No se pudo capturar el fotograma'); return; }
  try {
    const r = await api(`api/cover/${S.cid}`, { method: 'POST', body: { image: img, auto } });
    if (!r.skipped) { S.course.summary.cover = true; if (!auto) toast('Portada del curso actualizada'); S.state = null; }
  } catch (e) { if (!auto) fail(e); }
}

function setupCourseExtras() {
  S.coverTried = false;
  const sm = S.course.summary;
  if (sm.incompat && !S.state.remote) {
    const n = S.course.lessons.filter(l => l.compat !== 'ok' && l.ext !== 'mp4' && l.ext !== 'm4v').length;
    if (n) {
      const box = document.createElement('div');
      box.className = 'alert'; box.style.margin = '8px';
      box.innerHTML = `⚠ ${n} vídeo(s) en formato no compatible con iPhone/iPad/Apple TV. <button class="btn small" id="convAll">Convertir a MP4</button>`;
      $('#tree').before(box);
      $('#convAll').onclick = () => convertLessons([]);
    }
  }
}

/* ---------- Bucle A‑B ---------- */
function setLoopA() {
  const v = $('#video'); S.loopA = v.currentTime;
  if (S.loopB != null && S.loopB <= S.loopA) S.loopB = null;
  osd('Bucle: inicio ' + fmtTime(S.loopA) + ' (pulsa B para el final)'); updateLoopBtn();
}
function setLoopB() {
  const v = $('#video');
  if (S.loopA == null) S.loopA = 0;
  if (v.currentTime <= S.loopA + 0.5) { osd('El final debe ir después del inicio'); return; }
  S.loopB = v.currentTime; v.currentTime = S.loopA; v.play().catch(() => {});
  osd(`Bucle ${fmtTime(S.loopA)} → ${fmtTime(S.loopB)}`); updateLoopBtn();
}
function clearLoop() { S.loopA = null; S.loopB = null; osd('Bucle quitado'); updateLoopBtn(); }
function updateLoopBtn() {
  const b = $('#loopBtn'); if (!b) return;
  b.classList.toggle('on', S.loopA != null);
  b.textContent = S.loopB != null ? `🔁 ${fmtTime(S.loopA)}–${fmtTime(S.loopB)}` : S.loopA != null ? `A ${fmtTime(S.loopA)} → B?` : 'A‑B';
  const tr = $('#noteTrack'), v = $('#video');
  let band = $('#loopBand');
  if (S.loopA != null && S.loopB != null && tr && v && v.duration) {
    if (!band) { band = document.createElement('div'); band.id = 'loopBand'; band.className = 'loop-band'; tr.parentElement.insertBefore(band, tr); }
    band.style.left = (S.loopA / v.duration * 100) + '%'; band.style.width = ((S.loopB - S.loopA) / v.duration * 100) + '%';
  } else if (band) band.remove();
}

/* ---------- Favoritas y «repasar más tarde» ---------- */
function updateFlagBtns() {
  const l = S.byId[S.lid]; if (!l) return;
  const f = $('#favBtn'), r = $('#revBtn');
  if (f) { f.textContent = l.state.favorite ? '★' : '☆'; f.classList.toggle('on', !!l.state.favorite); f.title = l.state.favorite ? 'Quitar de favoritas' : 'Marcar lección como favorita'; }
  if (r) { r.classList.toggle('on', !!l.state.review); r.title = l.state.review ? 'Quitar de «repasar más tarde»' : 'Añadir a «repasar más tarde»'; }
}
async function toggleFlag(kind) {
  const l = S.byId[S.lid]; if (!l) return;
  const val = !l.state[kind];
  try {
    await api(`api/flags/${S.cid}/${l.id}`, { method: 'POST', body: { [kind]: val } });
    l.state[kind] = val; updateFlagBtns(); renderTree($('#lessonFilter').value);
    toast(kind === 'favorite' ? (val ? '★ Añadida a favoritas' : 'Quitada de favoritas') : (val ? '🕒 Añadida a «repasar más tarde»' : 'Quitada de «repasar más tarde»'));
  } catch (e) { fail(e); }
}

function lessonListItem(it, kind) {
  return `<div class="card item"><div class="body">
    <div class="where">${esc(it.courseName)}${it.module ? ' › ' + esc(it.module) : ''}</div>
    <a href="#/curso/${it.courseId}/${it.lessonId}" style="font-weight:600">${esc(it.name)}</a>
    <div class="meta">${it.state.completed ? '<span class="badge ok">✓ completada</span>' : it.state.position > 5 ? `<span>visto hasta ${fmtTime(it.state.position)}</span>` : ''}
      ${it.state.notes ? `<span>📝 ${it.state.notes}</span>` : ''}${colorDots2(it.state.colors)}</div></div>
    <div class="acts" style="opacity:1"><button class="btn ghost small" data-unflag="${kind}" data-c="${it.courseId}" data-l="${it.lessonId}" title="Quitar de la lista">✕</button></div></div>`;
}

async function showLists() {
  const [d, favNotes] = await Promise.all([api('api/lists'), api('api/search?tipo=notas&favorita=1&orden=recientes')]);
  $('#view').innerHTML = `<div class="page">
    <h1>Mi lista</h1>
    <p class="muted">Marca lecciones con 🕒 (repasar más tarde) o ★ (favorita) desde la barra de la lección, y notas con ☆.</p>
    <div class="section-title">🕒 Repasar más tarde (${d.review.length})</div>
    <div class="list">${d.review.map(x => lessonListItem(x, 'review')).join('') || '<div class="card empty">Nada pendiente de repasar.</div>'}</div>
    <div class="section-title">★ Lecciones favoritas (${d.favorites.length})</div>
    <div class="list">${d.favorites.map(x => lessonListItem(x, 'favorite')).join('') || '<div class="card empty">Aún no tienes lecciones favoritas.</div>'}</div>
    <div class="section-title">★ Notas favoritas (${favNotes.results.length})</div>
    <div class="list">${favNotes.results.map(hitItem).join('') || '<div class="card empty">Aún no tienes notas favoritas.</div>'}</div>
  </div>`;
  $$('[data-unflag]').forEach(b => b.onclick = async () => {
    await api(`api/flags/${b.dataset.c}/${b.dataset.l}`, { method: 'POST', body: { [b.dataset.unflag]: false } }).catch(fail);
    showLists();
  });
  $$('[data-img]').forEach(i => i.onclick = () => showImage(i.src));
}

function homeExtras(st) {
  api('api/lists').then(d => {
    if (!d.review.length || !$('.page')) return;
    const sec = document.createElement('div');
    sec.innerHTML = `<div class="section-title">🕒 Repasar más tarde</div><div class="list">${d.review.slice(0, 4).map(x => lessonListItem(x, 'review')).join('')}</div>
      ${d.review.length > 4 ? `<p><a href="#/lista">Ver las ${d.review.length}</a></p>` : ''}`;
    const title = $$('.page > .row')[0];
    if (title) title.before(sec);
    $$('[data-unflag]', sec).forEach(b => b.onclick = async () => { await api(`api/flags/${b.dataset.c}/${b.dataset.l}`, { method: 'POST', body: { review: false } }); showHome(); });
  }).catch(() => {});
}

/* ---------- Estadísticas ---------- */
function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return sec ? `${sec} s` : '0 min';
}
async function showStats() {
  const d = await api('api/stats');
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const dt = new Date(); dt.setDate(dt.getDate() - i);
    const k = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
    days.push({ k, v: d.days[k] || 0, label: dt.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric' }) });
  }
  const max = Math.max(60, ...days.map(x => x.v));
  const week = days.slice(-7).reduce((a, x) => a + x.v, 0);
  $('#view').innerHTML = `<div class="page">
    <h1>Estadísticas</h1>
    <p class="muted">Tiempo real de reproducción, guardado en cada curso del pendrive.</p>
    <div class="stat-grid">
      <div class="card stat"><div class="sv">${fmtDur(d.today)}</div><div class="sl">Hoy</div></div>
      <div class="card stat"><div class="sv">${fmtDur(week)}</div><div class="sl">Últimos 7 días</div></div>
      <div class="card stat"><div class="sv">${fmtDur(d.total)}</div><div class="sl">En total</div></div>
      <div class="card stat"><div class="sv">${d.streak} 🔥</div><div class="sl">Días seguidos (mejor: ${d.best})</div></div>
    </div>
    <div class="section-title">Últimos 30 días</div>
    <div class="card bars">${days.map(x => `<div class="bar" title="${esc(x.label)}: ${fmtDur(x.v)}"><span style="height:${(x.v / max * 100).toFixed(1)}%"></span><small>${x.k.slice(8)}</small></div>`).join('')}</div>
    <div class="section-title">Por curso</div>
    <div class="list">${d.courses.map(c => `<div class="card item"><div class="body">
      <a href="#/curso/${c.id}" style="font-weight:600">${esc(c.name)}</a>
      <div class="progress" style="margin:6px 0"><span style="width:${c.total ? c.completed / c.total * 100 : 0}%"></span></div>
      <div class="meta"><span>⏱ ${fmtDur(c.seconds)}</span><span>${c.completed}/${c.total} lecciones</span></div></div></div>`).join('') || '<div class="card empty">Aún no hay datos. Empieza a ver una lección.</div>'}</div>
  </div>`;
}

/* ---------- Convertir a MP4 ---------- */
let convPoll;
async function convertLessons(ids) {
  try {
    const st = await api('api/convert');
    if (!st.available) { openConvertPanel(); return; }
    await api('api/convert', { method: 'POST', body: { courseId: S.cid, lessonIds: ids } });
    openConvertPanel();
  } catch (e) { fail(e); }
}
function openConvertPanel() {
  openModal(`<h3>Convertir vídeos a MP4</h3><div id="convBody" class="muted">Cargando…</div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn small" id="convClear">Limpiar terminados</button><button class="btn" onclick="closeModal()">Cerrar</button></div>`);
  $('#convClear').onclick = async () => { await api('api/convert', { method: 'POST', body: { clear: true } }); refreshConv(); };
  refreshConv();
}
async function refreshConv() {
  clearTimeout(convPoll);
  const box = $('#convBody'); if (!box) return;
  const st = await api('api/convert').catch(() => null); if (!st) return;
  let html = '';
  if (!st.available) {
    const dl = st.download;
    html += `<p>Para convertir hace falta <b>ffmpeg</b> (gratuito). Se descarga una vez (unos 90 MB en Windows, 25 MB en Mac) y se guarda en la carpeta <span class="kbd">app/ffmpeg</span> del pendrive.</p>`;
    if (dl.status === 'descargando') html += `<p>Descargando… ${dl.percent.toFixed(0)}%</p><div class="progress"><span style="width:${dl.percent}%"></span></div>`;
    else if (dl.supported) html += `<p><button class="btn primary" id="dlFF">Descargar ffmpeg</button></p>${dl.status && dl.status.startsWith('error') ? `<div class="alert err">${esc(dl.status)}</div>` : ''}`;
    else html += `<div class="alert">En Linux instálalo con el gestor de paquetes: <span class="kbd">sudo apt install ffmpeg</span></div>`;
  } else {
    html += `<p>Los vídeos H.264 se convierten en segundos (solo se cambia el «envoltorio»); otros códecs tardan más porque se recodifican. El original se guarda en la carpeta oculta <span class="kbd">.originales</span> del curso; puedes borrarla para liberar espacio. Las notas y el progreso se conservan.</p>`;
    if (S.cid && S.course && !S.state.remote) html += `<p><button class="btn small" id="convCourse">Convertir todos los no compatibles de este curso</button></p>`;
  }
  html += st.jobs.length ? `<div class="list">${st.jobs.map(j => `<div class="card item"><div class="body">
      <div class="where">${esc(j.courseName)}</div><div>${esc(j.name)}</div>
      <div class="progress" style="margin:6px 0"><span style="width:${j.percent}%;${j.status === 'error' ? 'background:var(--danger)' : ''}"></span></div>
      <div class="meta"><span>${{ pendiente: '⏳ En cola', convirtiendo: `⚙ Convirtiendo ${j.percent.toFixed(0)}% ${j.mode ? '(' + j.mode + ')' : ''}`, hecho: '✓ Hecho', error: '✕ Error' }[j.status]}</span>${j.error ? `<span>${esc(j.error)}</span>` : ''}</div></div></div>`).join('')}</div>` : '';
  box.innerHTML = html;
  const b = $('#dlFF'); if (b) b.onclick = async () => { await api('api/ffmpeg/download', { method: 'POST' }).catch(fail); refreshConv(); };
  const cc = $('#convCourse'); if (cc) cc.onclick = () => convertLessons([]);
  const busy = st.running || st.download.status === 'descargando';
  if (busy) convPoll = setTimeout(refreshConv, 1200);
  else if (st.jobs.some(j => j.status === 'hecho') && S.cid) { refreshCourse().catch(() => {}); }
}

/* ---------- Ajustes extra: nombres de colores y conversión ---------- */
function settingsExtras(st) {
  const anchor = $$('.settings .card').find(c => c.querySelector('#scaleBox'));
  if (!anchor) return;
  const card = document.createElement('div');
  card.className = 'card';
  anchor.after(card);
  let marks = COLORS.map(c => ({ id: c.k, name: c.n, color: c.c, emoji: c.e }));
  const EMOJIS = ['⭐', '❗', '❓', '💡', '✅', '🔥', '📌', '⚠️', '🎯', '🧠', '📝', '🔁', '💬', '🚀', '❤️', '👀'];
  const draw = () => {
    card.innerHTML = `<h3>Marcas de las notas</h3>
      <p class="muted">Cada marca tiene un color, un emoji opcional y el texto que quieras (p. ej. ❗ Importante, ❓ Duda, 💡 Idea). Puedes añadir todas las que necesites. Se ven en el temario, en la barra bajo el vídeo, en las tarjetas y en las listas.</p>
      <div class="marks-ed">${marks.map((m, i) => `<div class="mark-row">
        <input type="color" value="${esc(m.color)}" data-i="${i}" data-f="color" title="Color">
        <input type="text" class="emo-in" value="${esc(m.emoji)}" data-i="${i}" data-f="emoji" placeholder="🙂" maxlength="4" title="Emoji (opcional)">
        <button class="btn small ghost" data-pick="${i}" title="Elegir emoji">▾</button>
        <input type="text" value="${esc(m.name)}" data-i="${i}" data-f="name" placeholder="Nombre" maxlength="30">
        <button class="btn small ghost" data-up="${i}" title="Subir" ${i ? '' : 'disabled'}>↑</button>
        <button class="btn small ghost danger" data-del="${i}" title="Eliminar">🗑</button>
        <div class="emo-pick hidden" id="pick${i}">${EMOJIS.map(x => `<button class="btn ghost small" data-set="${i}" data-emo="${x}">${x}</button>`).join('')}<button class="btn ghost small" data-set="${i}" data-emo="">Sin emoji</button></div>
      </div>`).join('')}</div>
      <div class="row" style="margin-top:8px"><button class="btn small" id="addMark">＋ Añadir marca</button><button class="btn small primary" id="saveMarks">Guardar marcas</button>
      <small class="muted">En Windows, la tecla Windows + . abre el panel de emojis; en Mac, Ctrl + Cmd + Espacio.</small></div>`;
    $$('[data-f]', card).forEach(inp => inp.oninput = () => { marks[+inp.dataset.i][inp.dataset.f] = inp.value; });
    $$('[data-pick]', card).forEach(b => b.onclick = () => $('#pick' + b.dataset.pick).classList.toggle('hidden'));
    $$('[data-set]', card).forEach(b => b.onclick = () => { marks[+b.dataset.set].emoji = b.dataset.emo; draw(); });
    $$('[data-del]', card).forEach(b => b.onclick = () => {
      if (!confirm('¿Eliminar esta marca? Las notas que la usen se quedarán sin marca (no se borran).')) return;
      marks.splice(+b.dataset.del, 1); draw();
    });
    $$('[data-up]', card).forEach(b => b.onclick = () => { const i = +b.dataset.up; [marks[i - 1], marks[i]] = [marks[i], marks[i - 1]]; draw(); });
    $('#addMark').onclick = () => { marks.push({ id: 'm' + Date.now().toString(36), name: '', color: '#8a93a6', emoji: '' }); draw(); $$('.mark-row input[data-f=name]', card).pop().focus(); };
    $('#saveMarks').onclick = async () => {
      try { const r = await api('api/marks', { method: 'POST', body: marks }); S.state.marks = r.marks; applyMarks(r.marks); marks = COLORS.map(c => ({ id: c.k, name: c.n, color: c.c, emoji: c.e })); draw(); toast('Marcas guardadas'); }
      catch (err) { fail(err); }
    };
  };
  draw();
  if (!st.remote) {
    const cv = document.createElement('div');
    cv.className = 'card';
    cv.innerHTML = `<h3>Convertir vídeos a MP4</h3>
      <p class="muted">Convierte MKV, AVI y otros formatos a MP4 para que se vean también en iPhone, iPad y Apple TV. ${st.ffmpeg ? '✓ ffmpeg está listo.' : 'Necesita ffmpeg, que se descarga una vez al pendrive.'}</p>
      <button class="btn" id="openConv">Abrir conversor</button>`;
    card.after(cv);
    $('#openConv').onclick = openConvertPanel;
  }
}

/* ---------- Buscador rápido (Ctrl+K) ---------- */
let qsIndex = null;
async function openQuickSearch() {
  if ($('#qsInput')) return;
  openModal(`<input type="search" id="qsInput" placeholder="Busca un curso, una lección o una nota…" autocomplete="off">
    <div id="qsRes" class="qs-res"></div><small class="muted">↑ ↓ para moverte · Intro para abrir · Esc para cerrar</small>`, 'qs');
  const inp = $('#qsInput'); inp.focus();
  if (!qsIndex) qsIndex = await api('api/index').catch(() => []);
  let sel = 0, items = [], deb;
  const draw = () => {
    $('#qsRes').innerHTML = items.map((it, i) => `<a class="qs-item ${i === sel ? 'sel' : ''}" href="${it.href}" data-i="${i}">
      <span class="qs-kind">${it.kind}</span><span class="qs-main">${it.html}</span><span class="qs-sub">${esc(it.sub || '')}</span></a>`).join('') ||
      (inp.value ? '<div class="empty">Sin resultados</div>' : '<div class="empty">Escribe para buscar</div>');
    $$('.qs-item').forEach(a => a.onclick = () => closeModal());
  };
  const run = async () => {
    const q = fold(inp.value.trim()), words = q.split(/\s+/).filter(Boolean);
    items = [];
    if (words.length) {
      const m = t => words.every(w => fold(t).includes(w));
      for (const c of qsIndex) {
        if (m(c.name)) items.push({ kind: '📚', html: esc(c.name), sub: `${c.lessons.length} lecciones`, href: `#/curso/${c.id}` });
        for (const l of c.lessons) if (m(l.n + ' ' + l.m + ' ' + c.name)) items.push({ kind: '▶', html: esc(l.n), sub: c.name + (l.m ? ' › ' + l.m : ''), href: `#/curso/${c.id}/${l.l}` });
      }
      items = items.slice(0, 30);
      try {
        const r = await api('api/search?q=' + encodeURIComponent(inp.value.trim()));
        r.results.slice(0, 20).forEach(h => items.push({ kind: h.kind === 'nota' ? '📝' : '💬', html: esc(h.text.slice(0, 120)), sub: `${h.courseName} › ${h.lessonName}${h.kind === 'nota' ? ' · ' + fmtTime(h.time) : ''}`,
          href: h.missing ? '#/buscar?q=' + encodeURIComponent(inp.value) : `#/curso/${h.courseId}/${h.lessonId}${h.kind === 'nota' ? '?t=' + Math.floor(h.time) : ''}` }));
      } catch {}
    }
    sel = 0; draw();
  };
  inp.oninput = () => { clearTimeout(deb); deb = setTimeout(run, 150); };
  inp.onkeydown = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); draw(); $('.qs-item.sel')?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); $('.qs-item.sel')?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'Enter' && items[sel]) { e.preventDefault(); location.hash = items[sel].href; closeModal(); }
    if (e.key === 'Escape') closeModal();
  };
  draw();
}
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openQuickSearch(); }
  if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal();
});
$('#searchBtn').onclick = openQuickSearch;
window.addEventListener('hashchange', () => { qsIndex = null; });

/* ---------- Modo repaso (tarjetas) ---------- */
async function showReview(q) {
  const st = S.state;
  const f = { curso: q.get('curso') || '', color: q.get('color') || '', etiqueta: q.get('etiqueta') || '', favorita: q.get('favorita') || '' };
  const params = new URLSearchParams({ tipo: 'notas', ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) });
  const d = await api('api/search?' + params);
  let deck = d.results.slice().sort(() => Math.random() - 0.5);
  const total = deck.length;
  let known = 0, shown = false;
  $('#view').innerHTML = `<div class="page">
    <h1>Modo repaso</h1>
    <p class="muted">Tus notas como tarjetas: intenta recordar qué apuntaste en ese momento de la lección y luego dale la vuelta.</p>
    <div class="filters" id="rvF" style="margin-top:12px">
      <select name="curso"><option value="">Todos los cursos</option>${st.courses.map(c => `<option value="${c.id}" ${f.curso === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <select name="color"><option value="">Todas las marcas</option>${COLORS.map(c => `<option value="${c.k}" ${f.color === c.k ? 'selected' : ''}>${esc(colorLabel(c.k))}</option>`).join('')}</select>
      ${d.tags.length ? `<select name="etiqueta"><option value="">Todas las etiquetas</option>${d.tags.map(t => `<option ${f.etiqueta === t.tag ? 'selected' : ''}>${esc(t.tag)}</option>`).join('')}</select>` : ''}
      <label class="row" style="gap:6px"><input type="checkbox" name="favorita" value="1" ${f.favorita ? 'checked' : ''}> Solo favoritas</label>
    </div>
    <div id="rvCard"></div>
  </div>`;
  $('#rvF').onchange = () => {
    const p = new URLSearchParams();
    $$('#rvF select, #rvF input').forEach(el => { const v = el.type === 'checkbox' ? (el.checked ? '1' : '') : el.value; if (v) p.set(el.name, v); });
    location.hash = '#/repaso?' + p;
  };
  const draw = () => {
    const box = $('#rvCard'); if (!box) return;
    if (!deck.length) {
      box.innerHTML = `<div class="card empty"><h3>${total ? '¡Repaso terminado! 🎉' : 'No hay notas con estos filtros'}</h3>${total ? `<p>${known} de ${total} las sabías a la primera.</p><button class="btn primary" onclick="route()">Repasar otra vez</button>` : ''}</div>`;
      return;
    }
    const n = deck[0];
    box.innerHTML = `<div class="muted" style="margin:10px 0">${total - deck.length + 1} de ${total} · quedan ${deck.length}</div>
      <div class="card review-card ${n.color ? 'colored' : ''}" style="${n.color ? `--nc:var(--c-${n.color})` : ''}">
        <div class="where">${esc(n.courseName)}${n.module ? ' › ' + esc(n.module) : ''}</div>
        <h2>${esc(n.lessonName)}</h2>
        <div class="meta" style="justify-content:center;margin:8px 0"><span class="time-chip">⏱ ${fmtTime(n.time)}</span>${colorBadge(n.color)}${n.tags.map(t => `<span class="tag">#${esc(t)}</span>`).join('')}</div>
        ${shown ? `<div class="review-answer">${richText(n.text)}</div>${n.hasShot ? `<img class="shot" src="api/shot/${n.courseId}/${n.id}" alt="" style="margin:10px auto 0">` : ''}` : `<p class="muted">¿Qué apuntaste aquí?</p>`}
        <div class="row" style="justify-content:center;margin-top:16px">
          ${shown ? `<button class="btn" id="rvAgain">↺ Otra vez <span class="kbd">1</span></button><button class="btn primary" id="rvKnow">✓ La sabía <span class="kbd">2</span></button>`
            : `<button class="btn primary" id="rvShow">Mostrar <span class="kbd">Espacio</span></button>`}
          ${n.missing ? '' : `<a class="btn ghost" href="#/curso/${n.courseId}/${n.lessonId}?t=${Math.floor(n.time)}">▶ Ver en el vídeo</a>`}
        </div>
      </div>`;
    const sh = $('#rvShow'); if (sh) sh.onclick = () => { shown = true; draw(); };
    const ag = $('#rvAgain'); if (ag) ag.onclick = () => { deck.push(deck.shift()); shown = false; draw(); };
    const kn = $('#rvKnow'); if (kn) kn.onclick = () => { deck.shift(); known++; shown = false; draw(); };
  };
  draw();
  const keyh = e => {
    if (!location.hash.startsWith('#/repaso')) { document.removeEventListener('keydown', keyh); return; }
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.key === ' ' && $('#rvShow')) { e.preventDefault(); $('#rvShow').click(); }
    else if (e.key === '1' && $('#rvAgain')) $('#rvAgain').click();
    else if (e.key === '2' && $('#rvKnow')) $('#rvKnow').click();
  };
  document.addEventListener('keydown', keyh);
}

route();
