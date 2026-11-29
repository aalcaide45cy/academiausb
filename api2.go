package main

import (
	"net/http"
	"regexp"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func (a *App) routes2(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/flags/{cid}/{lid}", a.apiFlags)
	mux.HandleFunc("POST /api/notefav/{cid}/{id}", a.apiNoteFav)
	mux.HandleFunc("GET /api/lists", a.apiLists)
	mux.HandleFunc("GET /api/stats", a.apiStats)
	mux.HandleFunc("GET /api/cover/{cid}", a.apiCover)
	mux.HandleFunc("POST /api/cover/{cid}", a.apiSetCover)
	mux.HandleFunc("GET /api/index", a.apiIndex)
	mux.HandleFunc("POST /api/marks", a.apiMarks)
	mux.HandleFunc("GET /api/convert", a.apiConvertStatus)
	mux.HandleFunc("POST /api/convert", a.localOnly(a.apiConvert))
	mux.HandleFunc("POST /api/ffmpeg/download", a.localOnly(a.apiFFmpegDownload))
}

func (a *App) apiFlags(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct {
		Favorite *bool `json:"favorite"`
		Review   *bool `json:"review"`
	}
	readJSON(r, &b)
	st.SetFlags(pathInt(r, "lid"), b.Favorite, b.Review)
	writeJSON(w, map[string]any{"ok": true})
}

func (a *App) apiNoteFav(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct{ Favorite bool }
	readJSON(r, &b)
	st.SetNoteFavorite(pathInt(r, "id"), b.Favorite)
	writeJSON(w, map[string]any{"ok": true})
}

type listItem struct {
	CourseID   string       `json:"courseId"`
	CourseName string       `json:"courseName"`
	LessonID   int64        `json:"lessonId"`
	Name       string       `json:"name"`
	Module     string       `json:"module"`
	State      *LessonState `json:"state"`
}

// apiLists: lecciones marcadas como «repasar más tarde» y favoritas de todos los cursos.
func (a *App) apiLists(w http.ResponseWriter, r *http.Request) {
	review, fav := []listItem{}, []listItem{}
	for _, c := range a.lib.Courses() {
		st := c.Store()
		if st == nil {
			continue
		}
		states := st.States()
		_, order, _ := c.Snapshot()
		for _, ls := range order {
			s := states[ls.ID]
			if s == nil {
				continue
			}
			it := listItem{c.ID, c.Name, ls.ID, ls.Name, ls.Module, s}
			if s.Review {
				review = append(review, it)
			}
			if s.Favorite {
				fav = append(fav, it)
			}
		}
	}
	writeJSON(w, map[string]any{"review": review, "favorites": fav})
}

// apiStats: tiempo de estudio por día y por curso, y racha de días seguidos.
func (a *App) apiStats(w http.ResponseWriter, r *http.Request) {
	days := map[string]float64{}
	type cs struct {
		ID        string  `json:"id"`
		Name      string  `json:"name"`
		Seconds   float64 `json:"seconds"`
		Completed int     `json:"completed"`
		Total     int     `json:"total"`
	}
	var courses []cs
	for _, c := range a.lib.Courses() {
		st := c.Store()
		if st == nil {
			continue
		}
		sum := summarize(c)
		var tot float64
		for d, v := range st.WatchByDay() {
			days[d] += v
			tot += v
		}
		courses = append(courses, cs{c.ID, c.Name, tot, sum.Completed, sum.Total})
	}
	sort.Slice(courses, func(i, j int) bool { return courses[i].Seconds > courses[j].Seconds })
	var total float64
	for _, v := range days {
		total += v
	}
	// racha: días seguidos con al menos 1 minuto, terminando hoy (o ayer si hoy aún no).
	streak, best, run := 0, 0, 0
	today := time.Now()
	for i := 0; i < 3650; i++ {
		d := today.AddDate(0, 0, -i).Format("2006-01-02")
		if days[d] >= 60 {
			streak++
		} else if i > 0 || days[d] > 0 {
			break
		}
	}
	var keys []string
	for d := range days {
		keys = append(keys, d)
	}
	sort.Strings(keys)
	var prev time.Time
	for _, k := range keys {
		if days[k] < 60 {
			continue
		}
		t, _ := time.Parse("2006-01-02", k)
		if !prev.IsZero() && t.Sub(prev) <= 25*time.Hour {
			run++
		} else {
			run = 1
		}
		if run > best {
			best = run
		}
		prev = t
	}
	if courses == nil {
		courses = []cs{}
	}
	writeJSON(w, map[string]any{"days": days, "courses": courses, "total": total, "streak": streak, "best": best,
		"today": days[today.Format("2006-01-02")]})
}

var coverNames = []string{"portada", "cover", "folder", "poster", "caratula", "carátula"}

// courseCoverFile: imagen de portada dentro de la carpeta del curso (portada.jpg, cover.png...).
func courseCoverFile(c *Course) string {
	entries, err := os.ReadDir(c.Dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		n := strings.ToLower(e.Name())
		ext := filepath.Ext(n)
		if ext != ".jpg" && ext != ".jpeg" && ext != ".png" && ext != ".webp" {
			continue
		}
		stem := strings.TrimSuffix(n, ext)
		for _, cn := range coverNames {
			if stem == cn {
				return filepath.Join(c.Dir, e.Name())
			}
		}
	}
	return ""
}

func (a *App) apiCover(w http.ResponseWriter, r *http.Request) {
	c := a.course(w, r)
	if c == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	if f := courseCoverFile(c); f != "" {
		http.ServeFile(w, r, f)
		return
	}
	if st := c.Store(); st != nil {
		if b := st.Cover(); len(b) > 0 {
			w.Header().Set("Content-Type", http.DetectContentType(b))
			w.Write(b)
			return
		}
	}
	httpErr(w, 404, "sin portada")
}

func (a *App) apiSetCover(w http.ResponseWriter, r *http.Request) {
	_, st := a.courseStore(w, r)
	if st == nil {
		return
	}
	var b struct {
		Image string `json:"image"`
		Auto  bool   `json:"auto"` // solo si aún no tiene portada
	}
	readJSON(r, &b)
	if b.Auto && st.HasCover() {
		writeJSON(w, map[string]any{"ok": true, "skipped": true})
		return
	}
	img := decodeDataURL(b.Image)
	if len(img) == 0 {
		httpErr(w, 400, "imagen vacía")
		return
	}
	st.SetCover(img)
	writeJSON(w, map[string]any{"ok": true})
}

// apiIndex: todas las lecciones de todos los cursos, para el buscador rápido (Ctrl+K).
func (a *App) apiIndex(w http.ResponseWriter, r *http.Request) {
	type li struct {
		C string `json:"c"`
		L int64  `json:"l"`
		N string `json:"n"`
		M string `json:"m"`
	}
	type ci struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Lessons []li   `json:"lessons"`
	}
	out := []ci{}
	for _, c := range a.lib.Courses() {
		_, order, _ := c.Snapshot()
		x := ci{ID: c.ID, Name: c.Name, Lessons: []li{}}
		for _, ls := range order {
			x.Lessons = append(x.Lessons, li{c.ID, ls.ID, ls.Name, ls.Module})
		}
		out = append(out, x)
	}
	writeJSON(w, out)
}

var reMarkID = regexp.MustCompile(`^[a-z0-9-]{1,24}$`)
var reHex = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// apiMarks guarda la lista de marcas (color/emoji + nombre) de las notas.
func (a *App) apiMarks(w http.ResponseWriter, r *http.Request) {
	var in []Mark
	if err := readJSON(r, &in); err != nil {
		httpErr(w, 400, "datos no válidos")
		return
	}
	var out []Mark
	seen := map[string]bool{}
	for _, m := range in {
		if !reMarkID.MatchString(m.ID) || seen[m.ID] || len(out) >= 30 {
			continue
		}
		seen[m.ID] = true
		if !reHex.MatchString(m.Color) {
			m.Color = "#8a93a6"
		}
		m.Name = strings.TrimSpace(m.Name)
		if r := []rune(m.Name); len(r) > 30 {
			m.Name = string(r[:30])
		}
		if r := []rune(strings.TrimSpace(m.Emoji)); len(r) > 4 {
			m.Emoji = string(r[:4])
		} else {
			m.Emoji = string(r)
		}
		if m.Name == "" && m.Emoji == "" {
			m.Name = "Marca"
		}
		out = append(out, m)
	}
	if len(out) == 0 {
		out = nil
	}
	a.mu.Lock()
	a.cfg.Marks = out
	a.cfg.ColorNames = nil
	marks := a.marks()
	a.saveConfig()
	a.mu.Unlock()
	writeJSON(w, map[string]any{"ok": true, "marks": marks})
}
