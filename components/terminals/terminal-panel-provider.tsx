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

type TerminalPanelController = {
  open: boolean
  maximized: boolean
  height: number
  listWidth: number
  listVisible: boolean
  selected?: string
  project?: ProjectContext
  openPanel(project?: ProjectContext): void
  hidePanel(): void
  togglePanel(): void
  setHeight(value: number): void
  setListWidth(value: number): void
  setListVisible(value: boolean): void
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

  useEffect(() => {
    if (!ready || initialized.current) return
    initialized.current = true
    setOpen(preferences.terminalPanelOpen)
  }, [preferences.terminalPanelOpen, ready])

  const value = useMemo<TerminalPanelController>(
    () => ({
      open,
      maximized: size.maximized,
      height: size.height,
      listWidth: preferences.terminalSessionListWidth,
      listVisible: preferences.terminalSessionListVisible,
      selected,
      project,
      openPanel(nextProject) {
        if (nextProject) setProject(nextProject)
        if (!open) updateSize({ type: "reset" })
        setOpen(true)
        setPreference("terminalPanelOpen", true)
      },
      hidePanel() {
        updateSize({ type: "reset" })
        setOpen(false)
        setPreference("terminalPanelOpen", false)
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>("[data-terminal-panel-toggle]")
            ?.focus()
        )
      },
      togglePanel() {
        if (open) {
          updateSize({ type: "reset" })
          setOpen(false)
          setPreference("terminalPanelOpen", false)
        } else {
          updateSize({ type: "reset" })
          setOpen(true)
          setPreference("terminalPanelOpen", true)
        }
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
      setMaximized(value) {
        updateSize({ type: "maximize", value })
      },
      setSelected: setSelectedState,
    }),
    [open, preferences, project, selected, size]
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
