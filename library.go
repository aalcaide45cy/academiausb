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
	ID     string
	Name   string
	Dir    string
	IsRoot bool

	mu     sync.Mutex
	store  *Store
	Err    string
	Tree   *Node
	Order  []*Lesson
	ByID   map[int64]*Lesson
	byRel  map[string]*Lesson
}

type Library struct {
	mu      sync.RWMutex
	root    string
	courses map[string]*Course
	order   []*Course
	err     string
}

func NewLibrary(root string) *Library {
	return &Library{root: root, courses: map[string]*Course{}}
}

func courseID(name string) string {
	h := sha1.Sum([]byte(name))
	return hex.EncodeToString(h[:6])
}

func hiddenName(n string) bool {
	return strings.HasPrefix(n, ".") || ignoredFiles[strings.ToLower(n)]
}

// Scan recorre la carpeta raíz: cada subcarpeta con vídeos es un curso.
// Si hay vídeos sueltos en la raíz, la propia raíz cuenta como un curso más.
func (l *Library) Scan() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	old := l.courses
	l.courses = map[string]*Course{}
	l.order = nil
	l.err = ""

	entries, err := os.ReadDir(l.root)
	if err != nil {
		l.err = fmt.Sprintf("No se puede leer la carpeta de cursos %q: %v", l.root, err)
		return fmt.Errorf("%s", l.err)
	}
	looseVideos := false
	for _, e := range entries {
		if hiddenName(e.Name()) {
			continue
		}
		if e.IsDir() {
			dir := filepath.Join(l.root, e.Name())
			if !hasVideos(dir, 0) {
				continue
			}
			id := courseID(e.Name())
			c := old[id]
			if c == nil {
				c = &Course{ID: id, Name: e.Name(), Dir: dir}
			}
			l.courses[id] = c
			l.order = append(l.order, c)
		} else if _, ok := videoExts[strings.ToLower(filepath.Ext(e.Name()))]; ok {
			looseVideos = true
		}
	}
	if looseVideos {
		c := old["raiz"]
		if c == nil {
			c = &Course{ID: "raiz", Name: filepath.Base(l.root), Dir: l.root, IsRoot: true}
		}
		l.courses["raiz"] = c
		l.order = append(l.order, c)
	}
	sort.SliceStable(l.order, func(i, j int) bool { return naturalLess(l.order[i].Name, l.order[j].Name) })
	for id, c := range old {
		if _, ok := l.courses[id]; !ok {
			c.Close()
		}
	}
	for _, c := range l.order {
		c.Load()
	}
	return nil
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

func (l *Library) Root() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.root
}

func (l *Library) SetRoot(root string) error {
	l.CloseAll()
	l.mu.Lock()
	l.root = root
	l.courses = map[string]*Course{}
	l.order = nil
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
	c.Tree = scanNode(c.Dir, "", c.Name, !c.IsRoot, 0)
	c.Order = nil
	flatten(c.Tree, "", &c.Order)
	c.byRel = map[string]*Lesson{}
	for _, ls := range c.Order {
		c.byRel[ls.Rel] = ls
	}
	if c.store == nil {
		st, err := OpenStore(c.Dir, c.Name)
		if err != nil {
			c.Err = "No se pudo abrir la base de datos del curso (¿pendrive en solo lectura?): " + err.Error()
			c.ByID = map[int64]*Lesson{}
			for i, ls := range c.Order { // ids temporales para poder reproducir igualmente
				ls.ID = int64(-(i + 1))
				c.ByID[ls.ID] = ls
			}
			return
		}
		c.store = st
		c.Err = ""
	}
	if err := c.store.SyncLessons(c.Order); err != nil {
		c.Err = "Error sincronizando lecciones: " + err.Error()
	}
	c.ByID = map[int64]*Lesson{}
	for _, ls := range c.Order {
		c.ByID[ls.ID] = ls
	}
}

func (c *Course) Store() *Store {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.store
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

func scanNode(abs, rel, name string, recursive bool, depth int) *Node {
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
				child := scanNode(filepath.Join(abs, nm), r, nm, true, depth+1)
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
