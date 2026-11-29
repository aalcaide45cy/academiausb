package main

import (
	_ "embed"
	"syscall"
	"unsafe"

	"fyne.io/systray"
)

//go:embed icon.ico
var trayIcon []byte

// runUI en Windows: sin ventana negra; un icono junto al reloj permite abrir, activar el
// modo servidor y salir.
func runUI(a *App) {
	systray.Run(func() {
		systray.SetIcon(trayIcon)
		systray.SetTitle("AulaPortátil")
		systray.SetTooltip("AulaPortátil – clic derecho para opciones")
		mOpen := systray.AddMenuItem("Abrir AulaPortátil", "Abrir la ventana de la app")
		mLAN := systray.AddMenuItemCheckbox("Modo servidor (iPhone, iPad, Apple TV)", "Compartir en la red local", a.lanOn())
		systray.AddSeparator()
		mQuit := systray.AddMenuItem("Salir", "Guardar y cerrar")
		systray.SetOnTapped(func() { openBrowser(a.localURL, a.cfg.Browser) })
		go func() {
			for {
				select {
				case <-mOpen.ClickedCh:
					openBrowser(a.localURL, a.cfg.Browser)
				case <-mLAN.ClickedCh:
					if a.lanOn() {
						a.stopLAN()
						a.setLANCfg(false)
						mLAN.Uncheck()
					} else if err := a.startLAN(); err == nil {
						a.setLANCfg(true)
						mLAN.Check()
						openBrowser(a.localURL+"#/ajustes", a.cfg.Browser)
					} else {
						messageBox("No se pudo activar el modo servidor: " + err.Error())
					}
				case <-mQuit.ClickedCh:
					systray.Quit()
				}
			}
		}()
	}, func() { a.shutdown() })
}

func messageBox(msg string) {
	t, _ := syscall.UTF16PtrFromString("AulaPortátil")
	m, _ := syscall.UTF16PtrFromString(msg)
	syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x40)
}
