package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

// mediaKinds are the schema's `kind` values for sendMedia, with the whatsmeow media class they upload as and the
// largest file the sidecar sends. The caps are ours: they keep a bad path from turning into a huge upload, and they
// sit under what WhatsApp accepts for each kind. A sticker is an image to the upload, and a voice note is audio.
var mediaKinds = map[string]struct {
	class whatsmeow.MediaType
	max   int64
}{
	"image":    {whatsmeow.MediaImage, 16 << 20},
	"video":    {whatsmeow.MediaVideo, 64 << 20},
	"audio":    {whatsmeow.MediaAudio, 16 << 20},
	"voice":    {whatsmeow.MediaAudio, 16 << 20},
	"document": {whatsmeow.MediaDocument, 100 << 20},
	"sticker":  {whatsmeow.MediaImage, 1 << 20},
}

// downloadMaxBytes bounds what downloadMedia writes, whatever the kind (the largest send cap).
const downloadMaxBytes = 100 << 20

// validateSendMedia checks the arguments of sendMedia that need no file system and no client.
func validateSendMedia(a SendMediaArgs) *ProtoError {
	bad := func(format string, args ...any) *ProtoError { return newErr(CodeInvalidArgs, false, format, args...) }
	if !validJID(a.To) {
		return bad("sendMedia needs a valid `to`")
	}
	if _, ok := mediaKinds[a.Kind]; !ok {
		return bad("kind must be image, video, audio, voice, document or sticker")
	}
	if !filepath.IsAbs(a.Path) {
		return bad("path must be absolute")
	}
	if len(a.MimeType) < 3 || overChars(a.MimeType, 127) || !strings.Contains(a.MimeType, "/") {
		return bad("mimeType must look like type/subtype")
	}
	if overChars(a.Caption, 65536) || overChars(a.FileName, 255) {
		return bad("caption is at most 65536 characters and fileName at most 255")
	}
	if a.Caption != "" && (a.Kind == "audio" || a.Kind == "voice" || a.Kind == "sticker") {
		return bad("a %s carries no caption", a.Kind)
	}
	if a.FileName != "" && a.Kind != "document" {
		return bad("fileName only applies to a document")
	}
	if a.QuotedID != "" && !validMessageID(a.QuotedID) {
		return bad("quotedId must be a message id")
	}
	if overChars(a.ClientID, 64) {
		return bad("clientId is at most 64 characters")
	}
	return nil
}

// insideDir reports whether path, after resolving symlinks, lies inside dir. An empty dir means no restriction.
func insideDir(dir, path string) bool {
	if dir == "" {
		return true
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return false
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(root, real)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// checkMediaSource refuses a path that is not a regular file inside the media directory, or a file over the cap of
// its kind, and returns the size. The file is opened by the caller afterwards.
func checkMediaSource(mediaDir, path, kind string) (int64, *ProtoError) {
	st, err := os.Stat(path)
	if err != nil {
		return 0, newErr(CodeInvalidArgs, false, "the media file cannot be read")
	}
	if !st.Mode().IsRegular() {
		return 0, newErr(CodeInvalidArgs, false, "path is not a regular file")
	}
	if !insideDir(mediaDir, path) {
		return 0, newErr(CodeInvalidArgs, false, "path is outside the media directory")
	}
	if st.Size() == 0 {
		return 0, newErr(CodeInvalidArgs, false, "the media file is empty")
	}
	if max := mediaKinds[kind].max; st.Size() > max {
		return 0, newErr(CodeInvalidArgs, false, "a %s is at most %d bytes, this file has %d", kind, max, st.Size())
	}
	return st.Size(), nil
}

// uploaded is what whatsmeow reports about a file it just uploaded.
type uploaded struct {
	URL, DirectPath            string
	MediaKey, EncSHA, PlainSHA []byte
	Length                     uint64
	StreamingSidecar           []byte
}

// buildMediaMessage builds the WhatsApp message for an uploaded file. A voice note is an audio message with PTT set
// and an Opus mime; the quoted id travels as a reference only, like in sendText.
func buildMediaMessage(a SendMediaArgs, up uploaded) *waE2E.Message {
	mime := a.MimeType
	if a.Kind == "voice" && strings.EqualFold(mime, "audio/ogg") {
		mime = "audio/ogg; codecs=opus"
	}
	var ci *waE2E.ContextInfo
	if a.QuotedID != "" {
		ci = &waE2E.ContextInfo{StanzaID: proto.String(a.QuotedID)}
	}
	url, path, key, enc, plain, length := proto.String(up.URL), proto.String(up.DirectPath), up.MediaKey, up.EncSHA, up.PlainSHA, proto.Uint64(up.Length)
	opt := func(s string) *string {
		if s == "" {
			return nil
		}
		return proto.String(s)
	}
	switch a.Kind {
	case "image":
		return &waE2E.Message{ImageMessage: &waE2E.ImageMessage{URL: url, DirectPath: path, MediaKey: key, Mimetype: proto.String(mime),
			FileEncSHA256: enc, FileSHA256: plain, FileLength: length, Caption: opt(a.Caption), ContextInfo: ci}}
	case "video":
		return &waE2E.Message{VideoMessage: &waE2E.VideoMessage{URL: url, DirectPath: path, MediaKey: key, Mimetype: proto.String(mime),
			FileEncSHA256: enc, FileSHA256: plain, FileLength: length, Caption: opt(a.Caption), ContextInfo: ci, StreamingSidecar: up.StreamingSidecar}}
	case "audio", "voice":
		return &waE2E.Message{AudioMessage: &waE2E.AudioMessage{URL: url, DirectPath: path, MediaKey: key, Mimetype: proto.String(mime),
			FileEncSHA256: enc, FileSHA256: plain, FileLength: length, PTT: proto.Bool(a.Kind == "voice"), ContextInfo: ci}}
	case "sticker":
		return &waE2E.Message{StickerMessage: &waE2E.StickerMessage{URL: url, DirectPath: path, MediaKey: key, Mimetype: proto.String(mime),
			FileEncSHA256: enc, FileSHA256: plain, FileLength: length, ContextInfo: ci}}
	default: // document
		return &waE2E.Message{DocumentMessage: &waE2E.DocumentMessage{URL: url, DirectPath: path, MediaKey: key, Mimetype: proto.String(mime),
			FileEncSHA256: enc, FileSHA256: plain, FileLength: length, Caption: opt(a.Caption), FileName: opt(a.FileName),
			Title: opt(a.FileName), ContextInfo: ci}}
	}
}

// decodeMediaRef turns the opaque `mediaRef` of a message event back into the media part it describes, with the
// mime type and the declared length. The reference is what `mediaBody` (wm_events.go) serialized.
func decodeMediaRef(ref string) (whatsmeow.DownloadableMessage, string, uint64, *ProtoError) {
	raw, err := base64.RawURLEncoding.DecodeString(ref)
	if err != nil {
		return nil, "", 0, newErr(CodeInvalidArgs, false, "mediaRef is not a media reference")
	}
	var m waE2E.Message
	if err := proto.Unmarshal(raw, &m); err != nil {
		return nil, "", 0, newErr(CodeInvalidArgs, false, "mediaRef is not a media reference")
	}
	switch {
	case m.GetImageMessage() != nil:
		x := m.GetImageMessage()
		return x, x.GetMimetype(), x.GetFileLength(), nil
	case m.GetVideoMessage() != nil:
		x := m.GetVideoMessage()
		return x, x.GetMimetype(), x.GetFileLength(), nil
	case m.GetAudioMessage() != nil:
		x := m.GetAudioMessage()
		return x, x.GetMimetype(), x.GetFileLength(), nil
	case m.GetDocumentMessage() != nil:
		x := m.GetDocumentMessage()
		return x, x.GetMimetype(), x.GetFileLength(), nil
	case m.GetStickerMessage() != nil:
		x := m.GetStickerMessage()
		return x, x.GetMimetype(), x.GetFileLength(), nil
	}
	return nil, "", 0, newErr(CodeInvalidArgs, false, "mediaRef does not hold downloadable media")
}

// prepareDest checks where downloadMedia may write and returns the temporary file name next to it. The destination
// must be inside the media directory (when one is set), must not exist, and gets its parent directory created 0700.
func prepareDest(mediaDir, dest string) (string, *ProtoError) {
	if !filepath.IsAbs(dest) {
		return "", newErr(CodeInvalidArgs, false, "destPath must be absolute")
	}
	// Only a clean path is accepted. The kernel resolves `..` after a symlink and Clean resolves it before, so a path
	// like <media>/link/../x checks out as <media>/x and then writes through the link. Refusing anything Clean would
	// change means the path that was checked is the path that is used.
	if filepath.Clean(dest) != dest {
		return "", newErr(CodeInvalidArgs, false, "destPath must be a clean absolute path (no .., //, or trailing slash)")
	}
	if mediaDir != "" {
		root, err := filepath.EvalSymlinks(mediaDir)
		if err != nil {
			return "", newErr(CodeInternal, false, "the media directory is not usable")
		}
		// Check containment BEFORE creating anything: the deepest directory that already exists decides where new
		// ones would be created, and creating them outside the media directory (even empty) is already a write there.
		if !within(root, deepestExisting(filepath.Dir(dest))) {
			return "", newErr(CodeInvalidArgs, false, "destPath is outside the media directory")
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
			return "", newErr(CodeInvalidArgs, false, "destPath cannot be created")
		}
		parent, err := filepath.EvalSymlinks(filepath.Dir(dest))
		if err != nil {
			return "", newErr(CodeInvalidArgs, false, "destPath cannot be created")
		}
		if !within(root, parent) {
			return "", newErr(CodeInvalidArgs, false, "destPath is outside the media directory")
		}
	} else if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return "", newErr(CodeInvalidArgs, false, "destPath cannot be created")
	}
	if _, err := os.Lstat(dest); err == nil {
		return "", newErr(CodeInvalidArgs, false, "destPath already exists")
	}
	return dest + ".part", nil
}

// within reports whether path, already symlink-resolved, is root or inside it.
func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// deepestExisting returns the symlink-resolved path of the deepest ancestor of dir (dir included) that exists. When
// even that cannot be resolved (a dangling link) it returns "", which is never within a media directory.
func deepestExisting(dir string) string {
	for {
		if _, err := os.Lstat(dir); err == nil {
			resolved, err := filepath.EvalSymlinks(dir)
			if err != nil {
				return ""
			}
			return resolved
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}
