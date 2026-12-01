"use client"

import type { ReactNode } from "react"
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"

import { setPreference, usePreferences } from "@/lib/preferences"
import {
  defaultPanelSizeState,
  reducePanelSize,
} from "@/lib/terminals/panel-presentation"

type ProjectContext = { id: string; name: string }
type WorkspaceTab = "terminal" | "logs"
type ServiceContext = {
  projectId: string
  projectName: string
  serviceId: string
}

type TerminalPanelController = {
  open: boolean
  activeTab: WorkspaceTab
  maximized: boolean
  height: number
  listWidth: number
  listVisible: boolean
  serviceListWidth: number
  selected?: string
  project?: ProjectContext
  service?: ServiceContext
  openPanel(project?: ProjectContext): void
  openLogs(service: ServiceContext): void
  hidePanel(): void
  toggleTerminal(): void
  setActiveTab(tab: WorkspaceTab): void
  setHeight(value: number): void
  setListWidth(value: number): void
  setListVisible(value: boolean): void
  setServiceListWidth(value: number): void
  setMaximized(value: boolean): void
  setSelected(value: string): void
}

const TerminalPanelContext = createContext<TerminalPanelController | null>(null)

export function TerminalPanelProvider({ children }: { children: ReactNode }) {
  const { preferences, ready } = usePreferences()
  const initialized = useRef(false)
  const [open, setOpen] = useState(false)
  const [size, updateSize] = useReducer(
    reducePanelSize,
    undefined,
    defaultPanelSizeState
  )
  const [selected, setSelectedState] = useState<string>()
  const [project, setProject] = useState<ProjectContext>()
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("terminal")
  const [service, setService] = useState<ServiceContext>()

  useEffect(() => {
    if (!ready || initialized.current) return
    initialized.current = true
    setOpen(preferences.terminalPanelOpen)
  }, [preferences.terminalPanelOpen, ready])

  const value = useMemo<TerminalPanelController>(
    () => ({
      open,
      activeTab,
      maximized: size.maximized,
      height: size.height,
      listWidth: preferences.terminalSessionListWidth,
      listVisible: preferences.terminalSessionListVisible,
      serviceListWidth: preferences.serviceLogListWidth,
      selected,
      project,
      service,
      openPanel(nextProject) {
        if (nextProject) setProject(nextProject)
        setActiveTab("terminal")
        if (!open) updateSize({ type: "reset" })
        setOpen(true)
        setPreference("terminalPanelOpen", true)
      },
      openLogs(nextService) {
        setService(nextService)
        setActiveTab("logs")
        if (!open) updateSize({ type: "reset" })
        setOpen(true)
        setPreference("terminalPanelOpen", true)
      },
      hidePanel() {
        updateSize({ type: "reset" })
        setOpen(false)
        setActiveTab("terminal")
        setService(undefined)
        setPreference("terminalPanelOpen", false)
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(`[data-workspace-toggle="terminal"]`)
            ?.focus()
        )
      },
      toggleTerminal() {
        if (open && activeTab === "terminal") {
          updateSize({ type: "reset" })
          setOpen(false)
          setService(undefined)
          setPreference("terminalPanelOpen", false)
          return
        }
        setActiveTab("terminal")
        if (!open) updateSize({ type: "reset" })
        setOpen(true)
        setPreference("terminalPanelOpen", true)
      },
      setActiveTab(tab) {
        if (tab === "logs" && !service) return
        setActiveTab(tab)
      },
      setHeight(value) {
        updateSize({ type: "resize", height: value })
      },
      setListWidth(value) {
        setPreference("terminalSessionListWidth", value)
      },
      setListVisible(value) {
        setPreference("terminalSessionListVisible", value)
      },
      setServiceListWidth(value) {
        setPreference("serviceLogListWidth", value)
      },
      setMaximized(value) {
        updateSize({ type: "maximize", value })
      },
      setSelected: setSelectedState,
    }),
    [activeTab, open, preferences, project, selected, service, size]
  )

  return (
    <TerminalPanelContext.Provider value={value}>
      {children}
    </TerminalPanelContext.Provider>
  )
}

export function useTerminalPanel() {
  const value = useContext(TerminalPanelContext)
  if (!value)
    throw new Error(
      "useTerminalPanel must be used inside TerminalPanelProvider"
    )
  return value
}
