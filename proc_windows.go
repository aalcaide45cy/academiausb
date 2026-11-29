package main

import (
	"os/exec"
	"syscall"
)

// hideWindow evita que ffmpeg abra una ventana negra en Windows.
func hideWindow(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}
