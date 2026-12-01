package main

import (
	"context"
	"regexp"
	"strings"
	"unicode/utf8"
)

// ConnState mirrors the schema's connectionState.
type ConnState string

const (
	StateDisconnected ConnState = "disconnected"
	StateConnecting   ConnState = "connecting"
	StateConnected    ConnState = "connected"
	StateReconnecting ConnState = "reconnecting"
	StatePairing      ConnState = "pairing"
	StateLoggedOut    ConnState = "logged_out"
	StateFailed       ConnState = "failed"
)

// Participant is a sender as the host sees it: JID is raw, LID and PN are non-device ids when known.
type Participant struct {
	JID string `json:"jid"`
	LID string `json:"lid,omitempty"`
	PN  string `json:"pn,omitempty"`
}

// Event is what a Transport hands to the Session. Whether it needs a host ack comes from ackEvents.
type Event struct {
	Name string
	Key  string
	Data any
}

// EventSink receives transport events. For ack events Emit blocks until the host accepted the event and returns true;
// false means the host did not accept it in time (the transport must not acknowledge the stanza to WhatsApp).
type EventSink interface {
	Emit(ev Event) bool
}

// ackEvents is the list the schema marks as `ack: true`.
var ackEvents = map[string]bool{
	"message": true, "reaction": true, "edit": true, "revoke": true, "undecryptable": true,
}

type StatusResult struct {
	State          ConnState `json:"state"`
	JID            string    `json:"jid,omitempty"`
	LID            string    `json:"lid,omitempty"`
	Paired         bool      `json:"paired"`
	Undecryptable  Counters  `json:"undecryptable"`
	SidecarVersion string    `json:"sidecarVersion,omitempty"`
}

type SendTextArgs struct {
	To           string   `json:"to"`
	Text         string   `json:"text"`
	QuotedID     string   `json:"quotedId,omitempty"`
	QuotedSender string   `json:"quotedSender,omitempty"`
	Mentions     []string `json:"mentions,omitempty"`
	ClientID     string   `json:"clientId,omitempty"`
}

type MarkReadArgs struct {
	Chat       string   `json:"chat"`
	MessageIDs []string `json:"messageIds"`
	Sender     string   `json:"sender,omitempty"`
}

type PairArgs struct {
	Mode  string `json:"mode"`
	Phone string `json:"phone,omitempty"`
}

type TypingArgs struct {
	Chat  string `json:"chat"`
	State string `json:"state"`
}

// ReactionArgs is the request of `sendReaction`. Emoji is a pointer so a request that forgot it is refused instead of
// silently removing the reaction: an empty emoji removes it.
type ReactionArgs struct {
	Chat      string  `json:"chat"`
	MessageID string  `json:"messageId"`
	Sender    string  `json:"sender,omitempty"`
	Emoji     *string `json:"emoji"`
}

// EditArgs is the request of `editMessage`.
type EditArgs struct {
	Chat      string `json:"chat"`
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

// DeleteArgs is the request of `deleteMessage`. ForEveryone is a pointer so a request that forgot it is refused.
type DeleteArgs struct {
	Chat        string `json:"chat"`
	MessageID   string `json:"messageId"`
	Sender      string `json:"sender,omitempty"`
	ForEveryone *bool  `json:"forEveryone"`
}

// SendMediaArgs is the request of `sendMedia`. Media moves by file path, never inline.
type SendMediaArgs struct {
	To       string `json:"to"`
	Kind     string `json:"kind"`
	Path     string `json:"path"`
	MimeType string `json:"mimeType"`
	Caption  string `json:"caption,omitempty"`
	FileName string `json:"fileName,omitempty"`
	QuotedID string `json:"quotedId,omitempty"`
	ClientID string `json:"clientId,omitempty"`
}

// DownloadMediaArgs is the request of `downloadMedia`: MediaRef is the opaque reference a `message` event carried.
type DownloadMediaArgs struct {
	MediaRef string `json:"mediaRef"`
	DestPath string `json:"destPath"`
}

// DownloadResult is the schema's downloadMedia result.
type DownloadResult struct {
	Path     string `json:"path"`
	Bytes    int64  `json:"bytes"`
	MimeType string `json:"mimeType,omitempty"`
}

// GroupAdminSettings is the `settings` object of groupAdmin; absent fields stay as they are.
type GroupAdminSettings struct {
	Announce      *bool  `json:"announce,omitempty"`
	Locked        *bool  `json:"locked,omitempty"`
	MemberAddMode string `json:"memberAddMode,omitempty"`
}

// GroupAdminArgs is the request of `groupAdmin`. Which fields an action takes is checked by validateGroupAdmin.
// Description is a pointer because an empty description is a real request: it removes the description.
type GroupAdminArgs struct {
	Action       string              `json:"action"`
	Group        string              `json:"group,omitempty"`
	Participants []string            `json:"participants,omitempty"`
	Name         string              `json:"name,omitempty"`
	Description  *string             `json:"description,omitempty"`
	Code         string              `json:"code,omitempty"`
	Settings     *GroupAdminSettings `json:"settings,omitempty"`
}

// GroupAdminResult is the schema's groupAdmin result: both fields are optional.
type GroupAdminResult struct {
	Group      string `json:"group,omitempty"`
	InviteLink string `json:"inviteLink,omitempty"`
}

// GroupInfoArgs is the request of the `groupInfo` operation.
type GroupInfoArgs struct {
	Group string `json:"group"`
}

// GroupParticipantInfo is one member of a group as the host sees it. LID and PN are non-device ids when known.
type GroupParticipantInfo struct {
	JID        string `json:"jid"`
	LID        string `json:"lid,omitempty"`
	PN         string `json:"pn,omitempty"`
	Admin      bool   `json:"admin,omitempty"`
	SuperAdmin bool   `json:"superAdmin,omitempty"`
}

// GroupInfoResult is the schema's groupInfoResult.
type GroupInfoResult struct {
	Group          string                 `json:"group"`
	Name           string                 `json:"name,omitempty"`
	Description    string                 `json:"description,omitempty"`
	AddressingMode string                 `json:"addressingMode,omitempty"`
	Participants   []GroupParticipantInfo `json:"participants"`
}

type Sent struct {
	MessageID string `json:"messageId"`
	Timestamp int64  `json:"timestamp"`
}

// Transport is the port the Session drives. whatsmeow implements it (wm.go); tests and --selftest use the fake.
// The operations the sidecar implements live here; the other protocol operations are answered `unsupported` by the Session.
type Transport interface {
	Bind(sink EventSink)
	Connect(ctx context.Context) (ConnState, error)
	Pair(ctx context.Context, a PairArgs) error
	Logout(ctx context.Context) error
	Status() StatusResult
	SendText(ctx context.Context, a SendTextArgs) (Sent, error)
	SetTyping(ctx context.Context, a TypingArgs) error
	MarkRead(ctx context.Context, a MarkReadArgs) error
	GroupInfo(ctx context.Context, a GroupInfoArgs) (GroupInfoResult, error)
	GroupAdmin(ctx context.Context, a GroupAdminArgs) (GroupAdminResult, error)
	SendReaction(ctx context.Context, a ReactionArgs) (Sent, error)
	EditMessage(ctx context.Context, a EditArgs) (Sent, error)
	DeleteMessage(ctx context.Context, a DeleteArgs) error
	SendMedia(ctx context.Context, a SendMediaArgs) (Sent, error)
	DownloadMedia(ctx context.Context, a DownloadMediaArgs) (DownloadResult, error)
	// Close disconnects without logging out: the paired session survives.
	Close()
}

var phonePattern = regexp.MustCompile(`^[0-9]{6,20}$`)

var jidPattern = regexp.MustCompile(`^[^@\s]+@[a-z.]+$`)

// overChars reports whether s is longer than max characters. The schema's maxLength counts characters (code points),
// not bytes: a skin-toned family emoji is 41 bytes and 11 characters, and the schema accepts it.
func overChars(s string, max int) bool {
	// A string of max characters is at most 4*max bytes: skip the count for anything that cannot be over.
	if len(s) <= max {
		return false
	}
	return utf8.RuneCountInString(s) > max
}

func validJID(s string) bool { return len(s) >= 3 && len(s) <= 160 && jidPattern.MatchString(s) }

// validGroupJID is a valid JID on the group server.
func validGroupJID(s string) bool { return validJID(s) && strings.HasSuffix(s, "@g.us") }

// validMessageID is the schema's messageId: 1 to 128 characters.
func validMessageID(s string) bool { return len(s) >= 1 && len(s) <= 128 }
