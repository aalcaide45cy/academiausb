package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

// Store es la base de datos SQLite de un curso, guardada junto a sus vídeos (.curso.db).
type Store struct {
	UUID       string // identificador único del curso (sirve para encontrarlo si se mueve)
	NewLessons []int64 // lecciones creadas en el último escaneo (posibles movidas desde otro curso)
	db         *sql.DB
	dir        string
	path       string
	mu         sync.Mutex
	dirty      bool
	lastBackup time.Time
}

const schemaVersion = "1"

const schema = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS lessons(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rel_path TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  duration REAL NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  last_watched TEXT,
  missing INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  time_sec REAL NOT NULL DEFAULT 0,
  text TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  screenshot BLOB,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS item_order(
  parent TEXT NOT NULL,
  name TEXT NOT NULL,
  pos INTEGER NOT NULL,
  PRIMARY KEY(parent, name)
);
CREATE INDEX IF NOT EXISTS idx_notes_lesson ON notes(lesson_id);
CREATE INDEX IF NOT EXISTS idx_comments_lesson ON comments(lesson_id);
`

func now() string { return time.Now().Format(time.RFC3339) }

func OpenStore(dir, name string) (*Store, error) {
	p := filepath.Join(dir, dbFileName)
	existed := fileExists(p)
	// journal DELETE + synchronous FULL: lo más seguro en pendrives (exFAT) si se desconectan.
	dsn := "file:" + filepath.ToSlash(p) + "?_pragma=journal_mode(DELETE)&_pragma=synchronous(FULL)&_pragma=busy_timeout(8000)&_pragma=foreign_keys(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, dir: dir, path: p}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	if !existed {
		db.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version',?),('course_name',?),('created_at',?),('app',?)`,
			schemaVersion, name, now(), appID+" "+appVersion)
	}
	db.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('last_opened',?)`, now())
	// Copia de seguridad al abrir si la última tiene más de un día.
	if latest := s.latestBackup(); time.Since(latest) > 24*time.Hour && existed {
		s.Backup()
	} else {
		s.lastBackup = latest
	}
	return s, nil
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func (s *Store) Close() {
	s.mu.Lock()
	dirty := s.dirty
	s.mu.Unlock()
	if dirty {
		s.Backup()
	}
	s.db.Close()
}

func (s *Store) touch() {
	s.mu.Lock()
	s.dirty = true
	s.mu.Unlock()
}

// Backup guarda una copia en .curso-backups/ y conserva las 15 más recientes.
func (s *Store) Backup() error {
	bdir := filepath.Join(s.dir, backupDirName)
	if err := os.MkdirAll(bdir, 0o755); err != nil {
		return err
	}
	dst := filepath.Join(bdir, "curso-"+time.Now().Format("20060102-150405")+".db")
	if _, err := s.db.Exec("VACUUM INTO ?", dst); err != nil {
		return err
	}
	s.mu.Lock()
	s.dirty = false
	s.lastBackup = time.Now()
	s.mu.Unlock()
	files, _ := filepath.Glob(filepath.Join(bdir, "curso-*.db"))
	sort.Strings(files)
	for len(files) > 15 {
		os.Remove(files[0])
		files = files[1:]
	}
	return nil
}

func (s *Store) latestBackup() time.Time {
	files, _ := filepath.Glob(filepath.Join(s.dir, backupDirName, "curso-*.db"))
	var t time.Time
	for _, f := range files {
		if fi, err := os.Stat(f); err == nil && fi.ModTime().After(t) {
			t = fi.ModTime()
		}
	}
	return t
}

func (s *Store) NeedsBackup() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dirty && time.Since(s.lastBackup) > 15*time.Minute
}

// SyncLessons asigna a cada vídeo encontrado su fila en la base de datos.
// Se identifica por ruta relativa; si se renombró o movió, se reconoce por nombre y tamaño
// para no perder notas, comentarios ni progreso.
func (s *Store) SyncLessons(found []*Lesson) error {
	type row struct {
		id       int64
		rel, fn  string
		size     int64
		matched  bool
	}
	rows, err := s.db.Query(`SELECT id, rel_path, file_name, size FROM lessons`)
	if err != nil {
		return err
	}
	var all []*row
	byRel := map[string]*row{}
	for rows.Next() {
		r := &row{}
		rows.Scan(&r.id, &r.rel, &r.fn, &r.size)
		all = append(all, r)
		byRel[r.rel] = r
	}
	rows.Close()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	s.NewLessons = nil
	var pending []*Lesson
	for _, ls := range found {
		if r, ok := byRel[ls.Rel]; ok {
			r.matched = true
			ls.ID = r.id
			if r.size != ls.Size {
				tx.Exec(`UPDATE lessons SET size=?, missing=0 WHERE id=?`, ls.Size, r.id)
			} else {
				tx.Exec(`UPDATE lessons SET missing=0 WHERE id=? AND missing<>0`, r.id)
			}
		} else {
			pending = append(pending, ls)
		}
	}
	unmatched := func() []*row {
		var out []*row
		for _, r := range all {
			if !r.matched {
				out = append(out, r)
			}
		}
		return out
	}
	pick := func(ls *Lesson, rule func(r *row) bool) *row {
		var hit *row
		for _, r := range unmatched() {
			if rule(r) {
				if hit != nil {
					return nil // ambiguo
				}
				hit = r
			}
		}
		return hit
	}
	for _, ls := range pending {
		fn := path.Base(ls.Rel)
		r := pick(ls, func(r *row) bool { return r.fn == fn && r.size == ls.Size })
		if r == nil && ls.Size > 64<<10 {
			r = pick(ls, func(r *row) bool { return r.size == ls.Size })
		}
		if r == nil {
			r = pick(ls, func(r *row) bool { return foldText(r.fn) == foldText(fn) })
		}
		if r == nil { // mismo nombre con otra extensión (p. ej. convertido de .mkv a .mp4)
			stem := foldText(strings.TrimSuffix(fn, path.Ext(fn)))
			r = pick(ls, func(r *row) bool { return foldText(strings.TrimSuffix(r.fn, path.Ext(r.fn))) == stem })
		}
		if r != nil {
			r.matched = true
			ls.ID = r.id
			if _, err := tx.Exec(`UPDATE lessons SET rel_path=?, file_name=?, size=?, missing=0 WHERE id=?`, ls.Rel, fn, ls.Size, r.id); err != nil {
				return err
			}
			continue
		}
		res, err := tx.Exec(`INSERT INTO lessons(rel_path, file_name, size, created_at) VALUES(?,?,?,?)`, ls.Rel, fn, ls.Size, now())
		if err != nil {
			return err
		}
		ls.ID, _ = res.LastInsertId()
		s.NewLessons = append(s.NewLessons, ls.ID)
	}
	for _, r := range unmatched() {
		tx.Exec(`UPDATE lessons SET missing=1 WHERE id=? AND missing=0`, r.id)
	}
	return tx.Commit()
}

type LessonState struct {
	Duration    float64 `json:"duration"`
	Position    float64 `json:"position"`
	Completed   bool    `json:"completed"`
	LastWatched string  `json:"lastWatched"`
	Notes       int     `json:"notes"`
	Comments    int            `json:"comments"`
	Colors      map[string]int `json:"colors"` // notas por color
	Favorite    bool           `json:"favorite"`
	Review      bool           `json:"review"`
}

func (s *Store) States() map[int64]*LessonState {
	out := map[int64]*LessonState{}
	rows, err := s.db.Query(`SELECT id, duration, position, completed, COALESCE(last_watched,''), favorite, review FROM lessons`)
	if err != nil {
		return out
	}
	for rows.Next() {
		var id int64
		st := &LessonState{}
		var comp, fav, rev int
		rows.Scan(&id, &st.Duration, &st.Position, &comp, &st.LastWatched, &fav, &rev)
		st.Completed = comp != 0
		st.Favorite, st.Review = fav != 0, rev != 0
		out[id] = st
	}
	rows.Close()
	for _, q := range []string{`SELECT lesson_id, COUNT(*) FROM notes GROUP BY lesson_id`, `SELECT lesson_id, COUNT(*) FROM comments GROUP BY lesson_id`} {
		rows, err := s.db.Query(q)
		if err != nil {
			continue
		}
		for rows.Next() {
			var id int64
			var n int
			rows.Scan(&id, &n)
			if st := out[id]; st != nil {
				if strings.Contains(q, "notes") {
					st.Notes = n
				} else {
					st.Comments = n
				}
			}
		}
		rows.Close()
	}
	if rows, err := s.db.Query(`SELECT lesson_id, color, COUNT(*) FROM notes WHERE color<>'' GROUP BY lesson_id, color`); err == nil {
		for rows.Next() {
			var id int64
			var c string
			var n int
			rows.Scan(&id, &c, &n)
			if st := out[id]; st != nil {
				if st.Colors == nil {
					st.Colors = map[string]int{}
				}
				st.Colors[c] = n
			}
		}
		rows.Close()
	}
	return out
}

// migrate añade columnas y tablas de versiones nuevas sin tocar los datos existentes.
func (s *Store) migrate() error {
	has := func(table, col string) bool {
		rows, err := s.db.Query(`SELECT name FROM pragma_table_info(?)`, table)
		if err != nil {
			return false
		}
		defer rows.Close()
		for rows.Next() {
			var n string
			rows.Scan(&n)
			if n == col {
				return true
			}
		}
		return false
	}
	alters := []struct{ t, c, def string }{
		{"lessons", "favorite", "INTEGER NOT NULL DEFAULT 0"},
		{"lessons", "review", "INTEGER NOT NULL DEFAULT 0"},
		{"notes", "favorite", "INTEGER NOT NULL DEFAULT 0"},
	}
	for _, a := range alters {
		if !has(a.t, a.c) {
			if _, err := s.db.Exec(fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s %s", a.t, a.c, a.def)); err != nil {
				return err
			}
		}
	}
	if _, err := s.db.Exec(`
CREATE TABLE IF NOT EXISTS watch_log(day TEXT NOT NULL, lesson_id INTEGER NOT NULL, seconds REAL NOT NULL DEFAULT 0, PRIMARY KEY(day, lesson_id));
CREATE TABLE IF NOT EXISTS cover(id INTEGER PRIMARY KEY CHECK(id = 1), data BLOB);`); err != nil {
		return err
	}
	s.db.QueryRow(`SELECT value FROM meta WHERE key='course_uuid'`).Scan(&s.UUID)
	if s.UUID == "" {
		b := make([]byte, 12)
		rand.Read(b)
		s.UUID = hex.EncodeToString(b)
		s.db.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('course_uuid',?)`, s.UUID)
	}
	s.db.Exec(`INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version','2')`)
	return nil
}

// ReadCourseUUID lee el identificador de un .curso.db sin abrirlo para escribir.
func ReadCourseUUID(dbPath string) string {
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?mode=ro&_pragma=busy_timeout(2000)")
	if err != nil {
		return ""
	}
	defer db.Close()
	var u string
	db.QueryRow(`SELECT value FROM meta WHERE key='course_uuid'`).Scan(&u)
	return u
}

func (s *Store) SetFlags(id int64, fav, rev *bool) error {
	if fav != nil {
		s.db.Exec(`UPDATE lessons SET favorite=? WHERE id=?`, b2i(*fav), id)
	}
	if rev != nil {
		s.db.Exec(`UPDATE lessons SET review=? WHERE id=?`, b2i(*rev), id)
	}
	s.touch()
	return nil
}

func (s *Store) SetNoteFavorite(id int64, fav bool) error {
	_, err := s.db.Exec(`UPDATE notes SET favorite=? WHERE id=?`, b2i(fav), id)
	s.touch()
	return err
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// AddWatch suma segundos vistos hoy (para las estadísticas).
func (s *Store) AddWatch(id int64, secs float64) {
	if secs <= 0 || secs > 600 {
		return
	}
	day := time.Now().Format("2006-01-02")
	s.db.Exec(`INSERT INTO watch_log(day, lesson_id, seconds) VALUES(?,?,?) ON CONFLICT(day, lesson_id) DO UPDATE SET seconds = seconds + excluded.seconds`, day, id, secs)
}

// WatchByDay: segundos vistos por día.
func (s *Store) WatchByDay() map[string]float64 {
	out := map[string]float64{}
	rows, err := s.db.Query(`SELECT day, SUM(seconds) FROM watch_log GROUP BY day`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var d string
		var v float64
		rows.Scan(&d, &v)
		out[d] = v
	}
	return out
}

func (s *Store) Cover() []byte {
	var b []byte
	s.db.QueryRow(`SELECT data FROM cover WHERE id=1`).Scan(&b)
	return b
}

func (s *Store) HasCover() bool {
	var n int
	s.db.QueryRow(`SELECT COUNT(*) FROM cover WHERE id=1 AND data IS NOT NULL`).Scan(&n)
	return n > 0
}

func (s *Store) SetCover(b []byte) error {
	_, err := s.db.Exec(`INSERT OR REPLACE INTO cover(id, data) VALUES(1, ?)`, b)
	s.touch()
	return err
}

type missingLesson struct {
	ID   int64
	Name string
	Size int64
}

func (s *Store) missingDetailed() []missingLesson {
	var out []missingLesson
	rows, err := s.db.Query(`SELECT id, file_name, size FROM lessons WHERE missing=1`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var m missingLesson
		rows.Scan(&m.ID, &m.Name, &m.Size)
		out = append(out, m)
	}
	return out
}

// TransferLesson mueve progreso, notas, comentarios y estadísticas de una lección
// que desapareció de este curso a la lección equivalente de otro curso (vídeo movido entre cursos).
func (s *Store) TransferLesson(fromID int64, dst *Store, toID int64) error {
	var dur, pos float64
	var comp, fav, rev int
	var lw sql.NullString
	if err := s.db.QueryRow(`SELECT duration, position, completed, last_watched, favorite, review FROM lessons WHERE id=?`, fromID).
		Scan(&dur, &pos, &comp, &lw, &fav, &rev); err != nil {
		return err
	}
	tx, err := dst.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	tx.Exec(`UPDATE lessons SET duration=?, position=?, completed=?, last_watched=?, favorite=?, review=? WHERE id=?`, dur, pos, comp, lw, fav, rev, toID)
	rows, err := s.db.Query(`SELECT time_sec, text, color, tags, screenshot, favorite, created_at, updated_at FROM notes WHERE lesson_id=?`, fromID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var t float64
		var text, color, tags, ca, ua string
		var shot []byte
		var nf int
		rows.Scan(&t, &text, &color, &tags, &shot, &nf, &ca, &ua)
		var shotArg any
		if len(shot) > 0 {
			shotArg = shot
		}
		tx.Exec(`INSERT INTO notes(lesson_id, time_sec, text, color, tags, screenshot, favorite, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)`, toID, t, text, color, tags, shotArg, nf, ca, ua)
	}
	rows.Close()
	rows, err = s.db.Query(`SELECT text, created_at, updated_at FROM comments WHERE lesson_id=?`, fromID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var text, ca, ua string
		rows.Scan(&text, &ca, &ua)
		tx.Exec(`INSERT INTO comments(lesson_id, text, created_at, updated_at) VALUES(?,?,?,?)`, toID, text, ca, ua)
	}
	rows.Close()
	rows, err = s.db.Query(`SELECT day, seconds FROM watch_log WHERE lesson_id=?`, fromID)
	if err == nil {
		for rows.Next() {
			var d string
			var v float64
			rows.Scan(&d, &v)
			tx.Exec(`INSERT INTO watch_log(day, lesson_id, seconds) VALUES(?,?,?) ON CONFLICT(day, lesson_id) DO UPDATE SET seconds = seconds + excluded.seconds`, d, toID, v)
		}
		rows.Close()
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	dst.touch()
	s.db.Exec(`DELETE FROM watch_log WHERE lesson_id=?`, fromID)
	s.db.Exec(`DELETE FROM lessons WHERE id=?`, fromID)
	s.touch()
	return nil
}

func (s *Store) SaveProgress(id int64, pos, dur float64) error {
	_, err := s.db.Exec(`UPDATE lessons SET position=?, duration=CASE WHEN ?>0 THEN ? ELSE duration END, last_watched=?,
		completed=CASE WHEN ?>0 AND ?>=?*0.92 THEN 1 ELSE completed END WHERE id=?`,
		pos, dur, dur, now(), dur, pos, dur, id)
	s.touch()
	return err
}

func (s *Store) SetCompleted(id int64, v bool) error {
	c := 0
	if v {
		c = 1
	}
	_, err := s.db.Exec(`UPDATE lessons SET completed=?, last_watched=COALESCE(last_watched, ?) WHERE id=?`, c, now(), id)
	s.touch()
	return err
}

func (s *Store) ResetProgress() error {
	_, err := s.db.Exec(`UPDATE lessons SET position=0, completed=0, last_watched=NULL`)
	s.touch()
	return err
}

type Note struct {
	ID        int64    `json:"id"`
	LessonID  int64    `json:"lessonId"`
	Time      float64  `json:"time"`
	Text      string   `json:"text"`
	Color     string   `json:"color"`
	Tags      []string `json:"tags"`
	HasShot   bool     `json:"hasShot"`
	Favorite  bool     `json:"favorite"`
	CreatedAt string   `json:"createdAt"`
	UpdatedAt string   `json:"updatedAt"`
}

type Comment struct {
	ID        int64  `json:"id"`
	LessonID  int64  `json:"lessonId"`
	Text      string `json:"text"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

func splitTags(s string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, t := range strings.Split(s, ",") {
		t = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(t), "#"))
		t = strings.ToLower(t)
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out
}

func (s *Store) Notes(lessonID int64) ([]Note, error) {
	q := `SELECT id, lesson_id, time_sec, text, color, tags, screenshot IS NOT NULL, favorite, created_at, updated_at FROM notes`
	var rows *sql.Rows
	var err error
	if lessonID != 0 {
		rows, err = s.db.Query(q+` WHERE lesson_id=? ORDER BY time_sec, id`, lessonID)
	} else {
		rows, err = s.db.Query(q + ` ORDER BY lesson_id, time_sec, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Note{}
	for rows.Next() {
		var n Note
		var tags string
		var fav int
		rows.Scan(&n.ID, &n.LessonID, &n.Time, &n.Text, &n.Color, &tags, &n.HasShot, &fav, &n.CreatedAt, &n.UpdatedAt)
		n.Favorite = fav != 0
		n.Tags = splitTags(tags)
		out = append(out, n)
	}
	return out, nil
}

func (s *Store) Comments(lessonID int64) ([]Comment, error) {
	q := `SELECT id, lesson_id, text, created_at, updated_at FROM comments`
	var rows *sql.Rows
	var err error
	if lessonID != 0 {
		rows, err = s.db.Query(q+` WHERE lesson_id=? ORDER BY created_at DESC, id DESC`, lessonID)
	} else {
		rows, err = s.db.Query(q + ` ORDER BY lesson_id, created_at, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Comment{}
	for rows.Next() {
		var c Comment
		rows.Scan(&c.ID, &c.LessonID, &c.Text, &c.CreatedAt, &c.UpdatedAt)
		out = append(out, c)
	}
	return out, nil
}

func (s *Store) AddNote(lessonID int64, t float64, text, color string, tags []string, shot []byte) (int64, error) {
	ts := now()
	var shotArg any
	if len(shot) > 0 {
		shotArg = shot
	}
	res, err := s.db.Exec(`INSERT INTO notes(lesson_id, time_sec, text, color, tags, screenshot, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`,
		lessonID, t, text, color, strings.Join(tags, ","), shotArg, ts, ts)
	if err != nil {
		return 0, err
	}
	s.touch()
	return res.LastInsertId()
}

func (s *Store) UpdateNote(id int64, t float64, text, color string, tags []string, removeShot bool) error {
	q := `UPDATE notes SET time_sec=?, text=?, color=?, tags=?, updated_at=?`
	if removeShot {
		q += `, screenshot=NULL`
	}
	_, err := s.db.Exec(q+` WHERE id=?`, t, text, color, strings.Join(tags, ","), now(), id)
	s.touch()
	return err
}

func (s *Store) DeleteNote(id int64) error {
	_, err := s.db.Exec(`DELETE FROM notes WHERE id=?`, id)
	s.touch()
	return err
}

func (s *Store) Shot(id int64) ([]byte, error) {
	var b []byte
	err := s.db.QueryRow(`SELECT screenshot FROM notes WHERE id=?`, id).Scan(&b)
	return b, err
}

func (s *Store) AddComment(lessonID int64, text string) (int64, error) {
	ts := now()
	res, err := s.db.Exec(`INSERT INTO comments(lesson_id, text, created_at, updated_at) VALUES(?,?,?,?)`, lessonID, text, ts, ts)
	if err != nil {
		return 0, err
	}
	s.touch()
	return res.LastInsertId()
}

func (s *Store) UpdateComment(id int64, text string) error {
	_, err := s.db.Exec(`UPDATE comments SET text=?, updated_at=? WHERE id=?`, text, now(), id)
	s.touch()
	return err
}

func (s *Store) DeleteComment(id int64) error {
	_, err := s.db.Exec(`DELETE FROM comments WHERE id=?`, id)
	s.touch()
	return err
}

// MissingLessons: lecciones que ya no están en el disco pero conservan notas o comentarios.
func (s *Store) MissingLessons() map[int64]string {
	out := map[int64]string{}
	rows, err := s.db.Query(`SELECT id, rel_path FROM lessons WHERE missing=1`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var rel string
		rows.Scan(&id, &rel)
		out[id] = rel
	}
	return out
}

// Orders: orden manual de los elementos de cada carpeta del curso (carpeta -> nombre -> posición).
func (s *Store) Orders() map[string]map[string]int {
	out := map[string]map[string]int{}
	rows, err := s.db.Query(`SELECT parent, name, pos FROM item_order`)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var p, n string
		var pos int
		rows.Scan(&p, &n, &pos)
		if out[p] == nil {
			out[p] = map[string]int{}
		}
		out[p][n] = pos
	}
	return out
}

// SetOrder guarda el orden de una carpeta; parent "*" con lista vacía borra todo el orden manual.
func (s *Store) SetOrder(parent string, names []string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if parent == "*" {
		tx.Exec(`DELETE FROM item_order`)
	} else {
		tx.Exec(`DELETE FROM item_order WHERE parent=?`, parent)
		for i, n := range names {
			tx.Exec(`INSERT OR REPLACE INTO item_order(parent, name, pos) VALUES(?,?,?)`, parent, n, i)
		}
	}
	s.touch()
	return tx.Commit()
}

func (s *Store) String() string { return fmt.Sprintf("Store(%s)", s.path) }

// BackupLoop guarda copias periódicas de los cursos con cambios.
func (l *Library) BackupLoop() {
	t := time.NewTicker(5 * time.Minute)
	for range t.C {
		for _, c := range l.Courses() {
			if st := c.Store(); st != nil && st.NeedsBackup() {
				st.Backup()
			}
		}
	}
}
