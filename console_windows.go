package main

import "syscall"

// consoleUTF8 hace que la consola de Windows muestre bien las tildes.
func consoleUTF8() {
	k := syscall.NewLazyDLL("kernel32.dll")
	k.NewProc("SetConsoleOutputCP").Call(65001)
	k.NewProc("SetConsoleTitleW").Call(uintptr(unsafePtr("AulaPortatil - no cierres esta ventana")))
}
