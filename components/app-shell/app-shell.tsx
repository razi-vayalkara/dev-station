"use client"

import type { ReactNode } from "react"
import { useCallback, useRef, useState } from "react"
import { usePathname } from "next/navigation"

import { MainWorkspaceHeader } from "@/components/app-shell/main-workspace-header"
import { MainScrollArea } from "@/components/app-shell/main-scroll-area"
import { PrimaryNavigationRail } from "@/components/app-shell/primary-navigation-rail"
import { StatusBar } from "@/components/app-shell/status-bar"
import { ProjectsContextualSidebar } from "@/components/projects/projects-contextual-sidebar"
import { ProjectManagementDialogProvider } from "@/components/projects/project-management-dialogs"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog"
import { IntegratedTerminalPanel } from "@/components/terminals/integrated-terminal-panel"
import { TerminalPanelProvider } from "@/components/terminals/terminal-panel-provider"
import { moduleFromPathname } from "@/lib/app-shell/sidebar-presentation"
import { setPreference, usePreferences } from "@/lib/preferences"

function ApplicationShellLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const activeModule = moduleFromPathname(pathname)
  const { preferences } = usePreferences()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const projectsNavigationButton = useRef<HTMLButtonElement>(null)
  const afterDrawerClose = useRef<(() => void) | null>(null)

  const openProjectsNavigation = useCallback(() => {
    if (window.matchMedia("(min-width: 1024px)").matches) {
      setPreference("projectSidebarCollapsed", false)
      return
    }
    setDrawerOpen(true)
  }, [])

  return (
    <div className="flex h-dvh min-h-0 min-w-0 flex-col overflow-hidden">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-background px-4 py-2 text-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-16 focus:z-50 focus-visible:outline-2 focus-visible:outline-ring"
      >
        Skip to content
      </a>
      <div
        data-application-body
        className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <PrimaryNavigationRail />
        {activeModule === "projects" &&
          !preferences.projectSidebarCollapsed && (
            <div
              data-inline-projects-sidebar
              className="hidden min-h-0 shrink-0 lg:flex"
            >
              <div className="min-h-0 w-64 shrink-0 border-r">
                <ProjectsContextualSidebar
                  mode="desktop"
                  onManageProject={(open, trigger) =>
                    open(() =>
                      (trigger.getClientRects().length
                        ? trigger
                        : projectsNavigationButton.current
                      )?.focus()
                    )
                  }
                  onCollapse={() =>
                    setPreference("projectSidebarCollapsed", true)
                  }
                />
              </div>
            </div>
          )}
        <div
          data-main-workspace
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          <MainWorkspaceHeader
            projectsNavigationButton={projectsNavigationButton}
            sidebarCollapsed={preferences.projectSidebarCollapsed}
            onOpenProjects={openProjectsNavigation}
          />
          <div
            data-app-workspace
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <MainScrollArea>{children}</MainScrollArea>
            <IntegratedTerminalPanel />
          </div>
        </div>
      </div>
      <StatusBar />

      <Dialog open={drawerOpen} onOpenChange={setDrawerOpen}>
        {drawerOpen && (
          <DialogContent
            showCloseButton={false}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const nextAction = afterDrawerClose.current
              afterDrawerClose.current = null
              projectsNavigationButton.current?.focus()
              nextAction?.()
            }}
            className="top-0 bottom-0 left-14 h-dvh w-[min(20rem,calc(100vw-3.5rem))] max-w-none translate-x-0 translate-y-0 gap-0 rounded-none p-0 sm:max-w-none"
            data-projects-navigation-drawer
          >
            <DialogTitle className="sr-only">Projects navigation</DialogTitle>
            <DialogDescription className="sr-only">
              Search and open registered DevStation projects.
            </DialogDescription>
            <ProjectsContextualSidebar
              mode="drawer"
              onManageProject={(open) => {
                afterDrawerClose.current = () =>
                  open(() => projectsNavigationButton.current?.focus())
                setDrawerOpen(false)
              }}
              onCollapse={() => setDrawerOpen(false)}
              onNavigate={() => setDrawerOpen(false)}
            />
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <TerminalPanelProvider>
      <ProjectManagementDialogProvider>
        <ApplicationShellLayout>{children}</ApplicationShellLayout>
      </ProjectManagementDialogProvider>
    </TerminalPanelProvider>
  )
}
