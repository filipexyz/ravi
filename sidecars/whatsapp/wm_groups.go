package main

import (
	"context"
	"errors"
	"sort"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// lidLookup resolves the other address of a user. Either function may be nil (tests, or no store yet).
type lidLookup struct {
	pnForLID func(types.JID) types.JID
	lidForPN func(types.JID) types.JID
}

func (l lidLookup) fill(lid, pn *types.JID) {
	if lid.IsEmpty() && !pn.IsEmpty() && l.lidForPN != nil {
		*lid = l.lidForPN(*pn)
	}
	if pn.IsEmpty() && !lid.IsEmpty() && l.pnForLID != nil {
		*pn = l.pnForLID(*lid)
	}
}

// groupParticipantInfo builds the host view of one participant. WhatsApp reports the LID and the phone number in the
// group info itself; when one is missing the device's LID store may know it. JID is the primary address WhatsApp
// gave (LID in an LID-addressed group, phone number otherwise), without the device suffix.
func groupParticipantInfo(p types.GroupParticipant, lk lidLookup) GroupParticipantInfo {
	jid := p.JID.ToNonAD()
	lid, pn := p.LID.ToNonAD(), p.PhoneNumber.ToNonAD()
	switch jid.Server {
	case types.HiddenUserServer:
		if lid.IsEmpty() {
			lid = jid
		}
	case types.DefaultUserServer:
		if pn.IsEmpty() {
			pn = jid
		}
	}
	lk.fill(&lid, &pn)
	out := GroupParticipantInfo{JID: jid.String(), Admin: p.IsAdmin || p.IsSuperAdmin, SuperAdmin: p.IsSuperAdmin}
	if !lid.IsEmpty() {
		out.LID = lid.String()
	}
	if !pn.IsEmpty() {
		out.PN = pn.String()
	}
	return out
}

// groupInfoResultFrom maps whatsmeow's group info to the schema's groupInfoResult. Participants is never nil.
func groupInfoResultFrom(gi *types.GroupInfo, lk lidLookup) GroupInfoResult {
	out := GroupInfoResult{
		Group:          gi.JID.String(),
		Name:           gi.Name,
		Description:    gi.Topic,
		AddressingMode: addressing(gi.AddressingMode),
		Participants:   make([]GroupParticipantInfo, 0, len(gi.Participants)),
	}
	for _, p := range gi.Participants {
		out.Participants = append(out.Participants, groupParticipantInfo(p, lk))
	}
	return out
}

func (t *WMTransport) lookup() lidLookup {
	ctx := t.lookupContext()
	if t.cli == nil || t.cli.Store == nil || t.cli.Store.LIDs == nil {
		return lidLookup{}
	}
	return lidLookup{
		pnForLID: func(j types.JID) types.JID {
			pn, err := t.cli.Store.LIDs.GetPNForLID(ctx, j)
			if err != nil {
				return types.EmptyJID
			}
			return pn
		},
		lidForPN: func(j types.JID) types.JID {
			lid, err := t.cli.Store.LIDs.GetLIDForPN(ctx, j)
			if err != nil {
				return types.EmptyJID
			}
			return lid
		},
	}
}

// GroupInfo answers `groupInfo`. A group the account is not in, or that does not exist, is `invalid_args` and not
// retryable: asking again changes nothing.
func (t *WMTransport) GroupInfo(ctx context.Context, a GroupInfoArgs) (GroupInfoResult, error) {
	if err := t.ready(); err != nil {
		return GroupInfoResult{}, err
	}
	jid, err := types.ParseJID(a.Group)
	if err != nil || jid.Server != types.GroupServer {
		return GroupInfoResult{}, newErr(CodeInvalidArgs, false, "invalid group JID")
	}
	gi, err := t.cli.GetGroupInfo(ctx, jid)
	if err != nil {
		if errors.Is(err, whatsmeow.ErrGroupNotFound) || errors.Is(err, whatsmeow.ErrNotInGroup) {
			return GroupInfoResult{}, newErr(CodeInvalidArgs, false, "group not found or this account is not a member")
		}
		return GroupInfoResult{}, mapSendError(err)
	}
	return groupInfoResultFrom(gi, t.lookup()), nil
}

// groupUpdate is one `group_update` event, before it gets its envelope.
type groupUpdate struct {
	Change string
	JIDs   []string
	Value  string
}

func jidStrings(js []types.JID) []string {
	out := make([]string, 0, len(js))
	for _, j := range js {
		out = append(out, j.ToNonAD().String())
	}
	return out
}

// groupUpdatesFrom turns one whatsmeow group change into the schema's changes, in a fixed order. A setting change
// carries `value` as `<setting>:<true|false>` (announce, locked) so the host reads it without a second lookup.
func groupUpdatesFrom(evt *events.GroupInfo) []groupUpdate {
	var out []groupUpdate
	if len(evt.Join) > 0 {
		out = append(out, groupUpdate{Change: "participants_added", JIDs: jidStrings(evt.Join)})
	}
	if len(evt.Leave) > 0 {
		out = append(out, groupUpdate{Change: "participants_removed", JIDs: jidStrings(evt.Leave)})
	}
	if len(evt.Promote) > 0 {
		out = append(out, groupUpdate{Change: "participants_promoted", JIDs: jidStrings(evt.Promote)})
	}
	if len(evt.Demote) > 0 {
		out = append(out, groupUpdate{Change: "participants_demoted", JIDs: jidStrings(evt.Demote)})
	}
	if evt.Name != nil {
		out = append(out, groupUpdate{Change: "subject", Value: truncate(evt.Name.Name, 2048)})
	}
	if evt.Topic != nil {
		v := evt.Topic.Topic
		if evt.Topic.TopicDeleted {
			v = ""
		}
		out = append(out, groupUpdate{Change: "description", Value: truncate(v, 2048)})
	}
	if evt.Announce != nil {
		out = append(out, groupUpdate{Change: "settings", Value: "announce:" + boolString(evt.Announce.IsAnnounce)})
	}
	if evt.Locked != nil {
		out = append(out, groupUpdate{Change: "settings", Value: "locked:" + boolString(evt.Locked.IsLocked)})
	}
	return out
}

func boolString(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// truncate cuts s to at most n bytes on a rune boundary.
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && (s[n]&0xC0) == 0x80 {
		n--
	}
	return s[:n]
}

func (t *WMTransport) emitGroupUpdate(group types.JID, actor *types.JID, ts int64, u groupUpdate) {
	data := map[string]any{"group": group.String(), "change": u.Change, "timestamp": ts}
	if actor != nil && !actor.IsEmpty() {
		data["actor"] = actor.ToNonAD().String()
	}
	if len(u.JIDs) > 0 {
		sort.Strings(u.JIDs)
		data["jids"] = u.JIDs
	}
	if u.Value != "" || u.Change == "description" {
		data["value"] = u.Value
	}
	t.emit("group_update", "", data)
}

func (t *WMTransport) onGroupInfo(evt *events.GroupInfo) {
	ts := evt.Timestamp.UnixMilli()
	for _, u := range groupUpdatesFrom(evt) {
		t.emitGroupUpdate(evt.JID, evt.Sender, ts, u)
	}
}

// onJoinedGroup covers the account being added to a group or creating one. A new group is `created`; being added to
// an existing one is `participants_added` for the account itself.
func (t *WMTransport) onJoinedGroup(evt *events.JoinedGroup) {
	ts := evt.GroupCreated.UnixMilli()
	if evt.Type == "new" {
		jids := make([]string, 0, len(evt.Participants))
		for _, p := range evt.Participants {
			jids = append(jids, p.JID.ToNonAD().String())
		}
		t.emitGroupUpdate(evt.JID, evt.Sender, ts, groupUpdate{Change: "created", JIDs: jids})
		return
	}
	if me := t.pairedJID(); me != "" {
		t.emitGroupUpdate(evt.JID, evt.Sender, ts, groupUpdate{Change: "participants_added", JIDs: []string{trimDevice(me)}})
	}
}

// trimDevice drops the ":<device>" part of an own JID.
func trimDevice(jid string) string { return deviceSuffix.ReplaceAllString(jid, "@") }
