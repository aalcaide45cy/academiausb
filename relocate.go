package main

import (
	"fmt"
	"os"
	"path/filepath"
)

// rememberCourseIDs guarda en la configuración el identificador de cada curso añadido,
// para poder encontrarlo aunque luego se mueva o se renombre su carpeta.
func (a *App) rememberCourseIDs() {
	byDir := map[string]string{}
	for _, c := range a.lib.Courses() {
		if c.UUID != "" {
			byDir[filepath.Clean(c.Dir)] = c.UUID
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	changed := false
	for i, sc := range a.cfg.Sources {
		if sc.Kind != "curso" {
			continue
		}
		p := a.absPath(sc.Path)
		if id := byDir[filepath.Clean(p)]; id != "" && id != sc.ID {
			a.cfg.Sources[i].ID = id
			changed = true
		}
	}
	if changed {
		a.saveConfig()
	}
}

func (a *App) absPath(p string) string {
	if !filepath.IsAbs(p) {
		return filepath.Join(a.baseDir, filepath.FromSlash(p))
	}
	return p
}

// relocateSources busca los cursos cuya carpeta ya no está donde estaba (movida o renombrada)
// reconociéndolos por el identificador guardado en su .curso.db. Devuelve true si cambió algo.
func (a *App) relocateSources() bool {
	a.mu.Lock()
	var lost []int
	roots := map[string]bool{a.baseDir: true}
	for i, sc := range a.cfg.Sources {
		p := a.absPath(sc.Path)
		if _, err := os.Stat(p); err != nil {
			if sc.Kind == "curso" && sc.ID != "" {
				lost = append(lost, i)
			}
			// buscar desde la carpeta más cercana que siga existiendo
			for q := filepath.Dir(p); q != filepath.Dir(q); q = filepath.Dir(q) {
				if _, err := os.Stat(q); err == nil {
					roots[q] = true
					roots[filepath.Dir(q)] = true // también carpetas hermanas (p. ej. si se movió a otra carpeta al lado)
					break
				}
			}
		} else {
			roots[filepath.Dir(p)] = true
		}
	}
	a.mu.Unlock()
	if len(lost) == 0 {
		return false
	}
	found := map[string]string{} // uuid -> carpeta
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if depth > 4 {
			return
		}
		if fi, err := os.Stat(filepath.Join(dir, dbFileName)); err == nil && !fi.IsDir() {
			if u := ReadCourseUUID(filepath.Join(dir, dbFileName)); u != "" {
				if _, dup := found[u]; !dup {
					found[u] = dir
				}
			}
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			if e.IsDir() && !hiddenName(e.Name()) {
				walk(filepath.Join(dir, e.Name()), depth+1)
			}
		}
	}
	for r := range roots {
		walk(r, 0)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	changed := false
	for _, i := range lost {
		sc := a.cfg.Sources[i]
		if dir, ok := found[sc.ID]; ok {
			fmt.Println(" Curso movido encontrado:", dir)
			a.cfg.Sources[i].Path = a.relToBase(dir)
			changed = true
		}
	}
	if changed {
		a.saveConfig()
	}
	return changed
}
