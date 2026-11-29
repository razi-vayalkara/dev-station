"use client"

import { useQuery } from "@tanstack/react-query"
import { Boxes, Code2, Cog, Database, Pencil, Plus, Server, Trash2 } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import type { ServiceCategory, ServiceSummary } from "@/lib/contracts/services"
import { createCommandPreview } from "@/lib/services/configuration"
import { fetchServices, ServiceApiError, serviceKeys } from "@/lib/services/browser-client"
import { QuickPortEditor } from "./quick-port-editor"
import { RemoveServiceDialog } from "./remove-service-dialog"
import { ServiceFormDialog } from "./service-form"

const category: Record<ServiceCategory, { label: string; icon: typeof Code2 }> = {
  FRONTEND: { label: "Frontend", icon: Code2 }, BACKEND: { label: "Backend", icon: Server }, DATABASE: { label: "Database", icon: Database }, WORKER: { label: "Worker", icon: Cog }, CUSTOM: { label: "Custom", icon: Boxes },
}
const strategy = { ENVIRONMENT_VARIABLE: "Environment variable", COMMAND_ARGUMENT: "Command arguments", MONITOR_ONLY: "Monitoring only" } as const

function ServiceCard({ service, onEdit }: { service: ServiceSummary; onEdit: () => void }) {
  const presentation = category[service.category]; const Icon = presentation.icon
  return <article className="grid gap-4 rounded-lg border p-4"><div className="flex flex-wrap items-start justify-between gap-3"><div className="flex min-w-0 items-start gap-3"><span className="rounded-lg bg-muted p-2"><Icon className="size-4" /></span><div className="min-w-0"><h3 className="font-medium">{service.name}</h3><p className="text-xs text-muted-foreground">{presentation.label}</p></div></div><div className="flex gap-1"><Button type="button" variant="ghost" size="icon" aria-label={`Edit ${service.name}`} onClick={onEdit}><Pencil /></Button><RemoveServiceDialog service={service}><Button type="button" variant="ghost" size="icon" aria-label={`Remove ${service.name}`}><Trash2 /></Button></RemoveServiceDialog></div></div>
    <dl className="grid gap-3 text-sm sm:grid-cols-2"><div className="min-w-0"><dt className="text-xs text-muted-foreground">Working directory</dt><dd className="truncate font-mono" title={service.workingDirectory}>{service.workingDirectory}</dd>{service.directoryAvailability !== "available" && <dd className="text-xs text-destructive">Directory {service.directoryAvailability}</dd>}</div><div className="min-w-0"><dt className="text-xs text-muted-foreground">Port strategy</dt><dd>{service.configuredPort === null ? "No configured port" : strategy[service.portStrategy]}</dd></div><div className="min-w-0 sm:col-span-2"><dt className="text-xs text-muted-foreground">Command preview</dt><dd className="overflow-x-auto rounded-md bg-muted px-2 py-1.5 font-mono text-xs">{createCommandPreview(service)}</dd></div></dl>
    <div><span className="text-xs text-muted-foreground">Configured port</span><QuickPortEditor key={`${service.id}:${service.configuredPort}:${service.portStrategy}`} service={service} /></div>
  </article>
}

export function ServicesSection({ projectId, projectRoot }: { projectId: string; projectRoot: string }) {
  const [creating, setCreating] = useState(false); const [editing, setEditing] = useState<ServiceSummary | null>(null)
  const query = useQuery({ queryKey: serviceKeys.all(projectId), queryFn: ({ signal }) => fetchServices(projectId, signal), retry: (count, error) => !(error instanceof ServiceApiError && error.code === "PROJECT_NOT_FOUND") && count < 1 })
  return <section className="grid gap-4 rounded-xl border p-5"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-medium">Services</h2><p className="text-sm text-muted-foreground">{query.data?.length ?? 0} configured service{query.data?.length === 1 ? "" : "s"}.</p></div><Button type="button" onClick={() => setCreating(true)}><Plus />Add Service</Button></div>
    {query.isLoading && <div className="h-28 animate-pulse rounded-lg bg-muted" />}
    {query.isError && <div className="grid gap-2 rounded-lg bg-destructive/10 p-4 text-sm"><p className="text-destructive">{query.error instanceof ServiceApiError && ["DAEMON_UNAVAILABLE", "DAEMON_NOT_CONFIGURED"].includes(query.error.code) ? "The daemon is disconnected. Existing service configurations have not been changed." : "Service configurations could not be loaded."}</p><Button className="w-fit" type="button" variant="outline" onClick={() => query.refetch()}>Retry</Button></div>}
    {query.data?.length === 0 && <div className="grid justify-items-start gap-2 rounded-lg bg-muted/50 p-5"><Boxes className="size-5 text-muted-foreground" /><p className="text-sm font-medium">No services configured</p><p className="text-sm text-muted-foreground">Add a structured executable, arguments, working directory, and optional expected port.</p></div>}
    {query.data && query.data.length > 0 && <div className="grid gap-3">{query.data.map((service) => <ServiceCard key={service.id} service={service} onEdit={() => setEditing(service)} />)}</div>}
    {creating && <ServiceFormDialog open projectId={projectId} projectRoot={projectRoot} onOpenChange={setCreating} />}
    {editing && <ServiceFormDialog key={editing.id} open projectId={projectId} projectRoot={projectRoot} service={editing} onOpenChange={(open) => { if (!open) setEditing(null) }} />}
  </section>
}
