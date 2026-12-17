import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { SplitLayout } from '@/features/shared/components/SplitLayout'
import { Toaster, toast } from 'sonner'
import { WorkspacePanel } from '@/features/workspaces/components/WorkspacePanel'
import { TerminalGrid } from '@/features/terminal/components/TerminalGrid'
import { KanbanBoard } from '@/features/kanban/components/KanbanBoard'
import {
  type LayoutNode,
  createLeaf,
  splitLeaf,
  removeLeaf,
  collectLeafIds,
  collectAgentLeaves,
  countLeaves,
  setSplitSizes,
  findAgentId,
  findAgentLeaves,
  getLeafCwd,
  getLeaf,
  setLeafFile,
  cyclePane,
} from '@/features/shared/utils/layout'
import {
  loadState,
  persistWorkspaces,
  subscribeRemoteState,
} from '@/features/workspaces/stores/workspaceStore'
import { type Workspace, type WorkspaceFolder, type TabGroupsNode } from '@/features/workspaces/types'
import { normalizeSidebar, deleteFolder as removeFolderFromState, type SidebarState } from '@/features/workspaces/utils/sidebarFolders'
import { TabGroupTree } from '@/features/workspaces/components/TabGroupTree'
import { ensureTabGroups, findGroupById, collectGroups, collectTabIds, moveTabToGroup, removeTabFromTree, splitGroup, getTopRightGroupId, findGroupWithTab } from '@/features/workspaces/utils/tabGroups'
import { destroyTerminal, releaseTerminal, setOnTerminalExit, sendTerminalInput, isTerminalExited } from '@/features/terminal/services/terminalRegistry'
import { useHotkeys } from '@/hooks/useHotkeys'
import { Folder, Menu, Plus, SquareTerminal, GitBranch, FileCode, Terminal, Settings, PanelLeft, PanelRight, X, Bell } from 'lucide-react'
import { Button } from '@/components/button'
import { FolderSidebar } from '@/features/explorer/components/FolderSidebar'
import { EventsPanel } from '@/features/events/components/EventsPanel'
import { SettingsDialog } from '@/features/settings/components/SettingsDialog'
import { CommandPalette } from '@/features/command-palette/components/CommandPalette'
import { StatusBar } from '@/features/status-bar/components/StatusBar'
import { UsageLimitsOverviewDialog } from '@/features/status-bar/components/UsageLimitsOverviewDialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/dialog'
import { Checkbox } from '@/components/checkbox'
import { TerminalPanel } from '@/features/terminal/components/TerminalPanel'
import { EditorPanel } from '@/features/editor/components/EditorPanel'
import { isFileDirty, discardFileEdits, saveFileFromCache } from '@/features/editor/services/editorDirtyStore'
import { subscribeToFileTree, type FileTreeEvent } from '@/features/explorer/services/fileTreeWs'
import { normalizePath, pathsEqual } from '@/features/shared/utils/path'
import { MobileControlBar } from '@/features/terminal/components/MobileControlBar'
import { NewTabMenu } from '@/features/workspaces/components/NewTabMenu'

import { subscribeAgentStatuses } from '@/features/agents/stores/agentStatusStore'
import { subscribeToGitStatus, type GitStatusEvent } from '@/features/git/services/gitStatusWs'
import { type AgentStatus } from '@/features/agents/types'
import { agentTypes } from '@/features/agents/services/agentTypes'
import { getCustomization, getDefaultNewAgent, getHotkey, loadPrefs, subscribePrefs, getPetsConfig } from '@/features/prefs/stores/prefsStore'
import { applyCustomization } from '@/features/customization/theme'
import { PetStage } from '@/features/pets/components/PetStage'
import { useFloatingPrompt } from '@/features/floating-prompt/hooks/useFloatingPrompt'
import { FloatingPromptBubble } from '@/features/floating-prompt/components/FloatingPromptBubble'
import { useVoiceMode, isVoiceSupported } from '@/features/voice-mode/hooks/useVoiceMode'
import { usePetReconciliation } from '@/features/pets/hooks/usePetReconciliation'
import { petSlugForAgent } from '@/features/pets/petAssignment'
import { WorkspaceEmptyState } from './WorkspaceEmptyState'
import { Sounds } from '@/features/shared/utils/sounds'
import { workspacesEqual } from '@/features/shared/utils/utils'

// Per-device "last viewed workspace". Stored in localStorage so each browser
// opens where IT left off, independently of other devices sharing the same
// backend state. Only used as the fresh-load bootstrap default; the live
// active-workspace selection stays per-client in React state.
const LAST_WORKSPACE_KEY = 'caw:lastWorkspaceId'

function findActiveLeaf(node: LayoutNode, activeId: string): any | null {
  if (node.type === 'leaf' && node.id === activeId) {
    return node
  }
  if (node.type === 'split') {
    for (const child of node.children) {
      const found = findActiveLeaf(child, activeId)
      if (found) return found
    }
  }
  return null
}

function findFirstLeaf(node: LayoutNode): any | null {
  if (node.type === 'leaf') return node
  if (node.type === 'split') {
    for (const child of node.children) {
      const found = findFirstLeaf(child)
      if (found) return found
    }
  }
  return null
}

export function AppLayout() {
  const [loaded, setLoaded] = useState(false)
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null)
  const [workspaceFolders, setWorkspaceFolders] = useState<WorkspaceFolder[]>([])
  const [sidebarOrder, setSidebarOrder] = useState<string[]>([])
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem('caw:sidebarCollapsed') === '1',
  )
  // Tracks the user's last chosen sidebar width (in %) so that re-expanding
  // the collapsed sidebar restores it. Updated declaratively from the
  // SplitLayout onSizesChange callback.
  const sidebarSizeRef = useRef(
    (() => {
      const saved = localStorage.getItem('caw:sidebarSize')
      const n = saved ? parseFloat(saved) : NaN
      return n >= 15 && n <= 50 ? n : 15
    })(),
  )
  const folderSidebarSizeRef = useRef(
    (() => {
      const saved = localStorage.getItem('caw:folderSidebarSize')
      const n = saved ? parseFloat(saved) : NaN
      return n >= 15 && n <= 50 ? n : 20
    })(),
  )
  const skipPersistRef = useRef(false)
  const loadedRef = useRef(false)
  const localFocusRef = useRef<Record<string, { tabIndex: number; paneId: string }>>({})

  const [folderSidebarCollapsed, setFolderSidebarCollapsed] = useState(
    () => localStorage.getItem('caw:folderSidebarCollapsed') !== '0',
  )
  const [rightSidebarView, setRightSidebarView] = useState<'files' | 'events'>(
    () => localStorage.getItem('caw:rightSidebarView') === 'events' ? 'events' : 'files',
  )
  const [searchPanelOpen, setSearchPanelOpen] = useState(false)
  const [searchPanelMode, setSearchPanelMode] = useState<'find' | 'replace'>('find')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<string | undefined>(undefined)
  const [limitsOverviewOpen, setLimitsOverviewOpen] = useState(false)
  const [gitStatuses, setGitStatuses] = useState<Record<string, string>>({})
  const [gitIgnored, setGitIgnored] = useState<Record<string, boolean>>({})
  const [pickerOpen, setPickerOpen] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [commandPaletteInitialQuery, setCommandPaletteInitialQuery] = useState('')
  const [agentBoardOpen, setAgentBoardOpen] = useState(false)
  const [kanbanClosing, setKanbanClosing] = useState(false)
  const [_prefsVersion, setPrefsVersion] = useState(0)
  // Ref to the StatusBar control-center button so we can blur it when the
  // board closes (otherwise it retains focus and keyboard focus is stuck on
  // the toolbar instead of returning to the terminal the user was editing).
  const controlCenterBtnRef = useRef<HTMLButtonElement | null>(null)
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null)
  const [dragMousePos, setDragMousePos] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (!draggedTabId) {
      setDragMousePos(null)
      return
    }
    const handleGlobalPointerMove = (e: PointerEvent) => {
      setDragMousePos({ x: e.clientX, y: e.clientY })
    }
    const handleGlobalPointerUp = () => {
      setTimeout(() => {
        setDraggedTabId(null)
        setDragMousePos(null)
      }, 50)
    }
    window.addEventListener('pointermove', handleGlobalPointerMove)
    window.addEventListener('pointerup', handleGlobalPointerUp)
    return () => {
      window.removeEventListener('pointermove', handleGlobalPointerMove)
      window.removeEventListener('pointerup', handleGlobalPointerUp)
    }
  }, [draggedTabId])

  // Mobile layout state variables
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768)
  const [mobileView, setMobileView] = useState<'control_center' | 'terminals'>('control_center')
  const [workspacesDrawerOpen, setWorkspacesDrawerOpen] = useState(false)
  const [explorerDrawerOpen, setExplorerDrawerOpen] = useState(false)

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768)
    handleResize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])
  const [closeConfirm, setCloseConfirm] = useState<{
    type: 'tab' | 'pane';
    targetId: string;
    index?: number;
    agentBranch: string;
    hasUncommitted: boolean;
    hasUnmergedCommits: boolean;
    // Unsaved-file confirmation flow (Guardar / Descartar / Cancelar)
    unsavedFilePath?: string;
  } | null>(null)
  const [deleteBranchChecked, setDeleteBranchChecked] = useState(false)

  useEffect(() => {
    let active = true
    loadPrefs().then(() => {
      if (active) applyCustomization(getCustomization())
    })
    return subscribePrefs(() => {
      if (active) applyCustomization(getCustomization())
    })
  }, [])

  useEffect(() => {
    let done = false
    loadState().then((s) => {
      if (done) return
      skipPersistRef.current = true
      loadedRef.current = true
      const parsedWorkspaces = s.workspaces.map((w) => {
        // Seed a local focus entry for every workspace on initial load so
        // each client keeps its own selection independent of the shared
        // backend state. The backend's activeTabIndex/activePaneId are only
        // used as the fresh-load default here; afterwards selection is
        // driven entirely by local user interaction.
        localFocusRef.current[w.id] = {
          tabIndex: Math.max(0, Math.min(w.activeTabIndex, w.layouts.length - 1)),
          paneId: w.activePaneId,
        }
        const { tree, activeGroupId } = ensureTabGroups(w)
        return { ...w, tabGroups: tree, activeGroupId }
      })
      setWorkspaces(parsedWorkspaces)
      // Sidebar folders: normalize the loaded state so invariants hold
      // (dangling folderIds cleared, order covers every root entry exactly
      // once). Old states without folders normalize to a no-op layout.
      const normalized = normalizeSidebar(parsedWorkspaces, s.workspaceFolders ?? [], s.sidebarOrder ?? [])
      if (normalized) {
        const fixed = normalized.workspaces.map((w) => {
          localFocusRef.current[w.id] = localFocusRef.current[w.id] ?? {
            tabIndex: Math.max(0, Math.min(w.activeTabIndex, w.layouts.length - 1)),
            paneId: w.activePaneId,
          }
          return w
        })
        setWorkspaces(fixed)
        setWorkspaceFolders(normalized.folders)
        setSidebarOrder(normalized.order)
      } else {
        setWorkspaceFolders(s.workspaceFolders ?? [])
        setSidebarOrder(s.sidebarOrder ?? [])
      }
      // Selection is per-device: prefer this browser's own last-viewed
      // workspace so each device opens where it left off. Fall back to the
      // backend's shared last-writer value (or the first workspace) only when
      // there's no local record yet. Other devices switching workspaces must
      // never clobber this client's active workspace.
      const lastWsId = localStorage.getItem(LAST_WORKSPACE_KEY)
      const localWs = lastWsId && parsedWorkspaces.some((w) => w.id === lastWsId) ? lastWsId : null
      const initialWs = localWs
        ?? (s.activeWorkspaceId && parsedWorkspaces.some((w) => w.id === s.activeWorkspaceId)
          ? s.activeWorkspaceId
          : (parsedWorkspaces[0]?.id ?? null))
      setActiveWorkspaceId(initialWs)
      setLoaded(true)
    })
    return () => { done = true }
  }, [])

  useEffect(() => {
    const unsub = subscribeRemoteState((remote) => {
      skipPersistRef.current = true
      setWorkspaceFolders(remote.workspaceFolders ?? [])
      setSidebarOrder(remote.sidebarOrder ?? [])
      setWorkspaces((prev) => {
        if (workspacesEqual(prev, remote.workspaces)) {
          return prev
        }

        const prevLeafIds = new Set<string>()
        for (const w of prev) for (const t of w.layouts) for (const id of collectLeafIds(t.layout)) prevLeafIds.add(id)
        const nextLeafIds = new Set<string>()
        for (const w of remote.workspaces) for (const t of w.layouts) for (const id of collectLeafIds(t.layout)) nextLeafIds.add(id)
        // A leaf disappearing from the shared workspace state usually means
        // another browser closed or reshaped a tab. Only release this
        // client's local hold on the terminal (dispose xterm.js, drop the
        // WebSocket) — do NOT kill the shared backend PTY, since another
        // client may still be viewing it. Killing is the job of the client
        // that actually closed the pane (forceClosePane/Tab), which calls
        // destroyTerminal. Without this distinction, opening a second
        // browser would kill OpenCode running in the first browser
        // whenever the two clients' views of the workspace differ.
        for (const id of prevLeafIds) if (!nextLeafIds.has(id)) releaseTerminal(id)

        return remote.workspaces.map((rw) => {
          // Selection is per-client. Seed a local focus entry for
          // workspaces this client has never visited (e.g. one created on
          // another device), so it doesn't inherit the other device's
          // selection. For workspaces already known, keep this client's
          // own tab/pane focus.
          if (!localFocusRef.current[rw.id]) {
            localFocusRef.current[rw.id] = {
              tabIndex: Math.max(0, Math.min(rw.activeTabIndex, rw.layouts.length - 1)),
              paneId: rw.activePaneId,
            }
          }
          const { tree, activeGroupId } = ensureTabGroups(rw)
          const focus = localFocusRef.current[rw.id]
          if (focus) {
            return { ...rw, tabGroups: tree, activeGroupId, activeTabIndex: focus.tabIndex, activePaneId: focus.paneId }
          }
          return { ...rw, tabGroups: tree, activeGroupId }
        })
      })
      // Intentionally do NOT call setActiveWorkspaceId here. Each client
      // keeps its own active workspace; adopting the remote value would
      // make one device's workspace switch ripple to every other device.
      // If the client's current workspace was removed remotely, fall back
      // to the first remaining one below.
      setActiveWorkspaceId((cur) => {
        if (cur && remote.workspaces.some((w) => w.id === cur)) return cur
        return remote.workspaces[0]?.id ?? null
      })
    })
    return unsub
  }, [])

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0] ?? null
  const workspaceSidebarOnRight = getCustomization().layout.sidebarOrder === 'explorer-workspace'
  const explorerSidebarOnRight = !workspaceSidebarOnRight

  // Top-level SplitLayout sizing strategy
  // -------------------------------------
  // The left workspace sidebar, main content, and right folder sidebar live in
  // one top-level <SplitLayout>. Collapse is driven declaratively by changing
  // the `sizes`/`minSizes`/`maxSizes` props rather than via imperative refs,
  // which eliminates the "Invalid N panel layout" ResizeObserver throw that
  // plagued react-resizable-panels (issue #691) — the panel count never
  // changes, and there is no async constraint-clamp pass to fight with.
  //
  // When the sidebar is collapsed, both its min and max are pinned to 44px so
  // the separator can't be dragged (the panel is "fixed"). Same for the
  // folder sidebar at 0% when hidden. Pixels are used (rather than a
  // percentage) so the pinned width matches the 44px rail exactly regardless
  // of window width.
  const SIDEBAR_COLLAPSED_PX = '44px'
  const folderVisible = activeWorkspace && !folderSidebarCollapsed
  const sidebarMinSize = sidebarCollapsed ? SIDEBAR_COLLAPSED_PX : '15%'
  const sidebarMaxSize = sidebarCollapsed ? SIDEBAR_COLLAPSED_PX : '50%'
  const folderMinSize = folderVisible ? '15%' : '0%'
  const folderMaxSize = folderVisible ? '50%' : '0%'

  // Declarative layout: the three panel sizes are derived from the current
  // collapse state and the live sizes. SplitLayout re-clamps these against
  // min/max and emits normalized values via onSizesChange (which persists
  // sidebar/folder widths AND updates the live state so the panels move on
  // drag). Main is given the remainder so the three values sum to 100.
  const topLevelSizes = useMemo(() => {
    if (sidebarCollapsed) {
      // Sidebar pinned to 44px; main absorbs everything, folder takes its
      // persisted share (or 0 when hidden).
      const folderPct = folderVisible ? folderSidebarSizeRef.current : 0
      return [SIDEBAR_COLLAPSED_PX, `${Math.max(0, 100 - folderPct)}%`, folderVisible ? `${folderSidebarSizeRef.current}%` : '0%']
    }
    const sidebarPct = sidebarSizeRef.current
    const folderPct = folderVisible ? folderSidebarSizeRef.current : 0
    const mainPct = Math.max(0, 100 - sidebarPct - folderPct)
    return [`${sidebarPct}%`, `${mainPct}%`, folderVisible ? `${folderPct}%` : '0%']
  }, [sidebarCollapsed, folderVisible])

  // Live sizes in pure percentages — the source of truth that SplitLayout
  // renders. Updated on drag so the panels move in real time. Re-synced only
  // when the structural layout changes (collapse toggle or folder visibility
  // flip), NOT when the ref values change (which happens during drag — the
  // sync would fight the drag and snap the panel back).
  const [liveSizes, setLiveSizes] = useState<number[]>([])
  const lastStructKey = useRef('')
  const structKey = `${sidebarCollapsed ? '1' : '0'}|${folderVisible ? '1' : '0'}`
  if (structKey !== lastStructKey.current) {
    lastStructKey.current = structKey
    if (sidebarCollapsed) {
      const folderPct = folderVisible ? folderSidebarSizeRef.current : 0
      setLiveSizes([0, Math.max(0, 100 - folderPct), folderPct])
    } else {
      const sidebarPct = sidebarSizeRef.current
      const folderPct = folderVisible ? folderSidebarSizeRef.current : 0
      setLiveSizes([sidebarPct, Math.max(0, 100 - sidebarPct - folderPct), folderPct])
    }
  }

  const handleTopLevelSizesChange = useCallback(
    (next: number[]) => {
      // next is [sidebarPct, mainPct, folderPct] in pure percentages.
      setLiveSizes(next)
      const sidebarPct = next[0]
      const folderPct = next[2]
      if (!sidebarCollapsed && sidebarPct >= 15) {
        sidebarSizeRef.current = sidebarPct
        localStorage.setItem('caw:sidebarSize', String(sidebarPct))
      }
      if (folderVisible && folderPct >= 15) {
        folderSidebarSizeRef.current = folderPct
        localStorage.setItem('caw:folderSidebarSize', String(folderPct))
      }
    },
    [sidebarCollapsed, folderVisible],
  )

  const layouts = activeWorkspace?.layouts ?? []
  const activeTab = layouts[activeWorkspace?.activeTabIndex ?? 0] ?? null
  const activePaneId = activeWorkspace?.activePaneId ?? ''
  const leafCount = activeTab ? countLeaves(activeTab.layout) : 0
  const currentWorkspacePath = (activeTab && activePaneId && getLeafCwd(activeTab.layout, activePaneId)) || activeWorkspace?.path || ''
  const activeLeaf = activeTab && activePaneId ? getLeaf(activeTab.layout, activePaneId) : null
  const activeWorktreeBranch = activeLeaf?.agentBranch ?? undefined

  const floatingPrompt = useFloatingPrompt()
  const voice = useVoiceMode()
  const canSendFloating = Boolean(activePaneId)

  const fetchGitStatus = useCallback(async () => {
    if (!currentWorkspacePath) {
      setGitStatuses({})
      setGitIgnored({})
      return
    }
    try {
      const [statusRes, ignoredRes] = await Promise.all([
        fetch(`/api/git/statuses?path=${encodeURIComponent(currentWorkspacePath)}`),
        fetch(`/api/git/ignored?path=${encodeURIComponent(currentWorkspacePath)}`),
      ])
      if (statusRes.ok) {
        const json = await statusRes.json()
        setGitStatuses(json?.data || {})
      } else {
        setGitStatuses({})
      }
      if (ignoredRes.ok) {
        const json = await ignoredRes.json()
        setGitIgnored(json?.data || {})
      } else {
        setGitIgnored({})
      }
    } catch {
      setGitStatuses({})
      setGitIgnored({})
    }
  }, [currentWorkspacePath])

  useEffect(() => {
    fetchGitStatus()
  }, [fetchGitStatus])

  // Subscribe to the "git" WebSocket channel so the file explorer's git
  // status badges update automatically whenever the working tree changes
  // (file edits, git add/commit, branch switch, etc.) — independent of the
  // FolderSidebar being mounted.
  useEffect(() => {
    if (!currentWorkspacePath) {
      setGitStatuses({})
      setGitIgnored({})
      return
    }
    const handle = (event: GitStatusEvent) => {
      // Only apply snapshots for the repo we currently have open.
      if (event.path !== currentWorkspacePath) return
      setGitStatuses(event.statuses || {})
      setGitIgnored(event.ignored || {})
    }
    const unsub = subscribeToGitStatus(currentWorkspacePath, handle)
    return unsub
  }, [currentWorkspacePath])

  const patchWorkspace = useCallback(
    (id: string, fn: (ws: Workspace) => Workspace) => {
      setWorkspaces((prev) =>
        prev.map((w) => {
          if (w.id !== id) return w
          const next = fn(w)
          if (next.tabGroups) {
            next.tabGroupsJson = JSON.stringify(next.tabGroups)
          }
          return next
        }),
      )
    },
    [],
  )

  // Keep pet assignments (petSlug on agent leaves) in sync with the shared
  // pets config: after prefs load, on prefs change, and on workspace change.
  usePetReconciliation({ workspaces, patchWorkspace })

  // Subscribe to file-tree events so we can close editor panes for deleted
  // files, matching VS Code behavior.
  useEffect(() => {
    if (!activeWorkspace) return
    const cwd = activeWorkspace.path
    if (!cwd) return

    const unsub = subscribeToFileTree(cwd, (event: FileTreeEvent) => {
      if (event.type !== 'file-deleted') return
      const isDir = event.isDir ?? false
      const wsId = activeWorkspace.id

      patchWorkspace(wsId, (ws) => {
        const panesToRemove: { tabIndex: number; paneId: string }[] = []

        ws.layouts.forEach((tab, ti) => {
          const walk = (node: LayoutNode) => {
            if (node.type === 'leaf' && node.filePath) {
              if (isDir) {
                const dirPrefix = normalizePath(event.path) + '/'
                if (normalizePath(node.filePath).startsWith(dirPrefix)) {
                  panesToRemove.push({ tabIndex: ti, paneId: node.id })
                }
              } else if (pathsEqual(node.filePath, event.path)) {
                panesToRemove.push({ tabIndex: ti, paneId: node.id })
              }
            } else if (node.type === 'split') {
              node.children.forEach(walk)
            }
          }
          walk(tab.layout)
        })

        if (panesToRemove.length === 0) return ws

        // Destroy terminals for the removed panes (noop for editor panes)
        for (const { paneId } of panesToRemove) {
          destroyTerminal(paneId)
        }

        let newLayouts = ws.layouts.map((t) => ({ ...t }))
        let newActivePaneId = ws.activePaneId

        for (const { tabIndex, paneId } of panesToRemove) {
          const tab = newLayouts[tabIndex]
          if (!tab) continue
          newLayouts[tabIndex] = { ...tab, layout: removeLeaf(tab.layout, paneId) }
          if (paneId === newActivePaneId) {
            newActivePaneId = ''
          }
        }

        // Remove empty tabs
        const removedTabIds = new Set<string>()
        newLayouts = newLayouts.filter((tab) => {
          const empty = tab.layout.type === 'empty' || collectLeafIds(tab.layout).length === 0
          if (empty) removedTabIds.add(tab.id)
          return !empty
        })

        if (newLayouts.length === 0) {
          return {
            ...ws,
            layouts: [],
            tabGroups: undefined,
            activeTabIndex: 0,
            activePaneId: '',
          }
        }

        // Update tabGroups to reflect removed tabs
        let tabGroups = ws.tabGroups
        if (tabGroups && removedTabIds.size > 0) {
          const tabIds = newLayouts.map((l) => l.id)
          for (const id of removedTabIds) {
            tabGroups = removeTabFromTree(tabGroups, id, tabIds)
          }
        }

        // Pick a new active pane if the old one was removed
        let newActiveTabIndex = ws.activeTabIndex
        if (!newActivePaneId || !collectLeafIds(newLayouts[newActiveTabIndex]?.layout ?? { type: 'empty' }).includes(newActivePaneId)) {
          newActiveTabIndex = 0
          newActivePaneId = collectLeafIds(newLayouts[0]?.layout ?? { type: 'empty' })[0] ?? ''
        }

        return {
          ...ws,
          layouts: newLayouts,
          tabGroups: tabGroups as TabGroupsNode | undefined,
          activeTabIndex: newActiveTabIndex,
          activePaneId: newActivePaneId,
        }
      })
    })

    return unsub
  }, [activeWorkspace, patchWorkspace])


  const toggleFolderSidebar = useCallback(() => {
    setRightSidebarView('files')
    localStorage.setItem('caw:rightSidebarView', 'files')
    setFolderSidebarCollapsed((v) => {
      const next = !v
      localStorage.setItem('caw:folderSidebarCollapsed', next ? '1' : '0')
      return next
    })
  }, [])

  const showRightSidebar = useCallback((view: 'files' | 'events') => {
    if (!folderSidebarCollapsed && rightSidebarView === view) {
      setFolderSidebarCollapsed(true)
      localStorage.setItem('caw:folderSidebarCollapsed', '1')
      return
    }
    setRightSidebarView(view)
    localStorage.setItem('caw:rightSidebarView', view)
    setFolderSidebarCollapsed(false)
    localStorage.setItem('caw:folderSidebarCollapsed', '0')
  }, [folderSidebarCollapsed, rightSidebarView])

  const openSearch = useCallback((mode: 'find' | 'replace') => {
    setRightSidebarView('files')
    localStorage.setItem('caw:rightSidebarView', 'files')
    setFolderSidebarCollapsed((v) => {
      if (v) {
        localStorage.setItem('caw:folderSidebarCollapsed', '0')
      }
      return false
    })
    setSearchPanelMode(mode)
    setSearchPanelOpen(true)
  }, [])

  useEffect(() => {
    if (activeWorkspace) {
      localFocusRef.current[activeWorkspace.id] = {
        tabIndex: activeWorkspace.activeTabIndex,
        paneId: activeWorkspace.activePaneId,
      }
    }
  }, [activeWorkspace])

  useEffect(() => {
    if (loaded && activeWorkspaceId) {
      localStorage.setItem(LAST_WORKSPACE_KEY, activeWorkspaceId)
    }
  }, [loaded, activeWorkspaceId])

  useEffect(() => {
    if (!loadedRef.current) return
    if (skipPersistRef.current) {
      skipPersistRef.current = false
      return
    }
    persistWorkspaces(workspaces, activeWorkspaceId, workspaceFolders, sidebarOrder)
  }, [workspaces, activeWorkspaceId, workspaceFolders, sidebarOrder])

  useEffect(() => {
    if (activeWorkspace && workspaces.length > 0) {
      const e = activeWorkspace.emoji || '🐄'
      document.title = `Caw – ${e} ${activeWorkspace.name}`
    } else {
      document.title = 'Caw – 🐄 no workspace'
    }
  }, [activeWorkspace, workspaces.length])

  // Global Undo/Redo key listener for File Explorer operations
  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      const active = document.activeElement
      const isInputActive = active && (
        active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.hasAttribute('contenteditable') ||
        active.getAttribute('contenteditable') === 'true' ||
        active.classList.contains('inputarea') ||
        active.closest('.monaco-editor') !== null
      )

      if (isInputActive) {
        return
      }

      const isCtrl = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()

      if (isCtrl && key === 'z' && !e.shiftKey) {
        e.preventDefault()
        e.stopPropagation()
        try {
          const res = await fetch('/api/workspaces/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'undo' }),
          })
          if (res.ok) {
            fetchGitStatus()
          }
        } catch { /* ignore */ }
      } else if ((isCtrl && key === 'y') || (isCtrl && key === 'z' && e.shiftKey)) {
        e.preventDefault()
        e.stopPropagation()
        try {
          const res = await fetch('/api/workspaces/history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'redo' }),
          })
          if (res.ok) {
            fetchGitStatus()
          }
        } catch { /* ignore */ }
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [fetchGitStatus])

  const navigateToAgent = useCallback(
    (workspaceId: string, tabIndex: number, paneId: string) => {
      setActiveWorkspaceId(workspaceId)
      localFocusRef.current[workspaceId] = {
        tabIndex,
        paneId,
      }
      patchWorkspace(workspaceId, (ws) => {
        const { tree } = ensureTabGroups(ws)
        let nextTree = tree
        let nextActiveGroupId = ws.activeGroupId
        const tabId = ws.layouts[tabIndex]?.id
        if (tabId) {
          const targetGroup = findGroupWithTab(tree, tabId)
          if (targetGroup) {
            nextActiveGroupId = targetGroup.id
            const idx = targetGroup.tabs.indexOf(tabId)
            
            const updateGroupActive = (n: TabGroupsNode): TabGroupsNode => {
              if (n.type === 'group' && n.id === targetGroup.id) {
                return { ...n, activeTabIndex: idx >= 0 ? idx : n.activeTabIndex }
              }
              if (n.type === 'split') {
                return { ...n, children: n.children.map(updateGroupActive) }
              }
              return n
            }
            nextTree = updateGroupActive(tree)
          }
        }
        return {
          ...ws,
          tabGroups: nextTree,
          activeGroupId: nextActiveGroupId,
          activeTabIndex: tabIndex,
          activePaneId: paneId,
        }
      })
    },
    [patchWorkspace, setActiveWorkspaceId],
  )

  // Closing the Command Center should return keyboard focus to the terminal
  // pane the user was working in, not leave it parked on the toolbar button.
  // We blur the control-center button (so it doesn't keep an active focus
  // ring) and dispatch a focus request for the last active terminal pane,
  // which TerminalPanel listens for and forwards to its xterm instance.
  // The Kanban overlay plays a fade-out animation before unmounting; we keep
  // it mounted with a `closing` flag for the duration of that animation.
  const kanbanCloseTimer = useRef<number | null>(null)
  const closeAgentBoard = useCallback(() => {
    if (kanbanCloseTimer.current) window.clearTimeout(kanbanCloseTimer.current)
    setKanbanClosing(true)
    setAgentBoardOpen(false)
    controlCenterBtnRef.current?.blur()
    if (activePaneId) {
      window.dispatchEvent(new CustomEvent('caw:focus-terminal', { detail: { paneId: activePaneId } }))
    }
    kanbanCloseTimer.current = window.setTimeout(() => {
      setKanbanClosing(false)
      kanbanCloseTimer.current = null
    }, 170)
  }, [activePaneId])

  // ─── Agent Status Notifications ──────────────────────────────────────────
  // Keep a ref to the latest workspaces so the notification callback can
  // look up workspace/worktree data without capturing stale closure state.
  const workspacesRef = useRef<Workspace[]>([])
  useEffect(() => { workspacesRef.current = workspaces }, [workspaces])

  // Ref that tracks the last known AgentStatus per sessionId so we can
  // detect meaningful transitions (e.g. thinking → waiting_input).
  const prevStatusesRef = useRef<Record<string, AgentStatus>>({})
  // Subagent/background-task launcher tools. When the agent's last recorded
  // action was spawning one of these, a subsequent working→idle transition
  // means the sub-task just finished — not the whole session — so it must not
  // fire a "finished" notification.
  const subagentTool = (tool?: string) => tool === 'task' || tool === 'background_task'
  // States in which the agent is busy with a turn. A later transition to idle
  // is a completion. tool_failed keeps working after the failed call, and
  // unknown is only entered from a working state (the backend watchdog), so
  // both must still produce the "finished" notification when the turn ends.
  const workingStatus = (s: string) => s === 'thinking' || s === 'executing' || s === 'tool_failed' || s === 'unknown'
  // Pending "finished" notifications: keyed by sessionId, each with a timer
  // that fires after a short delay. If the agent goes back to working before
  // the timer elapses, the notification is cancelled.
  const pendingFinishedRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({})

  // Sound enabled preference — read from localStorage, updated on
  // 'caw:settings-updated' so toggling in Settings takes effect immediately.
  const soundEnabledRef = useRef(true)
  useEffect(() => {
    const readSoundPref = () => { soundEnabledRef.current = localStorage.getItem('caw:soundEnabled') !== '0' }
    readSoundPref()
    window.addEventListener('caw:settings-updated', readSoundPref)
    return () => window.removeEventListener('caw:settings-updated', readSoundPref)
  }, [])

  // Re-subscribe to prefs changes so hotkey bindings stay in sync
  useEffect(() => {
    return subscribePrefs(() => setPrefsVersion((v) => v + 1))
  }, [])

  // Refs for the navigate-on-click callback — avoids capturing stale closures
  // inside the toast custom render function.
  const setActiveWorkspaceIdRef = useRef(setActiveWorkspaceId)
  const patchWorkspaceRef = useRef(patchWorkspace)
  const setAgentBoardOpenRef = useRef(setAgentBoardOpen)
  const navigateToAgentRef = useRef(navigateToAgent)
  useEffect(() => { setActiveWorkspaceIdRef.current = setActiveWorkspaceId }, [setActiveWorkspaceId])
  useEffect(() => { patchWorkspaceRef.current = patchWorkspace }, [patchWorkspace])
  useEffect(() => { setAgentBoardOpenRef.current = setAgentBoardOpen }, [setAgentBoardOpen])
  useEffect(() => { navigateToAgentRef.current = navigateToAgent }, [navigateToAgent])

  const triggerAgentNotification = useCallback(
    (agentStatus: AgentStatus, type: 'needs_input' | 'finished') => {
      const agentDef = agentTypes[agentStatus.agentId]
      // AgentIcon is a React component — rendered inside the toast custom fn
      const AgentIcon = agentDef?.icon

      // Find the workspace + tab + pane that owns this sessionId
      const findDetails = (sessionId: string) => {
        for (const ws of workspacesRef.current) {
          for (let tabIdx = 0; tabIdx < ws.layouts.length; tabIdx++) {
            const tab = ws.layouts[tabIdx]
            const leafIds = collectLeafIds(tab.layout)
            if (leafIds.includes(sessionId)) {
              const leaf = getLeaf(tab.layout, sessionId)
              return {
                workspaceId: ws.id,
                workspaceName: ws.name || ws.path || 'Workspace',
                workspaceEmoji: ws.emoji || '💼',
                tabIndex: tabIdx,
                paneId: sessionId,
                agentBranch: leaf?.agentBranch,
              }
            }
          }
        }
        return null
      }

      const wsDetails = findDetails(agentStatus.sessionId)
      const raw = agentStatus.title || ''
      const truncatedTitle = raw.length > 60 ? raw.substring(0, 57) + '…' : raw

      // Play notification sound
      if (soundEnabledRef.current) {
        if (type === 'needs_input') {
          Sounds.waitingInput()
        } else {
          Sounds.finished()
        }
      }

      toast.custom(
        (t) => (
          <div
            onClick={() => {
              if (wsDetails) {
                navigateToAgentRef.current(wsDetails.workspaceId, wsDetails.tabIndex, wsDetails.paneId)
                setAgentBoardOpenRef.current(false)
              }
              toast.dismiss(t)
            }}
            style={{ fontFamily: 'inherit' }}
            className={`flex items-center gap-3 p-3 rounded-xl border bg-background/95 backdrop-blur-md shadow-lg shadow-black/20 cursor-pointer transition-all duration-200 select-none w-[340px] text-foreground relative ${
              type === 'needs_input'
                ? 'border-amber-500/30 hover:border-amber-500/50'
                : 'border-emerald-500/20 hover:border-emerald-500/40'
            }`}
          >
            {/* Close button — top-right aligned */}
            <button
              type="button"
              aria-label="Close"
              onClick={(e) => {
                e.stopPropagation()
                toast.dismiss(t)
              }}
              className="absolute top-1.5 right-1.5 flex items-center justify-center w-5 h-5 rounded-md text-muted-foreground/60 hover:text-foreground cursor-pointer transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>

            {/* Large agent icon */}
            <div className="shrink-0 flex items-center justify-center w-12 h-12 pointer-events-none">
              {AgentIcon
                ? <AgentIcon className="w-12 h-12" />
                : <span className="block w-12 h-12" />
              }
            </div>

            {/* Text content */}
            <div className="flex flex-col gap-0.5 min-w-0 flex-1 pointer-events-none">
              {/* Headline: state */}
              <span className={`font-bold text-[11px] leading-tight ${
                type === 'needs_input' ? 'text-amber-400' : 'text-foreground'
              }`}>
                {type === 'needs_input' ? (
                  <span className="flex items-center gap-1.5">
                    <span className="relative flex h-1.5 w-1.5 shrink-0">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                      <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-amber-500" />
                    </span>
                    Needs Input
                  </span>
                ) : 'Finished'}
              </span>

              {/* Chat title subtext — only rendered when a title exists */}
              {truncatedTitle && (
                <span className="text-[11px] text-foreground/60 truncate leading-snug">
                  {truncatedTitle}
                </span>
              )}

              {/* Footnote: workspace • branch */}
              <span className="text-[9px] text-muted-foreground/50 truncate mt-0.5 leading-tight">
                {wsDetails ? (
                  <>
                    {wsDetails.workspaceEmoji} {wsDetails.workspaceName}
                    {wsDetails.agentBranch && (
                      <span className="text-violet-400/60"> · {wsDetails.agentBranch}</span>
                    )}
                  </>
                ) : (
                  <span className="italic">Unknown workspace</span>
                )}
              </span>
            </div>
          </div>
        ),
        { duration: 7000 },
      )
    },
    [],
  )

  // Subscribe to real-time agent status changes and fire toasts on transitions
  useEffect(() => {
    const unsub = subscribeAgentStatuses((nextStatuses) => {
      for (const [sessionId, next] of Object.entries(nextStatuses)) {
        const prev = prevStatusesRef.current[sessionId]
        if (prev && prev.status !== next.status) {
          const prevS = prev.status
          const nextS = next.status

          // If the agent leaves idle before the debounce elapses — back to
          // work, blocked on a question/permission, interrupted, failed or
          // crashed — cancel any pending "finished" notification: it was a
          // transient idle blip, not a real completion. (Mirrors the
          // backend push dispatcher, which cancels on all of these.)
          if (nextS !== 'idle' && nextS !== 'stopped') {
            const timer = pendingFinishedRef.current[sessionId]
            if (timer) {
              clearTimeout(timer)
              delete pendingFinishedRef.current[sessionId]
            }
          }

          if (nextS === 'waiting_input') {
            triggerAgentNotification(next, 'needs_input')
          } else if (
            (nextS === 'idle' || nextS === 'stopped') &&
            workingStatus(prevS) &&
            !subagentTool(prev.tool)
          ) {
            // Debounce the "finished" notification: wait 3s before firing.
            // If the agent resumes working within that window (e.g. a brief
            // status glitch), the pending timer is cancelled above.
            const timer = setTimeout(() => {
              delete pendingFinishedRef.current[sessionId]
              triggerAgentNotification(next, 'finished')
            }, 3000)
            pendingFinishedRef.current[sessionId] = timer
          }
        }
      }
      prevStatusesRef.current = nextStatuses
    })
    return () => {
      unsub()
      for (const timer of Object.values(pendingFinishedRef.current)) {
        clearTimeout(timer)
      }
      pendingFinishedRef.current = {}
    }
  }, [triggerAgentNotification])

  // Listen for service worker notification-click messages to navigate to the
  // relevant agent session when a push notification is clicked.
  useEffect(() => {
    if (!navigator.serviceWorker) return
    const handler = (event: MessageEvent) => {
      const data = event.data
      if (!data || data.type !== 'notification-click' || !data.sessionId) return
      for (const ws of workspacesRef.current) {
        for (let tabIdx = 0; tabIdx < ws.layouts.length; tabIdx++) {
          const tab = ws.layouts[tabIdx]
          const leafIds = collectLeafIds(tab.layout)
          if (leafIds.includes(data.sessionId)) {
            setActiveWorkspaceId(ws.id)
            patchWorkspace(ws.id, (w) => ({
              ...w,
              activeTabIndex: tabIdx,
              activePaneId: data.sessionId,
            }))
            setAgentBoardOpen(false)
            return
          }
        }
      }
    }
    navigator.serviceWorker.addEventListener('message', handler)
    return () => navigator.serviceWorker.removeEventListener('message', handler)
  }, [patchWorkspace])

  const updateActiveLayout = useCallback(
    (fn: (layout: LayoutNode) => LayoutNode) => {
      if (!activeWorkspace || !activeTab) return
      patchWorkspace(activeWorkspace.id, (ws) => ({
        ...ws,
        layouts: ws.layouts.map((t) =>
          t.id === activeTab.id ? { ...t, layout: fn(t.layout) } : t,
        ),
      }))
    },
    [activeWorkspace, activeTab, patchWorkspace],
  )

  const reorderTabs = useCallback(
    (tabId: string, targetGroupId: string, targetIndex: number) => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree } = ensureTabGroups(ws)
        const nextTree = moveTabToGroup(tree, tabId, targetGroupId, targetIndex)
        const tabIdsInTree = collectTabIds(nextTree)
        const layouts = ws.layouts.slice().sort((a, b) => tabIdsInTree.indexOf(a.id) - tabIdsInTree.indexOf(b.id))

        const activeGroup = findGroupById(nextTree, targetGroupId)
        const activeTabId = activeGroup ? activeGroup.tabs[activeGroup.activeTabIndex] : undefined
        const activeTab = layouts.find((l) => l.id === activeTabId)
        const activeTabIndex = activeTab ? layouts.indexOf(activeTab) : ws.activeTabIndex

        return {
          ...ws,
          tabGroups: nextTree,
          layouts,
          activeGroupId: targetGroupId,
          activeTabIndex,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const setActivePane = useCallback(
    (paneId: string) => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => ({ ...ws, activePaneId: paneId }))
    },
    [activeWorkspace, patchWorkspace],
  )

  const switchTab = useCallback(
    (tabId: string, groupId?: string) => {
      if (!activeWorkspace) return
      const tabIndex = activeWorkspace.layouts.findIndex((l) => l.id === tabId)
      if (tabIndex < 0) return
      const tab = activeWorkspace.layouts[tabIndex]
      const leafIds = collectLeafIds(tab.layout)
      const activePaneId = leafIds.includes(activeWorkspace.activePaneId)
        ? activeWorkspace.activePaneId
        : leafIds[0] || ''

      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree, activeGroupId } = ensureTabGroups(ws)
        const targetGroupId = groupId || activeGroupId

        function updateGroupActive(n: TabGroupsNode): TabGroupsNode {
          if (n.type === 'group' && n.id === targetGroupId) {
            const idx = n.tabs.indexOf(tabId)
            return { ...n, activeTabIndex: idx >= 0 ? idx : n.activeTabIndex }
          }
          if (n.type === 'split') {
            return { ...n, children: n.children.map(updateGroupActive) }
          }
          return n
        }

        const nextTree = updateGroupActive(tree)
        return {
          ...ws,
          tabGroups: nextTree,
          activeGroupId: targetGroupId,
          activeTabIndex: tabIndex,
          activePaneId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  // Every agent leaf in the whole workspace (across all tabs and groups), so
  // one pet roams the shared stage per agent regardless of which tab is
  // active or how the tabs are split.
  const allAgentLeaves = useMemo(() => {
    if (!activeWorkspace) return []
    const leaves: Extract<LayoutNode, { type: 'leaf' }>[] = []
    for (const tab of activeWorkspace.layouts) {
      for (const leaf of collectAgentLeaves(tab.layout)) leaves.push(leaf)
    }
    return leaves
  }, [activeWorkspace])

  // Clicking a pet jumps to its agent terminal across tabs/groups: activate
  // the owning tab, set the active pane and hand keyboard focus to xterm.
  const handlePetFocus = useCallback(
    (leafId: string) => {
      if (!activeWorkspace) return
      const tabIndex = activeWorkspace.layouts.findIndex((t) => collectLeafIds(t.layout).includes(leafId))
      if (tabIndex < 0) return
      navigateToAgent(activeWorkspace.id, tabIndex, leafId)
      window.dispatchEvent(new CustomEvent('caw:focus-terminal', { detail: { paneId: leafId } }))
    },
    [activeWorkspace, navigateToAgent],
  )

  const addTab = useCallback(
    async (cmd?: string[], agentId?: string, label?: string, groupId?: string, env?: [string, string][], view?: import('@/features/shared/utils/layout').LeafView) => {
      if (!activeWorkspace) return
      let cwd = activeWorkspace.path || ''
      let agentBranch: string | undefined = undefined
      let baseBranch: string | undefined = undefined

      if (agentId) {
        try {
          const res = await fetch('/api/agents', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectPath: cwd,
              agentId,
              enableWorktrees: activeWorkspace.enableWorktrees !== false,
              copyToWorktrees: Array.isArray(activeWorkspace.copyToWorktrees) ? activeWorkspace.copyToWorktrees : [],
            }),
          })
          if (res.ok) {
            const data = (await res.json())?.data
            if (data.isGit) {
              cwd = data.worktreePath
              agentBranch = data.branchName
              baseBranch = data.baseBranch
            }
          }
        } catch (err) {
          console.error('Failed to setup agent workspace:', err)
        }
      }

      const leafId = crypto.randomUUID()
      const newTab = {
        id: crypto.randomUUID(),
        name: label || 'Terminal',
        layout: {
          type: 'leaf' as const,
          id: leafId,
          cwd,
          cmd,
          env,
          agentId,
          agentBranch,
          baseBranch,
          view,
        },
      }
      patchWorkspace(activeWorkspace.id, (ws) => {
        // Assign a pet by rotation: the new leaf's ordinal is the count of
        // existing agent leaves across the workspace (pins still win).
        let ordinal = 0
        for (const t of ws.layouts) ordinal += collectAgentLeaves(t.layout).length
        const petSlug = agentId ? petSlugForAgent(agentId, ordinal, getPetsConfig()) : undefined
        const tabWithPet = petSlug ? { ...newTab, layout: { ...newTab.layout, petSlug } } : newTab
        const layouts = [...ws.layouts, tabWithPet]
        const { tree, activeGroupId } = ensureTabGroups({ ...ws, layouts })
        const targetGroupId = groupId || activeGroupId
        const nextTree = moveTabToGroup(tree, tabWithPet.id, targetGroupId)
        return {
          ...ws,
          layouts,
          tabGroups: nextTree,
          activeGroupId: targetGroupId,
          activeTabIndex: layouts.length - 1,
          activePaneId: leafId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const forceCloseTab = useCallback(
    (tabId: string, deleteBranch?: boolean) => {
      if (!activeWorkspace) return
      const tabIndex = activeWorkspace.layouts.findIndex((l) => l.id === tabId)
      if (tabIndex < 0) return
      const tab = activeWorkspace.layouts[tabIndex]
      // Tear down every leaf session.
      for (const leafId of collectLeafIds(tab.layout)) {
        destroyTerminal(leafId, deleteBranch)
      }

      patchWorkspace(activeWorkspace.id, (ws) => {
        const layouts = ws.layouts.filter((l) => l.id !== tabId)
        if (layouts.length === 0) {
          return {
            ...ws,
            layouts: [],
            tabGroups: undefined,
            activeTabIndex: 0,
            activePaneId: '',
          }
        }

        const { tree, activeGroupId } = ensureTabGroups(ws)
        const nextTree = removeTabFromTree(tree, tabId, layouts.map((l) => l.id))

        const activeGroup = findGroupById(nextTree, activeGroupId) || collectGroups(nextTree)[0]
        const nextActiveGroupId = activeGroup ? activeGroup.id : activeGroupId
        const nextActiveTabId = activeGroup && activeGroup.tabs[activeGroup.activeTabIndex]
        const nextActiveTab = layouts.find((l) => l.id === nextActiveTabId)

        const nextActiveIndex = nextActiveTab ? layouts.indexOf(nextActiveTab) : 0
        const nextActivePaneId = nextActiveTab ? collectLeafIds(nextActiveTab.layout)[0] || '' : ''

        return {
          ...ws,
          layouts,
          tabGroups: nextTree,
          activeGroupId: nextActiveGroupId,
          activeTabIndex: nextActiveIndex,
          activePaneId: nextActivePaneId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const closeTab = useCallback(
    async (tabId: string) => {
      if (!activeWorkspace) return
      const tab = activeWorkspace.layouts.find((l) => l.id === tabId)
      if (!tab) return

      // Check for unsaved editor files in this tab before closing.
      const unsavedFiles: string[] = []
      for (const leafId of collectLeafIds(tab.layout)) {
        const l = getLeaf(tab.layout, leafId)
        if (l && !l.isDiff && l.filePath && isFileDirty(l.filePath)) {
          unsavedFiles.push(l.filePath)
        }
      }
      if (unsavedFiles.length > 0) {
        setCloseConfirm({
          type: 'tab',
          targetId: tab.id,
          agentBranch: '',
          hasUncommitted: false,
          hasUnmergedCommits: false,
          unsavedFilePath: unsavedFiles[0],
        })
        return
      }

      const agentLeaves = findAgentLeaves(tab.layout)
      if (agentLeaves.length > 0) {
        const firstLeaf = agentLeaves[0]
        let uncommitted = false
        let unmerged = false
        try {
          const res = await fetch(
            `/api/agents/changes?worktreePath=${encodeURIComponent(firstLeaf.cwd || '')}&branchName=${encodeURIComponent(firstLeaf.agentBranch || '')}&baseBranch=${encodeURIComponent(firstLeaf.baseBranch || '')}`,
          )
          if (res.ok) {
            const data = (await res.json())?.data
            uncommitted = !!data.hasUncommitted
            unmerged = !!data.hasUnmergedCommits
          }
        } catch (err) {
          console.error('Failed to check agent changes:', err)
        }

        setCloseConfirm({
          type: 'tab',
          targetId: tab.id,
          agentBranch: firstLeaf.agentBranch || '',
          hasUncommitted: uncommitted,
          hasUnmergedCommits: unmerged,
        })
        return
      }

      forceCloseTab(tabId)
    },
    [activeWorkspace, forceCloseTab],
  )

  const openFile = useCallback(
    (filePath: string, cwd?: string, line?: number, column?: number) => {
      if (!activeWorkspace) return
      const name = filePath.split(/[\\/]/).pop() || filePath

      const existing = activeWorkspace.layouts.find(
        (t) => t.layout.type === 'leaf' && t.layout.filePath === filePath,
      )
      if (existing && existing.layout.type === 'leaf') {
        switchTab(existing.id)
        if (line) {
          window.dispatchEvent(new CustomEvent('caw:reveal-line', {
            detail: { paneId: existing.layout.id, line, column: column ?? 0 },
          }))
        }
        return
      }

      // VS Code parity: when the focused pane is a plain file editor with no
      // unsaved edits, reuse it — swap the file it shows instead of stacking
      // yet another tab. Dirty editors (and non-editor panes like terminals
      // or diffs) still cause a new tab to open.
      const activeTab = activeWorkspace.layouts[activeWorkspace.activeTabIndex]
      const reuseLeaf = activeTab
        ? (findActiveLeaf(activeTab.layout, activeWorkspace.activePaneId) || findFirstLeaf(activeTab.layout))
        : null
      if (
        activeTab &&
        reuseLeaf &&
        reuseLeaf.type === 'leaf' &&
        reuseLeaf.filePath &&
        !reuseLeaf.isDiff &&
        !isFileDirty(reuseLeaf.filePath)
      ) {
        const tabId = activeTab.id
        const leafId = reuseLeaf.id
        patchWorkspace(activeWorkspace.id, (ws) => {
          const layouts = ws.layouts.map((t) =>
            t.id === tabId
              ? { ...t, name, layout: setLeafFile(t.layout, leafId, { filePath, cwd, revealLine: line, revealColumn: column ?? 0 }) }
              : t,
          )
          const { tree } = ensureTabGroups({ ...ws, layouts })
          const group = findGroupWithTab(tree, tabId)
          return {
            ...ws,
            layouts,
            tabGroups: tree,
            activeGroupId: group ? group.id : ws.activeGroupId,
            activeTabIndex: ws.activeTabIndex,
            activePaneId: leafId,
          }
        })
        return
      }

      const newTab = {
        id: crypto.randomUUID(),
        name,
        layout: {
          type: 'leaf' as const,
          id: crypto.randomUUID(),
          cwd: cwd || activeWorkspace.path || '',
          filePath,
          revealLine: line,
          revealColumn: column ?? 0,
        },
      }

      patchWorkspace(activeWorkspace.id, (ws) => {
        const layouts = [...ws.layouts, newTab]
        const { tree, activeGroupId } = ensureTabGroups({ ...ws, layouts })
        const nextTree = moveTabToGroup(tree, newTab.id, activeGroupId)
        return {
          ...ws,
          layouts,
          tabGroups: nextTree,
          activeGroupId,
          activeTabIndex: layouts.length - 1,
          activePaneId: newTab.layout.id,
        }
      })
    },
    [activeWorkspace, patchWorkspace, switchTab],
  )

  // Stable adapter so children (EditorPanel / FolderSidebar) receive a
  // referentially stable onOpenFile even when currentWorkspacePath changes.
  // Without this, every AppLayout re-render (e.g. a click focusing a pane, or
  // a git-status WS refresh) hands MarkdownPreviewView a new onOpenFile,
  // invalidating its components memo and remounting every Mermaid diagram.
  const openFileInWorkspace = useCallback(
    (path: string, line?: number, column?: number) => openFile(path, currentWorkspacePath, line, column),
    [openFile, currentWorkspacePath],
  )

  const openDiff = useCallback(
    (filePath?: string) => {
      if (!activeWorkspace) return
      const name = filePath ? `Diff: ${filePath.split(/[\\/]/).pop()}` : 'Git Diff'

      const existing = activeWorkspace.layouts.find(
        (t) => t.layout.type === 'leaf' && t.layout.isDiff === true && t.layout.filePath === filePath,
      )
      if (existing) {
        switchTab(existing.id)
        return
      }

      const newTab = {
        id: crypto.randomUUID(),
        name,
        layout: {
          type: 'leaf' as const,
          id: crypto.randomUUID(),
          cwd: activeWorkspace.path || '',
          filePath,
          isDiff: true,
        },
      }

      patchWorkspace(activeWorkspace.id, (ws) => {
        const layouts = [...ws.layouts, newTab]
        const { tree, activeGroupId } = ensureTabGroups({ ...ws, layouts })
        const nextTree = moveTabToGroup(tree, newTab.id, activeGroupId)
        return {
          ...ws,
          layouts,
          tabGroups: nextTree,
          activeGroupId,
          activeTabIndex: layouts.length - 1,
          activePaneId: newTab.layout.id,
        }
      })
    },
    [activeWorkspace, patchWorkspace, switchTab],
  )

  const handleSetActiveGroup = useCallback(
    (groupId: string) => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree } = ensureTabGroups(ws)
        const group = findGroupById(tree, groupId)
        const tabId = group ? group.tabs[group.activeTabIndex] : undefined
        const tab = ws.layouts.find((l) => l.id === tabId)
        const activeTabIndex = tab ? ws.layouts.indexOf(tab) : ws.activeTabIndex
        const activePaneId = tab ? collectLeafIds(tab.layout)[0] || '' : ws.activePaneId
        return {
          ...ws,
          activeGroupId: groupId,
          activeTabIndex,
          activePaneId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const handleGroupSizesChange = useCallback(
    (splitId: string, sizes: number[]) => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree } = ensureTabGroups(ws)
        function updateSizes(n: TabGroupsNode): TabGroupsNode {
          if (n.type === 'split') {
            if (n.id === splitId) {
              return { ...n, sizes }
            }
            return { ...n, children: n.children.map(updateSizes) }
          }
          return n
        }
        return {
          ...ws,
          tabGroups: updateSizes(tree),
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const handleSplitGroup = useCallback(
    (targetGroupId: string, draggedTabId: string, orientation: 'horizontal' | 'vertical', position: 'left' | 'right' | 'top' | 'bottom') => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree } = ensureTabGroups(ws)
        const nextTree = splitGroup(tree, targetGroupId, draggedTabId, orientation, position, ws.layouts.map(l => l.id))
        const tabIdsInTree = collectTabIds(nextTree)
        const layouts = ws.layouts.slice().sort((a, b) => tabIdsInTree.indexOf(a.id) - tabIdsInTree.indexOf(b.id))

        const groups = collectGroups(nextTree)
        const newGroup = groups.find(g => g.tabs.includes(draggedTabId))
        const activeGroupId = newGroup ? newGroup.id : targetGroupId

        const activeTab = layouts.find(l => l.id === draggedTabId)
        const activeTabIndex = activeTab ? layouts.indexOf(activeTab) : ws.activeTabIndex
        const activePaneId = activeTab ? collectLeafIds(activeTab.layout)[0] || '' : ws.activePaneId

        return {
          ...ws,
          tabGroups: nextTree,
          layouts,
          activeGroupId,
          activeTabIndex,
          activePaneId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const handleMoveTabToGroup = useCallback(
    (tabId: string, groupId: string) => {
      if (!activeWorkspace) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const { tree } = ensureTabGroups(ws)
        const nextTree = moveTabToGroup(tree, tabId, groupId)
        const tabIdsInTree = collectTabIds(nextTree)
        const layouts = ws.layouts.slice().sort((a, b) => tabIdsInTree.indexOf(a.id) - tabIdsInTree.indexOf(b.id))

        const activeTab = layouts.find(l => l.id === tabId)
        const activeTabIndex = activeTab ? layouts.indexOf(activeTab) : ws.activeTabIndex
        const activePaneId = activeTab ? collectLeafIds(activeTab.layout)[0] || '' : ws.activePaneId

        return {
          ...ws,
          tabGroups: nextTree,
          layouts,
          activeGroupId: groupId,
          activeTabIndex,
          activePaneId,
        }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const handleSplitVert = useCallback(
    (id: string) => {
      if (!activeWorkspace || !activeTab) return
      const paneCwd = getLeafCwd(activeTab.layout, id) || activeWorkspace.path || ''
      const { node, newLeafId } = splitLeaf(activeTab.layout, id, 'vertical', paneCwd)
      patchWorkspace(activeWorkspace.id, (ws) => ({
        ...ws,
        layouts: ws.layouts.map((t) =>
          t.id === activeTab.id ? { ...t, layout: node } : t,
        ),
        activePaneId: newLeafId,
      }))
    },
    [activeWorkspace, activeTab, patchWorkspace],
  )

  const handleSizesChange = useCallback(
    (splitId: string, sizes: number[]) => {
      if (!activeWorkspace || !activeTab) return
      updateActiveLayout((layout) => setSplitSizes(layout, splitId, sizes))
    },
    [activeWorkspace, activeTab, updateActiveLayout],
  )

  const handleSplitHoriz = useCallback(
    (id: string) => {
      if (!activeWorkspace || !activeTab) return
      const paneCwd = getLeafCwd(activeTab.layout, id) || activeWorkspace.path || ''
      const { node, newLeafId } = splitLeaf(activeTab.layout, id, 'horizontal', paneCwd)
      patchWorkspace(activeWorkspace.id, (ws) => ({
        ...ws,
        layouts: ws.layouts.map((t) =>
          t.id === activeTab.id ? { ...t, layout: node } : t,
        ),
        activePaneId: newLeafId,
      }))
    },
    [activeWorkspace, activeTab, patchWorkspace],
  )

  const forceClosePane = useCallback(
    (id: string, deleteBranch?: boolean) => {
      destroyTerminal(id, deleteBranch)
      if (!activeWorkspace || !activeTab) return
      const newLayout = removeLeaf(activeTab.layout, id)
      const remaining = collectLeafIds(newLayout)
      if (remaining.length === 0) {
        const tabIndex = activeWorkspace.layouts.findIndex((t) => t.id === activeTab.id)
        if (tabIndex >= 0) forceCloseTab(activeTab.id, deleteBranch)
        return
      }
      updateActiveLayout(() => newLayout)
      patchWorkspace(activeWorkspace.id, (ws) => {
        if (remaining.includes(ws.activePaneId)) return ws
        return { ...ws, activePaneId: remaining[0] }
      })
    },
    [activeWorkspace, activeTab, updateActiveLayout, patchWorkspace, forceCloseTab],
  )

  const handleClosePane = useCallback(
    async (id: string) => {
      if (!activeWorkspace || !activeTab) return

      const findLeafById = (node: LayoutNode, targetId: string): LayoutNode | null => {
        if (node.type === 'leaf' && node.id === targetId) return node
        if (node.type === 'split') {
          for (const child of node.children) {
            const res = findLeafById(child, targetId)
            if (res) return res
          }
        }
        return null
      }

      const leaf = findLeafById(activeTab.layout, id)
      // If the terminal process has already exited (e.g. the agent crashed),
      // skip all confirmation dialogs and close the pane immediately —
      // there's nothing to save and the pane is just showing a dead terminal.
      if (isTerminalExited(id)) {
        forceClosePane(id)
        return
      }
      // Unsaved editor file inside this pane -> confirm before closing.
      if (leaf && leaf.type === 'leaf' && !leaf.isDiff && leaf.filePath && isFileDirty(leaf.filePath)) {
        setCloseConfirm({
          type: 'pane',
          targetId: id,
          agentBranch: '',
          hasUncommitted: false,
          hasUnmergedCommits: false,
          unsavedFilePath: leaf.filePath,
        })
        return
      }
      if (leaf && leaf.type === 'leaf' && leaf.agentBranch && leaf.cwd) {
        let uncommitted = false
        let unmerged = false
        try {
          const res = await fetch(
            `/api/agents/changes?worktreePath=${encodeURIComponent(leaf.cwd || '')}&branchName=${encodeURIComponent(leaf.agentBranch || '')}&baseBranch=${encodeURIComponent(leaf.baseBranch || '')}`,
          )
          if (res.ok) {
            const data = (await res.json())?.data
            uncommitted = !!data.hasUncommitted
            unmerged = !!data.hasUnmergedCommits
          }
        } catch (err) {
          console.error('Failed to check agent changes:', err)
        }

        setCloseConfirm({
          type: 'pane',
          targetId: id,
          agentBranch: leaf.agentBranch,
          hasUncommitted: uncommitted,
          hasUnmergedCommits: unmerged,
        })
        return
      }

      forceClosePane(id)
    },
    [activeWorkspace, activeTab, forceClosePane],
  )

  const handleAddWorkspace = useCallback(
    async (path: string, name: string, emoji: string, folderId?: string) => {
      let absPath = path
      try {
        const res = await fetch(`/api/workspaces/details?path=${encodeURIComponent(path)}`)
        if (res.ok) {
          const data = (await res.json())?.data
          absPath = data.path || path
        }
      } catch { /* fall back to raw path */ }

      const defaultAgentId = getDefaultNewAgent()
      const agent = agentTypes[defaultAgentId]
      const isNone = defaultAgentId === 'none'
      const layout = isNone ? null : createLeaf(absPath, agent && agent.id !== 'terminal' ? agent.cmd : undefined, agent && agent.id !== 'terminal' ? agent.id : undefined, agent && agent.id !== 'terminal' ? agent.env : undefined)
      const ws: Workspace = {
        id: crypto.randomUUID(),
        path: absPath,
        name: name || absPath.split(/[\\/]/).filter(Boolean).pop() || absPath || 'Workspace',
        emoji: emoji || undefined,
        layouts: layout ? [{ id: crypto.randomUUID(), name: agent && agent.id !== 'terminal' ? agent.label : 'Terminal', layout }] : [],
        activeTabIndex: 0,
        activePaneId: layout ? collectLeafIds(layout)[0] || '' : '',
        enableWorktrees: false,
        folderId,
      }
      setWorkspaces((prev) => [...prev, ws])
      // When created inside a folder, ensure the folder is in the root order
      // (it already is, since folders always live at the root) and that the
      // new workspace doesn't appear as a loose root entry.
      if (folderId) {
        setSidebarOrder((prev) => prev.includes(folderId) ? prev : [...prev, folderId])
      }
      setActiveWorkspaceId(ws.id)
    },
    [],
  )

  const handleEditWorkspace = useCallback(
    (id: string, name: string, emoji: string) => {
      patchWorkspace(id, (ws) => ({
        ...ws,
        name,
        emoji: emoji || undefined,
      }))
    },
    [patchWorkspace],
  )

  const handleDeleteWorkspace = useCallback(
    (id: string) => {
      setWorkspaces((prev) => {
        const target = prev.find((w) => w.id === id)
        if (target) {
          for (const tab of target.layouts) {
            for (const leafId of collectLeafIds(tab.layout)) destroyTerminal(leafId)
          }
        }
        const next = prev.filter((w) => w.id !== id)
        if (id === activeWorkspaceId) {
          setActiveWorkspaceId(next[0]?.id ?? null)
        }
        return next
      })
    },
    [activeWorkspaceId],
  )

  const toggleWorktrees = useCallback(() => {
    if (!activeWorkspace) return
    patchWorkspace(activeWorkspace.id, (ws) => ({
      ...ws,
      enableWorktrees: !ws.enableWorktrees,
    }))
  }, [activeWorkspace, patchWorkspace])

  const toggleCopyToWorktrees = useCallback(
    (paths: string[]) => {
      if (!activeWorkspace || paths.length === 0) return
      patchWorkspace(activeWorkspace.id, (ws) => {
        const current = Array.isArray(ws.copyToWorktrees) ? ws.copyToWorktrees : []
        const normalized = paths.map((p) => normalizePath(p))
        const allPresent = normalized.every((p) => current.some((c) => normalizePath(c) === p))
        let next: string[]
        if (allPresent) {
          next = current.filter((c) => !normalized.some((p) => normalizePath(c) === p))
        } else {
          const toAdd = normalized.filter((p) => !current.some((c) => normalizePath(c) === p))
          next = [...current, ...toAdd]
        }
        return { ...ws, copyToWorktrees: next }
      })
    },
    [activeWorkspace, patchWorkspace],
  )

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((v) => {
      const next = !v
      localStorage.setItem('caw:sidebarCollapsed', next ? '1' : '0')
      return next
    })
  }, [])

  const sidebarStateRef = useRef<SidebarState>({ workspaces: [], folders: [], order: [] })
  sidebarStateRef.current = { workspaces, folders: workspaceFolders, order: sidebarOrder }

  const handleSidebarMutation = useCallback((fn: (s: SidebarState) => SidebarState) => {
    const next = fn(sidebarStateRef.current)
    setWorkspaces(next.workspaces)
    setWorkspaceFolders(next.folders)
    setSidebarOrder(next.order)
  }, [])

  const handleCreateFolder = useCallback(
    (name: string, emoji: string, workspaceIds?: string[]) => {
      const folder: WorkspaceFolder = { id: crypto.randomUUID(), name, emoji: emoji || undefined }
      setWorkspaceFolders((prev) => [...prev, folder])
      setSidebarOrder((prev) => [...prev, folder.id])
      if (workspaceIds && workspaceIds.length > 0) {
        const ids = new Set(workspaceIds)
        setWorkspaces((prev) =>
          prev.map((w) => (ids.has(w.id) ? { ...w, folderId: folder.id } : w)),
        )
        setSidebarOrder((prev) => prev.filter((id) => !ids.has(id)))
      }
    },
    [],
  )

  const handleEditFolder = useCallback((id: string, name: string, emoji: string) => {
    setWorkspaceFolders((prev) =>
      prev.map((f) => (f.id === id ? { ...f, name, emoji: emoji || undefined } : f)),
    )
  }, [])

  const handleDeleteFolder = useCallback(
    (folderId: string) => {
      const current = sidebarStateRef.current
      const removedWsIds = new Set(
        current.workspaces.filter((w) => w.folderId === folderId).map((w) => w.id),
      )
      for (const wsId of removedWsIds) {
        const target = current.workspaces.find((w) => w.id === wsId)
        if (!target) continue
        for (const tab of target.layouts) {
          for (const leafId of collectLeafIds(tab.layout)) destroyTerminal(leafId)
        }
      }
      const next = removeFolderFromState(current, folderId)
      setWorkspaces(next.workspaces)
      setWorkspaceFolders(next.folders)
      setSidebarOrder(next.order)
      setActiveWorkspaceId((cur) => {
        if (cur && removedWsIds.has(cur)) return next.workspaces[0]?.id ?? null
        return cur
      })
    },
    [],
  )

  useHotkeys({
    [getHotkey('closePane')]: () => { if (activePaneId) handleClosePane(activePaneId) },
    [getHotkey('switchPaneLeft')]: () => {
      if (!activeWorkspace || !activeTab || !activePaneId) return
      const next = cyclePane(activeWorkspace.layouts, activeTab.id, activePaneId, 'left')
      if (!next) return
      if (next.tabId !== activeTab.id) switchTab(next.tabId)
      setActivePane(next.paneId)
    },
    [getHotkey('switchPaneRight')]: () => {
      if (!activeWorkspace || !activeTab || !activePaneId) return
      const next = cyclePane(activeWorkspace.layouts, activeTab.id, activePaneId, 'right')
      if (!next) return
      if (next.tabId !== activeTab.id) switchTab(next.tabId)
      setActivePane(next.paneId)
    },
    [getHotkey('newTerminal')]: () => addTab(),
    [getHotkey('splitHorizontal')]: () => { if (activePaneId) handleSplitHoriz(activePaneId) },
    [getHotkey('splitVertical')]: () => { if (activePaneId) handleSplitVert(activePaneId) },
    [getHotkey('commandPalette')]: () => { setCommandPaletteInitialQuery(''); setCommandPaletteOpen(true) },
    [getHotkey('commandPaletteCmd')]: () => { setCommandPaletteInitialQuery('>'); setCommandPaletteOpen(true) },
    [getHotkey('toggleKanban')]: () => {
      if (agentBoardOpen) closeAgentBoard()
      else setAgentBoardOpen(true)
    },
    [getHotkey('findInFiles')]: () => openSearch('find'),
    [getHotkey('replaceInFiles')]: () => openSearch('replace'),
    [getHotkey('toggleVoice')]: () => {
      if (!isVoiceSupported()) return
      if (voice.phase === 'idle') {
        voice.start()
      } else if (voice.phase === 'listening') {
        if (isMobile) {
          voice.stop()
        } else {
          voice.stop({ send: (text) => floatingPrompt.openWithText(text) })
        }
      } else if (voice.phase === 'review') {
        voice.reset()
      }
    },
    [getHotkey('floatingPrompt')]: () => {
      if (floatingPrompt.open) {
        floatingPrompt.closeBubble()
      } else {
        floatingPrompt.reopenBubble()
      }
    },
  })

  useEffect(() => {
    setOnTerminalExit((leafId) => handleClosePane(leafId))
    return () => setOnTerminalExit(null)
  }, [handleClosePane])

  if (!loaded) {
    return <div className="flex h-full w-full items-center justify-center text-sm text-muted-foreground">Loading…</div>
  }



  const terminalBody = activeTab && activeWorkspace && leafCount > 0 ? (
    <div className="relative flex-1 min-h-0">
      <TerminalGrid
        key={activeTab.id}
        node={activeTab.layout}
        activePaneId={activePaneId}
        onFocus={setActivePane}
        onSplitVert={handleSplitVert}
        onSplitHoriz={handleSplitHoriz}
        onClose={handleClosePane}
        cwd={activeWorkspace.path}
        onSizesChange={handleSizesChange}
        gitStatuses={gitStatuses}
        onOpenDiff={openDiff}
        onOpenFile={openFileInWorkspace}
      />
    </div>
  ) : activeTab && activeWorkspace && leafCount === 0 ? (
    <div className="flex-1 min-h-0">
      <WorkspaceEmptyState />
    </div>
  ) : activeWorkspace && layouts.length === 0 ? (
    <div className="flex-1 min-h-0">
      <WorkspaceEmptyState />
    </div>
  ) : (
    <div className="flex-1 min-h-0">
      <WorkspaceEmptyState />
    </div>
  )

  const currentActiveLeaf = activeTab ? (findActiveLeaf(activeTab.layout, activePaneId) || findFirstLeaf(activeTab.layout)) : null

  const pageBackground = getCustomization().terminal.background

  return (
    <div
      className={`relative isolate flex h-full w-full flex-col bg-background select-none${pageBackground.applyToPage ? ' page-background-active' : ''}`}
    >
      {pageBackground.applyToPage && (
        <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden" aria-hidden="true">
          {pageBackground.assetId && (
            <video
              src={`/api/terminal/background-assets/${encodeURIComponent(pageBackground.assetId)}/content`}
              className="absolute inset-0 h-full w-full object-cover"
              autoPlay
              muted
              loop
              playsInline
              style={{ filter: `blur(${pageBackground.blur}px)`, transform: pageBackground.blur ? 'scale(1.04)' : undefined }}
            />
          )}
          {pageBackground.assetId && (
            <img
              src={`/api/terminal/background-assets/${encodeURIComponent(pageBackground.assetId)}/content`}
              className="absolute inset-0 h-full w-full object-cover"
              style={{ filter: `blur(${pageBackground.blur}px)`, transform: pageBackground.blur ? 'scale(1.04)' : undefined }}
            />
          )}
          {pageBackground.assetId && (
            <div className="page-background-overlay absolute inset-0" style={{ opacity: pageBackground.overlay }} />
          )}
        </div>
      )}
      {isMobile ? (
        <div className="flex flex-col h-full w-full overflow-hidden relative">
          {/* Top Header */}
          <header className="flex items-center justify-between h-[50px] border-b border-border bg-secondary/15 px-3 shrink-0">
            <Button variant="ghost" size="icon" className="animate-none" onClick={() => { setExplorerDrawerOpen(false); setWorkspacesDrawerOpen(true) }}>
              <Menu className="h-5 w-5" />
            </Button>

            {/* Toggle buttons for Home / Terminals views */}
            <div className="flex bg-background/50 rounded-lg p-0.5 border border-border text-[11px] font-medium">
              <button
                className={`px-3 py-1 rounded-md transition-colors ${mobileView === 'control_center' ? 'bg-secondary text-foreground font-semibold shadow-sm animate-none' : 'text-muted-foreground'}`}
                onClick={() => setMobileView('control_center')}
              >
                Control Center
              </button>
              <button
                className={`px-3 py-1 rounded-md transition-colors ${mobileView === 'terminals' ? 'bg-secondary text-foreground font-semibold shadow-sm animate-none' : 'text-muted-foreground'}`}
                onClick={() => setMobileView('terminals')}
              >
                Terminals
              </button>
            </div>

            {activeWorkspace ? (
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  className="animate-none"
                  onClick={() => { setWorkspacesDrawerOpen(false); setRightSidebarView('events'); setExplorerDrawerOpen(true) }}
                >
                  <Bell className="h-5 w-5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="animate-none"
                  onClick={() => { setWorkspacesDrawerOpen(false); setRightSidebarView('files'); setExplorerDrawerOpen(true) }}
                >
                  <Folder className="h-5 w-5" />
                </Button>
              </div>
            ) : (
              <div className="w-9" />
            )}
          </header>

          {/* Workspaces Drawer (80% width with backdrop-blur) */}
          <div className={`fixed inset-0 z-50 ${workspacesDrawerOpen ? 'pointer-events-auto' : 'pointer-events-none'}`}>
            <div className={`absolute inset-0 bg-black/60 backdrop-blur-md transition-opacity duration-200 ${workspacesDrawerOpen ? 'opacity-100' : 'opacity-0'}`} onClick={() => setWorkspacesDrawerOpen(false)} />
            <div className={`absolute top-0 bottom-0 left-0 w-[80%] max-w-[320px] bg-background border-r border-border transition-transform duration-300 ease-out ${workspacesDrawerOpen ? 'translate-x-0 delay-150' : '-translate-x-full'}`}>
              <WorkspacePanel
                workspaces={workspaces}
                folders={workspaceFolders}
                sidebarOrder={sidebarOrder}
                activeWorkspaceId={activeWorkspaceId}
                onSelectWorkspace={(id) => {
                  setActiveWorkspaceId(id)
                  setWorkspacesDrawerOpen(false)
                }}
                onAddWorkspace={handleAddWorkspace}
                onDeleteWorkspace={handleDeleteWorkspace}
                onEditWorkspace={handleEditWorkspace}
                onCreateFolder={handleCreateFolder}
                onEditFolder={handleEditFolder}
                onDeleteFolder={handleDeleteFolder}
                onSidebarMutation={handleSidebarMutation}
                collapsed={false}
                onToggle={() => setWorkspacesDrawerOpen(false)}
                pickerOpen={pickerOpen}
                onPickerOpenChange={setPickerOpen}
                onOpenSettings={() => setSettingsOpen(true)}
                isRight={false}
              />
            </div>
          </div>

          {/* Explorer Drawer (80% width with backdrop-blur) */}
          <div className={`fixed inset-0 z-50 ${explorerDrawerOpen ? 'pointer-events-auto' : 'pointer-events-none'}`}>
            <div className={`absolute inset-0 bg-black/60 backdrop-blur-md transition-opacity duration-200 ${explorerDrawerOpen ? 'opacity-100' : 'opacity-0'}`} onClick={() => setExplorerDrawerOpen(false)} />
            <div className={`absolute top-0 bottom-0 right-0 w-[80%] max-w-[320px] bg-background border-l border-border transition-transform duration-300 ease-out ${explorerDrawerOpen ? 'translate-x-0 delay-150' : 'translate-x-full'}`}>
              {rightSidebarView === 'events' ? (
                <EventsPanel
                  workspacePath={currentWorkspacePath}
                  isRight={true}
                  onShowFiles={() => setRightSidebarView('files')}
                  onClose={() => setExplorerDrawerOpen(false)}
                />
              ) : (
              <FolderSidebar
                workspacePath={currentWorkspacePath}
                mainWorkspacePath={activeWorkspace?.path || ''}
                onOpenFile={(path, line, column) => {
                  openFile(path, currentWorkspacePath, line, column)
                  setExplorerDrawerOpen(false)
                  setMobileView('terminals')
                }}
                gitStatuses={gitStatuses}
                gitIgnored={gitIgnored}
                onRefresh={fetchGitStatus}
                onClose={() => setExplorerDrawerOpen(false)}
                onShowEvents={() => setRightSidebarView('events')}
                copyToWorktrees={activeWorkspace?.copyToWorktrees}
                onToggleCopyToWorktrees={toggleCopyToWorktrees}
                searchPanelOpen={searchPanelOpen}
                searchPanelMode={searchPanelMode}
                onCloseSearchPanel={() => setSearchPanelOpen(false)}
                isRight={true}
              />
              )}
            </div>
          </div>

          {/* Main Content Area */}
          <div className="flex-1 min-h-0 relative flex flex-col">
            {mobileView === 'control_center' ? (
              <div className="flex-1 min-h-0">
                <KanbanBoard
                  workspaces={workspaces}
                  onNavigateToWorkspace={(workspaceId, tabIndex, paneId) => {
                    navigateToAgent(workspaceId, tabIndex, paneId)
                    setMobileView('terminals')
                  }}
                />
              </div>
            ) : (
              <div className="flex flex-col h-full">
                {/* Scrollable horizontal tab bar below the header */}
                {activeWorkspace && (
                  <div className="flex items-center border-b border-border bg-secondary/10 h-[36px] shrink-0 overflow-x-auto pl-2 select-none scrollbar-none">
                    {layouts.map((t, idx) => {
                      const isActive = idx === activeWorkspace.activeTabIndex
                      return (
                        <button
                          key={t.id}
                          onClick={() => switchTab(t.id)}
                          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-t-md border-t border-x transition-colors shrink-0 ${
                            isActive 
                              ? 'bg-background border-border text-foreground font-semibold' 
                              : 'border-transparent text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          <span className="truncate max-w-[100px]">{t.name}</span>
                          <span 
                            onClick={(e) => {
                              e.stopPropagation()
                              closeTab(t.id)
                            }}
                            className="p-0.5 rounded-full hover:bg-muted text-muted-foreground/60 hover:text-foreground cursor-pointer text-[10px] ml-1 select-none"
                          >
                            ✕
                          </span>
                        </button>
                      )
                    })}
                    {/* Add button reusing the desktop dropdown menu */}
                    <NewTabMenu
                      onAdd={(cmd, agentId, label, _groupId, env, view) => addTab(cmd, agentId, label, undefined, env, view)}
                      enableWorktrees={activeWorkspace.enableWorktrees}
                      onToggleWorktrees={toggleWorktrees}
                      triggerClassName="h-[36px] px-2 border-r-0"
                      align="start"
                    />
                  </div>
                )}

                {/* Active Terminals/Editor Area */}
                <div className="flex-1 min-h-0 relative">
                  {currentActiveLeaf ? (
                    currentActiveLeaf.filePath || currentActiveLeaf.isDiff ? (
                      <EditorPanel filePath={currentActiveLeaf.filePath} isDiff={currentActiveLeaf.isDiff} cwd={currentActiveLeaf.cwd || activeWorkspace?.path || ''} gitStatuses={gitStatuses} onOpenDiff={openDiff}                       onOpenFile={openFileInWorkspace}
                        revealLine={currentActiveLeaf.revealLine}
                        revealColumn={currentActiveLeaf.revealColumn}
                    />
                    ) : (
                      <TerminalPanel terminalId={currentActiveLeaf.id} cwd={currentActiveLeaf.cwd || activeWorkspace?.path || ''} cmd={currentActiveLeaf.cmd} env={currentActiveLeaf.env} isActive={true} />
                    )
                  ) : activeWorkspace ? (
                    <div className="flex flex-col h-full w-full items-center justify-center px-6 text-center gap-4 select-none">
                      <div className="p-4 rounded-full bg-muted/30 border border-border/30">
                        <SquareTerminal className="w-8 h-8 text-muted-foreground" />
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className="text-sm font-semibold text-foreground/80">No terminals open</span>
                        <span className="text-xs text-muted-foreground/60">
                          Create a new terminal to start running commands or agents.
                        </span>
                      </div>
                      <NewTabMenu
                        onAdd={(cmd, agentId, label, _groupId, env, view) => addTab(cmd, agentId, label, undefined, env, view)}
                        enableWorktrees={activeWorkspace?.enableWorktrees}
                        onToggleWorktrees={toggleWorktrees}
                        align="center"
                        triggerTitle="New terminal / agent"
                      >
                        <Button variant="outline" size="sm" className="gap-1.5">
                          <Plus className="h-3.5 w-3.5" />
                          New Terminal / Agent
                        </Button>
                      </NewTabMenu>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center h-full text-muted-foreground text-xs gap-4 px-6 text-center">
                      <div className="p-4 rounded-full bg-muted/30 border border-border/30">
                        <Plus className="w-7 h-7 text-muted-foreground" />
                      </div>
                      <span>No workspace selected.</span>
                      <Button variant="outline" size="sm" className="gap-1.5" onClick={() => setPickerOpen(true)}>
                        <Plus className="h-3.5 w-3.5" />
                        Create Workspace
                      </Button>
                    </div>
                  )}

                  {/* Pets roam the stage across the whole workspace, so every
                      agent's pet stays visible on mobile regardless of which
                      leaf is in the active viewport. Matches the desktop stage. */}
                  <PetStage leaves={allAgentLeaves} onFocusLeaf={handlePetFocus} />
                </div>

                {/* Mobile Control Bar - placed at the bottom, rises with keyboard */}
                <div>
                  {currentActiveLeaf && !currentActiveLeaf.filePath && !currentActiveLeaf.isDiff && (
                    <MobileControlBar terminalId={currentActiveLeaf.id} />
                  )}
                </div>

              </div>
            )}
          </div>

          {/* Global Status Bar - stays mounted across mobile view switches to avoid reloading usage limits */}
          <StatusBar
            workspaceName={activeWorkspace?.name}
            worktreeBranch={activeWorktreeBranch}
            agentBoardOpen={agentBoardOpen}
            onToggleAgentBoard={() => setMobileView(mobileView === 'control_center' ? 'terminals' : 'control_center')}
            onOpenSettings={(section) => {
              setSettingsSection(section)
              setSettingsOpen(true)
            }}
            onOpenOverview={() => setLimitsOverviewOpen(true)}
            hideControlCenter
            onSendText={(text) => floatingPrompt.openWithText(text)}
          />
        </div>
      ) : (
        <>
          <div className="relative flex-1 min-h-0">
            <div className="flex h-full w-full">
              <SplitLayout
                orientation="horizontal"
                reverse={workspaceSidebarOnRight}
                className="flex-1 h-full w-full"
                sizes={liveSizes.length === 3 ? liveSizes : topLevelSizes}
                minSizes={[sidebarMinSize, '0%', folderMinSize]}
                maxSizes={[sidebarMaxSize, '100%', folderMaxSize]}
                separatorHidden={[sidebarCollapsed, !(activeWorkspace && !folderSidebarCollapsed)]}
                separatorClassName="bg-border group-hover:bg-ring transition-colors"
                onSizesChange={handleTopLevelSizesChange}
              >
                {/* Left Workspace Panel — always mounted; collapse/expand is
                    driven declaratively by changing sizes/min/max. Only the
                    content swaps between the 44px collapsed rail and the full
                    sidebar. The panel count never changes, which avoids the
                    "Invalid N panel layout" throw that react-resizable-panels'
                    ResizeObserver emitted (issue #691). */}
                <WorkspacePanel
                  workspaces={workspaces}
                  folders={workspaceFolders}
                  sidebarOrder={sidebarOrder}
                  activeWorkspaceId={activeWorkspaceId}
                  onSelectWorkspace={setActiveWorkspaceId}
                  onAddWorkspace={handleAddWorkspace}
                  onDeleteWorkspace={handleDeleteWorkspace}
                  onEditWorkspace={handleEditWorkspace}
                  onCreateFolder={handleCreateFolder}
                  onEditFolder={handleEditFolder}
                  onDeleteFolder={handleDeleteFolder}
                  onSidebarMutation={handleSidebarMutation}
                  collapsed={sidebarCollapsed}
                  onToggle={toggleSidebar}
                  pickerOpen={pickerOpen}
                  onPickerOpenChange={setPickerOpen}
                  onOpenSettings={() => setSettingsOpen(true)}
                  isRight={workspaceSidebarOnRight}
                />

                {/* Main Terminals / Editors Content. */}
                <div className="relative h-full w-full min-w-0 min-h-0">
                  {activeWorkspace && activeWorkspace.layouts.length > 0 ? (
                    <div className="flex-1 h-full min-h-0 relative">
                      {(() => {
                        const { tree, activeGroupId } = ensureTabGroups(activeWorkspace)
                        const topRightGroupId = getTopRightGroupId(tree)
                        return (
                          <TabGroupTree
                            workspace={activeWorkspace}
                            node={tree}
                            activeGroupId={activeGroupId}
                            topRightGroupId={topRightGroupId}
                            draggedTabId={draggedTabId}
                            activePaneId={activePaneId}
                            gitStatuses={gitStatuses}
                            folderSidebarCollapsed={folderSidebarCollapsed}
                            folderSidebarOnRight={explorerSidebarOnRight}
                            onSetActiveGroup={handleSetActiveGroup}
                            onSwitchTab={switchTab}
                            onCloseTab={closeTab}
                            onReorderTabs={reorderTabs}
                            onAddTab={addTab}
                            onSplitGroup={handleSplitGroup}
                            onMoveTabToGroup={handleMoveTabToGroup}
                            onDragStart={setDraggedTabId}
                            onToggleWorktrees={toggleWorktrees}
                            onFocusPane={setActivePane}
                            onSplitVert={handleSplitVert}
                            onSplitHoriz={handleSplitHoriz}
                            onClosePane={handleClosePane}
                            onSizesChange={handleSizesChange}
                            onGroupSizesChange={handleGroupSizesChange}
                            onOpenDiff={openDiff}
                            onOpenFile={openFileInWorkspace}
                            onOpenSettings={() => setSettingsOpen(true)}
                            onToggleFolderSidebar={toggleFolderSidebar}
                            onToggleEventsSidebar={() => showRightSidebar('events')}
                          />
                        )
                      })()}
                    </div>
                  ) : activeWorkspace ? (
                    <div className="flex flex-col h-full bg-background">
                      {/* Empty workspace header top bar */}
                      <div className="flex items-center border-b border-border bg-secondary/15 h-[33px] shrink-0 select-none">
                        {folderSidebarCollapsed && !explorerSidebarOnRight && (
                          <div className="group flex items-center justify-center h-full shrink-0 border-r border-border bg-background select-none" style={{ width: 36 }}>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground animate-none"
                              onClick={toggleFolderSidebar}
                              title="Workspace Files"
                            >
                              <Folder className="h-3.5 w-3.5 group-hover:hidden" />
                              <PanelLeft className="h-3.5 w-3.5 hidden group-hover:block" />
                            </Button>
                          </div>
                        )}
                        <div className="flex flex-1 h-full">
                          <NewTabMenu
                            onAdd={(cmd, agentId, label, _groupId, env, view) => addTab(cmd, agentId, label, undefined, env, view)}
                            enableWorktrees={activeWorkspace.enableWorktrees}
                            onToggleWorktrees={toggleWorktrees}
                            triggerClassName="h-[33px] px-2 border-r border-border"
                            align="start"
                          />
                        </div>
                        <div className="flex items-center shrink-0 h-full border-l border-border bg-background">
                          {/* Settings Button */}
                          <div className={`flex items-center justify-center h-full select-none ${folderSidebarCollapsed && explorerSidebarOnRight ? 'border-r border-border' : ''}`} style={{ width: 36 }}>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground animate-none"
                              onClick={() => setSettingsOpen(true)}
                              title="Settings"
                              data-testid="settings-open-button"
                            >
                              <Settings className="h-3.5 w-3.5" />
                            </Button>
                          </div>

                          {/* Folder Button */}
                          {folderSidebarCollapsed && explorerSidebarOnRight && (
                            <div className="group flex items-center justify-center h-full select-none" style={{ width: 36 }}>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground animate-none"
                                onClick={toggleFolderSidebar}
                                title="Workspace Files"
                              >
                                <Folder className="h-3.5 w-3.5 group-hover:hidden" />
                                <PanelRight className="h-3.5 w-3.5 hidden group-hover:block" />
                              </Button>
                            </div>
                          )}

                          {/* Events Button */}
                          {folderSidebarCollapsed && explorerSidebarOnRight && (
                            <div className="group flex items-center justify-center h-full select-none" style={{ width: 36 }}>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground animate-none"
                                onClick={() => showRightSidebar('events')}
                                title="Agent Events"
                              >
                                <Bell className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex-1 min-h-0 relative flex flex-col">
                        {terminalBody}
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col h-full">
                      {terminalBody}
                    </div>
                  )}

                  {/* Pets roam the whole workspace stage: one pet per agent
                      leaf across all tabs, floating over the terminals and
                      editors below. */}
                  <PetStage leaves={allAgentLeaves} onFocusLeaf={handlePetFocus} />
                </div>

                {/* Right Folder Explorer Panel — always mounted (same reason
                    as the left sidebar above); collapses to 0% declaratively
                    and renders null content when hidden. */}
                <div className="h-full w-full min-w-0 min-h-0">
                  {activeWorkspace && !folderSidebarCollapsed ? (
                    rightSidebarView === 'events' ? (
                      <EventsPanel
                        workspacePath={currentWorkspacePath}
                        onClose={() => setFolderSidebarCollapsed(true)}
                        onShowFiles={() => { setRightSidebarView('files'); localStorage.setItem('caw:rightSidebarView', 'files') }}
                        isRight={explorerSidebarOnRight}
                      />
                    ) : (
                      <FolderSidebar
                        workspacePath={currentWorkspacePath}
                        mainWorkspacePath={activeWorkspace.path || ''}
                        onOpenFile={openFileInWorkspace}
                        gitStatuses={gitStatuses}
                        gitIgnored={gitIgnored}
                        onRefresh={fetchGitStatus}
                        onClose={() => setFolderSidebarCollapsed(true)}
                        onShowEvents={() => showRightSidebar('events')}
                        copyToWorktrees={activeWorkspace.copyToWorktrees}
                        onToggleCopyToWorktrees={toggleCopyToWorktrees}
                        searchPanelOpen={searchPanelOpen}
                        searchPanelMode={searchPanelMode}
                        onCloseSearchPanel={() => setSearchPanelOpen(false)}
                        isRight={explorerSidebarOnRight}
                      />
                    )
                  ) : null}
                </div>
              </SplitLayout>
            </div>
            {(agentBoardOpen || kanbanClosing) && (
              <div
                className={`absolute inset-0 z-40 bg-background/80 backdrop-blur-md backdrop-saturate-150 ${
                  kanbanClosing ? 'kanban-fade-out' : 'kanban-fade-in'
                }`}
              >
                <KanbanBoard
                  workspaces={workspaces}
                  onNavigateToWorkspace={(workspaceId, tabIndex, paneId) => {
                    navigateToAgent(workspaceId, tabIndex, paneId)
                    closeAgentBoard()
                  }}
                />
              </div>
            )}
          </div>

          <StatusBar
            workspaceName={activeWorkspace?.name}
            worktreeBranch={activeWorktreeBranch}
            agentBoardOpen={agentBoardOpen}
            onToggleAgentBoard={() => {
              if (agentBoardOpen) closeAgentBoard()
              else setAgentBoardOpen(true)
            }}
            onOpenSettings={(section) => {
              setSettingsSection(section)
              setSettingsOpen(true)
            }}
            onOpenOverview={() => setLimitsOverviewOpen(true)}
            controlCenterButtonRef={controlCenterBtnRef}
            onSendText={(text) => floatingPrompt.openWithText(text)}
          />
        </>
      )}

      <SettingsDialog open={settingsOpen} onOpenChange={(open) => { setSettingsOpen(open); if (!open) setSettingsSection(undefined) }} initialSection={settingsSection} />
      <UsageLimitsOverviewDialog open={limitsOverviewOpen} onOpenChange={setLimitsOverviewOpen} />

      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
        initialQuery={commandPaletteInitialQuery}
        workspacePath={activeWorkspace?.path || ''}
        onOpenFile={openFile}
        onAddTerminal={addTab}
        onAddAgent={(cmd, agentId, label, env) => addTab(cmd, agentId, label, undefined, env)}
        onOpenWorkspacePicker={() => setPickerOpen(true)}
        enableWorktrees={activeWorkspace?.enableWorktrees ?? false}
        onToggleWorktrees={toggleWorktrees}
      />

      <Dialog
        open={closeConfirm !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCloseConfirm(null)
            setDeleteBranchChecked(false)
          }
        }}
      >
        <DialogContent className="max-w-md p-6">
          {closeConfirm?.unsavedFilePath ? (
            <>
              <DialogHeader>
                <DialogTitle className="text-base font-semibold text-foreground">
                  Unsaved changes
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground mt-2" asChild>
                  <div className="space-y-1">
                    <div>
                      <span className="text-foreground/80">{closeConfirm.unsavedFilePath.split(/[\\/]/).pop()}</span> has unsaved changes.
                    </div>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <div className="flex justify-end gap-2 mt-4">
                <Button
                  variant="outline"
                  onClick={async () => {
                    if (closeConfirm) {
                      discardFileEdits(closeConfirm.unsavedFilePath!)
                      if (closeConfirm.type === 'tab') {
                        forceCloseTab(closeConfirm.targetId)
                      } else {
                        forceClosePane(closeConfirm.targetId)
                      }
                      setCloseConfirm(null)
                    }
                  }}
                >
                  Discard
                </Button>
                <Button
                  onClick={async () => {
                    if (closeConfirm) {
                      const ok = await saveFileFromCache(closeConfirm.unsavedFilePath!)
                      if (ok) {
                        if (closeConfirm.type === 'tab') {
                          forceCloseTab(closeConfirm.targetId)
                        } else {
                          forceClosePane(closeConfirm.targetId)
                        }
                        setCloseConfirm(null)
                      }
                    }
                  }}
                >
                  Save
                </Button>
              </div>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle className="text-base font-semibold text-foreground">
                  Close workspace
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground mt-2 space-y-2" asChild>
                  <div>
                    <div>
                      Closing this {closeConfirm?.type === 'tab' ? 'tab' : 'pane'} will delete the temporary worktree directory.
                    </div>

                    {closeConfirm && (closeConfirm.hasUncommitted || closeConfirm.hasUnmergedCommits) ? (
                      <div className="text-red-400">
                        ⚠️ Branch {closeConfirm.agentBranch} has unmerged changes.
                      </div>
                    ) : (
                      <div className="text-muted-foreground">
                        ✓ Branch {closeConfirm?.agentBranch} is clean with no unmerged changes.
                      </div>
                    )}

                    <div className="flex items-center gap-2 pt-2">
                      <Checkbox
                        id="delete-branch-cb"
                        checked={deleteBranchChecked}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setDeleteBranchChecked(e.target.checked)}
                      />
                      <label
                        htmlFor="delete-branch-cb"
                        className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground"
                      >
                        Delete branch {closeConfirm?.agentBranch}
                      </label>
                    </div>
                  </div>
                </DialogDescription>
              </DialogHeader>
              <div className="flex justify-end gap-2 mt-4">
                <Button variant="ghost" onClick={() => { setCloseConfirm(null); setDeleteBranchChecked(false) }}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    if (closeConfirm) {
                      if (closeConfirm.type === 'tab') {
                        forceCloseTab(closeConfirm.targetId, deleteBranchChecked)
                      } else {
                        forceClosePane(closeConfirm.targetId, deleteBranchChecked)
                      }
                      setCloseConfirm(null)
                      setDeleteBranchChecked(false)
                    }
                  }}
                >
                  Close
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      <FloatingPromptBubble
        open={floatingPrompt.open}
        text={floatingPrompt.text}
        mouse={floatingPrompt.mouse}
        offset={floatingPrompt.offset}
        pinnedPos={floatingPrompt.pinnedPos}
        history={floatingPrompt.history}
        canSend={canSendFloating}
        onTextChange={floatingPrompt.setText}
        onClose={floatingPrompt.closeBubble}
        onSend={() => {
          if (activePaneId && floatingPrompt.text) {
            sendTerminalInput(activePaneId, floatingPrompt.text)
          }
          floatingPrompt.sendAndClose()
        }}
        onInsertFromHistory={floatingPrompt.insertFromHistory}
        onClearHistory={floatingPrompt.clearHistory}
        onPinPosition={floatingPrompt.pinPosition}
      />

      <svg style={{ width: 0, height: 0, position: 'absolute' }}>
        <linearGradient id="lava-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" className="lava-stop-1" />
          <stop offset="50%" className="lava-stop-2" />
          <stop offset="100%" className="lava-stop-3" />
        </linearGradient>
      </svg>

      {/* Agent status toast notifications — positioned above StatusBar (desktop only) */}
      {!isMobile && (
        <Toaster
          position="bottom-right"
          visibleToasts={5}
          gap={8}
          toastOptions={{ unstyled: true, classNames: { toast: '' } }}
        />
      )}

      {/* VS Code-style floating dragged tab preview */}
      {(() => {
        const draggedTabLayout = activeWorkspace?.layouts.find((l) => l.id === draggedTabId)
        if (!draggedTabId || !dragMousePos || !draggedTabLayout) return null
        return (
          <div
            className="fixed pointer-events-none z-50 opacity-80 shadow-2xl border border-primary/30 bg-background rounded-md px-3 py-1.5 flex items-center gap-1.5 text-xs text-foreground"
            style={{
              top: dragMousePos.y - 15,
              left: dragMousePos.x - 50,
            }}
          >
            {(() => {
              const isDiff = draggedTabLayout.layout.type === 'leaf' && draggedTabLayout.layout.isDiff
              const filePath = draggedTabLayout.layout.type === 'leaf' && draggedTabLayout.layout.filePath
              const agentId = findAgentId(draggedTabLayout.layout)
              if (isDiff) {
                return <GitBranch className="h-3.5 w-3.5 text-primary shrink-0" />
              }
              if (filePath) {
                return <FileCode className="h-3.5 w-3.5 text-blue-400 shrink-0" />
              }
              const agent = agentId ? agentTypes[agentId] : null
              if (agent && agent.icon) {
                const IconComponent = agent.icon
                return <IconComponent size={14} className="h-3.5 w-3.5 shrink-0" />
              }
              return <Terminal className="h-3 w-3 shrink-0" />
            })()}
            <span className="font-medium">{draggedTabLayout.name}</span>
          </div>
        )
      })()}
    </div>
  )
}