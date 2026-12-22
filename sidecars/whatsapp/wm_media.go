package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

// errMediaTooLarge is what capReader returns when a file grows past its cap between the size check and the upload.
var errMediaTooLarge = errors.New("media file grew past its size cap while uploading")

// capReader reads at most max bytes and fails, instead of truncating silently, when there is more.
type capReader struct {
	r    io.Reader
	left int64
}

func (c *capReader) Read(p []byte) (int, error) {
	if c.left <= 0 {
		var one [1]byte
		if n, _ := c.r.Read(one[:]); n > 0 {
			return 0, errMediaTooLarge
		}
		return 0, io.EOF
	}
	if int64(len(p)) > c.left {
		p = p[:c.left]
	}
	n, err := c.r.Read(p)
	c.left -= int64(n)
	return n, err
}

// lookupClient returns the earlier answer for a clientId inside the dedupe window (one hour).
func (t *WMTransport) lookupClient(id string) (Sent, bool) {
	if id == "" {
		return Sent{}, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	prev, ok := t.clientSent[id]
	if ok && time.Since(prev.at) < time.Hour {
		return prev.Sent, true
	}
	return Sent{}, false
}

// rememberClient stores the answer for a clientId and drops entries past the window.
func (t *WMTransport) rememberClient(id string, out Sent) {
	if id == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.clientSent == nil {
		t.clientSent = map[string]sentEntry{}
	}
	t.clientSent[id] = sentEntry{Sent: out, at: time.Now()}
	for k, v := range t.clientSent {
		if time.Since(v.at) > time.Hour {
			delete(t.clientSent, k)
		}
	}
}

// SendMedia uploads the file at a.Path in a stream (the file is never held whole in memory) and sends it. A clientId
// makes it idempotent for an hour, like sendText.
func (t *WMTransport) SendMedia(ctx context.Context, a SendMediaArgs) (Sent, error) {
	if err := t.ready(); err != nil {
		return Sent{}, err
	}
	if prev, ok := t.lookupClient(a.ClientID); ok {
		return prev, nil
	}
	to, err := types.ParseJID(a.To)
	if err != nil {
		return Sent{}, newErr(CodeInvalidArgs, false, "invalid `to`: %v", err)
	}
	size, perr := checkMediaSource(t.cfg.MediaDir, a.Path, a.Kind)
	if perr != nil {
		return Sent{}, perr
	}
	f, err := os.Open(a.Path)
	if err != nil {
		return Sent{}, newErr(CodeInvalidArgs, false, "the media file cannot be read")
	}
	defer f.Close()
	var tmp io.ReadWriteSeeker // nil: whatsmeow uses the system temp directory
	if t.cfg.MediaDir != "" {
		tf, err := os.CreateTemp(t.cfg.MediaDir, ".upload-*")
		if err != nil {
			return Sent{}, newErr(CodeInternal, false, "creating the upload scratch file: %v", err)
		}
		defer func() { _ = tf.Close(); _ = os.Remove(tf.Name()) }()
		tmp = tf
	}
	kind := mediaKinds[a.Kind]
	up, err := t.cli.UploadReader(ctx, &capReader{r: f, left: kind.max}, tmp, kind.class)
	if err != nil {
		if errors.Is(err, errMediaTooLarge) {
			return Sent{}, newErr(CodeInvalidArgs, false, "a %s is at most %d bytes", a.Kind, kind.max)
		}
		return Sent{}, mapSendError(fmt.Errorf("uploading %d bytes: %w", size, err))
	}
	msg := buildMediaMessage(a, uploaded{URL: up.URL, DirectPath: up.DirectPath, MediaKey: up.MediaKey, EncSHA: up.FileEncSHA256,
		PlainSHA: up.FileSHA256, Length: up.FileLength, StreamingSidecar: up.StreamingSidecar})
	resp, err := t.cli.SendMessage(ctx, to, msg)
	if err != nil {
		return Sent{}, mapSendError(err)
	}
	out := Sent{MessageID: resp.ID, Timestamp: resp.Timestamp.UnixMilli()}
	t.noteSent(resp.ID, resp.Timestamp)
	t.rememberClient(a.ClientID, out)
	return out, nil
}

// mapDownloadError separates media WhatsApp no longer has or that fails its hash (permanent) from a network failure.
func mapDownloadError(err error) *ProtoError {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return newErr(CodeTimeout, true, "download timed out")
	case errors.Is(err, whatsmeow.ErrNoURLPresent):
		return newErr(CodeInvalidArgs, false, "this media has no download address")
	case errors.Is(err, whatsmeow.ErrMediaDownloadFailedWith404), errors.Is(err, whatsmeow.ErrMediaDownloadFailedWith410),
		errors.Is(err, whatsmeow.ErrMediaDownloadFailedWith403):
		return newErr(CodeInternal, false, "WhatsApp no longer has this media")
	case errors.Is(err, whatsmeow.ErrInvalidMediaSHA256), errors.Is(err, whatsmeow.ErrInvalidMediaEncSHA256),
		errors.Is(err, whatsmeow.ErrInvalidMediaHMAC), errors.Is(err, whatsmeow.ErrTooShortFile):
		return newErr(CodeInternal, false, "the downloaded media failed its integrity check")
	}
	return newErr(CodeInternal, true, "download failed: %v", err)
}

// DownloadMedia writes the media a `message` event described to a.DestPath, in a stream, through a temporary file
// that is renamed only after WhatsApp's hashes and the declared length checked out.
func (t *WMTransport) DownloadMedia(ctx context.Context, a DownloadMediaArgs) (DownloadResult, error) {
	if err := t.ready(); err != nil {
		return DownloadResult{}, err
	}
	msg, mime, declared, perr := decodeMediaRef(a.MediaRef)
	if perr != nil {
		return DownloadResult{}, perr
	}
	if declared > downloadMaxBytes {
		return DownloadResult{}, newErr(CodeInvalidArgs, false, "this media is %d bytes, the limit is %d", declared, downloadMaxBytes)
	}
	part, perr := prepareDest(t.cfg.MediaDir, a.DestPath)
	if perr != nil {
		return DownloadResult{}, perr
	}
	f, err := os.OpenFile(part, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return DownloadResult{}, newErr(CodeInvalidArgs, false, "destPath cannot be written")
	}
	done := false
	defer func() {
		if !done {
			_ = f.Close()
			_ = os.Remove(part)
		}
	}()
	if err := t.cli.DownloadToFile(ctx, msg, f); err != nil {
		return DownloadResult{}, mapDownloadError(err)
	}
	st, err := f.Stat()
	if err != nil {
		return DownloadResult{}, newErr(CodeInternal, true, "reading the downloaded file: %v", err)
	}
	if st.Size() > downloadMaxBytes || (declared > 0 && uint64(st.Size()) != declared) {
		return DownloadResult{}, newErr(CodeInternal, false, "the downloaded media has %d bytes, WhatsApp declared %d", st.Size(), declared)
	}
	if err := f.Close(); err != nil {
		return DownloadResult{}, newErr(CodeInternal, true, "closing the downloaded file: %v", err)
	}
	if err := os.Rename(part, a.DestPath); err != nil {
		return DownloadResult{}, newErr(CodeInternal, true, "placing the downloaded file: %v", err)
	}
	done = true
	return DownloadResult{Path: a.DestPath, Bytes: st.Size(), MimeType: mime}, nil
}
