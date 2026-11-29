package main

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode"
)

// Compatibilidad de formato: "ok" funciona en todas partes (MP4/H.264),
// "parcial" puede fallar en iPhone/iPad/Apple TV, "no" solo en algunos navegadores de escritorio.
var videoExts = map[string]string{
	".mp4": "ok", ".m4v": "ok", ".mov": "ok",
	".webm": "parcial", ".3gp": "parcial",
	".mkv": "no", ".avi": "no", ".wmv": "no", ".flv": "no", ".mpg": "no", ".mpeg": "no",
	".ts": "no", ".m2ts": "no", ".mts": "no", ".ogv": "no", ".vob": "no", ".divx": "no",
}

var ignoredFiles = map[string]bool{
	"thumbs.db": true, "desktop.ini": true, "$recycle.bin": true,
	"system volume information": true, "__macosx": true,
}

const dbFileName = ".curso.db"
const backupDirName = ".curso-backups"

type Sub struct {
	Label string `json:"label"`
	Lang  string `json:"lang"`
	Rel   string `json:"-"`
}

type Lesson struct {
	ID     int64  `json:"id"`
	Name   string `json:"name"`
	Rel    string `json:"rel"`
	Ext    string `json:"ext"`
	Size   int64  `json:"size"`
	Compat string `json:"compat"`
	Subs   []Sub  `json:"subs"`
	Module string `json:"module"`
}

type Material struct {
	Name string `json:"name"`
	Rel  string `json:"rel"`
	Size int64  `json:"size"`
}

type Item struct {
	Type     string    `json:"type"` // dir | lesson | material
	Key      string    `json:"key"`
	Dir      *Node     `json:"dir,omitempty"`
	Lesson   *Lesson   `json:"lesson,omitempty"`
	Material *Material `json:"material,omitempty"`
	sortKey  string
}

type Node struct {
	Name  string  `json:"name"`
	Rel   string  `json:"rel"`
	Items []*Item `json:"items"`
	count int
}

type Course struct {
	UUID   string
	Key    string
	ID     string
	Name   string
	Dir    string
	IsRoot bool

	mu     sync.Mutex
	store  *Store
	busy   bool // copiando/moviendo: base de datos cerrada, no se reabre
	Err    string
	Tree   *Node
	Order  []*Lesson
	ByID   map[int64]*Lesson
	byRel  map[string]*Lesson
}

// Source es una carpeta añadida a la app: una "biblioteca" (cada subcarpeta es un curso)
// o un "curso" suelto.
type Source struct {
	Path string `json:"path"`
	Kind string `json:"kind"` // biblioteca | curso
	Key  string `json:"key"`  // ruta tal como se guarda en la configuración
}

type Library struct {
	mu      sync.RWMutex
	sources []Source
	keyOf   func(string) string // ruta absoluta -> clave estable (relativa al pendrive si se puede)
	courses map[string]*Course
	order   []*Course
	custom  []string // orden manual de cursos (claves)
	err     string
}

func NewLibrary(sources []Source, custom []string, keyOf func(string) string) *Library {
	return &Library{sources: sources, custom: custom, keyOf: keyOf, courses: map[string]*Course{}}
}

func courseID(name string) string {
	h := sha1.Sum([]byte(name))
	return hex.EncodeToString(h[:6])
}

func hiddenName(n string) bool {
	return strings.HasPrefix(n, ".") || ignoredFiles[strings.ToLower(n)]
}

// Scan recorre todas las carpetas añadidas. En una biblioteca cada subcarpeta con vídeos es un curso
// (y si hay vídeos sueltos, la propia carpeta cuenta como un curso más).
func (l *Library) Scan() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	old := l.courses
	l.courses = map[string]*Course{}
	l.order = nil
	var errs []string
	add := func(dir, name string, isRoot bool) {
		key := l.keyOf(dir)
		if isRoot {
			key += "#raiz"
		}
		id := courseID(key)
		if _, dup := l.courses[id]; dup {
			return
		}
		c := old[id]
		if c == nil {
			c = &Course{ID: id, Key: key, Name: name, Dir: dir, IsRoot: isRoot}
		}
		l.courses[id] = c
		l.order = append(l.order, c)
	}
	for _, src := range l.sources {
		fi, err := os.Stat(src.Path)
		if err != nil || !fi.IsDir() {
			errs = append(errs, fmt.Sprintf("No se encuentra la carpeta %q (¿está conectado el disco?)", src.Path))
			continue
		}
		if src.Kind == "curso" {
			add(src.Path, filepath.Base(src.Path), false)
			continue
		}
		entries, _ := os.ReadDir(src.Path)
		loose := false
		for _, e := range entries {
			if hiddenName(e.Name()) {
				continue
			}
			if e.IsDir() {
				dir := filepath.Join(src.Path, e.Name())
				if hasVideos(dir, 0) {
					add(dir, e.Name(), false)
				}
			} else if _, ok := videoExts[strings.ToLower(filepath.Ext(e.Name()))]; ok {
				loose = true
			}
		}
		if loose {
			add(src.Path, filepath.Base(src.Path), true)
		}
	}
	l.err = strings.Join(errs, " · ")
	l.sortCourses()
	for id, c := range old {
		if _, ok := l.courses[id]; !ok {
			c.Close()
		}
	}
	for _, c := range l.order {
		c.Load()
	}
	l.sortCourses()
	l.transferMoved()
	return nil
}

// transferMoved: si un vídeo se movió de un curso a otro, su lección aparece como nueva en el
// destino y como desaparecida en el origen. Se reconoce por nombre y tamaño y se trasladan
// sus notas, comentarios y progreso.
func (l *Library) transferMoved() {
	type cand struct {
		c  *Course
		id int64
	}
	missing := map[string][]cand{}
	for _, c := range l.order {
		if c.store == nil {
			continue
		}
		for _, m := range c.store.missingDetailed() {
			if m.Size > 64<<10 {
				k := fmt.Sprintf("%s|%d", foldText(m.Name), m.Size)
				missing[k] = append(missing[k], cand{c, m.ID})
			}
		}
	}
	if len(missing) == 0 {
		return
	}
	moved := 0
	for _, c := range l.order {
		if c.store == nil || len(c.store.NewLessons) == 0 {
			continue
		}
		newSet := map[int64]bool{}
		for _, id := range c.store.NewLessons {
			newSet[id] = true
		}
		for _, ls := range c.Order {
			if !newSet[ls.ID] {
				continue
			}
			k := fmt.Sprintf("%s|%d", foldText(path.Base(ls.Rel)), ls.Size)
			cs := missing[k]
			if len(cs) != 1 || cs[0].c == c {
				continue
			}
			if cs[0].c.store.TransferLesson(cs[0].id, c.store, ls.ID) == nil {
				moved++
				delete(missing, k)
			}
		}
		c.store.NewLessons = nil
	}
	if moved > 0 {
		fmt.Printf(" %d lección(es) movidas entre cursos: sus notas se han trasladado.\n", moved)
	}
}

// sortCourses aplica el orden manual; los cursos nuevos van al final en orden natural.
func (l *Library) sortCourses() {
	pos := map[string]int{}
	for i, k := range l.custom {
		pos[k] = i
	}
	key := func(c *Course) string {
		if c.UUID != "" {
			return c.UUID
		}
		return c.Key
	}
	sort.SliceStable(l.order, func(i, j int) bool {
		a, b := l.order[i], l.order[j]
		pa, oka := pos[key(a)]
		pb, okb := pos[key(b)]
		if !oka {
			pa, oka = pos[a.Key]
		}
		if !okb {
			pb, okb = pos[b.Key]
		}
		if oka && okb {
			return pa < pb
		}
		if oka != okb {
			return oka
		}
		return naturalLess(a.Name, b.Name)
	})
}

func (l *Library) SetCourseOrder(ids []string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var keys []string
	for _, id := range ids {
		if c := l.courses[id]; c != nil {
			if c.UUID != "" {
				keys = append(keys, c.UUID)
			} else {
				keys = append(keys, c.Key)
			}
		}
	}
	l.custom = keys
	l.sortCourses()
	return keys
}

func (l *Library) Courses() []*Course {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return append([]*Course(nil), l.order...)
}

func (l *Library) Get(id string) *Course {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.courses[id]
}

func (l *Library) Sources() []Source {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return append([]Source(nil), l.sources...)
}

func (l *Library) SetSources(src []Source) error {
	l.mu.Lock()
	l.sources = src
	l.mu.Unlock()
	return l.Scan()
}

func (l *Library) CloseAll() {
	l.mu.RLock()
	defer l.mu.RUnlock()
	for _, c := range l.order {
		c.Close()
	}
}

func hasVideos(dir string, depth int) bool {
	if depth > 8 {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		if hiddenName(e.Name()) {
			continue
		}
		if !e.IsDir() {
			if _, ok := videoExts[strings.ToLower(filepath.Ext(e.Name()))]; ok {
				return true
			}
		}
	}
	for _, e := range entries {
		if e.IsDir() && !hiddenName(e.Name()) && hasVideos(filepath.Join(dir, e.Name()), depth+1) {
			return true
		}
	}
	return false
}

// Load escanea los ficheros del curso y sincroniza su base de datos.
func (c *Course) Load() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.store == nil && !c.busy {
		st, err := OpenStore(c.Dir, c.Name)
		if err != nil {
			c.Err = "No se pudo abrir la base de datos del curso (¿pendrive en solo lectura?): " + err.Error()
		} else {
			c.store = st
			c.Err = ""
		}
	}
	var orders map[string]map[string]int
	if c.store != nil {
		orders = c.store.Orders()
	}
	c.Tree = scanNode(c.Dir, "", c.Name, !c.IsRoot, 0, orders)
	c.Order = nil
	flatten(c.Tree, "", &c.Order)
	c.byRel = map[string]*Lesson{}
	for _, ls := range c.Order {
		c.byRel[ls.Rel] = ls
	}
	c.ByID = map[int64]*Lesson{}
	if c.store != nil {
		c.UUID = c.store.UUID
	}
	if c.store == nil {
		for i, ls := range c.Order { // ids temporales para poder reproducir igualmente
			ls.ID = int64(-(i + 1))
			c.ByID[ls.ID] = ls
		}
		return
	}
	if err := c.store.SyncLessons(c.Order); err != nil {
		c.Err = "Error sincronizando lecciones: " + err.Error()
	}
	for _, ls := range c.Order {
		c.ByID[ls.ID] = ls
	}
}

func (c *Course) Store() *Store {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.busy {
		return nil
	}
	return c.store
}

// SetBusy cierra la base de datos del curso mientras se copia o se mueve, para que la copia
// sea exacta y no se escriba nada nuevo en el origen. Al terminar se vuelve a abrir.
func (c *Course) SetBusy(b bool) {
	c.mu.Lock()
	c.busy = b
	if b && c.store != nil {
		c.store.Close()
		c.store = nil
	}
	c.mu.Unlock()
}

func (c *Course) Lesson(id int64) *Lesson {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ByID[id]
}

func (c *Course) Snapshot() (*Node, []*Lesson, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.Tree, append([]*Lesson(nil), c.Order...), c.Err
}

func (c *Course) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.store != nil {
		c.store.Close()
		c.store = nil
	}
}

// AbsPath convierte una ruta relativa del curso en absoluta comprobando que no se salga de él.
func (c *Course) AbsPath(rel string) (string, bool) {
	clean := path.Clean("/" + filepath.ToSlash(rel))
	if strings.Contains(clean, "..") {
		return "", false
	}
	return filepath.Join(c.Dir, filepath.FromSlash(strings.TrimPrefix(clean, "/"))), true
}

func scanNode(abs, rel, name string, recursive bool, depth int, orders map[string]map[string]int) *Node {
	n := &Node{Name: name, Rel: rel}
	entries, err := os.ReadDir(abs)
	if err != nil {
		return n
	}
	var subs []string
	type vid struct {
		item *Item
		stem string
	}
	var vids []vid
	for _, e := range entries {
		nm := e.Name()
		if hiddenName(nm) {
			continue
		}
		r := nm
		if rel != "" {
			r = rel + "/" + nm
		}
		if e.IsDir() {
			if recursive && depth < 12 {
				child := scanNode(filepath.Join(abs, nm), r, nm, true, depth+1, orders)
				if child.count > 0 {
					n.Items = append(n.Items, &Item{Type: "dir", Dir: child, sortKey: nm})
					n.count += child.count
				}
			}
			continue
		}
		ext := strings.ToLower(filepath.Ext(nm))
		info, _ := e.Info()
		var size int64
		if info != nil {
			size = info.Size()
		}
		if compat, ok := videoExts[ext]; ok {
			stem := strings.TrimSuffix(nm, filepath.Ext(nm))
			it := &Item{Type: "lesson", sortKey: nm, Lesson: &Lesson{Name: prettyName(stem), Rel: r, Ext: strings.TrimPrefix(ext, "."), Size: size, Compat: compat}}
			vids = append(vids, vid{it, stem})
			n.Items = append(n.Items, it)
			n.count++
			continue
		}
		if ext == ".srt" || ext == ".vtt" {
			subs = append(subs, nm)
			continue
		}
		if strings.HasSuffix(strings.ToLower(nm), ".db") || strings.HasSuffix(strings.ToLower(nm), ".db-journal") {
			continue
		}
		n.Items = append(n.Items, &Item{Type: "material", sortKey: nm, Material: &Material{Name: nm, Rel: r, Size: size}})
		n.count++
	}
	// Subtítulos: "video.srt", "video.es.srt", "video.English.vtt"...
	for _, s := range subs {
		sstem := strings.TrimSuffix(s, filepath.Ext(s))
		var best *vid
		for i := range vids {
			v := &vids[i]
			if sstem == v.stem || strings.HasPrefix(sstem, v.stem+".") || strings.HasPrefix(sstem, v.stem+"_") || strings.HasPrefix(sstem, v.stem+" ") {
				if best == nil || len(v.stem) > len(best.stem) {
					best = v
				}
			}
		}
		if best == nil {
			continue
		}
		lang := strings.Trim(strings.TrimPrefix(sstem, best.stem), "._ ")
		label := lang
		if label == "" {
			label = "Subtítulos"
		}
		r := s
		if rel != "" {
			r = rel + "/" + s
		}
		best.item.Lesson.Subs = append(best.item.Lesson.Subs, Sub{Label: label, Lang: lang, Rel: r})
	}
	sort.SliceStable(n.Items, func(i, j int) bool { return naturalLess(n.Items[i].sortKey, n.Items[j].sortKey) })
	// Orden manual (arrastrar y soltar) guardado en la base de datos del curso.
	if pos := orders[rel]; len(pos) > 0 {
		sort.SliceStable(n.Items, func(i, j int) bool {
			pi, oki := pos[n.Items[i].sortKey]
			pj, okj := pos[n.Items[j].sortKey]
			if oki && okj {
				return pi < pj
			}
			return oki && !okj
		})
	}
	for _, it := range n.Items {
		it.Key = it.sortKey
	}
	return n
}

func flatten(n *Node, module string, out *[]*Lesson) {
	for _, it := range n.Items {
		switch it.Type {
		case "lesson":
			it.Lesson.Module = module
			*out = append(*out, it.Lesson)
		case "dir":
			m := it.Dir.Name
			if module != "" {
				m = module + " › " + it.Dir.Name
			}
			flatten(it.Dir, m, out)
		}
	}
}

func prettyName(stem string) string {
	s := strings.ReplaceAll(stem, "_", " ")
	return strings.TrimSpace(s)
}

// naturalLess ordena "2 - Intro" antes que "10 - Final" y sin distinguir mayúsculas ni tildes.
func naturalLess(a, b string) bool {
	a, b = foldText(a), foldText(b)
	ra, rb := []rune(a), []rune(b)
	i, j := 0, 0
	for i < len(ra) && j < len(rb) {
		if unicode.IsDigit(ra[i]) && unicode.IsDigit(rb[j]) {
			si := i
			for i < len(ra) && unicode.IsDigit(ra[i]) {
				i++
			}
			sj := j
			for j < len(rb) && unicode.IsDigit(rb[j]) {
				j++
			}
			na := strings.TrimLeft(string(ra[si:i]), "0")
			nb := strings.TrimLeft(string(rb[sj:j]), "0")
			if len(na) != len(nb) {
				return len(na) < len(nb)
			}
			if na != nb {
				return na < nb
			}
			continue
		}
		if ra[i] != rb[j] {
			return ra[i] < rb[j]
		}
		i++
		j++
	}
	return len(ra)-i < len(rb)-j
}

var foldReplacer = strings.NewReplacer(
	"á", "a", "à", "a", "ä", "a", "â", "a", "ã", "a", "å", "a",
	"é", "e", "è", "e", "ë", "e", "ê", "e",
	"í", "i", "ì", "i", "ï", "i", "î", "i",
	"ó", "o", "ò", "o", "ö", "o", "ô", "o", "õ", "o",
	"ú", "u", "ù", "u", "ü", "u", "û", "u",
	"ñ", "n", "ç", "c",
	// formas descompuestas (nombres creados en Mac)
	"́", "", "̀", "", "̈", "", "̂", "", "̃", "", "̧", "",
)

// foldText: minúsculas y sin tildes, para buscar "cancion" y encontrar "Canción".
func foldText(s string) string {
	return foldReplacer.Replace(strings.ToLower(s))
}
