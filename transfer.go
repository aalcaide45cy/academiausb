package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Copiar o mover un curso completo (vídeos, materiales, .curso.db y copias de seguridad) a otra
// carpeta o unidad. Mover = copiar, comprobar byte a byte que todo está bien y solo entonces
// borrar el origen. Si algo falla en cualquier momento, se para y no se borra nada del origen.

type transferJob struct {
	mu        sync.Mutex
	Running   bool    `json:"running"`
	Move      bool    `json:"move"`
	Course    string  `json:"course"`
	From      string  `json:"from"`
	To        string  `json:"to"`
	Phase     string  `json:"phase"` // preparando | copiando | verificando | borrando | hecho | error | cancelado
	File      string  `json:"file"`
	Files     int     `json:"files"`
	FilesDone int     `json:"filesDone"`
	Total     int64   `json:"total"`
	Done      int64   `json:"done"` // bytes copiados + bytes verificados (sobre 2×Total)
	Error     string  `json:"error"`
	Note      string  `json:"note"`
	NewID     string  `json:"newId"`
	Partial   string  `json:"partial"` // copia incompleta que se puede borrar
	Started   string  `json:"started"`
	Elapsed   float64 `json:"elapsed"`
	cancel    bool
	t0        time.Time
}

var errCancelled = errors.New("cancelado por el usuario")

func (j *transferJob) set(f func(j *transferJob)) {
	j.mu.Lock()
	f(j)
	j.mu.Unlock()
}

func (j *transferJob) cancelled() bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.cancel
}

func (a *App) routesTransfer(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/transfer", a.apiTransferStatus)
	mux.HandleFunc("POST /api/transfer", a.localOnly(a.apiTransferStart))
	mux.HandleFunc("POST /api/transfer/cancel", a.localOnly(a.apiTransferCancel))
	mux.HandleFunc("POST /api/transfer/cleanup", a.localOnly(a.apiTransferCleanup))
	mux.HandleFunc("POST /api/mkdir", a.localOnly(a.apiMkdir))
}

// apiMkdir crea una carpeta nueva (p. ej. «Cursos» en otra unidad) desde el selector de destino.
func (a *App) apiMkdir(w http.ResponseWriter, r *http.Request) {
	var b struct{ Parent, Name string }
	readJSON(r, &b)
	name := strings.TrimSpace(b.Name)
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:*?"<>|`) {
		httpErr(w, 400, "Nombre de carpeta no válido")
		return
	}
	if fi, err := os.Stat(b.Parent); err != nil || !fi.IsDir() {
		httpErr(w, 400, "La carpeta no existe")
		return
	}
	p := filepath.Join(b.Parent, name)
	if err := os.Mkdir(p, 0o755); err != nil && !os.IsExist(err) {
		httpErr(w, 500, "No se pudo crear: "+err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true, "path": p})
}

// apiTransferCleanup borra la copia incompleta que dejó una copia fallida o cancelada.
// Solo puede borrar esa carpeta temporal (.aula-copiando-…), nunca el curso original.
func (a *App) apiTransferCleanup(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	j := a.xfer
	a.mu.Unlock()
	if j == nil {
		httpErr(w, 400, "No hay nada que borrar")
		return
	}
	j.mu.Lock()
	p, running := j.Partial, j.Running
	j.mu.Unlock()
	if running || p == "" || !strings.HasPrefix(filepath.Base(p), ".aula-copiando-") || samePath(p, j.From) || inside(j.From, p) {
		httpErr(w, 400, "No hay nada que borrar")
		return
	}
	if err := os.RemoveAll(p); err != nil {
		httpErr(w, 500, "No se pudo borrar: "+err.Error())
		return
	}
	j.set(func(j *transferJob) {
		j.Partial = ""
		j.Note = "Copia incompleta borrada. El curso original sigue intacto."
	})
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiTransferStatus(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	j := a.xfer
	a.mu.Unlock()
	if j == nil {
		writeJSON(w, map[string]any{"running": false, "phase": ""})
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.Running {
		j.Elapsed = time.Since(j.t0).Seconds()
	}
	writeJSON(w, j)
}

func (a *App) apiTransferCancel(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	j := a.xfer
	a.mu.Unlock()
	if j != nil {
		j.set(func(j *transferJob) {
			// Una vez verificado y empezado el borrado ya no se cancela (el destino está completo).
			if j.Phase == "preparando" || j.Phase == "copiando" || j.Phase == "verificando" {
				j.cancel = true
			}
		})
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiTransferStart(w http.ResponseWriter, r *http.Request) {
	var b struct {
		CID  string `json:"cid"`
		Dest string `json:"dest"`
		Move bool   `json:"move"`
		Add  bool   `json:"add"` // añadir la copia a la app
	}
	if err := readJSON(r, &b); err != nil || b.CID == "" || b.Dest == "" {
		httpErr(w, 400, "datos no válidos")
		return
	}
	c := a.lib.Get(b.CID)
	if c == nil {
		httpErr(w, 404, "Curso no encontrado. Prueba a reescanear.")
		return
	}
	if c.IsRoot {
		httpErr(w, 400, "Estos vídeos están sueltos en la carpeta de cursos y no forman un curso con carpeta propia. Ponlos en una carpeta primero.")
		return
	}
	src := filepath.Clean(c.Dir)
	destDir, _ := filepath.Abs(b.Dest)
	destDir = filepath.Clean(destDir)
	if fi, err := os.Stat(destDir); err != nil || !fi.IsDir() {
		httpErr(w, 400, "La carpeta de destino no existe")
		return
	}
	target := filepath.Join(destDir, filepath.Base(src))
	if inside(target, src) || inside(src, target) || samePath(target, src) {
		httpErr(w, 400, "El destino no puede estar dentro del propio curso (ni ser la misma carpeta).")
		return
	}
	if _, err := os.Lstat(target); err == nil {
		httpErr(w, 409, fmt.Sprintf("Ya existe una carpeta llamada «%s» en el destino. Elige otra carpeta o cámbiale el nombre.", filepath.Base(src)))
		return
	}
	if b.Move && (inside(a.baseDir, src) || samePath(a.baseDir, src)) {
		httpErr(w, 400, "Esta carpeta contiene la propia aplicación; no se puede mover desde aquí.")
		return
	}
	a.mu.Lock()
	if a.xfer != nil && a.xfer.Running {
		a.mu.Unlock()
		httpErr(w, 409, "Ya hay una copia en marcha. Espera a que termine.")
		return
	}
	j := &transferJob{Running: true, Move: b.Move, Course: c.Name, From: src, To: target, Phase: "preparando",
		Started: time.Now().Format(time.RFC3339), t0: time.Now()}
	a.xfer = j
	a.mu.Unlock()
	go a.runTransfer(j, c, b.Add)
	writeJSON(w, map[string]any{"ok": true})
}

func samePath(a, b string) bool { return strings.EqualFold(filepath.Clean(a), filepath.Clean(b)) }

// inside: ¿p está dentro de dir?
func inside(p, dir string) bool {
	rel, err := filepath.Rel(dir, p)
	return err == nil && rel != "." && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)
}

type xferFile struct {
	rel  string
	size int64
	mode os.FileMode
	mt   time.Time
	sum  []byte
}

func (a *App) runTransfer(j *transferJob, c *Course, addCopy bool) {
	src, target := j.From, j.To
	fail := func(err error, note string) {
		phase, msg := "error", err.Error()
		if errors.Is(err, errCancelled) {
			phase, msg = "cancelado", "Has cancelado la copia."
		}
		j.set(func(j *transferJob) {
			j.Running, j.Phase, j.Error, j.Note = false, phase, msg, note
			if strings.Contains(note, ".aula-copiando-") {
				j.Partial = filepath.Join(filepath.Dir(j.To), ".aula-copiando-"+filepath.Base(j.To))
			}
			j.Elapsed = time.Since(j.t0).Seconds()
		})
		c.SetBusy(false)
		c.Load()
	}
	// 1) Cerrar la base de datos del curso para que la copia sea exacta y nada cambie mientras.
	c.SetBusy(true)
	// Si justo se estaba guardando algo, esperar a que SQLite termine (desaparece el -journal).
	for i := 0; i < 80 && fileExists(filepath.Join(src, dbFileName+"-journal")); i++ {
		time.Sleep(100 * time.Millisecond)
	}

	// 2) Inventario de todo lo que hay en la carpeta (también lo oculto: .curso.db y copias).
	var files []*xferFile
	var dirs []string
	var total int64
	err := filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if j.cancelled() {
			return errCancelled
		}
		rel, _ := filepath.Rel(src, p)
		if d.IsDir() {
			if rel != "." {
				dirs = append(dirs, rel)
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 || !d.Type().IsRegular() {
			return fmt.Errorf("«%s» es un acceso directo o un archivo especial y no se puede copiar con seguridad", rel)
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		files = append(files, &xferFile{rel: rel, size: fi.Size(), mode: fi.Mode().Perm(), mt: fi.ModTime()})
		total += fi.Size()
		return nil
	})
	if err != nil {
		fail(err, "No se ha copiado ni borrado nada.")
		return
	}
	j.set(func(j *transferJob) { j.Files, j.Total, j.Phase = len(files), total, "copiando" })

	// 3) Copiar. Se escribe primero en una carpeta temporal oculta junto al destino; solo cuando
	//    todo está copiado y verificado se le pone el nombre definitivo.
	tmp := filepath.Join(filepath.Dir(target), ".aula-copiando-"+filepath.Base(target))
	if _, err := os.Lstat(tmp); err == nil {
		fail(fmt.Errorf("ya existe %s (de una copia anterior que no terminó). Bórrala o revísala antes de volver a copiar", tmp), "No se ha copiado ni borrado nada.")
		return
	}
	partial := "La copia incompleta está en " + tmp + " (puedes borrarla). El curso original sigue intacto: no se ha borrado nada."
	if err := os.MkdirAll(tmp, 0o755); err != nil {
		fail(err, "No se ha copiado ni borrado nada. ¿El destino es de solo lectura?")
		return
	}
	for _, d := range dirs {
		if err := os.MkdirAll(filepath.Join(tmp, d), 0o755); err != nil {
			fail(err, partial)
			return
		}
	}
	buf := make([]byte, 1<<20)
	for _, f := range files {
		j.set(func(j *transferJob) { j.File = f.rel })
		sum, err := copyFileHashed(filepath.Join(src, f.rel), filepath.Join(tmp, f.rel), f, buf, j)
		if err != nil {
			fail(fmt.Errorf("al copiar «%s»: %w", f.rel, err), partial)
			return
		}
		f.sum = sum
		os.Chtimes(filepath.Join(tmp, f.rel), f.mt, f.mt)
		j.set(func(j *transferJob) { j.FilesDone++ })
	}

	// 4) Verificar: releer cada archivo copiado y comparar tamaño y huella (SHA-256) con el original.
	j.set(func(j *transferJob) { j.Phase, j.FilesDone = "verificando", 0 })
	for _, f := range files {
		j.set(func(j *transferJob) { j.File = f.rel })
		p := filepath.Join(tmp, f.rel)
		fi, err := os.Stat(p)
		if err != nil || fi.Size() != f.size {
			fail(fmt.Errorf("la copia de «%s» no tiene el tamaño correcto", f.rel), partial)
			return
		}
		sum, err := hashFile(p, buf, j)
		if err != nil {
			fail(fmt.Errorf("al comprobar «%s»: %w", f.rel, err), partial)
			return
		}
		if !bytes.Equal(sum, f.sum) {
			fail(fmt.Errorf("la copia de «%s» no es idéntica al original (posible fallo del disco)", f.rel), partial)
			return
		}
		j.set(func(j *transferJob) { j.FilesDone++ })
	}
	if j.cancelled() {
		fail(errCancelled, partial)
		return
	}
	if err := os.Rename(tmp, target); err != nil {
		fail(fmt.Errorf("no se pudo poner el nombre final a la copia: %w", err), partial)
		return
	}

	// 5a) Copiar: la copia recibe un identificador nuevo para que la app no la confunda con el original.
	if !j.Move {
		if fileExists(filepath.Join(target, dbFileName)) {
			newCourseUUID(filepath.Join(target, dbFileName))
		}
		c.SetBusy(false)
		note := "Copia completa y verificada. El original no se ha tocado."
		if addCopy {
			a.addCourseSource(target)
			note += " La copia se ha añadido a la app."
		}
		a.reloadLibrary()
		j.set(func(j *transferJob) {
			j.Running, j.Phase, j.File, j.Note = false, "hecho", "", note
			j.Elapsed = time.Since(j.t0).Seconds()
		})
		return
	}

	// 5b) Mover: primero se aparta el original con un cambio de nombre (si algún archivo está en
	//     uso, falla aquí y no se borra nada); después se borra.
	j.set(func(j *transferJob) { j.Phase, j.File = "borrando", "" })
	trash := filepath.Join(filepath.Dir(src), ".aula-borrando-"+filepath.Base(src)+"-"+time.Now().Format("150405"))
	if err := os.Rename(src, trash); err != nil {
		c.SetBusy(false)
		c.Load()
		newCourseUUID(filepath.Join(target, dbFileName)) // son dos cursos distintos a partir de ahora
		a.addCourseSource(target)                        // la copia buena también queda accesible
		a.reloadLibrary()
		j.set(func(j *transferJob) {
			j.Running, j.Phase = false, "error"
			j.Error = "La copia está completa y verificada, pero no se pudo borrar el original: " + err.Error()
			j.Note = "Seguramente algún archivo del curso está abierto (un vídeo en otro programa, el Explorador...). No se ha borrado nada del original. Ahora tienes el curso en los dos sitios: puedes borrar el original a mano cuando quieras."
			j.Elapsed = time.Since(j.t0).Seconds()
		})
		return
	}
	a.retargetSource(src, target)
	c.SetBusy(false)
	note := "Curso movido. La copia se verificó archivo por archivo antes de borrar el original."
	if err := os.RemoveAll(trash); err != nil {
		note += " Aviso: no se pudieron borrar algunos restos del original en " + trash + "; puedes borrarlos a mano."
	}
	a.reloadLibrary()
	j.set(func(j *transferJob) {
		j.Running, j.Phase, j.Note = false, "hecho", note
		j.Elapsed = time.Since(j.t0).Seconds()
	})
}

func copyFileHashed(from, to string, f *xferFile, buf []byte, j *transferJob) ([]byte, error) {
	in, err := os.Open(from)
	if err != nil {
		return nil, err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	var n int64
	for {
		if j.cancelled() {
			out.Close()
			return nil, errCancelled
		}
		k, rerr := in.Read(buf)
		if k > 0 {
			h.Write(buf[:k])
			if _, werr := out.Write(buf[:k]); werr != nil {
				out.Close()
				return nil, werr
			}
			n += int64(k)
			j.set(func(j *transferJob) { j.Done += int64(k) })
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			out.Close()
			return nil, rerr
		}
	}
	if err := out.Sync(); err != nil { // asegura que está escrito de verdad en el disco
		out.Close()
		return nil, err
	}
	if err := out.Close(); err != nil {
		return nil, err
	}
	if n != f.size {
		return nil, fmt.Errorf("el archivo cambió mientras se copiaba")
	}
	return h.Sum(nil), nil
}

func hashFile(p string, buf []byte, j *transferJob) ([]byte, error) {
	in, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer in.Close()
	h := sha256.New()
	for {
		if j.cancelled() {
			return nil, errCancelled
		}
		k, rerr := in.Read(buf)
		if k > 0 {
			h.Write(buf[:k])
			j.set(func(j *transferJob) { j.Done += int64(k) })
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, rerr
		}
	}
	return h.Sum(nil), nil
}

func newCourseUUID(dbPath string) {
	if !fileExists(dbPath) {
		return
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?_pragma=journal_mode(DELETE)&_pragma=busy_timeout(4000)")
	if err != nil {
		return
	}
	defer db.Close()
	b := make([]byte, 12)
	rand.Read(b)
	db.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('course_uuid',?)`, hex.EncodeToString(b))
}

// coveredBySource: ¿la carpeta ya aparece en la app (como curso suelto o dentro de una biblioteca)?
func (a *App) coveredBySource(dir string) bool {
	for _, sc := range a.cfg.Sources {
		p := a.absPath(sc.Path)
		if samePath(p, dir) || (sc.Kind != "curso" && samePath(p, filepath.Dir(dir))) {
			return true
		}
	}
	return false
}

func (a *App) addCourseSource(dir string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.coveredBySource(dir) {
		return
	}
	a.cfg.Sources = append(a.cfg.Sources, SourceCfg{Path: a.relToBase(dir), Kind: "curso"})
	a.saveConfig()
}

// retargetSource actualiza la configuración tras mover un curso: si era un curso suelto se
// cambia su ruta; si estaba dentro de una biblioteca y el destino no está en ninguna, se añade.
func (a *App) retargetSource(from, to string) {
	a.mu.Lock()
	changed := false
	inLib := false // ¿el destino está dentro de una carpeta con varios cursos? entonces ya aparece solo
	for _, sc := range a.cfg.Sources {
		if sc.Kind != "curso" && samePath(a.absPath(sc.Path), filepath.Dir(to)) {
			inLib = true
		}
	}
	var list []SourceCfg
	for _, sc := range a.cfg.Sources {
		if sc.Kind == "curso" && samePath(a.absPath(sc.Path), from) {
			changed = true
			if inLib {
				continue
			}
			sc.Path = a.relToBase(to)
		}
		list = append(list, sc)
	}
	a.cfg.Sources = list
	if changed {
		a.saveConfig()
	}
	a.mu.Unlock()
	if !changed {
		a.addCourseSource(to)
	}
}

func (a *App) reloadLibrary() {
	a.mu.Lock()
	srcs := a.sources()
	a.mu.Unlock()
	a.lib.SetSources(srcs)
	a.rememberCourseIDs()
}
