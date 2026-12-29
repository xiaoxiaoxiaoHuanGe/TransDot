//go:build !windows

package main

// Non-Windows builds are used only for portable unit tests.
func hasSpace(string, int64) bool { return true }
