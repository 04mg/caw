import { useCallback, useEffect, useRef, useState } from 'react'
import {
  RefreshCw, Trash2, PanelLeftClose, PanelRightClose, Folder, Loader2, Bell,
} from 'lucide-react'
import { Button } from '@/components/button'

interface AgentEvent {
  ts?: string
  from?: string
  type?: string
  message: string
}

interface EventsPanelProps {
  workspacePath: string
  onClose?: () => void
  isRight?: boolean
  onShowFiles?: () => void
}

const POLL_MS = 2000
const MAX_VISIBLE = 300

function eventTypeStyle(type: string): string {
  switch (type.toLowerCase()) {
    case 'result':
    case 'done':
    case 'success':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
    case 'error':
    case 'failed':
      return 'border-red-500/30 bg-red-500/10 text-red-400'
    case 'question':
    case 'warning':
    case 'warn':
      return 'border-amber-500/30 bg-amber-500/10 text-amber-400'
    case 'task':
    case 'handoff':
      return 'border-violet-500/30 bg-violet-500/10 text-violet-300'
    default:
      return 'border-border bg-secondary/40 text-muted-foreground'
  }
}

function formatEventTime(ts?: string): string {
  if (!ts) return ''
  const date = new Date(ts)
  if (isNaN(date.getTime())) return ts
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function EventsPanel({ workspacePath, onClose, isRight = false, onShowFiles }: EventsPanelProps) {
  const [events, setEvents] = useState<AgentEvent[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const requestIdRef = useRef(0)

  const fetchEvents = useCallback(async (showSpinner = false) => {
    if (!workspacePath) {
      setEvents([])
      return
    }
    const requestId = ++requestIdRef.current
    if (showSpinner) setLoading(true)
    try {
      const res = await fetch(`/api/workspaces/events?path=${encodeURIComponent(workspacePath)}`, {
        cache: 'no-store',
      })
      if (!res.ok) {
        if (requestId === requestIdRef.current) setError('Failed to load events')
        return
      }
      const json = (await res.json()) as { data?: AgentEvent[] } | AgentEvent[]
      const payload = (json as { data?: AgentEvent[] })?.data ?? (json as AgentEvent[])
      if (requestId !== requestIdRef.current) return
      const list = Array.isArray(payload) ? payload : []
      setEvents(list.length > MAX_VISIBLE ? list.slice(list.length - MAX_VISIBLE) : list)
      setError(null)
    } catch {
      if (requestId === requestIdRef.current) setError('Failed to load events')
    } finally {
      if (showSpinner && requestId === requestIdRef.current) setLoading(false)
    }
  }, [workspacePath])

  useEffect(() => {
    stickToBottomRef.current = true
    fetchEvents(true)
    const timer = setInterval(() => fetchEvents(false), POLL_MS)
    return () => clearInterval(timer)
  }, [fetchEvents])

  useEffect(() => {
    if (stickToBottomRef.current && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight
    }
  }, [events])

  const handleScroll = () => {
    const el = listRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
  }

  const handleClear = async () => {
    if (!workspacePath) return
    if (!window.confirm('Clear all agent events for this workspace?')) return
    try {
      await fetch('/api/workspaces/events', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: workspacePath }),
      })
      setEvents([])
    } catch { /* ignore */ }
  }

  return (
    <div className="flex h-full flex-col bg-background select-none">
      <div className={`flex items-center gap-2 border-b border-border px-3 h-[33px] shrink-0 bg-secondary/20 ${isRight ? '' : 'flex-row-reverse'}`}>
        <Button
          variant="ghost"
          size="icon"
          className="h-5 w-5 hover:text-foreground"
          onClick={() => fetchEvents(true)}
          disabled={loading}
          title="Refresh events"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
        </Button>
        <span className="flex items-center gap-1.5 flex-1 text-xs font-medium text-muted-foreground truncate">
          <Bell className="h-3 w-3 shrink-0" />
          Events
        </span>
        {events.length > 0 && (
          <span className="text-[10px] text-muted-foreground tabular-nums shrink-0">
            {events.length}
          </span>
        )}
        {events.length > 0 && (
          <Button
            variant="ghost"
            size="icon"
            className="h-5 w-5 hover:text-destructive"
            onClick={handleClear}
            title="Clear events"
          >
            <Trash2 className="h-3 w-3" />
          </Button>
        )}
        {onShowFiles && (
          <Button
            variant="ghost"
            size="icon"
            className="h-5 w-5 hover:text-foreground"
            onClick={onShowFiles}
            title="Workspace Files"
          >
            <Folder className="h-3 w-3" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="h-5 w-5 hover:text-foreground"
          onClick={onClose}
          title="Close Sidebar"
        >
          {isRight ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelLeftClose className="h-3.5 w-3.5" />}
        </Button>
      </div>

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto thin-scroll"
        style={{ scrollbarWidth: 'thin' }}
      >
        {!workspacePath ? (
          <p className="text-xs text-muted-foreground italic text-center mt-4">No workspace open.</p>
        ) : events.length === 0 ? (
          <div className="px-4 py-6 text-center space-y-2">
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground mx-auto" />
            ) : (
              <>
                <p className="text-xs text-muted-foreground">No agent events yet.</p>
                <p className="text-[10px] text-muted-foreground/70 leading-relaxed">
                  Agents append JSON lines to
                  <code className="mx-1 rounded bg-secondary/60 px-1 py-0.5 font-mono">.caw/events.jsonl</code>
                  in this workspace.
                </p>
              </>
            )}
          </div>
        ) : (
          events.map((ev, i) => (
            <div key={`${ev.ts || ''}-${i}`} className="border-b border-border/70 px-3 py-2 text-xs">
              <div className="flex items-center gap-1.5 mb-1 min-w-0">
                <span className="font-medium text-foreground truncate">{ev.from || 'agent'}</span>
                {ev.type && (
                  <span className={`shrink-0 rounded border px-1 py-px text-[9px] uppercase tracking-wide ${eventTypeStyle(ev.type)}`}>
                    {ev.type}
                  </span>
                )}
                {ev.ts && (
                  <span className="ml-auto shrink-0 text-[10px] text-muted-foreground tabular-nums">
                    {formatEventTime(ev.ts)}
                  </span>
                )}
              </div>
              <div className="whitespace-pre-wrap break-words text-foreground/85 leading-relaxed select-text">
                {ev.message}
              </div>
            </div>
          ))
        )}
        {error && (
          <p className="px-3 py-2 text-[11px] text-red-400">{error}</p>
        )}
      </div>
    </div>
  )
}
