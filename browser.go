package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// openBrowser abre la app. En modo "app" intenta una ventana sin barras (Edge/Chrome --app);
// si no hay ninguno, usa el navegador predeterminado.
func openBrowser(url, mode string) {
	if mode != "normal" {
		for _, c := range appBrowsers() {
			if _, err := os.Stat(c); err == nil || (!filepath.IsAbs(c) && lookPath(c)) {
				if runtime.GOOS == "darwin" {
					if exec.Command("open", "-na", c, "--args", "--app="+url, "--new-window").Start() == nil {
						return
					}
					continue
				}
				if exec.Command(c, "--app="+url, "--new-window").Start() == nil {
					return
				}
			}
		}
	}
	switch runtime.GOOS {
	case "windows":
		exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	case "darwin":
		exec.Command("open", url).Start()
	default:
		exec.Command("xdg-open", url).Start()
	}
}

func lookPath(name string) bool { _, err := exec.LookPath(name); return err == nil }

func appBrowsers() []string {
	switch runtime.GOOS {
	case "windows":
		pf, pf86, local := os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")
		return []string{
			filepath.Join(pf86, `Microsoft\Edge\Application\msedge.exe`),
			filepath.Join(pf, `Microsoft\Edge\Application\msedge.exe`),
			filepath.Join(pf, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(pf86, `Google\Chrome\Application\chrome.exe`),
			filepath.Join(local, `Google\Chrome\Application\chrome.exe`),
		}
	case "darwin":
		return []string{"/Applications/Google Chrome.app", "/Applications/Microsoft Edge.app", "/Applications/Brave Browser.app"}
	default:
		return []string{"google-chrome", "chromium", "chromium-browser", "microsoft-edge"}
	}
}
