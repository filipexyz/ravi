package main

import (
	"bytes"
	"encoding/base64"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"google.golang.org/protobuf/proto"
)

func goodMedia() SendMediaArgs {
	return SendMediaArgs{To: dmChat, Kind: "image", Path: "/media/a.jpg", MimeType: "image/jpeg"}
}

func TestSendMediaArgumentsAreValidatedBeforeAnyFileIsTouched(t *testing.T) {
	with := func(f func(*SendMediaArgs)) SendMediaArgs { a := goodMedia(); f(&a); return a }
	bad := map[string]SendMediaArgs{
		"bad to":                      with(func(a *SendMediaArgs) { a.To = "x" }),
		"unknown kind":                with(func(a *SendMediaArgs) { a.Kind = "gif" }),
		"relative path":               with(func(a *SendMediaArgs) { a.Path = "a.jpg" }),
		"mime no slash":               with(func(a *SendMediaArgs) { a.MimeType = "image" }),
		"caption on voice":            with(func(a *SendMediaArgs) { a.Kind = "voice"; a.Caption = "oi" }),
		"caption on audio":            with(func(a *SendMediaArgs) { a.Kind = "audio"; a.Caption = "oi" }),
		"caption sticker":             with(func(a *SendMediaArgs) { a.Kind = "sticker"; a.Caption = "oi" }),
		"fileName on img":             with(func(a *SendMediaArgs) { a.FileName = "a.jpg" }),
		"long caption":                with(func(a *SendMediaArgs) { a.Caption = strings.Repeat("a", 65537) }),
		"caption over in characters":  with(func(a *SendMediaArgs) { a.Caption = strings.Repeat("é", 65537) }),
		"fileName over in characters": with(func(a *SendMediaArgs) { a.Kind = "document"; a.FileName = strings.Repeat("é", 256) }),
		"long clientId":               with(func(a *SendMediaArgs) { a.ClientID = strings.Repeat("a", 65) }),
		"empty quotedId":              with(func(a *SendMediaArgs) { a.QuotedID = strings.Repeat("a", 129) }),
	}
	for name, a := range bad {
		if e := validateSendMedia(a); e == nil || e.Code != CodeInvalidArgs || e.Retryable {
			t.Errorf("%s: %v", name, e)
		}
	}
	for _, a := range []SendMediaArgs{
		goodMedia(),
		with(func(a *SendMediaArgs) {
			a.Kind = "document"
			a.FileName = "relatório.pdf"
			a.Caption = "segue"
			a.MimeType = "application/pdf"
		}),
		// The schema counts characters: 65536 two-byte characters and a 255-character accented name are valid.
		with(func(a *SendMediaArgs) { a.Caption = strings.Repeat("é", 65536) }),
		with(func(a *SendMediaArgs) { a.Kind = "document"; a.FileName = strings.Repeat("é", 255) }),
		with(func(a *SendMediaArgs) {
			a.Kind = "voice"
			a.MimeType = "audio/ogg"
			a.QuotedID = "3EB0AAAA0001"
			a.ClientID = "k1"
		}),
	} {
		if e := validateSendMedia(a); e != nil {
			t.Errorf("valid request refused: %v", e)
		}
	}
}

func TestMediaSourceMustBeARegularFileInsideTheMediaDirAndUnderItsCap(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	write := func(d, name string, n int) string {
		p := filepath.Join(d, name)
		if err := os.WriteFile(p, bytes.Repeat([]byte("x"), n), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	ok := write(dir, "ok.jpg", 10)
	if n, e := checkMediaSource(dir, ok, "image"); e != nil || n != 10 {
		t.Fatalf("a good file: %d %v", n, e)
	}
	if _, e := checkMediaSource(dir, filepath.Join(dir, "missing.jpg"), "image"); e == nil || e.Code != CodeInvalidArgs {
		t.Errorf("missing file: %v", e)
	}
	if _, e := checkMediaSource(dir, dir, "image"); e == nil {
		t.Error("a directory is not media")
	}
	if _, e := checkMediaSource(dir, write(dir, "empty.jpg", 0), "image"); e == nil {
		t.Error("an empty file is not media")
	}
	if _, e := checkMediaSource(dir, write(outside, "out.jpg", 10), "image"); e == nil || !strings.Contains(e.Message, "outside") {
		t.Errorf("a file outside the media directory: %v", e)
	}
	link := filepath.Join(dir, "link.jpg")
	if err := os.Symlink(filepath.Join(outside, "out.jpg"), link); err != nil {
		t.Fatal(err)
	}
	if _, e := checkMediaSource(dir, link, "image"); e == nil || !strings.Contains(e.Message, "outside") {
		t.Errorf("a symlink out of the media directory must not escape it: %v", e)
	}
	big := filepath.Join(dir, "big.png")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(mediaKinds["sticker"].max + 1); err != nil { // sparse: cheap
		t.Fatal(err)
	}
	f.Close()
	if _, e := checkMediaSource(dir, big, "sticker"); e == nil || !strings.Contains(e.Message, "at most") {
		t.Errorf("over the cap of its kind: %v", e)
	}
	if _, e := checkMediaSource(dir, big, "image"); e != nil {
		t.Errorf("the same file is fine as an image: %v", e)
	}
	if _, e := checkMediaSource("", write(outside, "free.jpg", 5), "image"); e != nil {
		t.Errorf("no media directory means no restriction: %v", e)
	}
}

// The host puts a file it already checked into the media directory as a hard link under a random name (a copy where a
// link cannot cross devices). A hard link is a directory entry of the same file, so its real path is inside the
// directory and the sidecar takes it, while the file under its original name stays outside and is refused. A symlink
// back out of the directory (to the device database in its parent, say) must stay refused. The host relies on all three.
func TestMediaSourceAcceptsAHardLinkTheHostPlacedAndRefusesWhatLeadsOutOfTheDirectory(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "media")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	staging := t.TempDir()
	staged := filepath.Join(staging, "staged.png")
	if err := os.WriteFile(staged, bytes.Repeat([]byte("p"), 12), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, e := checkMediaSource(dir, staged, "image"); e == nil || !strings.Contains(e.Message, "outside") {
		t.Fatalf("the staged file under its own name is outside the media directory: %v", e)
	}

	placed := filepath.Join(dir, "out-0123456789abcdef0123456789abcdef")
	if err := os.Link(staged, placed); err != nil {
		t.Skipf("hard links are not available here: %v", err)
	}
	if n, e := checkMediaSource(dir, placed, "image"); e != nil || n != 12 {
		t.Fatalf("a hard link placed in the media directory must be accepted: %d %v", n, e)
	}

	credential := filepath.Join(parent, "device.db")
	if err := os.WriteFile(credential, []byte("credential"), 0o600); err != nil {
		t.Fatal(err)
	}
	escape := filepath.Join(dir, "out-fedcba9876543210fedcba9876543210")
	if err := os.Symlink(credential, escape); err != nil {
		t.Fatal(err)
	}
	if _, e := checkMediaSource(dir, escape, "image"); e == nil || !strings.Contains(e.Message, "outside") {
		t.Fatalf("a link out of the media directory to the credential must be refused: %v", e)
	}
	if _, e := checkMediaSource(dir, credential, "image"); e == nil || !strings.Contains(e.Message, "outside") {
		t.Fatalf("the credential in the parent directory is outside: %v", e)
	}
}

func TestCapReaderFailsInsteadOfTruncatingAGrowingFile(t *testing.T) {
	type result struct {
		got []byte
		err error
	}
	read := func(content string, cap int64) result {
		ch := make(chan result, 1)
		go func() {
			got, err := io.ReadAll(&capReader{r: strings.NewReader(content), left: cap})
			ch <- result{got, err}
		}()
		select {
		case r := <-ch:
			return r
		case <-time.After(2 * time.Second):
			t.Fatalf("reading %q with a cap of %d did not finish: a reader that returns no bytes and no error loops forever", content, cap)
			return result{}
		}
	}
	if r := read("12345", 5); r.err != nil || string(r.got) != "12345" {
		t.Fatalf("exactly at the cap: %q %v", r.got, r.err)
	}
	if r := read("123456", 5); r.err != errMediaTooLarge {
		t.Fatalf("one byte over the cap must fail, got %v", r.err)
	}
}

func TestMediaMessagesCarryWhatEachKindNeeds(t *testing.T) {
	up := uploaded{URL: "https://mmg.example/x", DirectPath: "/v/x", MediaKey: []byte("k"), EncSHA: []byte("e"), PlainSHA: []byte("p"), Length: 99, StreamingSidecar: []byte("s")}
	args := func(kind, mime string) SendMediaArgs {
		return SendMediaArgs{To: dmChat, Kind: kind, MimeType: mime, Caption: "legenda", FileName: "r.pdf", QuotedID: "Q1"}
	}
	img := buildMediaMessage(args("image", "image/jpeg"), up).GetImageMessage()
	if img.GetCaption() != "legenda" || img.GetMimetype() != "image/jpeg" || img.GetFileLength() != 99 || img.GetDirectPath() != "/v/x" ||
		img.GetContextInfo().GetStanzaID() != "Q1" || string(img.GetMediaKey()) != "k" {
		t.Fatalf("image = %v", img)
	}
	vid := buildMediaMessage(args("video", "video/mp4"), up).GetVideoMessage()
	if vid.GetCaption() != "legenda" || string(vid.GetStreamingSidecar()) != "s" {
		t.Fatalf("video = %v", vid)
	}
	a := args("voice", "audio/ogg")
	a.Caption = ""
	voice := buildMediaMessage(a, up).GetAudioMessage()
	if !voice.GetPTT() || voice.GetMimetype() != "audio/ogg; codecs=opus" {
		t.Fatalf("a voice note is PTT with an Opus mime: %v", voice)
	}
	a.Kind = "audio"
	if aud := buildMediaMessage(a, up).GetAudioMessage(); aud.GetPTT() || aud.GetMimetype() != "audio/ogg" {
		t.Fatalf("plain audio is not PTT: %v", aud)
	}
	doc := buildMediaMessage(args("document", "application/pdf"), up).GetDocumentMessage()
	if doc.GetFileName() != "r.pdf" || doc.GetTitle() != "r.pdf" || doc.GetCaption() != "legenda" {
		t.Fatalf("document = %v", doc)
	}
	st := args("sticker", "image/webp")
	st.Caption, st.FileName = "", ""
	if s := buildMediaMessage(st, up).GetStickerMessage(); s.GetMimetype() != "image/webp" || s.GetFileLength() != 99 {
		t.Fatalf("sticker = %v", s)
	}
	noQuote := buildMediaMessage(SendMediaArgs{Kind: "image", MimeType: "image/png"}, up).GetImageMessage()
	if noQuote.GetContextInfo() != nil || noQuote.Caption != nil {
		t.Fatalf("no quote and no caption leave those fields unset: %v", noQuote)
	}
}

func refOf(t *testing.T, m *waE2E.Message) string {
	t.Helper()
	raw, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b64(raw)
}

func TestMediaRefRoundTripsWhatTheInboundSideEmits(t *testing.T) {
	img := &waE2E.ImageMessage{DirectPath: proto.String("/v/i"), Mimetype: proto.String("image/jpeg"), FileLength: proto.Uint64(10)}
	body, _ := mediaBody(&waE2E.Message{ImageMessage: img})
	ref, _ := body["mediaRef"].(string)
	msg, mime, length, e := decodeMediaRef(ref)
	if e != nil || mime != "image/jpeg" || length != 10 || msg.GetDirectPath() != "/v/i" {
		t.Fatalf("image: %v %q %d %v", msg, mime, length, e)
	}
	for kind, m := range map[string]*waE2E.Message{
		"video":    {VideoMessage: &waE2E.VideoMessage{DirectPath: proto.String("/v/v")}},
		"audio":    {AudioMessage: &waE2E.AudioMessage{DirectPath: proto.String("/v/a")}},
		"document": {DocumentMessage: &waE2E.DocumentMessage{DirectPath: proto.String("/v/d")}},
		"sticker":  {StickerMessage: &waE2E.StickerMessage{DirectPath: proto.String("/v/s")}},
	} {
		if got, _, _, e := decodeMediaRef(refOf(t, m)); e != nil || got.GetDirectPath() != "/v/"+kind[:1] {
			t.Errorf("%s: %v %v", kind, got, e)
		}
	}
	for name, ref := range map[string]string{
		"not base64": "***", "empty message": refOf(t, &waE2E.Message{}), "text only": refOf(t, &waE2E.Message{Conversation: proto.String("oi")}),
		"garbage": base64.RawURLEncoding.EncodeToString([]byte{0xff, 0xff, 0xff}),
	} {
		if _, _, _, e := decodeMediaRef(ref); e == nil || e.Code != CodeInvalidArgs || e.Retryable {
			t.Errorf("%s: %v", name, e)
		}
	}
}

func TestDownloadDestinationStaysInsideTheMediaDirectoryAndNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	part, e := prepareDest(dir, filepath.Join(dir, "chat", "m1.jpg"))
	if e != nil || part != filepath.Join(dir, "chat", "m1.jpg.part") {
		t.Fatalf("a new file in a new subdirectory: %q %v", part, e)
	}
	if st, err := os.Stat(filepath.Join(dir, "chat")); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("the parent directory is created 0700: %v %v", st, err)
	}
	if _, e := prepareDest(dir, filepath.Join(outside, "x.jpg")); e == nil || !strings.Contains(e.Message, "outside") {
		t.Errorf("outside the media directory: %v", e)
	}
	if _, e := prepareDest(dir, filepath.Join(dir, "..", filepath.Base(outside), "x.jpg")); e == nil {
		t.Error("a dot-dot path must not escape the media directory")
	}
	// B1 of the review: a symlink followed by `..`. Clean makes <media>/link/../x.jpg into <media>/x.jpg, but the kernel
	// resolves `..` after the link, so the file would land next to the link target. The raw path must be refused.
	target := filepath.Join(outside, "sub")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	for name, raw := range map[string]string{
		"symlink then dot-dot": dir + "/link/../x.jpg",
		"dot-dot":              dir + "/chat/../x.jpg",
		"double slash":         dir + "//x.jpg",
		"trailing slash":       dir + "/x.jpg/",
	} {
		if _, e := prepareDest(dir, raw); e == nil || e.Code != CodeInvalidArgs {
			t.Errorf("%s: %q must be refused, got %v", name, raw, e)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "x.jpg")); err == nil {
		t.Error("nothing may have been written outside the media directory")
	}
	// N3 of the review: nothing may be created outside the media directory, not even empty directories.
	if _, e := prepareDest(dir, filepath.Join(dir, "link", "made", "deep", "x.jpg")); e == nil {
		t.Error("a destination below a symlink that leaves the media directory must be refused")
	}
	if _, err := os.Stat(filepath.Join(target, "made")); err == nil {
		t.Error("a directory was created outside the media directory")
	}
	if _, e := prepareDest(dir, filepath.Join(outside, "newdir", "x.jpg")); e == nil {
		t.Error("an absolute path outside must be refused")
	}
	if _, err := os.Stat(filepath.Join(outside, "newdir")); err == nil {
		t.Error("a directory was created outside the media directory")
	}
	existing := filepath.Join(dir, "chat", "taken.jpg")
	if err := os.WriteFile(existing, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, e := prepareDest(dir, existing); e == nil || !strings.Contains(e.Message, "exists") {
		t.Errorf("an existing destination is never overwritten: %v", e)
	}
	if _, e := prepareDest(dir, "relative.jpg"); e == nil {
		t.Error("a relative destination is refused")
	}
	if _, e := prepareDest("", filepath.Join(outside, "free", "x.jpg")); e != nil {
		t.Errorf("no media directory means no restriction: %v", e)
	}
}

func TestMediaThroughTheSessionIsIdempotentAndValidated(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	args := map[string]any{"to": dmChat, "kind": "image", "path": "/media/a.jpg", "mimeType": "image/jpeg", "caption": "oi", "clientId": "m-1"}
	h.req("s1", "sendMedia", args)
	r1 := h.res("s1")
	h.req("s2", "sendMedia", args)
	r2 := h.res("s2")
	if r1["ok"] != true || r2["ok"] != true || r1["result"].(map[string]any)["messageId"] != r2["result"].(map[string]any)["messageId"] {
		t.Fatalf("a retry with the same clientId answers the same message: %v %v", r1, r2)
	}
	h.req("bad", "sendMedia", map[string]any{"to": dmChat, "kind": "image", "path": "relative.jpg", "mimeType": "image/jpeg"})
	h.req("extra", "sendMedia", map[string]any{"to": dmChat, "kind": "image", "path": "/m/a.jpg", "mimeType": "image/jpeg", "inline": "AAAA"})
	dest := filepath.Join(t.TempDir(), "d.jpg")
	h.req("d1", "downloadMedia", map[string]any{"mediaRef": "AAAA", "destPath": dest})
	h.req("d2", "downloadMedia", map[string]any{"mediaRef": "AAAA", "destPath": "rel.jpg"})
	h.req("d3", "downloadMedia", map[string]any{"mediaRef": "", "destPath": dest})
	h.req("d4", "downloadMedia", map[string]any{"mediaRef": "AAAA", "destPath": filepath.Dir(dest) + "/sub/../d4.jpg"})
	for _, id := range []string{"bad", "extra", "d2", "d3", "d4"} {
		if r := h.res(id); r["ok"] != false || errCode(r) != "invalid_args" {
			t.Errorf("%s: %v", id, r)
		}
	}
	d1 := h.res("d1")
	res, _ := d1["result"].(map[string]any)
	if d1["ok"] != true || res["path"] != dest || res["bytes"].(float64) != 10 {
		t.Fatalf("downloadMedia = %v", d1)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.Media) != 1 {
		t.Fatalf("a retry must not send the media twice, the transport saw %d", len(fake.Media))
	}
	if len(fake.Downloads) != 1 {
		t.Fatalf("refused downloads reach the transport: %+v", fake.Downloads)
	}
}

func TestClientIdHelpersDedupeForAnHourAndStayBounded(t *testing.T) {
	tr := &WMTransport{}
	if _, ok := tr.lookupClient("k"); ok {
		t.Fatal("nothing remembered yet")
	}
	tr.rememberClient("k", Sent{MessageID: "M1", Timestamp: 5})
	if got, ok := tr.lookupClient("k"); !ok || got.MessageID != "M1" {
		t.Fatalf("lookup = %v %v", got, ok)
	}
	tr.mu.Lock()
	tr.clientSent["old"] = sentEntry{Sent: Sent{MessageID: "OLD"}, at: time.Now().Add(-2 * time.Hour)}
	tr.mu.Unlock()
	if _, ok := tr.lookupClient("old"); ok {
		t.Fatal("an answer older than the window is not reused")
	}
	tr.rememberClient("k2", Sent{MessageID: "M2"})
	tr.mu.Lock()
	_, stale := tr.clientSent["old"]
	tr.mu.Unlock()
	if stale {
		t.Fatal("entries past the window are dropped on write")
	}
	tr.rememberClient("", Sent{MessageID: "NONE"})
	if _, ok := tr.lookupClient(""); ok {
		t.Fatal("an empty clientId is never remembered")
	}
}
