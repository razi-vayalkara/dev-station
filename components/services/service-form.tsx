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
  executableSchema,
  PRE_COMMAND_START_BLOCKED,
  preCommandsUpdateSchema,
  serviceCreateSchema,
  type PreCommandInput,
  type PortStrategy,
  type ServiceCategory,
  type ServiceSummary,
} from "@/lib/contracts/services"
import { configurationExecutables } from "@/lib/contracts/discovery"
import {
  createCommandPreview,
  previewStructuredCommand,
} from "@/lib/services/configuration"
import {
  configurationCommands,
  type CommandChoice,
} from "@/lib/services/recommendations"
import {
  createService,
  ServiceApiError,
  serviceKeys,
  updateService,
} from "@/lib/services/browser-client"
import { projectKeys } from "@/lib/projects/browser-client"
import {
  CommandSelector,
  emptyCommand,
  type CommandDraft,
} from "./command-selector"
import { PreCommandEditor, type PreCommandRow } from "./pre-command-editor"
import {
  ServiceDirectoryDiscovery,
  useDirectoryDiscovery,
} from "./service-directory-discovery"

const categories: Array<[ServiceCategory, string]> = [
  ["FRONTEND", "Frontend"],
  ["BACKEND", "Backend"],
  ["DATABASE", "Database"],
  ["WORKER", "Worker"],
  ["CUSTOM", "Custom"],
]

type Draft = {
  name: string
  category: ServiceCategory
  workingDirectory: string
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
        configuredPort: "",
        portStrategy: "MONITOR_ONLY",
        portEnvironmentVariable: "",
        portArguments: [],
      }
}

function savedCommand(
  value: Pick<CommandDraft, "executable" | "arguments">
): CommandDraft {
  return {
    executable: value.executable,
    arguments: value.arguments,
    ready: true,
    customExecutable: !configurationExecutables.some(
      (executable) => executable === value.executable
    ),
    customArguments: value.arguments.length > 0,
  }
}

function suggestedCommand({ executable, args }: CommandChoice): CommandDraft {
  return {
    executable,
    arguments: [...args],
    ready: true,
    customExecutable: false,
    customArguments: false,
  }
}

export function ServiceFormDialog({
  open,
  onOpenChange,
  projectId,
  projectRoot,
  service,
  restoreFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  projectRoot: string
  service?: ServiceSummary
  restoreFocus?: () => void
}) {
  const [draft, setDraft] = useState(() => initialDraft(projectRoot, service))
  const [owned, setOwned] = useState<{
    value: CommandDraft
    directory: string
    origin: "saved" | "selected" | "manual"
  } | null>(() =>
    service
      ? {
          value: savedCommand(service),
          directory: service.workingDirectory,
          origin: "saved",
        }
      : null
  )
  const [rows, setRows] = useState<PreCommandRow[]>(() =>
    (service?.preCommands ?? []).map((command) => ({
      ...savedCommand(command),
      key: "pre-" + command.id,
      id: command.id,
    }))
  )
  const [error, setError] = useState("")
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const client = useQueryClient()
  const discovery = useDirectoryDiscovery(
    projectId,
    draft.workingDirectory,
    open
  )
  const commands = configurationCommands(discovery.result)
  const recommendedId = discovery.result?.recommendations[draft.category]
  const recommendation = commands.find(({ id }) => id === recommendedId)
  const main =
    owned?.value ??
    (recommendation ? suggestedCommand(recommendation) : emptyCommand)
  const preparation = configurationCommands(discovery.result, true)
  const mutation = useMutation({
    mutationFn: async ({
      input,
      preCommands,
    }: {
      input: ReturnType<typeof serviceCreateSchema.parse>
      preCommands: PreCommandInput[]
    }) =>
      service
        ? updateService(projectId, service.id, { ...input, preCommands })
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
  const setDirectory = (value: string) => {
    if (value.trim() !== draft.workingDirectory.trim()) discovery.rescan()
    set("workingDirectory", value)
  }
  const input = {
    name: draft.name,
    category: draft.category,
    workingDirectory: draft.workingDirectory,
    executable: main.executable,
    arguments: main.arguments,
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
    : previewStructuredCommand(main.executable, main.arguments)
  const ownsDifferentDirectory =
    !!owned && owned.directory !== draft.workingDirectory.trim()
  const isRecommended =
    recommendation &&
    main.executable === recommendation.executable &&
    main.arguments.length === recommendation.args.length &&
    main.arguments.every(
      (argument, index) => argument === recommendation.args[index]
    )
  const updateCommand = (value: CommandDraft, manual?: boolean) => {
    setOwned({
      value,
      directory: draft.workingDirectory.trim(),
      origin: manual ? "manual" : "selected",
    })
    setFieldErrors((fields) => ({ ...fields, executable: "", command: "" }))
  }
  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!mutation.isPending) onOpenChange(next)
        }}
      >
        <DialogContent
          className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-2xl"
          onCloseAutoFocus={(event) => {
            if (restoreFocus) {
              event.preventDefault()
              restoreFocus()
            }
          }}
        >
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
            className="grid min-w-0 gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              setError("")
              setFieldErrors({})
              const commandInput = rows.map(
                ({ id, executable, arguments: args }) => ({
                  ...(id ? { id } : {}),
                  executable,
                  arguments: args,
                })
              )
              const preCommands =
                preCommandsUpdateSchema.safeParse(commandInput)
              const result = serviceCreateSchema.safeParse({
                ...input,
                preCommands: commandInput.map(
                  ({ executable, arguments: args }) => ({
                    executable,
                    arguments: args,
                  })
                ),
              })
              const next = result.success
                ? {}
                : Object.fromEntries(
                    result.error.issues
                      .filter(({ path }) => path[0] !== "preCommands")
                      .map((issue) => [
                        String(issue.path[0] ?? "form"),
                        issue.message,
                      ])
                  )
              if (!main.ready)
                next.command = "Select a run command or choose Custom command."
              const invalidRows: Record<string, string> = {}
              rows.forEach((row, index) => {
                if (!row.ready)
                  invalidRows[row.key] =
                    `Pre-command ${index + 1} requires a command selection.`
              })
              if (!preCommands.success) {
                for (const issue of preCommands.error.issues) {
                  const index = issue.path[0]
                  if (typeof index === "number" && rows[index])
                    invalidRows[rows[index].key] =
                      `Pre-command ${index + 1}. ${issue.message}`
                  else invalidRows.collection = issue.message
                }
              }
              setFieldErrors(next)
              setRowErrors(invalidRows)
              if (
                !result.success ||
                !preCommands.success ||
                !main.ready ||
                Object.keys(invalidRows).length
              ) {
                setError("Review the highlighted service fields.")
                return
              }
              mutation.mutate({
                input: result.data,
                preCommands: preCommands.data,
              })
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
                  onChange={(event) => setDirectory(event.target.value)}
                />
                <FolderBrowse
                  value={draft.workingDirectory}
                  projectRoot={projectRoot}
                  projectId={projectId}
                  onSelect={setDirectory}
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
            <ServiceDirectoryDiscovery {...discovery} />
            <section
              aria-labelledby="run-command-heading"
              className="grid min-w-0 gap-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 id="run-command-heading" className="text-sm font-medium">
                  Run command
                </h3>
                {recommendation && owned && !isRecommended && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      updateCommand(suggestedCommand(recommendation))
                    }
                  >
                    Apply recommendation
                  </Button>
                )}
              </div>
              {ownsDifferentDirectory && (
                <p className="text-xs text-muted-foreground">
                  The working directory changed. Your{" "}
                  {owned?.origin === "saved" ? "saved" : "configured"} run
                  command has been kept.
                </p>
              )}
              {recommendation && !owned && (
                <p className="text-xs text-muted-foreground">
                  Recommended for this directory.
                </p>
              )}
              <CommandSelector
                id="base"
                name="Run"
                value={main}
                commands={commands}
                discovery={discovery.result}
                recommended={recommendation}
                error={
                  fieldErrors.executable ||
                  fieldErrors.command ||
                  fieldErrors.arguments
                }
                onChange={updateCommand}
              />
            </section>
            <PreCommandEditor
              rows={rows}
              discovery={discovery.result}
              commands={preparation}
              errors={rowErrors}
              onChange={setRows}
            />
            <div className="grid min-w-0 gap-1">
              <h3 className="text-sm font-medium">Execution preview</h3>
              <div className="grid min-w-0 gap-2 rounded-lg bg-muted p-3 text-xs">
                {rows.length > 0 && (
                  <ol
                    className="grid list-inside list-decimal gap-1"
                    aria-label="Pre-command order"
                  >
                    {rows.map(({ key, ready, executable, arguments: args }) => (
                      <li key={key} className="wrap-anywhere">
                        <code>
                          {ready &&
                          executableSchema.safeParse(executable).success
                            ? previewStructuredCommand(executable, args)
                            : "Pre-command incomplete"}
                        </code>
                      </li>
                    ))}
                  </ol>
                )}
                <p className="grid gap-1 font-medium">
                  Run command
                  <code className="font-normal wrap-anywhere">
                    {main.ready && preview ? preview : "No command configured"}
                  </code>
                </p>
              </div>
            </div>
            {rows.length > 0 && (
              <p role="status" className="text-xs text-muted-foreground">
                {PRE_COMMAND_START_BLOCKED}
              </p>
            )}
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
