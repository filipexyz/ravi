package main

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/types"
)

func strp(s string) *string { return &s }
func boolp(b bool) *bool    { return &b }

func TestValidateGroupAdminPerAction(t *testing.T) {
	user := "5511900000002@s.whatsapp.net"
	good := map[string]GroupAdminArgs{
		"create":                 {Action: "create", Name: "Novo", Participants: []string{user}},
		"create-empty":           {Action: "create", Name: "Novo"},
		"add":                    {Action: "add", Group: testGroup, Participants: []string{user}},
		"remove":                 {Action: "remove", Group: testGroup, Participants: []string{user}},
		"promote":                {Action: "promote", Group: testGroup, Participants: []string{user}},
		"demote":                 {Action: "demote", Group: testGroup, Participants: []string{user}},
		"invite":                 {Action: "invite", Group: testGroup},
		"join":                   {Action: "join", Code: "AbCdEfGhIjKlMn"},
		"leave":                  {Action: "leave", Group: testGroup},
		"rename":                 {Action: "rename", Group: testGroup, Name: "Outro"},
		"description":            {Action: "setDescription", Group: testGroup, Description: strp("texto")},
		"description-rm":         {Action: "setDescription", Group: testGroup, Description: strp("")},
		"name 100 chars":         {Action: "rename", Group: testGroup, Name: strings.Repeat("é", 100)},
		"description 2048 chars": {Action: "setDescription", Group: testGroup, Description: strp(strings.Repeat("é", 2048))},
		"settings":               {Action: "setSettings", Group: testGroup, Settings: &GroupAdminSettings{Announce: boolp(false)}},
	}
	for name, a := range good {
		a := a
		if e := validateGroupAdmin(&a); e != nil {
			t.Errorf("%s refused: %v", name, e)
		}
	}
	bad := map[string]GroupAdminArgs{
		"unknown action":                 {Action: "dance", Group: testGroup},
		"create without name":            {Action: "create"},
		"create with group":              {Action: "create", Name: "x", Group: testGroup},
		"add without participants":       {Action: "add", Group: testGroup},
		"add to a DM":                    {Action: "add", Group: user, Participants: []string{user}},
		"add a group as member":          {Action: "add", Group: testGroup, Participants: []string{testGroup}},
		"add junk member":                {Action: "add", Group: testGroup, Participants: []string{"nope"}},
		"leave with name":                {Action: "leave", Group: testGroup, Name: "x"},
		"rename without name":            {Action: "rename", Group: testGroup},
		"rename name too long":           {Action: "rename", Group: testGroup, Name: strings.Repeat("a", 101)},
		"description too long":           {Action: "setDescription", Group: testGroup, Description: strp(strings.Repeat("a", 2049))},
		"description missing":            {Action: "setDescription", Group: testGroup},
		"join without code":              {Action: "join"},
		"join junk code":                 {Action: "join", Code: "not a code!"},
		"join with group":                {Action: "join", Code: "AbCdEfGhIjKlMn", Group: testGroup},
		"settings empty":                 {Action: "setSettings", Group: testGroup, Settings: &GroupAdminSettings{}},
		"settings bad mode":              {Action: "setSettings", Group: testGroup, Settings: &GroupAdminSettings{MemberAddMode: "anyone"}},
		"name over in characters":        {Action: "rename", Group: testGroup, Name: strings.Repeat("é", 101)},
		"description over in characters": {Action: "setDescription", Group: testGroup, Description: strp(strings.Repeat("é", 2049))},
		"too many participants":          {Action: "add", Group: testGroup, Participants: manyUsers(maxGroupParticipants + 1)},
	}
	for name, a := range bad {
		a := a
		e := validateGroupAdmin(&a)
		if e == nil || e.Code != CodeInvalidArgs || e.Retryable {
			t.Errorf("%s: got %v, want non-retryable invalid_args", name, e)
		}
	}
	if e := validateGroupAdmin(&GroupAdminArgs{Action: "add", Group: testGroup, Participants: manyUsers(maxGroupParticipants)}); e != nil {
		t.Errorf("exactly %d participants must be accepted: %v", maxGroupParticipants, e)
	}
}

func manyUsers(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = "55119" + strings.Repeat("0", 3) + string(rune('0'+i%10)) + "@s.whatsapp.net"
	}
	return out
}

func TestInviteCodeIsExtractedFromTheLink(t *testing.T) {
	for in, want := range map[string]string{
		"AbCdEfGhIjKlMn": "AbCdEfGhIjKlMn",
		"https://chat.whatsapp.com/AbCdEfGhIjKlMn":         "AbCdEfGhIjKlMn",
		"chat.whatsapp.com/AbCdEfGhIjKlMn?mode=ems_copy_c": "AbCdEfGhIjKlMn",
	} {
		a := GroupAdminArgs{Action: "join", Code: in}
		if e := validateGroupAdmin(&a); e != nil || a.Code != want {
			t.Errorf("%q → %q (%v), want %q", in, a.Code, e, want)
		}
	}
}

// stubGroups records the whatsmeow calls and can fail any of them.
type stubGroups struct {
	calls []string
	fail  map[string]error
	parts []types.GroupParticipant
	link  string
}

func (s *stubGroups) rec(name string, args ...any) error {
	s.calls = append(s.calls, name)
	return s.fail[name]
}
func (s *stubGroups) CreateGroup(ctx context.Context, req whatsmeow.ReqCreateGroup) (*types.GroupInfo, error) {
	if err := s.rec("create"); err != nil {
		return nil, err
	}
	return &types.GroupInfo{JID: types.JID{User: "120363000000000777", Server: types.GroupServer}}, nil
}
func (s *stubGroups) UpdateGroupParticipants(ctx context.Context, jid types.JID, changes []types.JID, action whatsmeow.ParticipantChange) ([]types.GroupParticipant, error) {
	if err := s.rec("participants:" + string(action)); err != nil {
		return nil, err
	}
	return s.parts, nil
}
func (s *stubGroups) GetGroupInviteLink(ctx context.Context, jid types.JID, reset bool) (string, error) {
	if reset {
		s.calls = append(s.calls, "reset!")
	}
	if err := s.rec("invite"); err != nil {
		return "", err
	}
	return s.link, nil
}
func (s *stubGroups) JoinGroupWithLink(ctx context.Context, code string) (types.JID, error) {
	if err := s.rec("join:" + code); err != nil {
		return types.JID{}, err
	}
	return types.JID{User: "120363000000000555", Server: types.GroupServer}, nil
}
func (s *stubGroups) LeaveGroup(ctx context.Context, jid types.JID) error { return s.rec("leave") }
func (s *stubGroups) SetGroupName(ctx context.Context, jid types.JID, name string) error {
	return s.rec("name:" + name)
}
func (s *stubGroups) SetGroupTopic(ctx context.Context, jid types.JID, p, n, topic string) error {
	return s.rec("topic:" + topic)
}
func (s *stubGroups) SetGroupAnnounce(ctx context.Context, jid types.JID, v bool) error {
	return s.rec("announce:" + map[bool]string{true: "true", false: "false"}[v])
}
func (s *stubGroups) SetGroupLocked(ctx context.Context, jid types.JID, v bool) error {
	return s.rec("locked:" + map[bool]string{true: "true", false: "false"}[v])
}
func (s *stubGroups) SetGroupMemberAddMode(ctx context.Context, jid types.JID, m types.GroupMemberAddMode) error {
	return s.rec("addmode:" + string(m))
}

func TestRunGroupAdminCallsTheRightWhatsmeowOperation(t *testing.T) {
	user := "5511900000002@s.whatsapp.net"
	cases := []struct {
		name  string
		args  GroupAdminArgs
		calls []string
		want  GroupAdminResult
	}{
		{"create", GroupAdminArgs{Action: "create", Name: "N", Participants: []string{user}}, []string{"create"}, GroupAdminResult{Group: "120363000000000777@g.us"}},
		{"add", GroupAdminArgs{Action: "add", Group: testGroup, Participants: []string{user}}, []string{"participants:add"}, GroupAdminResult{Group: testGroup}},
		{"remove", GroupAdminArgs{Action: "remove", Group: testGroup, Participants: []string{user}}, []string{"participants:remove"}, GroupAdminResult{Group: testGroup}},
		{"promote", GroupAdminArgs{Action: "promote", Group: testGroup, Participants: []string{user}}, []string{"participants:promote"}, GroupAdminResult{Group: testGroup}},
		{"demote", GroupAdminArgs{Action: "demote", Group: testGroup, Participants: []string{user}}, []string{"participants:demote"}, GroupAdminResult{Group: testGroup}},
		{"invite", GroupAdminArgs{Action: "invite", Group: testGroup}, []string{"invite"}, GroupAdminResult{Group: testGroup, InviteLink: "https://chat.whatsapp.com/XYZ"}},
		{"join", GroupAdminArgs{Action: "join", Code: "AbCdEfGhIjKlMn"}, []string{"join:AbCdEfGhIjKlMn"}, GroupAdminResult{Group: "120363000000000555@g.us"}},
		{"leave", GroupAdminArgs{Action: "leave", Group: testGroup}, []string{"leave"}, GroupAdminResult{Group: testGroup}},
		{"rename", GroupAdminArgs{Action: "rename", Group: testGroup, Name: "Novo"}, []string{"name:Novo"}, GroupAdminResult{Group: testGroup}},
		{"description", GroupAdminArgs{Action: "setDescription", Group: testGroup, Description: strp("d")}, []string{"topic:d"}, GroupAdminResult{Group: testGroup}},
		{"description removed", GroupAdminArgs{Action: "setDescription", Group: testGroup, Description: strp("")}, []string{"topic:"}, GroupAdminResult{Group: testGroup}},
		{"settings all", GroupAdminArgs{Action: "setSettings", Group: testGroup, Settings: &GroupAdminSettings{Announce: boolp(true), Locked: boolp(false), MemberAddMode: "admin_add"}},
			[]string{"announce:true", "locked:false", "addmode:admin_add"}, GroupAdminResult{Group: testGroup}},
		{"settings only locked", GroupAdminArgs{Action: "setSettings", Group: testGroup, Settings: &GroupAdminSettings{Locked: boolp(true)}}, []string{"locked:true"}, GroupAdminResult{Group: testGroup}},
	}
	for _, c := range cases {
		stub := &stubGroups{link: "https://chat.whatsapp.com/XYZ"}
		got, perr := runGroupAdmin(context.Background(), stub, c.args)
		if perr != nil {
			t.Errorf("%s: %v", c.name, perr)
			continue
		}
		if !reflect.DeepEqual(stub.calls, c.calls) {
			t.Errorf("%s: calls = %v, want %v", c.name, stub.calls, c.calls)
		}
		if got != c.want {
			t.Errorf("%s: result = %+v, want %+v", c.name, got, c.want)
		}
	}
}

func TestSettingsStopAtTheFirstFailure(t *testing.T) {
	stub := &stubGroups{fail: map[string]error{"announce:true": whatsmeow.ErrIQForbidden}}
	_, perr := runGroupAdmin(context.Background(), stub, GroupAdminArgs{Action: "setSettings", Group: testGroup,
		Settings: &GroupAdminSettings{Announce: boolp(true), Locked: boolp(true)}})
	if perr == nil || perr.Retryable {
		t.Fatalf("want a permanent error, got %v", perr)
	}
	if !reflect.DeepEqual(stub.calls, []string{"announce:true"}) {
		t.Errorf("calls = %v: nothing must run after the failure", stub.calls)
	}
}

func TestPartialParticipantFailureIsAnError(t *testing.T) {
	ok := types.GroupParticipant{JID: pnJID("5511900000002")}
	bad := types.GroupParticipant{JID: pnJID("5511900000003"), Error: 403}
	stub := &stubGroups{parts: []types.GroupParticipant{ok, bad}}
	_, perr := runGroupAdmin(context.Background(), stub, GroupAdminArgs{Action: "add", Group: testGroup, Participants: []string{"5511900000002@s.whatsapp.net", "5511900000003@s.whatsapp.net"}})
	if perr == nil || perr.Retryable || !strings.Contains(perr.Message, "1 of 2") {
		t.Fatalf("got %v, want a non-retryable error naming 1 of 2", perr)
	}
	if strings.Contains(perr.Message, "5511900000003") {
		t.Errorf("the error must not carry a full phone number: %s", perr.Message)
	}
	stub = &stubGroups{parts: []types.GroupParticipant{ok}}
	if _, perr := runGroupAdmin(context.Background(), stub, GroupAdminArgs{Action: "add", Group: testGroup, Participants: []string{"5511900000002@s.whatsapp.net"}}); perr != nil {
		t.Errorf("all participants ok must succeed: %v", perr)
	}
}

func TestGroupErrorsAreTypedAndPermanentWhenTheCallerCannotFixThem(t *testing.T) {
	for _, err := range []error{whatsmeow.ErrGroupNotFound, whatsmeow.ErrNotInGroup, whatsmeow.ErrIQForbidden, whatsmeow.ErrIQNotAuthorized,
		whatsmeow.ErrGroupInviteLinkUnauthorized, whatsmeow.ErrInviteLinkInvalid, whatsmeow.ErrInviteLinkRevoked} {
		if e := mapGroupError(err); e.Code != CodeInvalidArgs || e.Retryable {
			t.Errorf("%v → %v, want permanent invalid_args", err, e)
		}
	}
	if e := mapGroupError(errors.New("connection reset")); e.Retryable != true {
		t.Errorf("a network failure must stay retryable: %v", e)
	}
}

func TestInviteNeverResetsTheLink(t *testing.T) {
	stub := &stubGroups{link: "https://chat.whatsapp.com/XYZ"}
	if _, perr := runGroupAdmin(context.Background(), stub, GroupAdminArgs{Action: "invite", Group: testGroup}); perr != nil {
		t.Fatal(perr)
	}
	for _, c := range stub.calls {
		if c == "reset!" {
			t.Fatal("invite revoked the existing link")
		}
	}
}

func TestGroupAdminThroughTheSession(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	h.req("create", "groupAdmin", map[string]any{"action": "create", "name": "Novo", "participants": []string{"5511900000002@s.whatsapp.net"}})
	h.req("invite", "groupAdmin", map[string]any{"action": "invite", "group": testGroup})
	h.req("bad", "groupAdmin", map[string]any{"action": "add", "group": testGroup})
	h.req("extra", "groupAdmin", map[string]any{"action": "leave", "group": testGroup, "surprise": 1})
	if r := h.res("create"); r["ok"] != true || r["result"].(map[string]any)["group"] != "120363000000000777@g.us" {
		t.Errorf("create: %v", r)
	}
	if r := h.res("invite"); r["ok"] != true || r["result"].(map[string]any)["inviteLink"] == "" {
		t.Errorf("invite: %v", r)
	}
	for _, id := range []string{"bad", "extra"} {
		if r := h.res(id); r["ok"] != false || errCode(r) != "invalid_args" {
			t.Errorf("%s: %v", id, r)
		}
	}
	fake.mu.Lock()
	n := len(fake.Admin)
	fake.mu.Unlock()
	if n != 2 {
		t.Errorf("the transport saw %d requests, want only the 2 valid ones", n)
	}
}

func TestGroupAdminBeforeConnectingIsRetryableNotConnected(t *testing.T) {
	h := newHarness(t, NewFakeTransport(false), time.Second)
	h.hello()
	h.req("x", "groupAdmin", map[string]any{"action": "leave", "group": testGroup})
	r := h.res("x")
	if r["ok"] != false || errCode(r) != "not_connected" || r["error"].(map[string]any)["retryable"] != true {
		t.Errorf("got %v", r)
	}
}
