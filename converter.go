package main

import (
	"archive/zip"
	"bufio"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Conversión de vídeos no compatibles (MKV, AVI...) a MP4 usando ffmpeg.
// ffmpeg se guarda en app/ffmpeg/ del pendrive para que viaje con la app.

type convJob struct {
	CourseID   string  `json:"courseId"`
	CourseName string  `json:"courseName"`
	LessonID   int64   `json:"lessonId"`
	Name       string  `json:"name"`
	Status     string  `json:"status"` // pendiente | convirtiendo | hecho | error
	Percent    float64 `json:"percent"`
	Mode       string  `json:"mode"` // rápido (copia el vídeo) | recodificando
	Error      string  `json:"error,omitempty"`
}

type converter struct {
	mu       sync.Mutex
	jobs     []*convJob
	running  bool
	dlStatus string
	dlPct    float64
}

var conv = &converter{}

func ffmpegName() string {
	switch runtime.GOOS {
	case "windows":
		return "ffmpeg.exe"
	case "darwin":
		return "ffmpeg-mac"
	default:
		return "ffmpeg-linux"
	}
}

func (a *App) ffmpegPath() string {
	for _, p := range []string{
		filepath.Join(a.baseDir, "app", "ffmpeg", ffmpegName()),
		filepath.Join(a.baseDir, "app", "ffmpeg", "ffmpeg"),
	} {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p
		}
	}
	if p, err := exec.LookPath("ffmpeg"); err == nil {
		return p
	}
	return ""
}

func (a *App) apiConvertStatus(w http.ResponseWriter, r *http.Request) {
	conv.mu.Lock()
	defer conv.mu.Unlock()
	can := ""
	switch runtime.GOOS {
	case "windows", "darwin":
		can = runtime.GOOS
	}
	jobs := conv.jobs
	if jobs == nil {
		jobs = []*convJob{}
	}
	writeJSON(w, map[string]any{"available": a.ffmpegPath() != "", "jobs": jobs, "running": conv.running,
		"download": map[string]any{"status": conv.dlStatus, "percent": conv.dlPct, "supported": can != ""}})
}

func (a *App) apiConvert(w http.ResponseWriter, r *http.Request) {
	var b struct {
		CourseID  string  `json:"courseId"`
		LessonIDs []int64 `json:"lessonIds"`
		Clear     bool    `json:"clear"`
	}
	readJSON(r, &b)
	conv.mu.Lock()
	if b.Clear {
		var keep []*convJob
		for _, j := range conv.jobs {
			if j.Status == "pendiente" || j.Status == "convirtiendo" {
				keep = append(keep, j)
			}
		}
		conv.jobs = keep
		conv.mu.Unlock()
		a.apiConvertStatus(w, r)
		return
	}
	conv.mu.Unlock()
	if a.ffmpegPath() == "" {
		httpErr(w, 409, "Falta ffmpeg. Descárgalo desde Ajustes → Convertir vídeos.")
		return
	}
	c := a.lib.Get(b.CourseID)
	if c == nil {
		httpErr(w, 404, "Curso no encontrado")
		return
	}
	_, order, _ := c.Snapshot()
	want := map[int64]bool{}
	for _, id := range b.LessonIDs {
		want[id] = true
	}
	conv.mu.Lock()
	queued := map[string]bool{}
	for _, j := range conv.jobs {
		if j.Status == "pendiente" || j.Status == "convirtiendo" {
			queued[fmt.Sprintf("%s/%d", j.CourseID, j.LessonID)] = true
		}
	}
	n := 0
	for _, ls := range order {
		if (len(want) > 0 && !want[ls.ID]) || (len(want) == 0 && ls.Compat == "ok") || ls.ID < 0 {
			continue
		}
		if ls.Ext == "mp4" || ls.Ext == "m4v" {
			continue
		}
		if queued[fmt.Sprintf("%s/%d", c.ID, ls.ID)] {
			continue
		}
		conv.jobs = append(conv.jobs, &convJob{CourseID: c.ID, CourseName: c.Name, LessonID: ls.ID, Name: ls.Name + "." + ls.Ext, Status: "pendiente"})
		n++
	}
	start := !conv.running && n > 0
	if start {
		conv.running = true
	}
	conv.mu.Unlock()
	if start {
		go a.convertWorker()
	}
	a.apiConvertStatus(w, r)
}

func (a *App) convertWorker() {
	for {
		conv.mu.Lock()
		var job *convJob
		for _, j := range conv.jobs {
			if j.Status == "pendiente" {
				job = j
				break
			}
		}
		if job == nil {
			conv.running = false
			conv.mu.Unlock()
			return
		}
		job.Status = "convirtiendo"
		conv.mu.Unlock()
		err := a.convertOne(job)
		conv.mu.Lock()
		if err != nil {
			job.Status, job.Error = "error", err.Error()
		} else {
			job.Status, job.Percent = "hecho", 100
		}
		conv.mu.Unlock()
	}
}

var (
	reDuration = regexp.MustCompile(`Duration: (\d+):(\d+):(\d+(?:\.\d+)?)`)
	reVideo    = regexp.MustCompile(`Stream #\d+:\d+.*?: Video: (\w+)`)
	reAudio    = regexp.MustCompile(`Stream #\d+:\d+.*?: Audio: (\w+)`)
)

func (a *App) convertOne(job *convJob) error {
	c := a.lib.Get(job.CourseID)
	if c == nil {
		return fmt.Errorf("curso no encontrado")
	}
	ls := c.Lesson(job.LessonID)
	if ls == nil {
		return fmt.Errorf("lección no encontrada (¿se reescaneó?)")
	}
	src, ok := c.AbsPath(ls.Rel)
	if !ok {
		return fmt.Errorf("ruta no válida")
	}
	ff := a.ffmpegPath()
	// 1) Analizar el vídeo
	probe := exec.Command(ff, "-hide_banner", "-i", src)
	hideWindow(probe)
	info, _ := probe.CombinedOutput()
	txt := string(info)
	var dur float64
	if m := reDuration.FindStringSubmatch(txt); m != nil {
		h, _ := strconv.ParseFloat(m[1], 64)
		mi, _ := strconv.ParseFloat(m[2], 64)
		se, _ := strconv.ParseFloat(m[3], 64)
		dur = h*3600 + mi*60 + se
	}
	vcodec, acodec := "", ""
	if m := reVideo.FindStringSubmatch(txt); m != nil {
		vcodec = m[1]
	}
	if m := reAudio.FindStringSubmatch(txt); m != nil {
		acodec = m[1]
	}
	if vcodec == "" {
		return fmt.Errorf("no se pudo leer el vídeo")
	}
	dir := filepath.Dir(src)
	stem := strings.TrimSuffix(filepath.Base(src), filepath.Ext(src))
	tmp := filepath.Join(dir, "."+stem+".convirtiendo.mp4")
	args := []string{"-y", "-hide_banner", "-nostats", "-progress", "pipe:1", "-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-sn"}
	mode := "rápido"
	if vcodec == "h264" {
		args = append(args, "-c:v", "copy")
	} else {
		mode = "recodificando"
		args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p")
	}
	if acodec == "aac" || acodec == "mp3" {
		args = append(args, "-c:a", "copy")
	} else {
		args = append(args, "-c:a", "aac", "-b:a", "160k")
	}
	args = append(args, "-movflags", "+faststart", tmp)
	conv.mu.Lock()
	job.Mode = mode
	conv.mu.Unlock()
	cmd := exec.Command(ff, args...)
	hideWindow(cmd)
	out, _ := cmd.StdoutPipe()
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	sc := bufio.NewScanner(out)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "out_time_us=") || strings.HasPrefix(line, "out_time_ms=") {
			v, _ := strconv.ParseFloat(strings.SplitN(line, "=", 2)[1], 64)
			if dur > 0 {
				conv.mu.Lock()
				job.Percent = minf(99, v/1e6/dur*100)
				conv.mu.Unlock()
			}
		}
	}
	if err := cmd.Wait(); err != nil {
		os.Remove(tmp)
		e := stderr.String()
		if len(e) > 300 {
			e = e[len(e)-300:]
		}
		return fmt.Errorf("ffmpeg falló: %s", strings.TrimSpace(e))
	}
	final := filepath.Join(dir, stem+".mp4")
	if _, err := os.Stat(final); err == nil {
		final = filepath.Join(dir, stem+" (convertido).mp4")
	}
	if err := os.Rename(tmp, final); err != nil {
		return err
	}
	// El original se guarda en .originales/ (oculta) por si acaso; se puede borrar para liberar espacio.
	keep := filepath.Join(c.Dir, ".originales", filepath.FromSlash(ls.Rel))
	os.MkdirAll(filepath.Dir(keep), 0o755)
	if err := os.Rename(src, keep); err != nil {
		os.Remove(src)
	}
	c.Load() // la lección se reconoce por el nombre: conserva notas y progreso
	return nil
}

func minf(a, b float64) float64 {
	if a < b {
		return a
	}
	return b
}

var ffmpegURLs = map[string]string{
	"windows": "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
	"darwin":  "https://evermeet.cx/ffmpeg/getrelease/zip",
}

// apiFFmpegDownload descarga ffmpeg al pendrive (necesita internet una sola vez).
func (a *App) apiFFmpegDownload(w http.ResponseWriter, r *http.Request) {
	url := ffmpegURLs[runtime.GOOS]
	if url == "" {
		httpErr(w, 400, "En Linux instala ffmpeg con el gestor de paquetes (p. ej. sudo apt install ffmpeg).")
		return
	}
	conv.mu.Lock()
	if conv.dlStatus == "descargando" {
		conv.mu.Unlock()
		a.apiConvertStatus(w, r)
		return
	}
	conv.dlStatus, conv.dlPct = "descargando", 0
	conv.mu.Unlock()
	go func() {
		err := a.downloadFFmpeg(url)
		conv.mu.Lock()
		if err != nil {
			conv.dlStatus = "error: " + err.Error()
		} else {
			conv.dlStatus = "listo"
		}
		conv.mu.Unlock()
	}()
	a.apiConvertStatus(w, r)
}

func (a *App) downloadFFmpeg(url string) error {
	dir := filepath.Join(a.baseDir, "app", "ffmpeg")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmpZip := filepath.Join(dir, "descarga.zip")
	defer os.Remove(tmpZip)
	client := &http.Client{Timeout: 30 * time.Minute}
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("el servidor respondió %s", resp.Status)
	}
	f, err := os.Create(tmpZip)
	if err != nil {
		return err
	}
	total := resp.ContentLength
	var done int64
	buf := make([]byte, 256<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := f.Write(buf[:n]); werr != nil {
				f.Close()
				return werr
			}
			done += int64(n)
			if total > 0 {
				conv.mu.Lock()
				conv.dlPct = float64(done) * 100 / float64(total)
				conv.mu.Unlock()
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			f.Close()
			return rerr
		}
	}
	f.Close()
	zr, err := zip.OpenReader(tmpZip)
	if err != nil {
		return err
	}
	defer zr.Close()
	want := "ffmpeg"
	if runtime.GOOS == "windows" {
		want = "ffmpeg.exe"
	}
	for _, zf := range zr.File {
		if strings.EqualFold(filepath.Base(zf.Name), want) && !zf.FileInfo().IsDir() {
			rc, err := zf.Open()
			if err != nil {
				return err
			}
			dst := filepath.Join(dir, ffmpegName())
			out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
			if err != nil {
				rc.Close()
				return err
			}
			_, err = io.Copy(out, rc)
			out.Close()
			rc.Close()
			return err
		}
	}
	return fmt.Errorf("no se encontró ffmpeg dentro de la descarga")
}
