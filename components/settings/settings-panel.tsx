"use client"

import { useQuery } from "@tanstack/react-query"
import { RotateCw } from "lucide-react"
import { useTheme } from "next-themes"
import type { ReactNode } from "react"
import { RuntimeShutdown } from "./runtime-shutdown"

import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { fetchDaemonStatus } from "@/lib/daemon/browser-client"
import {
  setPreference,
  usePreferences,
  type Preferences,
} from "@/lib/preferences"

function formatUptime(value?: number) {
  if (value === undefined) return "Unavailable"
  const minutes = Math.floor(value / 60)
  const hours = Math.floor(minutes / 60)
  if (hours) return `${hours}h ${minutes % 60}m`
  if (minutes) return `${minutes}m ${Math.floor(value % 60)}s`
  return `${Math.floor(value)}s`
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1 border-b py-2 last:border-0 sm:grid-cols-[12rem_1fr]">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm sm:text-right">{value}</dd>
    </div>
  )
}

function PreferenceSelect<Key extends keyof Preferences>({
  id,
  label,
  preference,
  description,
  children,
}: {
  id: string
  label: string
  preference: Key
  description?: string
  children: ReactNode
}) {
  const { preferences } = usePreferences()
  return (
    <div className="grid gap-1.5 text-sm">
      <label htmlFor={id} className="font-medium">{label}</label>
      {description && <p id={`${id}-description`} className="text-muted-foreground">{description}</p>}
      <Select value={String(preferences[preference])} onValueChange={(value) => {
        const parsed = typeof preferences[preference] === "number" ? Number(value) : value
        setPreference(preference, parsed as Preferences[Key])
      }}>
        <SelectTrigger id={id} className="w-full" aria-describedby={description ? `${id}-description` : undefined}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>{children}</SelectContent>
      </Select>
    </div>
  )
}

export function SettingsPanel({
  applicationVersion,
  launcherManaged = false,
}: {
  applicationVersion: string
  launcherManaged?: boolean
}) {
  const { theme, setTheme } = useTheme()
  const { preferences, persistenceAvailable } = usePreferences()
  const query = useQuery({
    queryKey: ["daemon", "status"],
    queryFn: ({ signal }) => fetchDaemonStatus(signal),
    refetchInterval: 15_000,
    retry: 1,
  })
  const status = query.data
  const daemon = status?.diagnostics

  return (
    <div className="grid gap-6">
      <section className="space-y-4 rounded-xl border bg-card p-5 text-card-foreground">
        <div>
          <h2 className="text-sm font-semibold">Appearance and presentation</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            These preferences apply immediately and are stored only in this browser.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid gap-1.5 text-sm">
            <label htmlFor="theme" className="font-medium">Theme</label>
            <Select value={theme ?? "system"} onValueChange={setTheme}>
              <SelectTrigger id="theme" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="light">Light</SelectItem>
                <SelectItem value="dark">Dark</SelectItem>
                <SelectItem value="system">System</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <PreferenceSelect id="terminal-font-size" label="Terminal font size" preference="terminalFontSize">
            {[11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((size) => <SelectItem key={size} value={String(size)}>{size}px</SelectItem>)}
          </PreferenceSelect>
          <PreferenceSelect id="terminal-cursor" label="Terminal cursor" preference="terminalCursorStyle">
            <SelectItem value="block">Block</SelectItem><SelectItem value="bar">Bar</SelectItem><SelectItem value="underline">Underline</SelectItem>
          </PreferenceSelect>
          <PreferenceSelect id="terminal-scrollback" label="Terminal client scrollback" preference="terminalScrollback">
            <SelectItem value="500">500 lines</SelectItem><SelectItem value="1000">1,000 lines</SelectItem><SelectItem value="2500">2,500 lines</SelectItem><SelectItem value="5000">5,000 lines (maximum)</SelectItem>
          </PreferenceSelect>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2 text-sm"><Switch checked={preferences.terminalCursorBlink} onCheckedChange={(checked) => setPreference("terminalCursorBlink", checked)} />Blink terminal cursor</label>
          <label className="flex items-center gap-2 text-sm"><Switch checked={preferences.logTimestamps} onCheckedChange={(checked) => setPreference("logTimestamps", checked)} />Show log timestamps</label>
          <label className="flex items-center gap-2 text-sm"><Switch checked={preferences.logWordWrap} onCheckedChange={(checked) => setPreference("logWordWrap", checked)} />Wrap log output</label>
        </div>
        <p className="text-xs text-muted-foreground" role="status">
          {persistenceAvailable ? "Browser preference storage is available." : "Browser storage is unavailable. Changes apply for this page session only."}
        </p>
      </section>

      {launcherManaged && <RuntimeShutdown />}
      <section className="space-y-3 rounded-xl border bg-card p-5 text-card-foreground">
        <h2 className="text-sm font-semibold">File &amp; Folder Selection</h2>
        <div className="sm:max-w-sm">
          <PreferenceSelect id="file-picker" label="File picker" preference="filePickerMode" description="Choose how files and folders are selected in Local Station.">
            <SelectItem value="custom">Local Station Explorer</SelectItem>
            <SelectItem value="native">System Default</SelectItem>
          </PreferenceSelect>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border bg-card p-5 text-card-foreground">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><h2 className="text-sm font-semibold">Daemon connection</h2><p className="mt-1 text-sm text-muted-foreground">Read-only configuration managed by the runtime environment. Changes require a restart.</p></div>
          <Button type="button" size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch({ cancelRefetch: true })}><RotateCw />Retry</Button>
        </div>
        <dl>
          <Row label="Status" value={query.isPending ? "Checking" : query.isError ? "Status gateway unavailable" : status?.message ?? "Unavailable"} />
          <Row label="Configured endpoint" value={status?.connection ? `${status.connection.host}:${status.connection.port}` : "Not configured"} />
          <Row label="Last check" value={status ? new Date(status.observedAt).toLocaleString() : "Not completed"} />
          <Row label="Configuration ownership" value="Environment managed; credentials are never shown" />
        </dl>
      </section>

      <section className="space-y-3 rounded-xl border bg-card p-5 text-card-foreground">
        <div><h2 className="text-sm font-semibold">Runtime diagnostics</h2><p className="mt-1 text-sm text-muted-foreground">Bounded, read-only information from the current web and daemon processes.</p></div>
        <dl>
          <Row label="Database readiness" value={status?.state === "connected" ? "Available" : status?.state === "degraded" ? "Unavailable" : "Unknown"} />
          <Row label="Active managed services" value={daemon ? String(daemon.activeManagedServices) : "Unavailable"} />
          <Row label="Active terminal sessions" value={daemon ? String(daemon.activeTerminalSessions) : "Unavailable"} />
          <Row label="Daemon instance" value={daemon?.instanceId ?? "Unavailable"} />
          <Row label="Daemon uptime" value={formatUptime(status?.uptimeSeconds)} />
          <Row label="Web uptime" value={formatUptime(status?.webRuntime.uptimeSeconds)} />
        </dl>
      </section>

      <section className="space-y-3 rounded-xl border bg-card p-5 text-card-foreground">
        <div><h2 className="text-sm font-semibold">About Local Station</h2><p className="mt-1 text-sm text-muted-foreground">Local Windows development control plane. This build is not a remotely hosted or sandboxed environment.</p></div>
        <dl>
          <Row label="Application version" value={applicationVersion} />
          <Row label="Web runtime" value={`${status?.webRuntime.nodeVersion ?? "Unavailable"} · ${status?.webRuntime.platform ?? "unknown"}/${status?.webRuntime.architecture ?? "unknown"}`} />
          <Row label="Daemon runtime" value={daemon ? `${status?.version ?? "Unknown"} · ${daemon.nodeVersion} · ${status?.platform ?? "unknown"}/${daemon.architecture}` : "Unavailable"} />
          <Row label="Security boundary" value="Loopback authenticated local tool; not Windows-user isolation" />
        </dl>
      </section>
    </div>
  )
}
