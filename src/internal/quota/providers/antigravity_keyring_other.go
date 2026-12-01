//go:build !windows && !darwin

package providers

import (
	"bytes"
	"fmt"
	"os/exec"
)

func readAgyKeyringToken() ([]byte, error) {
	cmd := exec.Command("secret-tool", "lookup", "service", "gemini", "account", "antigravity")
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("secret-tool lookup: %w", err)
	}
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("empty secret-tool entry for gemini:antigravity")
	}
	return trimmed, nil
}
