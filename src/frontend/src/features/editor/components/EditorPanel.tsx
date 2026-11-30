import { useEffect, useState, useRef, useCallback } from 'react'
import Editor, { DiffEditor, type Monaco } from '@monaco-editor/react'
import { Save, AlertCircle, RefreshCw, Check, GitBranch, Eye, Code } from 'lucide-react'
import { Button } from '@/components/button'
import { getFileCategory, isBinaryContent } from '../utils/fileType'
import { BinaryFileView } from './BinaryFileView'
import { ImagePreviewView } from './ImagePreviewView'
import { MarkdownPreviewView } from './MarkdownPreviewView'
import { PDFPreviewView } from './PDFPreviewView'
import { subscribeToFileTree, type FileTreeEvent } from '@/features/explorer/services/fileTreeWs'
import { pathsEqual } from '@/features/shared/utils/path'
import { isFileDirty, markFileDirty, clearFileDirty } from '../services/editorDirtyStore'
import { useFileDirty } from '../hooks/useFileDirty'
import { getCustomization, getDefaultMarkdownView, loadPrefs, subscribePrefs } from '@/features/prefs/stores/prefsStore'
import { monacoTheme, type CustomizationState } from '@/features/customization/theme'


function defineCawTheme(monaco: Monaco, customization = getCustomization()) {
  monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: true,
  })
  monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: true,
  })
  monaco.editor.defineTheme('caw-custom', monacoTheme(customization))
}

interface EditorPanelProps {
  filePath?: string
  isDiff?: boolean
  cwd: string
  onSaveSuccess?: () => void
  gitStatuses?: Record<string, string>
  onOpenDiff?: (filePath?: string) => void
  onOpenFile?: (filePath: string, line?: number, column?: number) => void
  revealLine?: number
  revealColumn?: number
}

export function EditorPanel({ filePath, isDiff, cwd, onSaveSuccess, gitStatuses, onOpenDiff, onOpenFile, revealLine, revealColumn }: EditorPanelProps) {
  const [content, setContent] = useState('')
  const [originalContent, setOriginalContent] = useState('')
  const [editedContent, setEditedContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<'idle' | 'success' | 'error'>('idle')
  const [forceOpenBinary, setForceOpenBinary] = useState(false)
  const [isBinaryRuntime, setIsBinaryRuntime] = useState(false)
  const [diskConflict, setDiskConflict] = useState(false)
  // Initial value for the model the first time a path is seen. After that,
  // Monaco keeps the model alive across unmounts and we must NOT overwrite it.
  const [initialValue, setInitialValue] = useState<string | undefined>(undefined)
  // Toggle between source editor and rendered markdown preview for .md files.
  // Files open in the view chosen in Settings → Workspaces (source by default).
  const [view, setView] = useState<'editor' | 'preview'>(() => getDefaultMarkdownView())
  // Set once the user toggles the view of the current file, so a prefs update
  // arriving later (e.g. prefs still loading on first open) doesn't override it.
  const viewToggledRef = useRef(false)
  const [, setCustomizationVersion] = useState(0)
  const isMarkdown = !!filePath && filePath.toLowerCase().endsWith('.md')
  // Only Markdown files have a preview; everything else always shows the editor.
  const activeView = isMarkdown ? view : 'editor'

  // Reset binary override when file changes
  useEffect(() => {
    setForceOpenBinary(false)
    setIsBinaryRuntime(false)
    setInitialValue(undefined)
    viewToggledRef.current = false
    setView(getDefaultMarkdownView())
  }, [filePath])

  // Prefs may still be loading when a restored tab mounts: apply the
  // preference once they arrive unless the user already toggled the view.
  useEffect(() => {
    const apply = () => {
      if (!viewToggledRef.current) setView(getDefaultMarkdownView())
    }
    const unsubscribe = subscribePrefs(apply)
    void loadPrefs().then(apply)
    return unsubscribe
  }, [])

  const originalContentRef = useRef('')
  const editorRef = useRef<any>(null)
  const monacoRef = useRef<Monaco | null>(null)
  const lastSavedAtRef = useRef(0)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const updateTheme = (customization = getCustomization()) => {
    if (monacoRef.current) {
      defineCawTheme(monacoRef.current, customization)
      monacoRef.current.editor.setTheme('caw-custom')
    }
    setCustomizationVersion((version) => version + 1)
    }
    const unsubscribe = subscribePrefs(updateTheme)
    const onCustomizationUpdated = (event: Event) => {
    const customization = (event as CustomEvent<CustomizationState>).detail
    if (customization) updateTheme(customization)
    }
    window.addEventListener('caw:customization-updated', onCustomizationUpdated)
    return () => {
    unsubscribe()
    window.removeEventListener('caw:customization-updated', onCustomizationUpdated)
    }
  }, [])

  // Helper: get the live Monaco model for this filePath (if any).
  const getLiveModel = useCallback(() => {
    if (!filePath || !monacoRef.current) return null
    const uri = monacoRef.current.Uri.parse(`file://${filePath}`)
    return monacoRef.current.editor.getModel(uri)
  }, [filePath])

  // Determine file language based on extension
  const getLanguage = (path?: string) => {
    if (!path) return 'plaintext'
    const ext = path.split('.').pop()?.toLowerCase()
    switch (ext) {
      case 'ts':
      case 'tsx':
        return 'typescript'
      case 'js':
      case 'jsx':
        return 'javascript'
      case 'json':
        return 'json'
      case 'go':
        return 'go'
      case 'css':
        return 'css'
      case 'html':
        return 'html'
      case 'md':
        return 'markdown'
      case 'py':
        return 'python'
      case 'sh':
      case 'bash':
        return 'shell'
      case 'yml':
      case 'yaml':
        return 'yaml'
      case 'xml':
        return 'xml'
      default:
        return 'plaintext'
    }
  }

  const loadFile = useCallback(async () => {
    if (!filePath) {
      if (isDiff) {
        // Load global git diff
        setLoading(true)
        setError(null)
        try {
          const res = await fetch(`/api/git/diffs?path=${encodeURIComponent(cwd)}`)
          if (res.ok) {
            const json = await res.json()
            setContent(json?.data?.content ?? '')
          } else {
            const json = await res.json().catch(() => null)
            setError(json?.error?.message ?? 'Failed to load git diff.')
          }
        } catch {
          setError('Network error loading git diff.')
        } finally {
          setLoading(false)
        }
      }
      return
    }

    const category = getFileCategory(filePath)
    if (!isDiff && category === 'image') {
      setLoading(false)
      setError(null)
      return
    }

    if (!isDiff && category === 'binary-likely' && !forceOpenBinary) {
      setLoading(false)
      setError(null)
      return
    }

    setLoading(true)
    setError(null)
    setSaveStatus('idle')

    try {
      if (isDiff) {
        // Fetch both original (from git HEAD) and current modified file content
        const [resOrig, resCurr] = await Promise.all([
          fetch(`/api/git/originals?path=${encodeURIComponent(filePath)}`),
          fetch(`/api/workspaces/files?path=${encodeURIComponent(filePath)}`),
        ])

        const origJson = resOrig.ok ? await resOrig.json() : null
        const currJson = resCurr.ok ? await resCurr.json() : null
        const origText = origJson?.data?.content ?? ''
        const currText = currJson?.data?.content ?? ''

        setOriginalContent(origText)
        setEditedContent(currText)
      } else {
        // Normal file read. We always fetch to get the on-disk content for
        // disk-conflict detection (originalContentRef). If a Monaco model
        // already exists for this path (keepCurrentModel), the Editor will
        // use it and ignore `defaultValue` — preserving undo/cursor/scroll.
        const res = await fetch(`/api/workspaces/files?path=${encodeURIComponent(filePath)}`)
        if (res.ok) {
          const json = await res.json()
          const text = json?.data?.content ?? ''
          setInitialValue(text)
          setEditedContent(text)
          originalContentRef.current = text
          setIsBinaryRuntime(isBinaryContent(text))

          // If a Monaco model already exists for this path (kept alive via
          // keepCurrentModel), `defaultValue` is ignored on mount. When the
          // file is NOT dirty (no unsaved user edits), sync the live model to
          // the on-disk content so reopening a file reflects external changes.
          // If the file IS dirty, leave the user's edits intact and surface a
          // disk-conflict prompt instead of silently clobbering their work.
          const model = getLiveModel()
          if (model) {
            const currentValue = model.getValue()
            if (currentValue !== text) {
              if (isFileDirty(filePath)) {
                setDiskConflict(true)
              } else {
                const fullRange = model.getFullModelRange()
                model.applyEdits([{ range: fullRange, text, forceMoveMarkers: true }])
                try { model.pushStackElement() } catch { /* ignore */ }
              }
            }
          }
        } else {
          const json = await res.json().catch(() => null)
          setError(json?.error?.message ?? `Failed to read file: ${res.statusText}`)
        }
      }
    } catch (err: any) {
      setError(err?.message || 'Error loading file content.')
    } finally {
      setLoading(false)
    }
  }, [filePath, isDiff, cwd, forceOpenBinary, getLiveModel])

  useEffect(() => {
    loadFile()
  }, [loadFile])

  // Reveal a specific line/column when the editor mounts (from "Find in
  // files") or when another pane requests a jump via the reveal-line event.
  const revealAt = useCallback((line?: number, column?: number) => {
    const editor = editorRef.current
    if (!editor || !line) return
    try {
      editor.revealLineInCenter(line)
      editor.setPosition({ lineNumber: line, column: (column ?? 0) + 1 })
      editor.focus()
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    if (filePath && revealLine) revealAt(revealLine, revealColumn)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, loading])

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ paneId: string; line: number; column?: number }>).detail
      if (!detail) return
      if (detail.line) revealAt(detail.line, detail.column)
    }
    window.addEventListener('caw:reveal-line', handler)
    return () => window.removeEventListener('caw:reveal-line', handler)
  }, [revealAt])

  const silentReload = useCallback(async () => {
    if (!filePath) return
    try {
      if (isDiff) {
        const [resOrig, resCurr] = await Promise.all([
          fetch(`/api/git/originals?path=${encodeURIComponent(filePath)}`),
          fetch(`/api/workspaces/files?path=${encodeURIComponent(filePath)}`),
        ])
        const origText = resOrig.ok ? (await resOrig.json())?.data?.content ?? '' : ''
        const currText = resCurr.ok ? (await resCurr.json())?.data?.content ?? '' : ''
        setOriginalContent(origText)
        setEditedContent(currText)
      } else {
        const res = await fetch(`/api/workspaces/files?path=${encodeURIComponent(filePath)}`)
        if (!res.ok) return
        const text = (await res.json())?.data?.content ?? ''
        setContent(text)
        setEditedContent(text)
        originalContentRef.current = text
        clearFileDirty(filePath)
        const model = getLiveModel()
        if (model) {
          const currentValue = model.getValue()
          if (currentValue !== text) {
            const fullRange = model.getFullModelRange()
            model.applyEdits([{ range: fullRange, text, forceMoveMarkers: true }])
          }
        }
      }
    } catch { /* ignore */ }
  }, [filePath, isDiff, getLiveModel])

  const handleReloadFromDisk = useCallback(() => {
    setDiskConflict(false)
    silentReload()
  }, [silentReload])

  useEffect(() => {
    if (!filePath || !cwd) return
    setDiskConflict(false)

    const handleEvent = (event: FileTreeEvent) => {
      if (event.type !== 'file-modified' || event.isDir) return
      if (!pathsEqual(event.path, filePath)) return
      if (Date.now() - lastSavedAtRef.current < 500) return

      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = setTimeout(() => {
        const dirty = !isDiff && isFileDirty(filePath)
        if (dirty) {
          setDiskConflict(true)
        } else {
          setDiskConflict(false)
          silentReload()
        }
      }, 300)
    }

    const unsub = subscribeToFileTree(cwd, handleEvent)
    return () => {
      unsub()
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current)
    }
  }, [filePath, cwd, isDiff, silentReload])

  const handleSave = useCallback(async () => {
    if (!filePath || isDiff || saving) return
    setSaving(true)
    setSaveStatus('idle')
    try {
      // Prefer reading from the live Monaco model (it's the source of truth
      // and survives across tab switches).
      const model = getLiveModel()
      const bodyContent = model ? model.getValue() : editedContent

      // Set optimistic timestamp BEFORE the request so that the WS echo of our
      // own save (EmitEvent → file-modified) is reliably suppressed by the 500
      // ms guard in the file-modified listener. Without this, the WS broadcast
      // can arrive before the HTTP response, bypassing the guard and triggering
      // silentReload which clears the undo stack.
      lastSavedAtRef.current = Date.now()

      const res = await fetch('/api/workspaces/files', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: filePath,
          content: bodyContent,
        }),
      })

      if (res.ok) {
        originalContentRef.current = bodyContent
        setContent(bodyContent)
        setEditedContent(bodyContent)
        // Keep the Monaco model's undo/redo history intact across saves
        // (VS Code parity). We only push a fresh undo stop so the just-saved
        // state is a clean checkpoint; Ctrl+Z still walks back through prior
        // edits until the file (model) is closed.
        try { model?.pushStackElement() } catch { /* ignore */ }
        clearFileDirty(filePath)
        setSaveStatus('success')
        lastSavedAtRef.current = Date.now()
        if (onSaveSuccess) onSaveSuccess()
        setTimeout(() => setSaveStatus('idle'), 2000)
      } else {
        setSaveStatus('error')
      }
    } catch {
      setSaveStatus('error')
    } finally {
      setSaving(false)
    }
  }, [filePath, isDiff, saving, editedContent, onSaveSuccess, getLiveModel])

  // Handle Ctrl+S keybinding
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault()
        handleSave()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave])

  const isDirty = useFileDirty(filePath) && !isDiff

  const handleEditorChange = (value?: string) => {
    if (value !== undefined && filePath && !isDiff) {
      setEditedContent(value)
      const dirty = value !== originalContentRef.current
      if (dirty) markFileDirty(filePath)
      else clearFileDirty(filePath)
    }
  }

  const fileCategory = filePath ? getFileCategory(filePath) : 'text'

  if (!isDiff && filePath && fileCategory === 'image') {
    return <ImagePreviewView filePath={filePath} cwd={cwd} />
  }

  if (!isDiff && filePath && fileCategory === 'pdf') {
    return <PDFPreviewView filePath={filePath} cwd={cwd} />
  }

  if (!isDiff && filePath && !forceOpenBinary && (fileCategory === 'binary-likely' || isBinaryRuntime)) {
    return <BinaryFileView filePath={filePath} onOpenAnyway={() => setForceOpenBinary(true)} />
  }

  if (loading) {
    return (
      <div className="flex h-full w-full items-center justify-center gap-2 text-sm text-muted-foreground bg-background">
        <RefreshCw className="h-4 w-4 animate-spin text-primary" />
        Loading file...
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-4 text-center bg-background text-destructive">
        <AlertCircle className="h-8 w-8" />
        <p className="text-sm font-medium">{error}</p>
        <Button variant="outline" size="sm" onClick={loadFile}>
          Retry
        </Button>
      </div>
    )
  }


  // Build a stable Monaco URI for the model so it persists across unmounts.
  const monacoPath = filePath ? `file://${filePath}` : undefined

  return (
    <div className="flex h-full w-full flex-col bg-background overflow-hidden">
      {/* Editor Action Header */}
      {!isDiff && filePath && (
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-border bg-muted/10 shrink-0">
          <span className="text-[11px] text-muted-foreground truncate max-w-[80%]">
            {filePath}
          </span>
          <div className="flex items-center gap-1.5">
            {saveStatus === 'success' && (
              <span className="text-[10px] text-emerald-500 flex items-center gap-1">
                <Check className="h-3 w-3" /> Saved
              </span>
            )}
            {saveStatus === 'error' && (
              <span className="text-[10px] text-destructive flex items-center gap-1">
                <AlertCircle className="h-3 w-3" /> Save failed
              </span>
            )}
            {isMarkdown && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-[11px] font-medium"
                onClick={() => {
                  viewToggledRef.current = true
                  setView((v) => (v === 'editor' ? 'preview' : 'editor'))
                }}
                title={activeView === 'editor' ? 'Preview rendered markdown' : 'Edit source'}
              >
                {activeView === 'editor' ? (
                  <>
                    <Eye className="h-3.5 w-3.5 mr-1" />
                    Preview
                  </>
                ) : (
                  <>
                    <Code className="h-3.5 w-3.5 mr-1" />
                    Edit
                  </>
                )}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px] font-medium"
              onClick={() => onOpenDiff?.(filePath)}
              disabled={!filePath || !gitStatuses?.[filePath]?.includes('M')}
              title={gitStatuses?.[filePath]?.includes('M') ? 'View diff' : !gitStatuses ? 'Not a git repository' : 'File is not modified'}
            >
              <GitBranch className="h-3.5 w-3.5 mr-1" />
              Diff
            </Button>
            <Button
              variant={isDirty ? 'default' : 'secondary'}
              size="sm"
              className="h-6 px-2.5 text-[11px] font-medium"
              onClick={handleSave}
              disabled={!isDirty || saving}
            >
              <Save className="h-3.5 w-3.5 mr-1" />
              {saving ? 'Saving...' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      {diskConflict && !isDiff && (
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-amber-500/40 bg-amber-500/10 shrink-0">
          <span className="text-[11px] text-amber-400 flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5" />
            File changed on disk
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={handleReloadFromDisk}
            >
              <RefreshCw className="h-3 w-3 mr-1" />
              Reload
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => setDiskConflict(false)}
            >
              Keep mine
            </Button>
          </div>
        </div>
      )}

      {/* Editor view */}
      <div className="flex-1 min-h-0 relative">
        {isDiff && filePath ? (
          <DiffEditor
            height="100%"
            language={getLanguage(filePath)}
            theme="caw-custom"
            original={originalContent}
            modified={editedContent}
            beforeMount={defineCawTheme}
            options={{
              readOnly: true,
              fontSize: 12,
              fontFamily: 'JetBrainsMono Nerd Font, Courier New, monospace',
              minimap: { enabled: false },
              scrollbar: { vertical: 'visible', horizontal: 'visible' },
              renderSideBySide: true,
            }}
          />
        ) : isDiff ? (
          // Global git diff text editor view
          <Editor
            height="100%"
            language="diff"
            theme="caw-custom"
            beforeMount={defineCawTheme}
            value={content}
            options={{
              readOnly: true,
              fontSize: 12,
              fontFamily: 'JetBrainsMono Nerd Font, Courier New, monospace',
              minimap: { enabled: true },
              scrollbar: { vertical: 'visible', horizontal: 'visible' },
            }}
          />
        ) : initialValue !== undefined ? (
          <div className="absolute inset-0 flex">
            {/* Monaco editor — kept mounted (hidden) when preview is shown so
                the undo stack, cursor and scroll state are preserved. */}
            <div className={activeView === 'editor' ? 'h-full w-full' : 'hidden'}>
              <Editor
                key={filePath}
                height="100%"
                path={monacoPath}
                language={getLanguage(filePath)}
                theme="caw-custom"
                beforeMount={(monaco) => {
                  defineCawTheme(monaco)
                  monacoRef.current = monaco
                }}
                defaultValue={initialValue}
                saveViewState
                keepCurrentModel
                onChange={handleEditorChange}
                onMount={(editor, monaco) => {
                  editorRef.current = editor
                  monacoRef.current = monaco
                }}
                options={{
                  fontSize: 12,
                  fontFamily: 'JetBrainsMono Nerd Font, Courier New, monospace',
                  minimap: { enabled: true },
                  automaticLayout: true,
                  scrollbar: { vertical: 'visible', horizontal: 'visible' },
                }}
              />
            </div>
            {isMarkdown && (
              <div className={activeView === 'preview' ? 'h-full w-full' : 'hidden'}>
                <MarkdownPreviewView content={editedContent} filePath={filePath!} cwd={cwd} onOpenFile={onOpenFile} />
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}