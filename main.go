// AulaPortátil: reproductor portable de cursos en vídeo con notas, comentarios y progreso.
// Todo vive en el pendrive: la app, los cursos y una base de datos por curso.
package main

import (
	"context"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed web
var webFS embed.FS

const (
	appID       = "aulaportatil"
	appVersion  = "1.0.0"
	defaultPort = 8737
	defaultLAN  = 8738
)

type Config struct {
	Root    string `json:"root"`    // relativa a la carpeta base si está dentro de ella
	LAN     bool   `json:"lan"`     // modo servidor activado al arrancar
	LANPort int    `json:"lanPort"` // puerto para la red local
	PIN     string `json:"pin"`     // PIN opcional para acceder desde la red
	Browser string `json:"browser"` // "app" (ventana tipo app) o "normal"
}

type App struct {
	baseDir string
	cfgPath string

	mu       sync.Mutex
	cfg      Config
	lib      *Library
	localURL string
	lanSrv   *http.Server
	lanErr   string
}

func main() {
	var (
		flagBase      = flag.String("base", "", "carpeta base (raíz del pendrive)")
		flagRoot      = flag.String("cursos", "", "carpeta de cursos (sobrescribe la configuración)")
		flagServer    = flag.Bool("servidor", false, "activar modo servidor (red local) al arrancar")
		flagNoBrowser = flag.Bool("sin-navegador", false, "no abrir el navegador")
		flagPort      = flag.Int("puerto", defaultPort, "puerto local")
	)
	flag.Parse()
	consoleUTF8()

	base := *flagBase
	if base == "" {
		base = detectBaseDir()
	}
	base, _ = filepath.Abs(base)

	app := &App{baseDir: base, cfgPath: filepath.Join(base, "app", "config.json")}
	app.loadConfig()
	if *flagRoot != "" {
		app.cfg.Root = app.relToBase(*flagRoot)
	}

	// ¿Ya hay una instancia abierta? Entonces solo abrimos el navegador.
	if url, ok := findRunning(*flagPort); ok {
		fmt.Println("AulaPortatil ya está abierto en", url)
		if !*flagNoBrowser {
			openBrowser(url, app.cfg.Browser)
		}
		return
	}

	root := app.rootDir()
	fmt.Println("==============================================")
	fmt.Println(" AulaPortatil", appVersion)
	fmt.Println(" Carpeta de cursos:", root)
	fmt.Println("==============================================")
	app.lib = NewLibrary(root)
	if err := app.lib.Scan(); err != nil {
		fmt.Println("Aviso:", err)
	}

	ln, port, err := listenLocal(*flagPort)
	if err != nil {
		fmt.Println("No se pudo abrir el puerto local:", err)
		waitKey()
		os.Exit(1)
	}
	app.localURL = fmt.Sprintf("http://127.0.0.1:%d/", port)
	srv := &http.Server{Handler: app.handler(false), ReadHeaderTimeout: 15 * time.Second}
	go srv.Serve(ln)

	if *flagServer || app.cfg.LAN {
		if err := app.startLAN(); err != nil {
			fmt.Println("No se pudo activar el modo servidor:", err)
		}
	}

	fmt.Println(" Abierto en:", app.localURL)
	app.printLAN()
	fmt.Println(" Deja esta ventana abierta mientras uses la app.")
	fmt.Println(" Para salir usa el botón 'Salir' de la app o cierra esta ventana.")

	if !*flagNoBrowser {
		openBrowser(app.localURL, app.cfg.Browser)
	}

	go app.lib.BackupLoop()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	app.shutdown()
}

func (a *App) shutdown() {
	fmt.Println("Guardando y cerrando...")
	a.lib.CloseAll()
	os.Exit(0)
}

func (a *App) printLAN() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lanSrv == nil {
		return
	}
	fmt.Println(" MODO SERVIDOR activo. Desde otros dispositivos abre:")
	for _, u := range a.lanURLs() {
		fmt.Println("   ", u)
	}
}

// detectBaseDir devuelve la carpeta raíz del pendrive: la del ejecutable,
// o su carpeta padre si el ejecutable está dentro de "app".
func detectBaseDir() string {
	exe, err := os.Executable()
	if err != nil {
		wd, _ := os.Getwd()
		return wd
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		exe = r
	}
	dir := filepath.Dir(exe)
	if strings.EqualFold(filepath.Base(dir), "app") {
		return filepath.Dir(dir)
	}
	return dir
}

func (a *App) loadConfig() {
	a.cfg = Config{LANPort: defaultLAN, Browser: "app"}
	b, err := os.ReadFile(a.cfgPath)
	if err == nil {
		json.Unmarshal(b, &a.cfg)
	}
	if a.cfg.LANPort == 0 {
		a.cfg.LANPort = defaultLAN
	}
	if a.cfg.Browser == "" {
		a.cfg.Browser = "app"
	}
}

func (a *App) saveConfig() error {
	os.MkdirAll(filepath.Dir(a.cfgPath), 0o755)
	b, _ := json.MarshalIndent(a.cfg, "", "  ")
	return os.WriteFile(a.cfgPath, b, 0o644)
}

// relToBase guarda la ruta relativa al pendrive cuando está dentro de él,
// así sigue funcionando aunque cambie la letra de unidad (E:, F:...) o el punto de montaje.
func (a *App) relToBase(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return p
	}
	if rel, err := filepath.Rel(a.baseDir, abs); err == nil && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel) {
		return filepath.ToSlash(rel)
	}
	return abs
}

func (a *App) rootDir() string {
	r := a.cfg.Root
	if r == "" {
		r = "Cursos"
	}
	if !filepath.IsAbs(r) {
		r = filepath.Join(a.baseDir, filepath.FromSlash(r))
	}
	if r == filepath.Join(a.baseDir, "Cursos") {
		os.MkdirAll(r, 0o755)
	}
	return r
}

func listenLocal(port int) (net.Listener, int, error) {
	var lastErr error
	for p := port; p < port+30; p++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", p))
		if err == nil {
			return ln, p, nil
		}
		lastErr = err
	}
	return nil, 0, lastErr
}

func findRunning(port int) (string, bool) {
	c := &http.Client{Timeout: 700 * time.Millisecond}
	for p := port; p < port+3; p++ {
		url := fmt.Sprintf("http://127.0.0.1:%d/", p)
		resp, err := c.Get(url + "api/ping")
		if err != nil {
			continue
		}
		var v map[string]any
		json.NewDecoder(resp.Body).Decode(&v)
		resp.Body.Close()
		if v["app"] == appID {
			return url, true
		}
	}
	return "", false
}

func (a *App) startLAN() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lanSrv != nil {
		return nil
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", a.cfg.LANPort))
	if err != nil {
		a.lanErr = err.Error()
		return err
	}
	a.lanErr = ""
	a.lanSrv = &http.Server{Handler: a.handler(true), ReadHeaderTimeout: 15 * time.Second}
	go a.lanSrv.Serve(ln)
	return nil
}

func (a *App) stopLAN() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lanSrv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		a.lanSrv.Shutdown(ctx)
		cancel()
		a.lanSrv = nil
	}
}

// lanURLs: direcciones IPv4 privadas de este equipo (llamar con a.mu bloqueado).
func (a *App) lanURLs() []string {
	out := []string{}
	ifaces, _ := net.Interfaces()
	for _, ifc := range ifaces {
		if ifc.Flags&net.FlagUp == 0 || ifc.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, ad := range addrs {
			ipn, ok := ad.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipn.IP.To4()
			if ip == nil || !ip.IsPrivate() {
				continue
			}
			out = append(out, fmt.Sprintf("http://%s:%d/", ip.String(), a.cfg.LANPort))
		}
	}
	return out
}

func staticFS() fs.FS {
	sub, _ := fs.Sub(webFS, "web")
	return sub
}

func waitKey() {
	fmt.Println("Pulsa Intro para cerrar...")
	var s string
	fmt.Scanln(&s)
}
