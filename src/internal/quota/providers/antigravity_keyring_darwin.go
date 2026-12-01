//go:build darwin

package providers

import (
	"bytes"
	"fmt"
	"os/exec"
)

func readAgyKeyringToken() ([]byte, error) {
	cmd := exec.Command("security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w")
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("security find-generic-password: %w", err)
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("empty keychain entry for gemini:antigravity")
	}
	return trimmed, nil
}
