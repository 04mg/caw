package workspace

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	eventsDirName      = ".caw"
	eventsFileName     = "events.jsonl"
	maxStoredEvents    = 500
	maxEventMessageLen = 16000
)

// AgentEvent is one message posted by an agent into the shared workspace
// event log. Agents append JSON lines to <workspace>/.caw/events.jsonl and
// the events panel reads them back through the API.
type AgentEvent struct {
	TS      string `json:"ts"`
	From    string `json:"from"`
	Type    string `json:"type,omitempty"`
	Message string `json:"message"`
}

type AppendEventRequest struct {
	Path    string `json:"path"`
	TS      string `json:"ts"`
	From    string `json:"from"`
	Agent   string `json:"agent"`
	Type    string `json:"type"`
	Message string `json:"message"`
}

var eventsMu sync.Mutex

func eventsFilePath(workspacePath string) (string, error) {
	if strings.TrimSpace(workspacePath) == "" {
		return "", errors.New("path required")
	}
	abs, err := filepath.Abs(workspacePath)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", ErrNotDir
	}
	return filepath.Join(abs, eventsDirName, eventsFileName), nil
}

// ListEvents reads the workspace event log and returns the most recent
// entries in chronological order. Missing files yield an empty list.
func (s *Service) ListEvents(workspacePath string) ([]AgentEvent, error) {
	file, err := eventsFilePath(workspacePath)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(file)
	if err != nil {
		if os.IsNotExist(err) {
			return []AgentEvent{}, nil
		}
		return nil, err
	}
	defer f.Close()

	events := []AgentEvent{}
	scanner := bufio.NewScanner(f)
	// Allow long event lines (up to 1 MB).
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if ev, ok := parseEventLine(line); ok {
			events = append(events, ev)
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if len(events) > maxStoredEvents {
		events = events[len(events)-maxStoredEvents:]
	}
	return events, nil
}

func parseEventLine(line string) (AgentEvent, bool) {
	var raw map[string]any
	if err := json.Unmarshal([]byte(line), &raw); err == nil {
		ev := AgentEvent{
			TS:      firstString(raw, "ts", "time", "timestamp"),
			From:    firstString(raw, "from", "agent", "author"),
			Type:    firstString(raw, "type", "kind", "level"),
			Message: firstString(raw, "message", "msg", "text"),
		}
		if ev.Message == "" && ev.From == "" {
			return AgentEvent{}, false
		}
		if ev.From == "" {
			ev.From = "agent"
		}
		return ev, true
	}
	// Tolerate plain-text lines so hand-written logs still show up.
	return AgentEvent{From: "agent", Message: line}, true
}

func firstString(m map[string]any, keys ...string) string {
	for _, key := range keys {
		if v, ok := m[key].(string); ok && strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// AppendEvent adds one event to the workspace event log. It also creates
// the .caw directory and a .gitignore so local agent chatter stays untracked.
func (s *Service) AppendEvent(req AppendEventRequest) (AgentEvent, error) {
	file, err := eventsFilePath(req.Path)
	if err != nil {
		return AgentEvent{}, err
	}
	message := strings.TrimSpace(req.Message)
	if message == "" {
		return AgentEvent{}, errors.New("message required")
	}
	if len(message) > maxEventMessageLen {
		return AgentEvent{}, errors.New("message too long")
	}
	from := strings.TrimSpace(req.From)
	if from == "" {
		from = strings.TrimSpace(req.Agent)
	}
	if from == "" {
		from = "agent"
	}
	eventType := strings.TrimSpace(req.Type)
	if eventType == "" {
		eventType = "info"
	}
	ts := strings.TrimSpace(req.TS)
	if ts == "" {
		ts = time.Now().UTC().Format(time.RFC3339)
	}
	ev := AgentEvent{
		TS:      ts,
		From:    from,
		Type:    eventType,
		Message: message,
	}

	dir := filepath.Dir(file)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return AgentEvent{}, err
	}
	gitignore := filepath.Join(dir, ".gitignore")
	if _, err := os.Stat(gitignore); os.IsNotExist(err) {
		_ = os.WriteFile(gitignore, []byte("*\n"), 0644)
	}

	line, err := json.Marshal(ev)
	if err != nil {
		return AgentEvent{}, err
	}

	eventsMu.Lock()
	defer eventsMu.Unlock()
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0644)
	if err != nil {
		return AgentEvent{}, err
	}
	defer f.Close()
	if _, err := f.Write(append(line, '\n')); err != nil {
		return AgentEvent{}, err
	}
	return ev, nil
}

// ClearEvents removes the workspace event log.
func (s *Service) ClearEvents(workspacePath string) error {
	file, err := eventsFilePath(workspacePath)
	if err != nil {
		return err
	}
	eventsMu.Lock()
	defer eventsMu.Unlock()
	if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
