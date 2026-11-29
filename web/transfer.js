/* ---------- Copiar / mover cursos a otra carpeta o unidad ----------
   Mover = copiar todo, comprobar cada archivo (huella SHA-256) y solo entonces borrar el origen.
   Si algo falla, se para y no se borra nada. */

const XF = { cid: null, move: false, add: true, dest: '', timer: null };

async function openTransfer(cid) {
  try { const j = await api('api/transfer'); if (j.running) { xfProgress(); return; } } catch (e) { /* nada */ }
  const courses = (S.state && S.state.courses) || [];
  if (!courses.length) { toast('No hay cursos'); return; }
  XF.cid = cid || XF.cid || courses[0].id;
  if (!courses.find(c => c.id === XF.cid)) XF.cid = courses[0].id;
  xfBrowse(XF.dest || '');
}

async function xfBrowse(path) {
  let d;
  try { d = await api('api/browse?ruta=' + encodeURIComponent(path || '')); } catch (e) { fail(e); return; }
  XF.dest = d.path;
  const courses = S.state.courses;
  const c = courses.find(x => x.id === XF.cid) || courses[0];
  const folder = (c.dir || '').split(/[\\/]/).filter(Boolean).pop() || c.name;
  const sep = d.path.includes('\\') ? '\\' : '/';
  const target = d.path.replace(/[\\/]+$/, '') + sep + folder;
  const b = openModal(`<h3>Copiar o mover un curso</h3>
    <label class="xf-lbl">Curso
      <select id="xfCourse">${courses.map(x => `<option value="${x.id}" ${x.id === c.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
    ${c.dir ? `<div class="muted" style="font-size:calc(.8rem*var(--ts))">Está en: <span class="path">${esc(c.dir)}</span></div>` : ''}
    <div class="xf-mode">
      <label class="${XF.move ? '' : 'on'}"><input type="radio" name="xfm" value="copy" ${XF.move ? '' : 'checked'}> <b>Copiar</b><br><small>El original se queda donde está.</small></label>
      <label class="${XF.move ? 'on' : ''}"><input type="radio" name="xfm" value="move" ${XF.move ? 'checked' : ''}> <b>Mover</b><br><small>Copia, comprueba que todo está bien y solo entonces borra el original.</small></label>
    </div>
    <div style="margin-top:.6rem"><b>Destino:</b> elige la carpeta donde quieres el curso</div>
    <div class="row" style="margin-top:.4rem">${d.roots.map(r => `<button class="btn small" data-go="${esc(r)}">${esc(r)}</button>`).join('')}<button class="btn small" data-go="${esc(d.base)}">Pendrive</button><button class="btn small ghost" id="xfMk">＋ Nueva carpeta</button></div>
    <div class="path" style="margin-top:.5rem">${esc(d.path)}</div>
    <div class="dir-list" style="max-height:30vh">${d.parent ? `<div class="dir-row"><button class="dir-open" data-go="${esc(d.parent)}">⬆ Subir</button></div>` : ''}${d.dirs.map(x => `
      <div class="dir-row"><button class="dir-open" data-go="${esc(x.path)}">📁 ${esc(x.name)} <span class="muted">›</span></button></div>`).join('') || '<div class="empty">Sin subcarpetas</div>'}</div>
    <div class="xf-target">Se creará: <span class="path">${esc(target)}</span></div>
    ${XF.move ? '' : `<label class="row" style="gap:.4rem;margin-top:.4rem"><input type="checkbox" id="xfAdd" ${XF.add ? 'checked' : ''}> Añadir también la copia a la app (aparecerá como otro curso)</label>`}
    <div class="row" style="justify-content:flex-end;margin-top:.8rem">
      <button class="btn" id="xfCancel">Cancelar</button>
      <button class="btn primary" id="xfGo">${XF.move ? 'Mover aquí' : 'Copiar aquí'}</button></div>`);
  $$('[data-go]', b).forEach(x => x.onclick = () => xfBrowse(x.dataset.go));
  $('#xfCourse').onchange = e => { XF.cid = e.target.value; xfBrowse(XF.dest); };
  $$('input[name=xfm]', b).forEach(r => r.onchange = () => { XF.move = r.value === 'move'; xfBrowse(XF.dest); });
  const add = $('#xfAdd'); if (add) add.onchange = () => { XF.add = add.checked; };
  $('#xfCancel').onclick = closeModal;
  $('#xfMk').onclick = async () => {
    const name = prompt('Nombre de la nueva carpeta (dentro de ' + d.path + '):', 'Cursos');
    if (!name) return;
    try { const r = await api('api/mkdir', { method: 'POST', body: { parent: d.path, name } }); xfBrowse(r.path); } catch (e) { fail(e); }
  };
  $('#xfGo').onclick = async () => {
    if (XF.move && !confirm(`Se va a mover «${c.name}» a:\n${target}\n\nPrimero se copia y se comprueba todo. El original solo se borra si la copia es perfecta. ¿Continuar?`)) return;
    // Si se está viendo este curso, se para el vídeo para no tener archivos abiertos.
    if (S.cid === c.id || ($('#miniSlot video') && S.cid === c.id)) {
      leaveCourse();
      const v = $('#video'); if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
      if (location.hash.startsWith('#/curso')) location.hash = '#/';
    }
    try {
      await api('api/transfer', { method: 'POST', body: { cid: c.id, dest: XF.dest, move: XF.move, add: !XF.move && XF.add } });
      xfProgress();
    } catch (e) { fail(e); }
  };
}

function xfProgress() {
  const b = openModal(`<h3 id="xfTitle">Preparando…</h3>
    <div class="muted" id="xfWhere"></div>
    <div class="progress xf-bar"><span id="xfBar" style="width:0%"></span></div>
    <div class="row" style="justify-content:space-between"><small id="xfInfo" class="muted"></small><small id="xfPct"></small></div>
    <div class="muted xf-file" id="xfFile"></div>
    <div id="xfResult"></div>
    <div class="row" style="justify-content:flex-end;margin-top:.8rem">
      <button class="btn hidden" id="xfClean" title="Borra solo la copia a medias del destino; el curso original no se toca">🗑 Borrar copia incompleta</button>
      <button class="btn" id="xfStop">Cancelar</button>
      <button class="btn primary hidden" id="xfClose">Cerrar</button></div>`);
  $('#xfStop').onclick = async () => {
    if (!confirm('¿Cancelar? No se borrará nada del curso original.')) return;
    try { await api('api/transfer/cancel', { method: 'POST', body: {} }); } catch (e) { fail(e); }
  };
  $('#xfClean').onclick = async () => {
    try { await api('api/transfer/cleanup', { method: 'POST', body: {} }); $('#xfClean').classList.add('hidden'); $('#xfResult').innerHTML = '<div class="alert ok" style="margin-top:.6rem">Copia incompleta borrada. El curso original sigue intacto.</div>'; } catch (e) { fail(e); }
  };
  $('#xfClose').onclick = () => { closeModal(); route(); };
  clearInterval(XF.timer);
  const tick = async () => {
    if (!$('#xfTitle')) { clearInterval(XF.timer); return; }
    let j;
    try { j = await api('api/transfer'); } catch (e) { return; }
    const phases = { preparando: 'Preparando…', copiando: 'Copiando…', verificando: 'Comprobando la copia…', borrando: 'Borrando el original…', hecho: '✓ Terminado', error: '⚠ Se ha parado', cancelado: 'Cancelado' };
    $('#xfTitle').textContent = (j.move ? 'Mover «' : 'Copiar «') + j.course + '» · ' + (phases[j.phase] || j.phase);
    $('#xfWhere').innerHTML = `<span class="path">${esc(j.from)}</span> → <span class="path">${esc(j.to)}</span>`;
    const pct = j.total ? Math.min(100, j.done / (2 * j.total) * 100) : (j.phase === 'hecho' ? 100 : 0);
    $('#xfBar').style.width = pct.toFixed(1) + '%';
    $('#xfPct').textContent = Math.floor(pct) + '%';
    const speed = j.elapsed > 1 ? j.done / j.elapsed : 0;
    const left = speed > 0 && j.running ? Math.max(0, (2 * j.total - j.done) / speed) : 0;
    $('#xfInfo').textContent = `${j.filesDone} de ${j.files} archivos · ${fmtSize(j.total || 0)}` +
      (speed ? ` · ${fmtSize(speed)}/s` : '') + (left > 3 ? ` · quedan ~${left > 90 ? Math.round(left / 60) + ' min' : Math.round(left) + ' s'}` : '');
    $('#xfFile').textContent = j.running ? (j.file || '') : '';
    if (!j.running) {
      clearInterval(XF.timer);
      $('#xfStop').classList.add('hidden');
      $('#xfClose').classList.remove('hidden');
      $('#xfClean').classList.toggle('hidden', !j.partial);
      const ok = j.phase === 'hecho';
      $('#xfResult').innerHTML = `<div class="alert ${ok ? 'ok' : 'err'}" style="margin-top:.6rem">${j.error ? `<b>${esc(j.error)}</b><br>` : ''}${esc(j.note || '')}</div>`;
      S.state = await loadState().catch(() => S.state);
      if (ok) toast(j.move ? 'Curso movido' : 'Curso copiado');
    }
  };
  tick();
  XF.timer = setInterval(tick, 500);
}

// Si se recarga la página con una copia en marcha, se vuelve a mostrar el progreso.
(async () => {
  try { const j = await api('api/transfer'); if (j.running) xfProgress(); } catch (e) { /* nada */ }
})();
