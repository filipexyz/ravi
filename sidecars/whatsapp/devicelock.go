package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// exitDeviceLocked is EX_TEMPFAIL: another process already holds this account's device database, so this one stops
// before it opens the database. The host treats it as a configuration problem (two runners for one account), not as a
// crash to restart.
const exitDeviceLocked = 75

// errDeviceLocked is what lockDevice returns when the lock is taken. Its text is the stable code `device_locked`.
var errDeviceLocked = errors.New("device_locked: another process holds this account's device database")

// deviceLock is an exclusive advisory lock (flock) on `device.lock`, next to the device database. whatsmeow keeps the
// Signal session state in that database; two sidecars on it would each move the ratchet and break the pairing for
// both, so the second one must not start. The lock lives as long as the open file, so a killed process frees it.
type deviceLock struct{ f *os.File }

func lockDevice(deviceDB string) (*deviceLock, error) {
	dir := filepath.Dir(deviceDB)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating state directory: %w", err)
	}
	f, err := os.OpenFile(filepath.Join(dir, "device.lock"), os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("opening device lock: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errDeviceLocked
		}
		return nil, fmt.Errorf("locking device: %w", err)
	}
	return &deviceLock{f: f}, nil
}

// Release frees the lock. Idempotent.
func (l *deviceLock) Release() {
	if l == nil || l.f == nil {
		return
	}
	_ = syscall.Flock(int(l.f.Fd()), syscall.LOCK_UN)
	_ = l.f.Close()
	l.f = nil
}
