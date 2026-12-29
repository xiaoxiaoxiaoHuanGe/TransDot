package main

import (
	"syscall"
	"unsafe"
)

func hasSpace(dir string, needed int64) bool {
	p, e := syscall.UTF16PtrFromString(dir)
	if e != nil {
		return false
	}
	var free uint64
	ok, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetDiskFreeSpaceExW").Call(uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(&free)), 0, 0)
	return ok != 0 && free > uint64(needed)+4*1024*1024
}
