package prefs

import (
	"path/filepath"
	"testing"

	"github.com/04mg/caw/internal/state"
)

func TestDefaultMarkdownViewRoundTrip(t *testing.T) {
	store := state.NewStore(filepath.Join(t.TempDir(), "state.db"))
	defer store.Close()

	if got := GetPrefs(store).DefaultMarkdownView; got != MarkdownViewEditor {
		t.Fatalf("default DefaultMarkdownView = %q, want %q", got, MarkdownViewEditor)
	}

	p := GetPrefs(store)
	p.DefaultMarkdownView = MarkdownViewPreview
	if err := SetPrefs(store, p); err != nil {
		t.Fatalf("SetPrefs: %v", err)
	}
	if got := GetPrefs(store).DefaultMarkdownView; got != MarkdownViewPreview {
		t.Fatalf("DefaultMarkdownView = %q after save, want %q", got, MarkdownViewPreview)
	}

	p.DefaultMarkdownView = "bogus"
	if err := SetPrefs(store, p); err != nil {
		t.Fatalf("SetPrefs: %v", err)
	}
	if got := GetPrefs(store).DefaultMarkdownView; got != MarkdownViewEditor {
		t.Fatalf("invalid value stored as %q, want %q", got, MarkdownViewEditor)
	}
}

// Saving workspace state rewrites the settings table and only keeps an
// allow-list of keys; every shared pref must survive it.
func TestPrefsSurviveWorkspaceStateSave(t *testing.T) {
	store := state.NewStore(filepath.Join(t.TempDir(), "state.db"))
	defer store.Close()

	p := GetPrefs(store)
	p.DefaultNewAgent = "terminal"
	p.DefaultShell = "/bin/zsh"
	p.ParkedTerminals = 3
	p.DefaultMarkdownView = MarkdownViewPreview
	if err := SetPrefs(store, p); err != nil {
		t.Fatalf("SetPrefs: %v", err)
	}

	store.Set(state.AppState{})

	got := GetPrefs(store)
	if got.DefaultNewAgent != "terminal" || got.DefaultShell != "/bin/zsh" || got.ParkedTerminals != 3 {
		t.Errorf("prefs lost after state save: %+v", got)
	}
	if got.DefaultMarkdownView != MarkdownViewPreview {
		t.Errorf("DefaultMarkdownView = %q after state save, want %q", got.DefaultMarkdownView, MarkdownViewPreview)
	}
}
