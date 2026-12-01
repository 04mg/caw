export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '')

// Name of the main key of a keydown event, as used in hotkey combos ("T",
// "ArrowLeft", "Space"...).
//
// On macOS, Option+letter produces a special character (Option+T → "†",
// Option+P → "π") or a dead key, so event.key never matches the letter. When
// Alt is held and event.key is not a plain ASCII letter/digit we fall back to
// the physical key (event.code: KeyT, Digit1). On layouts where Alt keeps the
// letter (Windows/Linux, AZERTY...) event.key is still used as-is.
// Punctuation keys by physical position (US layout names), so Option+[ or
// Option+/ record and match as "[" and "/" instead of “ or ÷.
const CODE_PUNCTUATION: Record<string, string> = {
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/', Minus: '-', Equal: '=', Backquote: '`',
}

export function hotkeyKey(e: KeyboardEvent): string {
  if (e.key === ' ' || e.code === 'Space') return 'Space'
  if (e.altKey && !/^[A-Za-z0-9]$/.test(e.key)) {
    const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code)
    if (m) return m[1] || m[2]
    if (isMac && CODE_PUNCTUATION[e.code]) return CODE_PUNCTUATION[e.code]
  }
  return e.key.length === 1 ? e.key.toUpperCase() : e.key
}

const MAC_SYMBOLS: Record<string, string> = { Alt: '⌥', Ctrl: '⌃', Meta: '⌘', Shift: '⇧' }

const ARROWS: Record<string, string> = { ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓' }

// Human-readable combo: macOS symbols on Mac ("⌥T"), "Alt+T" elsewhere.
export function formatHotkey(combo: string): string {
  const parts = combo.split('+').map((p) => ARROWS[p] ?? p)
  if (!isMac) return parts.map((p) => (p === 'Meta' ? 'Win' : p)).join('+')
  return parts.map((p) => MAC_SYMBOLS[p] ?? p).join('')
}
