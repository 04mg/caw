// System clipboard helpers shared by the terminal panel and the OSC 52
// handler.

export type Osc52Request =
  | { kind: 'set', text: string }
  | { kind: 'clear' }
  | { kind: 'query' }

// parseOsc52 decodes the payload of an OSC 52 sequence (`Pc;Pd`, i.e. the
// part after `ESC ] 52 ;`). `Pc` lists the target selections (c, p, s, 0-7)
// and may be empty; `Pd` is base64 text, `?` for a query, or empty / invalid
// base64 to clear. Returns null when the payload can't be decoded.
export function parseOsc52(data: string): Osc52Request | null {
  const sep = data.indexOf(';')
  const payload = (sep >= 0 ? data.slice(sep + 1) : data).trim()
  if (payload === '?') return { kind: 'query' }
  if (!payload) return { kind: 'clear' }
  try {
    const binary = atob(payload.replace(/\s+/g, ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return { kind: 'set', text: new TextDecoder().decode(bytes) }
  } catch {
    return null
  }
}

// copyWithExecCommand copies text through a hidden textarea. It works outside
// secure contexts (plain-HTTP LAN access, where navigator.clipboard is
// undefined) as long as the page still has user activation. Focus is put back
// where it was so the terminal keeps receiving keystrokes.
function copyWithExecCommand(text: string): boolean {
  const previousFocus = document.activeElement as HTMLElement | null
  const textArea = document.createElement('textarea')
  textArea.value = text
  textArea.setAttribute('readonly', '')
  textArea.style.top = '0'
  textArea.style.left = '0'
  textArea.style.position = 'fixed'
  textArea.style.opacity = '0'
  document.body.appendChild(textArea)
  textArea.focus()
  textArea.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.body.removeChild(textArea)
  previousFocus?.focus?.({ preventScroll: true })
  return ok
}

// writeSystemClipboard writes text to the OS clipboard, preferring the async
// Clipboard API and falling back to execCommand('copy').
export async function writeSystemClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Not focused, permission denied or no user activation: try the
      // legacy path below.
    }
  }
  return copyWithExecCommand(text)
}
