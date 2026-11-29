package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	qrcode "github.com/skip2/go-qrcode"
)

type ctxKey int

const remoteKey ctxKey = 1

func isRemote(r *http.Request) bool { v, _ := r.Context().Value(remoteKey).(bool); return v }

func (a *App) pinToken() string {
	h := sha256.Sum256([]byte("aula:" + a.cfg.PIN))
	return hex.EncodeToString(h[:12])
}

func (a *App) handler(remote bool) http.Handler {
	mux := http.NewServeMux()
	static := http.FileServer(http.FS(staticFS()))
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		static.ServeHTTP(w, r)
	}))

	mux.HandleFunc("GET /api/ping", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"app": appID, "version": appVersion})
	})
	mux.HandleFunc("POST /api/login", a.apiLogin)
	mux.HandleFunc("GET /api/state", a.apiState)
	mux.HandleFunc("POST /api/rescan", a.apiRescan)
	mux.HandleFunc("GET /api/courses/{cid}", a.apiCourse)
	mux.HandleFunc("POST /api/courses/{cid}/reset", a.apiResetCourse)
	mux.HandleFunc("GET /api/video/{cid}/{lid}", a.apiVideo)
	mux.HandleFunc("GET /api/subs/{cid}/{lid}/{n}", a.apiSubs)
	mux.HandleFunc("GET /api/material/{cid}", a.apiMaterial)
	mux.HandleFunc("POST /api/progress/{cid}/{lid}", a.apiProgress)
	mux.HandleFunc("POST /api/completed/{cid}/{lid}", a.apiCompleted)
	mux.HandleFunc("GET /api/lesson/{cid}/{lid}", a.apiLesson)
	mux.HandleFunc("POST /api/notes/{cid}/{lid}", a.apiAddNote)
	mux.HandleFunc("PUT /api/notes/{cid}/{id}", a.apiUpdateNote)
	mux.HandleFunc("DELETE /api/notes/{cid}/{id}", a.apiDeleteNote)
	mux.HandleFunc("GET /api/shot/{cid}/{id}", a.apiShot)
	mux.HandleFunc("POST /api/comments/{cid}/{lid}", a.apiAddComment)
	mux.HandleFunc("PUT /api/comments/{cid}/{id}", a.apiUpdateComment)
	mux.HandleFunc("DELETE /api/comments/{cid}/{id}", a.apiDeleteComment)
	mux.HandleFunc("GET /api/search", a.apiSearch)
	mux.HandleFunc("GET /api/export/{cid}", a.apiExport)
	mux.HandleFunc("POST /api/backup", a.apiBackup)
	mux.HandleFunc("GET /api/qr", a.apiQR)
	a.routes2(mux)
	a.routesTransfer(mux)
	// Solo desde este equipo:
	mux.HandleFunc("GET /api/browse", a.localOnly(a.apiBrowse))
	mux.HandleFunc("POST /api/config", a.localOnly(a.apiConfig))
	mux.HandleFunc("POST /api/sources", a.localOnly(a.apiSources))
	mux.HandleFunc("POST /api/course-order", a.apiCourseOrder)
	mux.HandleFunc("POST /api/order/{cid}", a.apiItemOrder)
	mux.HandleFunc("POST /api/lan", a.localOnly(a.apiLAN))
	mux.HandleFunc("POST /api/quit", a.localOnly(a.apiQuit))

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(context.WithValue(r.Context(), remoteKey, remote))
		if remote && strings.HasPrefix(r.URL.Path, "/api/") && r.URL.Path != "/api/ping" && r.URL.Path != "/api/login" {
			a.mu.Lock()
			pin, tok := a.cfg.PIN, a.pinToken()
			a.mu.Unlock()
			if pin != "" {
				c, err := r.Cookie("aula_pin")
				if (err != nil || c.Value != tok) && r.URL.Query().Get("k") != tok {
					w.Header().Set("Content-Type", "application/json; charset=utf-8")
					w.WriteHeader(http.StatusUnauthorized)
					json.NewEncoder(w).Encode(map[string]any{"error": "Se necesita el PIN", "needPin": true})
					return
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func (a *App) localOnly(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if isRemote(r) {
			httpErr(w, http.StatusForbidden, "Esta acción solo se puede hacer en el equipo que tiene el pendrive")
			return
		}
		h(w, r)
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(v)
}

func httpErr(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]any{"error": msg})
}

func readJSON(r *http.Request, v any) error {
	return json.NewDecoder(http.MaxBytesReader(nil, r.Body, 30<<20)).Decode(v)
}

func (a *App) course(w http.ResponseWriter, r *http.Request) *Course {
	c := a.lib.Get(r.PathValue("cid"))
	if c == nil {
		httpErr(w, 404, "Curso no encontrado. Prueba a reescanear.")
	}
	return c
}

func (a *App) courseStore(w http.ResponseWriter, r *http.Request) (*Course, *Store) {
	c := a.course(w, r)
	if c == nil {
		return nil, nil
	}
	st := c.Store()
	if st == nil {
		httpErr(w, 409, "Este curso no tiene base de datos disponible (¿pendrive protegido contra escritura?)")
		return nil, nil
	}
	return c, st
}

func pathInt(r *http.Request, name string) int64 {
	v, _ := strconv.ParseInt(r.PathValue(name), 10, 64)
	return v
}

func (a *App) apiLogin(w http.ResponseWriter, r *http.Request) {
	var body struct{ PIN string }
	readJSON(r, &body)
	a.mu.Lock()
	ok := a.cfg.PIN == "" || body.PIN == a.cfg.PIN
	tok := a.pinToken()
	a.mu.Unlock()
	if !ok {
		httpErr(w, 401, "PIN incorrecto")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "aula_pin", Value: tok, Path: "/", MaxAge: 3600 * 24 * 90, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	writeJSON(w, map[string]any{"ok": true})
}

type courseSummary struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Dir         string  `json:"dir"`
	Total       int     `json:"total"`
	Completed   int     `json:"completed"`
	Percent     float64 `json:"percent"`
	Notes       int     `json:"notes"`
	Comments    int     `json:"comments"`
	Incompat    int            `json:"incompat"`
	Colors      map[string]int `json:"colors"`
	Cover       bool           `json:"cover"`
	Favorites   int            `json:"favorites"`
	Review      int            `json:"review"`
	LastWatched string  `json:"lastWatched"`
	Resume      *resume `json:"resume"`
	Next        *resume `json:"next"`
	Err         string  `json:"err,omitempty"`
}

type resume struct {
	LessonID int64   `json:"lessonId"`
	Name     string  `json:"name"`
	Module   string  `json:"module"`
	Position float64 `json:"position"`
	Duration float64 `json:"duration"`
}

func summarize(c *Course) courseSummary {
	_, order, errMsg := c.Snapshot()
	s := courseSummary{ID: c.ID, Name: c.Name, Dir: c.Dir, Total: len(order), Err: errMsg}
	var states map[int64]*LessonState
	if st := c.Store(); st != nil {
		states = st.States()
	}
	lastIdx := -1
	for i, ls := range order {
		if ls.Compat != "ok" {
			s.Incompat++
		}
		stt := states[ls.ID]
		if stt == nil {
			continue
		}
		s.Notes += stt.Notes
		s.Comments += stt.Comments
		for c, n := range stt.Colors {
			if s.Colors == nil {
				s.Colors = map[string]int{}
			}
			s.Colors[c] += n
		}
		if stt.Completed {
			s.Completed++
		}
		if stt.Favorite {
			s.Favorites++
		}
		if stt.Review {
			s.Review++
		}
		if stt.LastWatched != "" && stt.LastWatched > s.LastWatched {
			s.LastWatched = stt.LastWatched
			lastIdx = i
		}
	}
	s.Cover = courseCoverFile(c) != "" || (c.Store() != nil && c.Store().HasCover())
	if s.Total > 0 {
		s.Percent = float64(s.Completed) * 100 / float64(s.Total)
	}
	mk := func(ls *Lesson) *resume {
		r := &resume{LessonID: ls.ID, Name: ls.Name, Module: ls.Module}
		if stt := states[ls.ID]; stt != nil {
			r.Position, r.Duration = stt.Position, stt.Duration
		}
		return r
	}
	if lastIdx >= 0 {
		ls := order[lastIdx]
		if stt := states[ls.ID]; stt != nil && !stt.Completed {
			s.Resume = mk(ls)
		}
	}
	// Siguiente lección: la primera sin completar a partir de la última vista.
	start := lastIdx
	if start < 0 {
		start = 0
	}
	for k := 0; k < len(order); k++ {
		ls := order[(start+k)%len(order)]
		if stt := states[ls.ID]; stt == nil || !stt.Completed {
			if s.Resume == nil || ls.ID != s.Resume.LessonID {
				s.Next = mk(ls)
			}
			break
		}
	}
	return s
}

func (a *App) apiState(w http.ResponseWriter, r *http.Request) {
	var list []courseSummary
	for _, c := range a.lib.Courses() {
		list = append(list, summarize(c))
	}
	if list == nil {
		list = []courseSummary{}
	}
	a.mu.Lock()
	lan := map[string]any{"enabled": a.lanSrv != nil, "port": a.cfg.LANPort, "urls": a.lanURLs(), "hasPin": a.cfg.PIN != "", "error": a.lanErr}
	browser := a.cfg.Browser
	marks := a.marks()
	a.mu.Unlock()
	a.lib.mu.RLock()
	libErr := a.lib.err
	a.lib.mu.RUnlock()
	res := map[string]any{
		"version": appVersion, "remote": isRemote(r), "courses": list, "lan": lan, "libError": libErr,
		"os": runtime.GOOS, "browser": browser, "marks": marks, "ffmpeg": a.ffmpegPath() != "",
	}
	a.mu.Lock()
	if a.cfg.PIN != "" {
		res["token"] = a.pinToken()
	}
	a.mu.Unlock()
	if !isRemote(r) {
		type srcOut struct {
			Path     string `json:"path"`
			Kind     string `json:"kind"`
			Portable bool   `json:"portable"`
			Exists   bool   `json:"exists"`
		}
		var srcs []srcOut
		for _, sc := range a.lib.Sources() {
			_, err := os.Stat(sc.Path)
			srcs = append(srcs, srcOut{sc.Path, sc.Kind, !filepath.IsAbs(filepath.FromSlash(sc.Key)), err == nil})
		}
		res["sources"] = srcs
		if len(srcs) > 0 {
			res["root"] = srcs[0].Path
		}
		res["base"] = a.baseDir
	}
	writeJSON(w, res)
}

func (a *App) apiRescan(w http.ResponseWriter, r *http.Request) {
	if a.relocateSources() {
		a.mu.Lock()
		srcs := a.sources()
		a.mu.Unlock()
		a.lib.SetSources(srcs)
	} else if err := a.lib.Scan(); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	a.rememberCourseIDs()
	a.apiState(w, r)
}

func (a *App) apiResetCourse(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	st.ResetProgress()
	writeJSON(w, map[string]any{"ok": true})
}

type lessonOut struct {
	*Lesson
	State *LessonState `json:"state"`
}

func (a *App) apiCourse(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	tree, order, errMsg := c.Snapshot()
	states := map[int64]*LessonState{}
	missing := map[int64]string{}
	if st := c.Store(); st != nil {
		states = st.States()
		missing = st.MissingLessons()
	}
	lessons := make([]lessonOut, 0, len(order))
	for _, ls := range order {
		stt := states[ls.ID]
		if stt == nil {
			stt = &LessonState{}
		}
		lessons = append(lessons, lessonOut{ls, stt})
	}
	type miss struct {
		ID       int64  `json:"id"`
		Rel      string `json:"rel"`
		Notes    int    `json:"notes"`
		Comments int    `json:"comments"`
	}
	var missOut []miss
	for id, rel := range missing {
		if stt := states[id]; stt != nil && (stt.Notes+stt.Comments) > 0 {
			missOut = append(missOut, miss{id, rel, stt.Notes, stt.Comments})
		}
	}
	writeJSON(w, map[string]any{
		"summary": summarize(c), "tree": tree, "lessons": lessons, "error": errMsg, "missing": missOut,
		"dbFile": dbFileName,
	})
}

var videoTypes = map[string]string{
	".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/mp4", ".webm": "video/webm",
	// Chrome/Edge reproducen muchos MKV si se anuncian como webm.
	".mkv": "video/webm", ".ogv": "video/ogg", ".3gp": "video/3gpp", ".avi": "video/x-msvideo",
	".wmv": "video/x-ms-wmv", ".flv": "video/x-flv", ".mpg": "video/mpeg", ".mpeg": "video/mpeg", ".ts": "video/mp2t",
}

func (a *App) apiVideo(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	ls := c.Lesson(pathInt(r, "lid"))
	if ls == nil {
		httpErr(w, 404, "Lección no encontrada")
		return
	}
	p, ok := c.AbsPath(ls.Rel)
	if !ok {
		httpErr(w, 400, "ruta no válida")
		return
	}
	f, err := os.Open(p)
	if err != nil {
		httpErr(w, 404, "No se encuentra el vídeo. ¿Has desconectado el pendrive?")
		return
	}
	defer f.Close()
	fi, _ := f.Stat()
	ext := strings.ToLower(filepath.Ext(p))
	if t, ok := videoTypes[ext]; ok {
		w.Header().Set("Content-Type", t)
	}
	if r.URL.Query().Get("descargar") == "1" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(p)}))
	}
	http.ServeContent(w, r, "", fi.ModTime(), f)
}

var srtTime = regexp.MustCompile(`(\d{1,2}:\d{2}:\d{2}),(\d{1,3})`)

func (a *App) apiSubs(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	ls := c.Lesson(pathInt(r, "lid"))
	n, _ := strconv.Atoi(r.PathValue("n"))
	if ls == nil || n < 0 || n >= len(ls.Subs) {
		httpErr(w, 404, "Subtítulo no encontrado")
		return
	}
	p, ok := c.AbsPath(ls.Subs[n].Rel)
	if !ok {
		httpErr(w, 400, "ruta no válida")
		return
	}
	b, err := os.ReadFile(p)
	if err != nil {
		httpErr(w, 404, "Subtítulo no encontrado")
		return
	}
	w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
	w.Write(toVTT(b, strings.HasSuffix(strings.ToLower(p), ".srt")))
}

// toVTT convierte SRT a WebVTT y arregla codificaciones Windows-1252 típicas de subtítulos en español.
func toVTT(b []byte, srt bool) []byte {
	b = bytes.TrimPrefix(b, []byte("\xef\xbb\xbf"))
	if !utf8.Valid(b) {
		b = cp1252ToUTF8(b)
	}
	s := strings.ReplaceAll(string(b), "\r\n", "\n")
	if srt {
		s = srtTime.ReplaceAllString(s, "$1.$2")
		s = "WEBVTT\n\n" + s
	} else if !strings.HasPrefix(s, "WEBVTT") {
		s = "WEBVTT\n\n" + s
	}
	return []byte(s)
}

var cp1252 = [32]rune{0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
	0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178}

func cp1252ToUTF8(b []byte) []byte {
	var out strings.Builder
	for _, c := range b {
		if c >= 0x80 && c < 0xA0 {
			out.WriteRune(cp1252[c-0x80])
		} else {
			out.WriteRune(rune(c))
		}
	}
	return []byte(out.String())
}

func (a *App) apiMaterial(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	p, ok := c.AbsPath(r.URL.Query().Get("rel"))
	if !ok || strings.HasPrefix(filepath.Base(p), ".") {
		httpErr(w, 400, "ruta no válida")
		return
	}
	f, err := os.Open(p)
	if err != nil {
		httpErr(w, 404, "Archivo no encontrado")
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.IsDir() {
		httpErr(w, 404, "Archivo no encontrado")
		return
	}
	if r.URL.Query().Get("descargar") == "1" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": fi.Name()}))
	}
	http.ServeContent(w, r, fi.Name(), fi.ModTime(), f)
}

func (a *App) apiProgress(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var body struct{ Position, Duration, Watched float64 }
	if err := readJSON(r, &body); err != nil {
		httpErr(w, 400, "datos no válidos")
		return
	}
	st.AddWatch(pathInt(r, "lid"), body.Watched)
	if err := st.SaveProgress(pathInt(r, "lid"), body.Position, body.Duration); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiCompleted(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var body struct{ Completed bool }
	readJSON(r, &body)
	if err := st.SetCompleted(pathInt(r, "lid"), body.Completed); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiLesson(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	lid := pathInt(r, "lid")
	res := map[string]any{"notes": []Note{}, "comments": []Comment{}, "state": &LessonState{}}
	if st := c.Store(); st != nil && lid > 0 {
		res["notes"], _ = st.Notes(lid)
		res["comments"], _ = st.Comments(lid)
		if stt := st.States()[lid]; stt != nil {
			res["state"] = stt
		}
	}
	writeJSON(w, res)
}

type noteBody struct {
	Time       float64  `json:"time"`
	Text       string   `json:"text"`
	Color      string   `json:"color"`
	Tags       []string `json:"tags"`
	Shot       string   `json:"shot"` // data URL
	RemoveShot bool     `json:"removeShot"`
}

func decodeDataURL(s string) []byte {
	if s == "" {
		return nil
	}
	if i := strings.Index(s, ","); i >= 0 {
		s = s[i+1:]
	}
	b, _ := base64.StdEncoding.DecodeString(s)
	return b
}

func (a *App) apiAddNote(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b noteBody
	if err := readJSON(r, &b); err != nil {
		httpErr(w, 400, "datos no válidos")
		return
	}
	id, err := st.AddNote(pathInt(r, "lid"), b.Time, strings.TrimSpace(b.Text), b.Color, splitTags(strings.Join(b.Tags, ",")), decodeDataURL(b.Shot))
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"id": id})
}

func (a *App) apiUpdateNote(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b noteBody
	if err := readJSON(r, &b); err != nil {
		httpErr(w, 400, "datos no válidos")
		return
	}
	if err := st.UpdateNote(pathInt(r, "id"), b.Time, strings.TrimSpace(b.Text), b.Color, splitTags(strings.Join(b.Tags, ",")), b.RemoveShot); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiDeleteNote(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	st.DeleteNote(pathInt(r, "id"))
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiShot(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	b, err := st.Shot(pathInt(r, "id"))
	if err != nil || len(b) == 0 {
		httpErr(w, 404, "sin captura")
		return
	}
	w.Header().Set("Content-Type", http.DetectContentType(b))
	w.Header().Set("Cache-Control", "max-age=86400")
	w.Write(b)
}

func (a *App) apiAddComment(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct{ Text string }
	readJSON(r, &b)
	if strings.TrimSpace(b.Text) == "" {
		httpErr(w, 400, "El comentario está vacío")
		return
	}
	id, err := st.AddComment(pathInt(r, "lid"), strings.TrimSpace(b.Text))
	if err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"id": id})
}

func (a *App) apiUpdateComment(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct{ Text string }
	readJSON(r, &b)
	st.UpdateComment(pathInt(r, "id"), strings.TrimSpace(b.Text))
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiDeleteComment(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	st.DeleteComment(pathInt(r, "id"))
	writeJSON(w, map[string]any{"ok": true})
}

type searchHit struct {
	Kind       string   `json:"kind"`
	CourseID   string   `json:"courseId"`
	CourseName string   `json:"courseName"`
	LessonID   int64    `json:"lessonId"`
	LessonName string   `json:"lessonName"`
	Module     string   `json:"module"`
	Missing    bool     `json:"missing"`
	ID         int64    `json:"id"`
	Time       float64  `json:"time"`
	Text       string   `json:"text"`
	Color      string   `json:"color"`
	Tags       []string `json:"tags"`
	HasShot    bool     `json:"hasShot"`
	Favorite   bool     `json:"favorite"`
	CreatedAt  string   `json:"createdAt"`
	UpdatedAt  string   `json:"updatedAt"`
	order      int
}

// apiSearch busca en notas y comentarios de todos los cursos (sin distinguir tildes ni mayúsculas).
func (a *App) apiSearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	words := strings.Fields(foldText(q.Get("q")))
	kind := q.Get("tipo") // notas | comentarios | ""
	courseF := q.Get("curso")
	lessonF, _ := strconv.ParseInt(q.Get("leccion"), 10, 64)
	tagF := strings.ToLower(strings.TrimPrefix(q.Get("etiqueta"), "#"))
	colorF := q.Get("color")
	from, to := q.Get("desde"), q.Get("hasta")
	shotF := q.Get("captura") == "1"
	favF := q.Get("favorita") == "1"
	sortBy := q.Get("orden")

	hits := []searchHit{}
	tagCount := map[string]int{}
	match := func(text string, extra ...string) bool {
		hay := foldText(text + " " + strings.Join(extra, " "))
		for _, w := range words {
			if !strings.Contains(hay, w) {
				return false
			}
		}
		return true
	}
	inDates := func(created string) bool {
		d := created
		if len(d) >= 10 {
			d = d[:10]
		}
		return (from == "" || d >= from) && (to == "" || d <= to)
	}
	for _, c := range a.lib.Courses() {
		if courseF != "" && c.ID != courseF {
			continue
		}
		st := c.Store()
		if st == nil {
			continue
		}
		_, order, _ := c.Snapshot()
		idx := map[int64]int{}
		names := map[int64]*Lesson{}
		for i, ls := range order {
			idx[ls.ID] = i
			names[ls.ID] = ls
		}
		missing := st.MissingLessons()
		lessonInfo := func(id int64) (string, string, bool, int) {
			if ls := names[id]; ls != nil {
				return ls.Name, ls.Module, false, idx[id]
			}
			rel := missing[id]
			return prettyName(strings.TrimSuffix(filepath.Base(rel), filepath.Ext(rel))), filepath.ToSlash(filepath.Dir(rel)), true, 1 << 30
		}
		if kind != "comentarios" {
			notes, _ := st.Notes(0)
			for _, n := range notes {
				for _, t := range n.Tags {
					tagCount[t]++
				}
				if lessonF != 0 && n.LessonID != lessonF {
					continue
				}
				if colorF != "" && n.Color != colorF {
					continue
				}
				if shotF && !n.HasShot {
					continue
				}
				if favF && !n.Favorite {
					continue
				}
				if tagF != "" && !contains(n.Tags, tagF) {
					continue
				}
				ln, mod, miss, o := lessonInfo(n.LessonID)
				if !inDates(n.CreatedAt) || !match(n.Text, strings.Join(n.Tags, " "), ln, mod) {
					continue
				}
				hits = append(hits, searchHit{Kind: "nota", CourseID: c.ID, CourseName: c.Name, LessonID: n.LessonID, LessonName: ln, Module: mod, Missing: miss,
					ID: n.ID, Time: n.Time, Text: n.Text, Color: n.Color, Tags: n.Tags, HasShot: n.HasShot, Favorite: n.Favorite, CreatedAt: n.CreatedAt, UpdatedAt: n.UpdatedAt, order: o})
			}
		}
		if kind != "notas" && colorF == "" && tagF == "" && !shotF && !favF {
			comments, _ := st.Comments(0)
			for _, cm := range comments {
				if lessonF != 0 && cm.LessonID != lessonF {
					continue
				}
				ln, mod, miss, o := lessonInfo(cm.LessonID)
				if !inDates(cm.CreatedAt) || !match(cm.Text, ln, mod) {
					continue
				}
				hits = append(hits, searchHit{Kind: "comentario", CourseID: c.ID, CourseName: c.Name, LessonID: cm.LessonID, LessonName: ln, Module: mod, Missing: miss,
					ID: cm.ID, Text: cm.Text, Tags: []string{}, CreatedAt: cm.CreatedAt, UpdatedAt: cm.UpdatedAt, order: o})
			}
		}
	}
	courseOrder := map[string]int{}
	for i, c := range a.lib.Courses() {
		courseOrder[c.ID] = i
	}
	switch sortBy {
	case "recientes":
		sort.SliceStable(hits, func(i, j int) bool { return hits[i].CreatedAt > hits[j].CreatedAt })
	case "antiguas":
		sort.SliceStable(hits, func(i, j int) bool { return hits[i].CreatedAt < hits[j].CreatedAt })
	default: // orden del curso
		sort.SliceStable(hits, func(i, j int) bool {
			a, b := hits[i], hits[j]
			if a.CourseID != b.CourseID {
				return courseOrder[a.CourseID] < courseOrder[b.CourseID]
			}
			if a.order != b.order {
				return a.order < b.order
			}
			if a.Kind != b.Kind {
				return a.Kind == "nota"
			}
			if a.Kind == "nota" {
				return a.Time < b.Time
			}
			return a.CreatedAt < b.CreatedAt
		})
	}
	type tc struct {
		Tag   string `json:"tag"`
		Count int    `json:"count"`
	}
	tags := []tc{}
	for t, n := range tagCount {
		tags = append(tags, tc{t, n})
	}
	sort.Slice(tags, func(i, j int) bool { return tags[i].Count > tags[j].Count || (tags[i].Count == tags[j].Count && tags[i].Tag < tags[j].Tag) })
	writeJSON(w, map[string]any{"results": hits, "tags": tags})
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func fmtTime(sec float64) string {
	s := int(sec)
	if s >= 3600 {
		return fmt.Sprintf("%d:%02d:%02d", s/3600, (s/60)%60, s%60)
	}
	return fmt.Sprintf("%02d:%02d", s/60, s%60)
}

func fmtDate(ts string) string {
	t, err := time.Parse(time.RFC3339, ts)
	if err != nil {
		return ts
	}
	return t.Format("02/01/2006 15:04")
}

var unsafeFileChars = regexp.MustCompile(`[\\/:*?"<>|]+`)

// apiExport genera las notas y comentarios del curso en Markdown.
// Con ?guardar=1 lo escribe también en la carpeta del curso (con las capturas).
func (a *App) apiExport(w http.ResponseWriter, r *http.Request) {
	c, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	save := r.URL.Query().Get("guardar") == "1" && !isRemote(r)
	_, order, _ := c.Snapshot()
	notes, _ := st.Notes(0)
	comments, _ := st.Comments(0)
	byL := map[int64][]Note{}
	for _, n := range notes {
		byL[n.LessonID] = append(byL[n.LessonID], n)
	}
	cbyL := map[int64][]Comment{}
	for _, cm := range comments {
		cbyL[cm.LessonID] = append(cbyL[cm.LessonID], cm)
	}
	baseName := "Notas - " + unsafeFileChars.ReplaceAllString(c.Name, "-")
	markNames := map[string]string{}
	a.mu.Lock()
	for _, m := range a.marks() {
		markNames[m.ID] = strings.TrimSpace(m.Emoji + " " + m.Name)
	}
	a.mu.Unlock()
	shotDir := baseName + " (capturas)"
	var sb strings.Builder
	fmt.Fprintf(&sb, "# %s\n\n_Notas y comentarios exportados el %s con AulaPortátil._\n\n", c.Name, time.Now().Format("02/01/2006 15:04"))
	module := "\x00"
	for _, ls := range order {
		ns, cs := byL[ls.ID], cbyL[ls.ID]
		if len(ns) == 0 && len(cs) == 0 {
			continue
		}
		if ls.Module != module {
			module = ls.Module
			if module != "" {
				fmt.Fprintf(&sb, "## %s\n\n", module)
			}
		}
		fmt.Fprintf(&sb, "### %s\n\n", ls.Name)
		if len(ns) > 0 {
			sb.WriteString("**Notas**\n\n")
			for _, n := range ns {
				line := fmt.Sprintf("- **[%s]** %s", fmtTime(n.Time), strings.ReplaceAll(n.Text, "\n", "\n  "))
				if len(n.Tags) > 0 {
					line += "  `#" + strings.Join(n.Tags, "` `#") + "`"
				}
				if n.Color != "" {
					line += " (" + markNames[n.Color] + ")"
				}
				sb.WriteString(line + "\n")
				if n.HasShot && save {
					if img, err := st.Shot(n.ID); err == nil {
						fn := fmt.Sprintf("nota-%d.jpg", n.ID)
						os.MkdirAll(filepath.Join(c.Dir, shotDir), 0o755)
						os.WriteFile(filepath.Join(c.Dir, shotDir, fn), img, 0o644)
						fmt.Fprintf(&sb, "\n  ![captura](<%s/%s>)\n", shotDir, fn)
					}
				} else if n.HasShot {
					sb.WriteString("  _(tiene captura de pantalla)_\n")
				}
			}
			sb.WriteString("\n")
		}
		if len(cs) > 0 {
			sb.WriteString("**Comentarios**\n\n")
			for _, cm := range cs {
				fmt.Fprintf(&sb, "- _%s_: %s\n", fmtDate(cm.CreatedAt), strings.ReplaceAll(cm.Text, "\n", "\n  "))
			}
			sb.WriteString("\n")
		}
	}
	// Notas de lecciones que ya no están en el disco (no se pierden).
	inOrder := map[int64]bool{}
	for _, ls := range order {
		inOrder[ls.ID] = true
	}
	missing := st.MissingLessons()
	first := true
	for id, rel := range missing {
		ns, cs := byL[id], cbyL[id]
		if len(ns)+len(cs) == 0 || inOrder[id] {
			continue
		}
		if first {
			sb.WriteString("## Lecciones que ya no están en el disco\n\n")
			first = false
		}
		fmt.Fprintf(&sb, "### %s\n\n", rel)
		for _, n := range ns {
			fmt.Fprintf(&sb, "- **[%s]** %s\n", fmtTime(n.Time), strings.ReplaceAll(n.Text, "\n", "\n  "))
		}
		for _, cm := range cs {
			fmt.Fprintf(&sb, "- _%s_: %s\n", fmtDate(cm.CreatedAt), strings.ReplaceAll(cm.Text, "\n", "\n  "))
		}
		sb.WriteString("\n")
	}
	out := []byte(sb.String())
	if save {
		p := filepath.Join(c.Dir, baseName+".md")
		if err := os.WriteFile(p, out, 0o644); err != nil {
			httpErr(w, 500, err.Error())
			return
		}
		writeJSON(w, map[string]any{"ok": true, "path": p})
		return
	}
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": baseName + ".md"}))
	w.Write(out)
}

func (a *App) apiBackup(w http.ResponseWriter, r *http.Request) {
	n := 0
	for _, c := range a.lib.Courses() {
		if st := c.Store(); st != nil && st.Backup() == nil {
			n++
		}
	}
	writeJSON(w, map[string]any{"ok": true, "count": n})
}

func (a *App) apiQR(w http.ResponseWriter, r *http.Request) {
	png, err := qrcode.Encode(r.URL.Query().Get("texto"), qrcode.Medium, 320)
	if err != nil {
		httpErr(w, 400, err.Error())
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Write(png)
}

func (a *App) apiBrowse(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("ruta")
	if p == "" {
		p = a.baseDir
	}
	p = filepath.Clean(p)
	type ent struct {
		Name string `json:"name"`
		Path string `json:"path"`
	}
	dirs := []ent{}
	entries, err := os.ReadDir(p)
	if err != nil {
		httpErr(w, 400, "No se puede abrir: "+err.Error())
		return
	}
	for _, e := range entries {
		if e.IsDir() && !hiddenName(e.Name()) {
			dirs = append(dirs, ent{e.Name(), filepath.Join(p, e.Name())})
		}
	}
	sort.Slice(dirs, func(i, j int) bool { return naturalLess(dirs[i].Name, dirs[j].Name) })
	parent := filepath.Dir(p)
	if parent == p {
		parent = ""
	}
	writeJSON(w, map[string]any{"path": p, "parent": parent, "dirs": dirs, "roots": driveRoots(), "base": a.baseDir})
}

func driveRoots() []string {
	switch runtime.GOOS {
	case "windows":
		var out []string
		for c := 'C'; c <= 'Z'; c++ {
			d := string(c) + `:\`
			if _, err := os.Stat(d); err == nil {
				out = append(out, d)
			}
		}
		return out
	case "darwin":
		out := []string{}
		ents, _ := os.ReadDir("/Volumes")
		for _, e := range ents {
			out = append(out, "/Volumes/"+e.Name())
		}
		return out
	default:
		out := []string{"/"}
		for _, base := range []string{"/media", "/mnt", "/run/media"} {
			ents, _ := os.ReadDir(base)
			for _, e := range ents {
				out = append(out, filepath.Join(base, e.Name()))
			}
		}
		return out
	}
}

func (a *App) apiConfig(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Browser *string `json:"browser"`
	}
	readJSON(r, &b)
	a.mu.Lock()
	if b.Browser != nil {
		a.cfg.Browser = *b.Browser
	}
	a.saveConfig()
	a.mu.Unlock()
	a.apiState(w, r)
}

// apiSources añade o quita carpetas de cursos.
func (a *App) apiSources(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Action string `json:"action"` // add | remove
		Path   string `json:"path"`
		Kind   string `json:"kind"`
	}
	if err := readJSON(r, &b); err != nil || b.Path == "" {
		httpErr(w, 400, "datos no válidos")
		return
	}
	abs, _ := filepath.Abs(b.Path)
	a.mu.Lock()
	var list []SourceCfg
	for _, sc := range a.cfg.Sources {
		p := sc.Path
		if !filepath.IsAbs(p) {
			p = filepath.Join(a.baseDir, filepath.FromSlash(p))
		}
		if filepath.Clean(p) == filepath.Clean(abs) {
			continue // se quita (o se sustituye al añadir de nuevo)
		}
		list = append(list, sc)
	}
	if b.Action == "add" {
		if fi, err := os.Stat(abs); err != nil || !fi.IsDir() {
			a.mu.Unlock()
			httpErr(w, 400, "La carpeta no existe")
			return
		}
		kind := "biblioteca"
		if b.Kind == "curso" {
			kind = "curso"
		}
		list = append(list, SourceCfg{Path: a.relToBase(abs), Kind: kind})
	}
	a.cfg.Sources = list
	a.saveConfig()
	srcs := a.sources()
	a.mu.Unlock()
	a.lib.SetSources(srcs)
	a.rememberCourseIDs()
	a.apiState(w, r)
}

func (a *App) apiCourseOrder(w http.ResponseWriter, r *http.Request) {
	var b struct {
		IDs []string `json:"ids"`
	}
	readJSON(r, &b)
	keys := a.lib.SetCourseOrder(b.IDs)
	a.mu.Lock()
	a.cfg.Order = keys
	a.saveConfig()
	a.mu.Unlock()
	writeJSON(w, map[string]any{"ok": true})
}

// apiItemOrder guarda el orden manual de lecciones/secciones dentro de una carpeta del curso.
func (a *App) apiItemOrder(w http.ResponseWriter, r *http.Request) {
	c, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct {
		Parent string   `json:"parent"`
		Names  []string `json:"names"`
		Reset  bool     `json:"reset"`
	}
	readJSON(r, &b)
	parent := b.Parent
	if b.Reset {
		parent = "*"
	}
	if err := st.SetOrder(parent, b.Names); err != nil {
		httpErr(w, 500, err.Error())
		return
	}
	c.Load()
	a.apiCourse(w, r)
}

func (a *App) apiLAN(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Enabled bool    `json:"enabled"`
		PIN     *string `json:"pin"`
		Port    int     `json:"port"`
	}
	readJSON(r, &b)
	a.mu.Lock()
	if b.PIN != nil {
		a.cfg.PIN = strings.TrimSpace(*b.PIN)
	}
	if b.Port > 1024 && b.Port < 65535 && b.Port != a.cfg.LANPort {
		a.cfg.LANPort = b.Port
		a.mu.Unlock()
		a.stopLAN()
		a.mu.Lock()
	}
	a.cfg.LAN = b.Enabled
	a.saveConfig()
	a.mu.Unlock()
	if b.Enabled {
		if err := a.startLAN(); err != nil {
			httpErr(w, 500, "No se pudo activar: "+err.Error())
			return
		}
		a.printLAN()
	} else {
		a.stopLAN()
	}
	a.apiState(w, r)
}

func (a *App) apiQuit(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"ok": true})
	go func() {
		time.Sleep(300 * time.Millisecond)
		a.shutdown()
	}()
}
