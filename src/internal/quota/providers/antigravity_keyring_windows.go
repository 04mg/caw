//go:build windows

package providers

import (
	"bytes"
	"fmt"
	"syscall"
	"unsafe"
)

var (
	advapi32DLL   = syscall.NewLazyDLL("advapi32.dll")
	procCredReadW = advapi32DLL.NewProc("CredReadW")
	procCredFree  = advapi32DLL.NewProc("CredFree")
)

const credTypeGeneric = 1

type windowsCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

func readAgyKeyringToken() ([]byte, error) {
	target, err := syscall.UTF16PtrFromString("gemini:antigravity")
	if err != nil {
		return nil, err
	}

	var cred *windowsCredential
	r1, _, callErr := procCredReadW.Call(
		uintptr(unsafe.Pointer(target)),
		credTypeGeneric,
		0,
		uintptr(unsafe.Pointer(&cred)),
	)
	if r1 == 0 || cred == nil {
		return nil, fmt.Errorf("CredReadW(gemini:antigravity): %w", callErr)
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(cred)))

	if cred.CredentialBlob == nil || cred.CredentialBlobSize == 0 {
		return nil, fmt.Errorf("empty credential blob for gemini:antigravity")
	}

	raw := unsafe.Slice(cred.CredentialBlob, cred.CredentialBlobSize)
	out := make([]byte, len(raw))
	copy(out, raw)
	trimmed := bytes.TrimSpace(out)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("empty credential blob for gemini:antigravity")
	}
	return trimmed, nil
}
