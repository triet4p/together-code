package realtime

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Sentinel errors wrapped by the typed parse/system errors below.
var (
	ErrChangeErrors   = errors.New("realtime: change payload carries errors")
	ErrUnknownChange  = errors.New("realtime: unknown change type")
	ErrSystem         = errors.New("realtime: system error message")
	ErrJoinRejected   = errors.New("realtime: join rejected")
	ErrMalformedReply = errors.New("realtime: malformed reply payload")
)

// ChangeErrorsError surfaces a non-null errors field in a change payload.
// Such events are never dispatched as data.
type ChangeErrorsError struct {
	Errors string
}

func (e *ChangeErrorsError) Error() string {
	return fmt.Sprintf("realtime: postgres_changes errors: %s", e.Errors)
}

func (e *ChangeErrorsError) Is(target error) bool { return target == ErrChangeErrors }

// SystemError surfaces a system message whose status is not ok.
type SystemError struct {
	Status  string
	Message string
	Channel string
}

func (e *SystemError) Error() string {
	return fmt.Sprintf("realtime: system status=%q message=%q channel=%q", e.Status, e.Message, e.Channel)
}

func (e *SystemError) Is(target error) bool { return target == ErrSystem }

// Column describes one payload column entry.
type Column struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// ChangeEvent is the typed view of one postgres_changes payload in the
// observed live shape: data{type, schema, table, record, columns, errors,
// commit_timestamp} with top-level subscription ids. Parsing also accepts
// a top-level record/new shape for robustness.
type ChangeEvent struct {
	Type            string
	Schema          string
	Table           string
	Record          map[string]any
	OldRecord       map[string]any
	Columns         []Column
	CommitTimestamp time.Time
	SubscriptionIDs []int64
	WorkspaceID     string // record["workspace_id"], "" when absent/non-string
	RecordID        string // record["id"] rendered, "" when absent
	HasWorkspaceID  bool   // workspace_id key present in the effective record
}

// ParseChangeEvent parses one postgres_changes payload. INSERT and UPDATE
// carry the new row in record; DELETE may carry only the old key in record
// and/or old. A non-null, non-empty errors field yields a *ChangeErrorsError
// (with the partially parsed event) and the caller must not dispatch it.
func ParseChangeEvent(payload json.RawMessage) (ChangeEvent, error) {
	var outer map[string]json.RawMessage
	if err := json.Unmarshal(payload, &outer); err != nil {
		return ChangeEvent{}, fmt.Errorf("realtime: parse change payload: %w", err)
	}
	if outer == nil {
		return ChangeEvent{}, fmt.Errorf("realtime: parse change payload: %w", ErrMalformedReply)
	}

	ev := ChangeEvent{}
	if rawIDs, ok := outer["ids"]; ok {
		var ids []int64
		if err := json.Unmarshal(rawIDs, &ids); err == nil {
			ev.SubscriptionIDs = ids
		}
	}

	body := outer
	if data, ok := outer["data"]; ok && len(data) > 0 && string(data) != "null" {
		var wrapped map[string]json.RawMessage
		if err := json.Unmarshal(data, &wrapped); err == nil && wrapped != nil {
			body = wrapped
		}
	}

	if rawErrs, ok := body["errors"]; ok && !isEmptyErrors(rawErrs) {
		return ev, &ChangeErrorsError{Errors: strings.TrimSpace(string(rawErrs))}
	}

	ev.Type = rawString(body, "type")
	if ev.Type == "" {
		ev.Type = rawString(body, "eventType")
	}
	ev.Schema = rawString(body, "schema")
	ev.Table = rawString(body, "table")

	switch ev.Type {
	case EventInsert, EventUpdate, EventDelete:
	default:
		if ev.Type == "" {
			return ev, fmt.Errorf("realtime: change payload missing type: %w", ErrUnknownChange)
		}
		return ev, fmt.Errorf("realtime: change type %q: %w", ev.Type, ErrUnknownChange)
	}

	if rawCols, ok := body["columns"]; ok {
		var cols []Column
		if err := json.Unmarshal(rawCols, &cols); err != nil {
			return ev, fmt.Errorf("realtime: parse change columns: %w", err)
		}
		ev.Columns = cols
	}

	if rawTS, ok := body["commit_timestamp"]; ok {
		var ts string
		if err := json.Unmarshal(rawTS, &ts); err == nil && ts != "" {
			parsed, err := time.Parse(time.RFC3339Nano, ts)
			if err != nil {
				return ev, fmt.Errorf("realtime: parse commit_timestamp: %w", err)
			}
			ev.CommitTimestamp = parsed
		}
	}

	recordRaw, hasRecord := body["record"]
	if !hasRecord {
		recordRaw, hasRecord = body["new"]
	}
	if hasRecord && len(recordRaw) > 0 && string(recordRaw) != "null" {
		record, err := decodeRecord(recordRaw)
		if err != nil {
			return ev, fmt.Errorf("realtime: parse change record: %w", err)
		}
		ev.Record = record
	}
	if rawOld, ok := body["old"]; ok && len(rawOld) > 0 && string(rawOld) != "null" {
		old, err := decodeRecord(rawOld)
		if err != nil {
			return ev, fmt.Errorf("realtime: parse change old record: %w", err)
		}
		ev.OldRecord = old
	}

	effective := ev.Record
	if effective == nil {
		effective = ev.OldRecord
	}
	if effective != nil {
		if s, ok := effective["workspace_id"].(string); ok {
			ev.WorkspaceID = s
			ev.HasWorkspaceID = true
		} else if _, present := effective["workspace_id"]; present {
			ev.HasWorkspaceID = true
		}
		ev.RecordID = renderID(effective)
	}
	return ev, nil
}

func isEmptyErrors(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	s := string(trimmed)
	return s == "null" || s == "[]" || s == `""` || s == "{}"
}

func decodeRecord(raw json.RawMessage) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var record map[string]any
	if err := dec.Decode(&record); err != nil {
		return nil, err
	}
	return record, nil
}

func renderID(record map[string]any) string {
	switch v := record["id"].(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case float64:
		return fmt.Sprintf("%v", v)
	default:
		return ""
	}
}

func rawString(m map[string]json.RawMessage, key string) string {
	raw, ok := m[key]
	if !ok {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return ""
	}
	return s
}

// SystemMessage is the typed view of a system event payload.
type SystemMessage struct {
	Status    string
	Message   string
	Extension string
	Channel   string
}

// ParseSystemMessage parses a system payload. The success message
// ("Subscribed to PostgreSQL" / status ok) parses cleanly; any other
// status yields the parsed message plus a *SystemError.
func ParseSystemMessage(payload json.RawMessage) (SystemMessage, error) {
	var raw struct {
		Status    string `json:"status"`
		Message   string `json:"message"`
		Extension string `json:"extension"`
		Channel   string `json:"channel"`
	}
	if err := json.Unmarshal(payload, &raw); err != nil {
		return SystemMessage{}, fmt.Errorf("realtime: parse system payload: %w", err)
	}
	msg := SystemMessage{
		Status:    raw.Status,
		Message:   raw.Message,
		Extension: raw.Extension,
		Channel:   raw.Channel,
	}
	if !strings.EqualFold(msg.Status, "ok") {
		return msg, &SystemError{Status: msg.Status, Message: msg.Message, Channel: msg.Channel}
	}
	return msg, nil
}

// Subscription maps a server-assigned subscription id to its table.
type Subscription struct {
	ID     int64  `json:"id"`
	Event  string `json:"event"`
	Schema string `json:"schema"`
	Table  string `json:"table"`
	Filter string `json:"filter"`
}

// Reply is the typed view of a phx_reply payload.
type Reply struct {
	Status        string
	Subscriptions []Subscription
}

// ParseReply parses a phx_reply payload ({status, response}). A non-ok
// status yields the parsed reply plus a *JoinRejected-flavoured error
// wrapping ErrJoinRejected; callers for heartbeat replies should check
// Status themselves before treating it as a join failure.
func ParseReply(payload json.RawMessage) (Reply, error) {
	var raw struct {
		Status   string `json:"status"`
		Response struct {
			PostgresChanges []Subscription `json:"postgres_changes"`
		} `json:"response"`
	}
	if err := json.Unmarshal(payload, &raw); err != nil {
		return Reply{}, fmt.Errorf("realtime: parse reply payload: %w", err)
	}
	reply := Reply{Status: raw.Status, Subscriptions: raw.Response.PostgresChanges}
	if !strings.EqualFold(reply.Status, "ok") {
		return reply, fmt.Errorf("realtime: reply status %q: %w", reply.Status, ErrJoinRejected)
	}
	return reply, nil
}
