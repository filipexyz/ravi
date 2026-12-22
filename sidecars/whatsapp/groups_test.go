package main

import (
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

const testGroup = "120363000000000001@g.us"

func lidJID(user string) types.JID { return types.JID{User: user, Server: types.HiddenUserServer} }
func pnJID(user string) types.JID  { return types.JID{User: user, Server: types.DefaultUserServer} }

func TestGroupInfoThroughTheSessionAnswersAndValidatesItsArguments(t *testing.T) {
	fake := NewFakeTransport(true)
	fake.Groups = map[string]GroupInfoResult{testGroup: {
		Group: testGroup, Name: "Grupo de teste", AddressingMode: "lid",
		Participants: []GroupParticipantInfo{{JID: "100000000000003@lid", LID: "100000000000003@lid", PN: "5511900000003@s.whatsapp.net", Admin: true}},
	}}
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	h.req("ok", "groupInfo", map[string]any{"group": testGroup})
	h.req("dm", "groupInfo", map[string]any{"group": "5511900000002@s.whatsapp.net"})
	h.req("junk", "groupInfo", map[string]any{"group": "nope"})
	h.req("extra", "groupInfo", map[string]any{"group": testGroup, "surprise": 1})
	h.req("gone", "groupInfo", map[string]any{"group": "120363000000000999@g.us"})

	r := h.res("ok")
	if r["ok"] != true {
		t.Fatalf("groupInfo failed: %v", r)
	}
	res, _ := r["result"].(map[string]any)
	parts, _ := res["participants"].([]any)
	if res["group"] != testGroup || res["name"] != "Grupo de teste" || len(parts) != 1 {
		t.Fatalf("result = %v", res)
	}
	for id, want := range map[string]string{"dm": "invalid_args", "junk": "invalid_args", "extra": "invalid_args", "gone": "invalid_args"} {
		if r := h.res(id); r["ok"] != false || errCode(r) != want {
			t.Errorf("request %s: ok=%v code=%q, want %q", id, r["ok"], errCode(r), want)
		}
	}
	if gone := h.res("gone"); gone["error"].(map[string]any)["retryable"] != false {
		t.Errorf("a missing group is not retryable: %v", gone)
	}
	// Arguments the Session refuses never reach the transport.
	fake.mu.Lock()
	asked := append([]string(nil), fake.GroupAsked...)
	fake.mu.Unlock()
	sort.Strings(asked)
	if want := []string{"120363000000000001@g.us", "120363000000000999@g.us"}; !reflect.DeepEqual(asked, want) {
		t.Errorf("the transport was asked %v, want only %v", asked, want)
	}
}

func TestGroupInfoBeforeConnectingIsRetryableNotConnected(t *testing.T) {
	h := newHarness(t, NewFakeTransport(true), time.Second)
	h.hello()
	h.req("g", "groupInfo", map[string]any{"group": testGroup})
	r := h.res("g")
	e, _ := r["error"].(map[string]any)
	if r["ok"] != false || errCode(r) != "not_connected" || e["retryable"] != true {
		t.Fatalf("response = %v", r)
	}
}

func TestGroupInfoResultMapsLIDPhoneAndAdminsWithoutDeviceSuffixes(t *testing.T) {
	lookup := lidLookup{
		pnForLID: func(j types.JID) types.JID {
			if j.User == "100000000000004" {
				return pnJID("5511900000004")
			}
			return types.EmptyJID
		},
		lidForPN: func(j types.JID) types.JID {
			if j.User == "5511900000005" {
				return lidJID("100000000000005")
			}
			return types.EmptyJID
		},
	}
	gi := &types.GroupInfo{
		JID:            types.JID{User: "120363000000000001", Server: types.GroupServer},
		GroupName:      types.GroupName{Name: "Grupo de teste"},
		GroupTopic:     types.GroupTopic{Topic: "descrição"},
		AddressingMode: types.AddressingModeLID,
		Participants: []types.GroupParticipant{
			{JID: lidJID("100000000000003"), LID: lidJID("100000000000003"), PhoneNumber: pnJID("5511900000003"), IsAdmin: true},
			{JID: types.JID{User: "100000000000004", Server: types.HiddenUserServer, Device: 7}},
			{JID: pnJID("5511900000005"), IsSuperAdmin: true},
			{JID: pnJID("5511900000006")},
		},
	}
	got := groupInfoResultFrom(gi, lookup)
	want := GroupInfoResult{
		Group: testGroup, Name: "Grupo de teste", Description: "descrição", AddressingMode: "lid",
		Participants: []GroupParticipantInfo{
			{JID: "100000000000003@lid", LID: "100000000000003@lid", PN: "5511900000003@s.whatsapp.net", Admin: true},
			{JID: "100000000000004@lid", LID: "100000000000004@lid", PN: "5511900000004@s.whatsapp.net"},
			{JID: "5511900000005@s.whatsapp.net", LID: "100000000000005@lid", PN: "5511900000005@s.whatsapp.net", Admin: true, SuperAdmin: true},
			{JID: "5511900000006@s.whatsapp.net", PN: "5511900000006@s.whatsapp.net"},
		},
	}
	if !reflect.DeepEqual(got, want) {
		gb, _ := json.Marshal(got)
		wb, _ := json.Marshal(want)
		t.Fatalf("got  %s\nwant %s", gb, wb)
	}
	b, _ := json.Marshal(groupInfoResultFrom(&types.GroupInfo{JID: gi.JID}, lidLookup{}))
	if !strings.Contains(string(b), `"participants":[]`) {
		t.Fatalf("an empty group must answer participants [], got %s", b)
	}
	if err := validateLine(t, []byte(`{"v":1,"t":"res","id":"g","op":"groupInfo","ok":true,"result":`+string(mustJSON(t, got))+`}`)); err != nil {
		t.Fatalf("result violates the schema: %v", err)
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestGroupInfoUpdatesBecomeSchemaValidGroupUpdateEvents(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StateConnected, sink: sink}
	actor := lidJID("100000000000003")
	evt := &events.GroupInfo{
		JID:       types.JID{User: "120363000000000001", Server: types.GroupServer},
		Sender:    &actor,
		Timestamp: time.UnixMilli(1796070220000),
		Join:      []types.JID{lidJID("100000000000005")},
		Leave:     []types.JID{{User: "100000000000006", Server: types.HiddenUserServer, Device: 3}},
		Promote:   []types.JID{lidJID("100000000000004")},
		Demote:    []types.JID{lidJID("100000000000007")},
		Name:      &types.GroupName{Name: "Novo assunto"},
		Topic:     &types.GroupTopic{Topic: "nova descrição"},
		Announce:  &types.GroupAnnounce{IsAnnounce: true},
		Locked:    &types.GroupLocked{IsLocked: false},
	}
	tr.onGroupInfo(evt)
	var got []string
	for _, e := range sink.events {
		if e.Name != "group_update" {
			t.Fatalf("unexpected event %s", e.Name)
		}
		d := e.Data.(map[string]any)
		got = append(got, d["change"].(string)+"|"+valueOf(d))
		frame := map[string]any{"v": 1, "t": "evt", "eventId": "e1", "ev": e.Name, "at": 1, "ack": false, "data": d}
		if err := validateLine(t, mustJSON(t, frame)); err != nil {
			t.Fatalf("%v violates the schema: %v", d, err)
		}
		if d["actor"] != "100000000000003@lid" || d["group"] != testGroup || d["timestamp"] != int64(1796070220000) {
			t.Fatalf("envelope = %v", d)
		}
	}
	want := []string{
		"participants_added|100000000000005@lid", "participants_removed|100000000000006@lid",
		"participants_promoted|100000000000004@lid", "participants_demoted|100000000000007@lid",
		"subject|Novo assunto", "description|nova descrição", "settings|announce:true", "settings|locked:false",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %v\nwant %v", got, want)
	}
}

func valueOf(d map[string]any) string {
	if j, ok := d["jids"].([]string); ok {
		return strings.Join(j, ",")
	}
	v, _ := d["value"].(string)
	return v
}

func TestADeletedGroupDescriptionAndOversizedSubjectStayWithinTheSchema(t *testing.T) {
	ups := groupUpdatesFrom(&events.GroupInfo{
		Name:  &types.GroupName{Name: strings.Repeat("é", 3000)},
		Topic: &types.GroupTopic{Topic: "x", TopicDeleted: true},
	})
	if len(ups) != 2 || ups[1].Value != "" || len(ups[0].Value) > 2048 || !isValidUTF8(ups[0].Value) {
		t.Fatalf("updates = %d, subject bytes %d", len(ups), len(ups[0].Value))
	}
	sink := &recordingSink{}
	tr := &WMTransport{sink: sink}
	tr.emitGroupUpdate(types.JID{User: "1", Server: types.GroupServer}, nil, 5, ups[1])
	if _, ok := sink.events[0].Data.(map[string]any)["value"]; !ok {
		t.Fatal("a removed description still reports an empty value so the host can clear it")
	}
}

func isValidUTF8(s string) bool { return strings.ToValidUTF8(s, "�") == s }

func TestJoinedGroupIsCreatedForNewGroupsAndParticipantsAddedOtherwise(t *testing.T) {
	me := types.JID{User: "5511900000001", Server: types.DefaultUserServer, Device: 12}
	creator := pnJID("5511900000001")
	group := types.GroupInfo{
		JID:          types.JID{User: "120363000000000001", Server: types.GroupServer},
		GroupCreated: time.UnixMilli(1796070300000),
		Participants: []types.GroupParticipant{{JID: pnJID("5511900000001")}, {JID: pnJID("5511900000002")}},
	}
	cli := &whatsmeow.Client{Store: &store.Device{ID: &me}}

	sink := &recordingSink{}
	tr := &WMTransport{cli: cli, sink: sink}
	tr.onJoinedGroup(&events.JoinedGroup{Type: "new", Sender: &creator, GroupInfo: group})
	d := sink.events[0].Data.(map[string]any)
	if d["change"] != "created" || !reflect.DeepEqual(d["jids"], []string{"5511900000001@s.whatsapp.net", "5511900000002@s.whatsapp.net"}) {
		t.Fatalf("new group: %v", d)
	}

	sink = &recordingSink{}
	tr = &WMTransport{cli: cli, sink: sink}
	tr.onJoinedGroup(&events.JoinedGroup{Reason: "invite", GroupInfo: group})
	d = sink.events[0].Data.(map[string]any)
	if d["change"] != "participants_added" || !reflect.DeepEqual(d["jids"], []string{"5511900000001@s.whatsapp.net"}) {
		t.Fatalf("added to an existing group: %v", d)
	}
	if _, has := d["actor"]; has {
		t.Fatalf("no sender, no actor: %v", d)
	}
}

func TestGroupEventsAreRoutedByTheWhatsmeowHandler(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StateConnected, sink: sink}
	if !tr.handle(&events.GroupInfo{JID: types.JID{User: "1", Server: types.GroupServer}, Name: &types.GroupName{Name: "x"}}) {
		t.Fatal("the handler must report success for a group change")
	}
	if len(sink.events) != 1 || sink.events[0].Name != "group_update" {
		t.Fatalf("events = %+v", sink.events)
	}
}
