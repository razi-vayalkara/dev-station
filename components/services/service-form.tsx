"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { useState } from "react"
import { FolderBrowse } from "@/components/projects/folder-browse"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  serviceCreateSchema,
  type PortStrategy,
  type ServiceCategory,
  type ServiceSummary,
} from "@/lib/contracts/services"
import { createCommandPreview } from "@/lib/services/configuration"
import {
  createService,
  ServiceApiError,
  serviceKeys,
  updateService,
} from "@/lib/services/browser-client"
import { projectKeys } from "@/lib/projects/browser-client"
import { ArgumentEditor } from "./argument-editor"

const categories: Array<[ServiceCategory, string]> = [
  ["FRONTEND", "Frontend"],
  ["BACKEND", "Backend"],
  ["DATABASE", "Database"],
  ["WORKER", "Worker"],
  ["CUSTOM", "Custom"],
]
const strategies: Array<[PortStrategy, string]> = [
  ["ENVIRONMENT_VARIABLE", "Environment variable"],
  ["COMMAND_ARGUMENT", "Command arguments"],
  ["MONITOR_ONLY", "Monitoring only"],
]

type Draft = {
  name: string
  category: ServiceCategory
  workingDirectory: string
  executable: string
  arguments: string[]
  configuredPort: string
  portStrategy: PortStrategy
  portEnvironmentVariable: string
  portArguments: string[]
}

function initialDraft(rootPath: string, service?: ServiceSummary): Draft {
  return service
    ? {
        ...service,
        configuredPort: service.configuredPort?.toString() ?? "",
        portEnvironmentVariable: service.portEnvironmentVariable ?? "",
      }
    : {
        name: "",
        category: "CUSTOM",
        workingDirectory: rootPath,
        executable: "npm",
        arguments: ["run", "dev"],
        configuredPort: "",
        portStrategy: "MONITOR_ONLY",
        portEnvironmentVariable: "",
        portArguments: [],
      }
}

export function ServiceFormDialog({
  open,
  onOpenChange,
  projectId,
  projectRoot,
  service,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  projectRoot: string
  service?: ServiceSummary
}) {
  const [draft, setDraft] = useState(() => initialDraft(projectRoot, service))
  const [error, setError] = useState("")
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: async (input: ReturnType<typeof serviceCreateSchema.parse>) =>
      service
        ? updateService(projectId, service.id, input)
        : createService(projectId, input),
    onSuccess: async (saved) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: serviceKeys.all(projectId) }),
        client.invalidateQueries({
          queryKey: serviceKeys.detail(projectId, saved.id),
        }),
        client.invalidateQueries({ queryKey: projectKeys.detail(projectId) }),
        client.invalidateQueries({ queryKey: projectKeys.all }),
      ])
      onOpenChange(false)
    },
    onError: (cause) =>
      setError(
        cause instanceof ServiceApiError
          ? cause.message
          : "The service configuration could not be saved."
      ),
  })
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }))
  const input = {
    name: draft.name,
    category: draft.category,
    workingDirectory: draft.workingDirectory,
    executable: draft.executable,
    arguments: draft.arguments,
    configuredPort:
      draft.configuredPort === "" ? null : Number(draft.configuredPort),
    portStrategy:
      draft.configuredPort === ""
        ? ("MONITOR_ONLY" as const)
        : draft.portStrategy,
    portEnvironmentVariable:
      draft.portStrategy === "ENVIRONMENT_VARIABLE" &&
      draft.configuredPort !== ""
        ? draft.portEnvironmentVariable
        : null,
    portArguments:
      draft.portStrategy === "COMMAND_ARGUMENT" && draft.configuredPort !== ""
        ? draft.portArguments
        : [],
  }
  const parsed = serviceCreateSchema.safeParse(input)
  const preview = parsed.success
    ? createCommandPreview(parsed.data)
    : [draft.executable, ...draft.arguments].join(" ")
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!mutation.isPending) onOpenChange(next)
        }}
      >
        <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {service ? "Edit service" : "Add service"}
            </DialogTitle>
            <DialogDescription>
              Store a process configuration. Saving does not run the executable
              or modify project files.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              setError("")
              setFieldErrors({})
              const result = serviceCreateSchema.safeParse(input)
              if (!result.success) {
                const next = Object.fromEntries(
                  result.error.issues.map((issue) => [
                    String(issue.path[0] ?? "form"),
                    issue.message,
                  ])
                )
                setFieldErrors(next)
                setError("Review the highlighted service fields.")
                return
              }
              mutation.mutate(result.data)
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="grid gap-1 text-sm font-medium">
                Service name
                <Input
                  id="service-name"
                  aria-invalid={!!fieldErrors.name}
                  value={draft.name}
                  maxLength={120}
                  onChange={(event) => set("name", event.target.value)}
                />
                {fieldErrors.name && (
                  <span className="text-xs font-normal text-destructive">
                    {fieldErrors.name}
                  </span>
                )}
              </label>
              <div className="grid gap-1 text-sm font-medium">
                <label htmlFor="service-category">Category</label>
                <Select
                  value={draft.category}
                  onValueChange={(value) =>
                    set("category", value as ServiceCategory)
                  }
                >
                  <SelectTrigger id="service-category" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {categories.map(([value, label]) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid gap-1 text-sm font-medium">
              <label htmlFor="service-directory">Working directory</label>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                <Input
                  id="service-directory"
                  aria-invalid={!!fieldErrors.workingDirectory}
                  className="font-mono"
                  value={draft.workingDirectory}
                  onChange={(event) =>
                    set("workingDirectory", event.target.value)
                  }
                />
                <FolderBrowse
                  value={draft.workingDirectory}
                  projectRoot={projectRoot}
                  projectId={projectId}
                  onSelect={(value) => set("workingDirectory", value)}
                  disabled={mutation.isPending}
                />
              </div>
              {fieldErrors.workingDirectory && (
                <span className="text-xs font-normal text-destructive">
                  {fieldErrors.workingDirectory}
                </span>
              )}
              <span className="text-xs font-normal text-muted-foreground">
                Must be the project root or an accessible directory inside it.
              </span>
            </div>
            <label className="grid gap-1 text-sm font-medium">
              Executable
              <Input
                id="service-executable"
                aria-invalid={!!fieldErrors.executable}
                className="font-mono"
                value={draft.executable}
                onChange={(event) => set("executable", event.target.value)}
              />
              {fieldErrors.executable && (
                <span className="text-xs font-normal text-destructive">
                  {fieldErrors.executable}
                </span>
              )}
              <span className="text-xs font-normal text-muted-foreground">
                Use a direct executable name such as npm or npm.cmd, or an
                absolute path. Shell expressions are not accepted.
              </span>
            </label>
            <ArgumentEditor
              id="base"
              label="Command arguments"
              value={draft.arguments}
              onChange={(value) => set("arguments", value)}
            />
            <div className="grid gap-4 rounded-lg bg-muted/50 p-3">
              <label className="grid gap-1 text-sm font-medium">
                Configured port (optional)
                <Input
                  id="service-port"
                  aria-invalid={!!fieldErrors.configuredPort}
                  className="font-mono"
                  type="number"
                  min={1}
                  max={65535}
                  value={draft.configuredPort}
                  onChange={(event) =>
                    set("configuredPort", event.target.value)
                  }
                />
                {fieldErrors.configuredPort && (
                  <span className="text-xs font-normal text-destructive">
                    {fieldErrors.configuredPort}
                  </span>
                )}
              </label>
              {draft.configuredPort !== "" && (
                <>
                  <div className="grid gap-1 text-sm font-medium">
                    <label htmlFor="service-port-strategy">Port strategy</label>
                    <Select
                      value={draft.portStrategy}
                      onValueChange={(value) =>
                        set("portStrategy", value as PortStrategy)
                      }
                    >
                      <SelectTrigger
                        id="service-port-strategy"
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {strategies.map(([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {draft.portStrategy === "ENVIRONMENT_VARIABLE" && (
                    <label className="grid gap-1 text-sm font-medium">
                      Environment variable
                      <Input
                        id="service-port-environment"
                        aria-invalid={!!fieldErrors.portEnvironmentVariable}
                        className="font-mono"
                        placeholder="PORT"
                        value={draft.portEnvironmentVariable}
                        onChange={(event) =>
                          set("portEnvironmentVariable", event.target.value)
                        }
                      />
                      {fieldErrors.portEnvironmentVariable && (
                        <span className="text-xs font-normal text-destructive">
                          {fieldErrors.portEnvironmentVariable}
                        </span>
                      )}
                      <span className="text-xs font-normal text-muted-foreground">
                        The future runner will inject this only into the child
                        process. Framework support is not assumed.
                      </span>
                    </label>
                  )}
                  {draft.portStrategy === "COMMAND_ARGUMENT" && (
                    <div className="grid gap-1">
                      <ArgumentEditor
                        id="port"
                        label="Port arguments"
                        value={draft.portArguments}
                        onChange={(value) => set("portArguments", value)}
                        placeholder="{{port}}"
                      />
                      {fieldErrors.portArguments && (
                        <span className="text-xs text-destructive">
                          {fieldErrors.portArguments}
                        </span>
                      )}
                    </div>
                  )}
                  {draft.portStrategy === "MONITOR_ONLY" && (
                    <p className="text-xs text-muted-foreground">
                      This is an expected port only. Changing it does not change
                      the application&apos;s listener.
                    </p>
                  )}
                </>
              )}
            </div>
            <div className="grid gap-1">
              <span className="text-sm font-medium">Command preview</span>
              <code className="overflow-x-auto rounded-lg bg-muted p-3 text-xs">
                {preview || "No command configured"}
              </code>
              <span className="text-xs text-muted-foreground">
                Informational only; this preview is not a shell-safe command and
                is never executed here.
              </span>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={mutation.isPending}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={mutation.isPending}>
                {mutation.isPending && (
                  <LoaderCircle className="animate-spin" />
                )}
                {service ? "Save changes" : "Create service"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
