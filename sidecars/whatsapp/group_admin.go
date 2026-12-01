package main

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

// groupAPI is the part of whatsmeow's client that groupAdmin uses, so the actions can be tested with a stand-in.
type groupAPI interface {
	CreateGroup(ctx context.Context, req whatsmeow.ReqCreateGroup) (*types.GroupInfo, error)
	UpdateGroupParticipants(ctx context.Context, jid types.JID, changes []types.JID, action whatsmeow.ParticipantChange) ([]types.GroupParticipant, error)
	GetGroupInviteLink(ctx context.Context, jid types.JID, reset bool) (string, error)
	JoinGroupWithLink(ctx context.Context, code string) (types.JID, error)
	LeaveGroup(ctx context.Context, jid types.JID) error
	SetGroupName(ctx context.Context, jid types.JID, name string) error
	SetGroupTopic(ctx context.Context, jid types.JID, previousID, newID, topic string) error
	SetGroupAnnounce(ctx context.Context, jid types.JID, announce bool) error
	SetGroupLocked(ctx context.Context, jid types.JID, locked bool) error
	SetGroupMemberAddMode(ctx context.Context, jid types.JID, mode types.GroupMemberAddMode) error
}

var _ groupAPI = (*whatsmeow.Client)(nil)

const maxGroupParticipants = 1024

var inviteCodePattern = regexp.MustCompile(`^[0-9A-Za-z]{10,64}$`)

// normalizeInviteCode accepts a bare invite code or the full chat.whatsapp.com link and returns the code.
func normalizeInviteCode(s string) (string, bool) {
	s = strings.TrimSpace(s)
	for _, prefix := range []string{"https://chat.whatsapp.com/", "http://chat.whatsapp.com/", "chat.whatsapp.com/"} {
		s = strings.TrimPrefix(s, prefix)
	}
	if i := strings.IndexAny(s, "?#"); i >= 0 {
		s = s[:i]
	}
	return s, inviteCodePattern.MatchString(s)
}

// validateGroupAdmin checks which fields an action takes. A field that does not belong to the action is refused
// instead of ignored: a host that sends one has a bug the host should see.
func validateGroupAdmin(a *GroupAdminArgs) *ProtoError {
	bad := func(format string, args ...any) *ProtoError {
		return newErr(CodeInvalidArgs, false, "groupAdmin "+format, args...)
	}
	has := map[string]bool{
		"group": a.Group != "", "participants": len(a.Participants) > 0, "name": a.Name != "",
		"description": a.Description != nil, "code": a.Code != "", "settings": a.Settings != nil,
	}
	allowed := map[string][]string{
		"create": {"name", "participants"}, "add": {"group", "participants"}, "remove": {"group", "participants"},
		"promote": {"group", "participants"}, "demote": {"group", "participants"}, "invite": {"group"},
		"join": {"code"}, "leave": {"group"}, "rename": {"group", "name"}, "setDescription": {"group", "description"},
		"setSettings": {"group", "settings"},
	}
	fields, ok := allowed[a.Action]
	if !ok {
		return bad("action %q is not one of create, add, remove, promote, demote, invite, join, leave, rename, setDescription, setSettings", a.Action)
	}
	takes := map[string]bool{}
	for _, f := range fields {
		takes[f] = true
	}
	for f, present := range has {
		if present && !takes[f] {
			return bad("%s does not take %s", a.Action, f)
		}
	}
	for _, f := range fields {
		if f == "participants" && a.Action == "create" {
			continue // optional when creating
		}
		if !has[f] {
			return bad("%s needs %s", a.Action, f)
		}
	}
	if has["group"] && !validGroupJID(a.Group) {
		return bad("needs a group JID (…@g.us)")
	}
	if len(a.Participants) > maxGroupParticipants {
		return bad("takes at most %d participants", maxGroupParticipants)
	}
	for _, p := range a.Participants {
		if !validJID(p) || strings.HasSuffix(p, "@g.us") {
			return bad("participants must be user JIDs")
		}
	}
	if has["name"] && overChars(a.Name, 100) {
		return bad("name is at most 100 characters")
	}
	if a.Description != nil && overChars(*a.Description, 2048) {
		return bad("description is at most 2048 characters")
	}
	if has["code"] {
		code, ok := normalizeInviteCode(a.Code)
		if !ok {
			return bad("code must be a group invite code or link")
		}
		a.Code = code
	}
	if st := a.Settings; st != nil {
		if st.Announce == nil && st.Locked == nil && st.MemberAddMode == "" {
			return bad("settings needs at least one of announce, locked, memberAddMode")
		}
		if st.MemberAddMode != "" && st.MemberAddMode != "admin_add" && st.MemberAddMode != "all_member_add" {
			return bad("memberAddMode must be admin_add or all_member_add")
		}
	}
	return nil
}

// mapGroupError separates what the caller can fix or never will (not an admin, not a member, a dead invite link)
// from a network failure.
func mapGroupError(err error) *ProtoError {
	switch {
	case errors.Is(err, whatsmeow.ErrGroupNotFound):
		return newErr(CodeInvalidArgs, false, "that group does not exist")
	case errors.Is(err, whatsmeow.ErrNotInGroup):
		return newErr(CodeInvalidArgs, false, "this account is not in that group")
	case errors.Is(err, whatsmeow.ErrGroupInviteLinkUnauthorized), errors.Is(err, whatsmeow.ErrIQForbidden), errors.Is(err, whatsmeow.ErrIQNotAuthorized):
		return newErr(CodeInvalidArgs, false, "this account is not allowed to do that in the group (admin only)")
	case errors.Is(err, whatsmeow.ErrInviteLinkInvalid):
		return newErr(CodeInvalidArgs, false, "that group invite link is not valid")
	case errors.Is(err, whatsmeow.ErrInviteLinkRevoked):
		return newErr(CodeInvalidArgs, false, "that group invite link has been revoked")
	}
	return mapSendError(err)
}

func parseJIDs(in []string) ([]types.JID, *ProtoError) {
	out := make([]types.JID, 0, len(in))
	for _, s := range in {
		j, err := types.ParseJID(s)
		if err != nil {
			return nil, newErr(CodeInvalidArgs, false, "invalid participant: %v", err)
		}
		out = append(out, j)
	}
	return out, nil
}

// participantFailures summarizes the participants WhatsApp refused (for instance: a privacy setting, or already a
// member). Some of the change may have applied: the group_update events say which.
func participantFailures(action string, res []types.GroupParticipant) *ProtoError {
	var failed []string
	for _, p := range res {
		if p.Error != 0 {
			failed = append(failed, fmt.Sprintf("%s:%d", maskJID(p.JID.String()), p.Error))
		}
	}
	if len(failed) == 0 {
		return nil
	}
	shown := failed
	if len(shown) > 5 {
		shown = shown[:5]
	}
	return newErr(CodeInvalidArgs, false, "%s failed for %d of %d participants (%s); the others may have been applied", action, len(failed), len(res), strings.Join(shown, ", "))
}

// runGroupAdmin performs one validated groupAdmin request. Every action is one WhatsApp call except setSettings,
// which applies announce, locked and memberAddMode in that order and stops at the first one that fails.
func runGroupAdmin(ctx context.Context, api groupAPI, a GroupAdminArgs) (GroupAdminResult, *ProtoError) {
	var group types.JID
	if a.Group != "" {
		j, err := types.ParseJID(a.Group)
		if err != nil {
			return GroupAdminResult{}, newErr(CodeInvalidArgs, false, "invalid group: %v", err)
		}
		group = j
	}
	people, perr := parseJIDs(a.Participants)
	if perr != nil {
		return GroupAdminResult{}, perr
	}
	switch a.Action {
	case "create":
		gi, err := api.CreateGroup(ctx, whatsmeow.ReqCreateGroup{Name: a.Name, Participants: people})
		if err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: gi.JID.String()}, nil
	case "add", "remove", "promote", "demote":
		change := map[string]whatsmeow.ParticipantChange{
			"add": whatsmeow.ParticipantChangeAdd, "remove": whatsmeow.ParticipantChangeRemove,
			"promote": whatsmeow.ParticipantChangePromote, "demote": whatsmeow.ParticipantChangeDemote,
		}[a.Action]
		res, err := api.UpdateGroupParticipants(ctx, group, people, change)
		if err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		if pe := participantFailures(a.Action, res); pe != nil {
			return GroupAdminResult{}, pe
		}
		return GroupAdminResult{Group: group.String()}, nil
	case "invite":
		link, err := api.GetGroupInviteLink(ctx, group, false)
		if err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: group.String(), InviteLink: link}, nil
	case "join":
		j, err := api.JoinGroupWithLink(ctx, a.Code)
		if err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: j.String()}, nil
	case "leave":
		if err := api.LeaveGroup(ctx, group); err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: group.String()}, nil
	case "rename":
		if err := api.SetGroupName(ctx, group, a.Name); err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: group.String()}, nil
	case "setDescription":
		if err := api.SetGroupTopic(ctx, group, "", "", *a.Description); err != nil {
			return GroupAdminResult{}, mapGroupError(err)
		}
		return GroupAdminResult{Group: group.String()}, nil
	case "setSettings":
		st := a.Settings
		if st.Announce != nil {
			if err := api.SetGroupAnnounce(ctx, group, *st.Announce); err != nil {
				return GroupAdminResult{}, mapGroupError(err)
			}
		}
		if st.Locked != nil {
			if err := api.SetGroupLocked(ctx, group, *st.Locked); err != nil {
				return GroupAdminResult{}, mapGroupError(err)
			}
		}
		if st.MemberAddMode != "" {
			if err := api.SetGroupMemberAddMode(ctx, group, types.GroupMemberAddMode(st.MemberAddMode)); err != nil {
				return GroupAdminResult{}, mapGroupError(err)
			}
		}
		return GroupAdminResult{Group: group.String()}, nil
	}
	return GroupAdminResult{}, newErr(CodeInternal, false, "unhandled groupAdmin action %q", a.Action)
}

// GroupAdmin answers `groupAdmin` on top of whatsmeow.
func (t *WMTransport) GroupAdmin(ctx context.Context, a GroupAdminArgs) (GroupAdminResult, error) {
	if err := t.ready(); err != nil {
		return GroupAdminResult{}, err
	}
	out, perr := runGroupAdmin(ctx, t.cli, a)
	if perr != nil {
		return GroupAdminResult{}, perr
	}
	return out, nil
}
