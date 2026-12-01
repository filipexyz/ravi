package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestDeviceLockIsExclusivePerDeviceDatabase(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "main", "device.db")

	first, err := lockDevice(db)
	if err != nil {
		t.Fatalf("first lock: %v", err)
	}
	if _, err := lockDevice(db); !errors.Is(err, errDeviceLocked) {
		t.Fatalf("a second lock on the same device must fail with device_locked, got %v", err)
	}

	// Another account's directory is independent.
	other, err := lockDevice(filepath.Join(dir, "other", "device.db"))
	if err != nil {
		t.Fatalf("a different account must lock: %v", err)
	}
	other.Release()

	first.Release()
	first.Release() // idempotent
	again, err := lockDevice(db)
	if err != nil {
		t.Fatalf("the lock must be free after Release: %v", err)
	}
	again.Release()
}

func TestDeviceLockFileIsPrivateAndErrorCodeIsStable(t *testing.T) {
	db := filepath.Join(t.TempDir(), "main", "device.db")
	lock, err := lockDevice(db)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	info, err := os.Stat(filepath.Join(filepath.Dir(db), "device.lock"))
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("device.lock mode = %o, want 600", mode)
	}
	if got := errDeviceLocked.Error(); len(got) < 13 || got[:13] != "device_locked" {
		t.Fatalf("the error text must start with the stable code, got %q", got)
	}
	if exitDeviceLocked != 75 {
		t.Fatalf("exit code = %d, the host expects 75", exitDeviceLocked)
	}
}
