"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AlertTriangle, LoaderCircle, Shield, Unplug } from "lucide-react"
import { useEffect, useId, useMemo, useRef, useState } from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import type {
  LocalListener,
  PortInspectionData,
  PortTerminationResult,
} from "@/lib/contracts/ports"
import {
  inspectPort,
  PortApiError,
  portKeys,
  terminatePort,
} from "@/lib/ports/browser-client"
import { runtimeKeys } from "@/lib/services/runtime-browser-client"

interface OwnerChoice {
  key: string
  listeners: LocalListener[]
  selected: LocalListener
}

export function KillPortDialog({ initialPort }: { initialPort?: number }) {
  const id = useId()
  const client = useQueryClient()
  const inspectionRequest = useRef<AbortController | null>(null)
  useEffect(() => () => inspectionRequest.current?.abort(), [])
  const [port, setPort] = useState("")
  const [touched, setTouched] = useState(false)
  const [inspection, setInspection] = useState<PortInspectionData | null>(null)
  const [selectedKey, setSelectedKey] = useState("")
  const [confirming, setConfirming] = useState(false)
  const [result, setResult] = useState<PortTerminationResult | null>(null)
  const [error, setError] = useState("")
  const [expiredId, setExpiredId] = useState<string | null>(null)
  const value = port.trim()
  const valid =
    /^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
  const invalid = (touched || port.length > 0) && !valid
  const owners = useMemo(() => {
    const grouped = new Map<string, LocalListener[]>()
    for (const listener of inspection?.listeners ?? []) {
      const key = `${listener.process.pid}:${listener.process.creationTime ?? "unknown"}`
      grouped.set(key, [...(grouped.get(key) ?? []), listener])
    }
    return [...grouped].map(([key, listeners]): OwnerChoice => ({
      key,
      listeners,
      selected:
        listeners.find(
          (item) => item.termination.eligible && item.termination.confirmationId
        ) ?? listeners[0],
    }))
  }, [inspection])
  const choice = owners.find((owner) => owner.key === selectedKey)?.selected
  const confirmationId = choice?.termination.confirmationId
  const expiresAt = choice?.termination.expiresAt
  const expired = !!confirmationId && expiredId === confirmationId
  useEffect(() => {
    if (!confirmationId || !expiresAt) return
    const timer = window.setTimeout(
      () => setExpiredId(confirmationId),
      Math.max(0, Date.parse(expiresAt) - Date.now())
    )
    return () => window.clearTimeout(timer)
  }, [confirmationId, expiresAt])
  const inspect = useMutation({
    mutationFn: ({ port, signal }: { port: number; signal: AbortSignal }) =>
      inspectPort(port, signal),
    retry: false,
    onSuccess: (data, { signal }) => {
      if (signal.aborted) return
      setInspection(data)
      setResult(null)
      setError("")
      const keys = [
        ...new Set(
          data.listeners.map(
            (listener) =>
              `${listener.process.pid}:${listener.process.creationTime ?? "unknown"}`
          )
        ),
      ]
      setSelectedKey(keys.length === 1 ? keys[0] : "")
    },
    onError: (failure, { signal }) => {
      if (!signal.aborted) {
        setInspection(null)
        setError(
          failure instanceof PortApiError
            ? failure.message
            : "The port could not be inspected."
        )
      }
    },
  })
  const terminate = useMutation({
    mutationFn: (confirmationId: string) => terminatePort(confirmationId),
    retry: false,
    onSuccess: async (data) => {
      setResult(data)
      setConfirming(false)
      setError("")
      setInspection(null)
      setSelectedKey("")
      await client.invalidateQueries({ queryKey: portKeys.all })
      if (data.runtime)
        await client.invalidateQueries({
          queryKey: runtimeKeys.project(data.runtime.projectId),
        })
    },
    onError: (failure) => {
      setConfirming(false)
      setInspection(null)
      setSelectedKey("")
      setError(
        failure instanceof PortApiError
          ? failure.message
          : "Termination could not be verified. Inspect the port again."
      )
      void client.invalidateQueries({ queryKey: portKeys.all })
      if (choice?.ownership.projectId)
        void client.invalidateQueries({
          queryKey: runtimeKeys.project(choice.ownership.projectId),
        })
    },
  })
  function reset() {
    inspectionRequest.current?.abort()
    setPort("")
    setTouched(false)
    setInspection(null)
    setSelectedKey("")
    setConfirming(false)
    setResult(null)
    setError("")
  }
  function changePort(next: string) {
    inspectionRequest.current?.abort()
    setPort(next)
    setInspection(null)
    setSelectedKey("")
    setResult(null)
    setError("")
  }
  function inspectCurrentPort() {
    setTouched(true)
    if (!valid || inspect.isPending || terminate.isPending) return
    inspectionRequest.current?.abort()
    inspectionRequest.current = new AbortController()
    setInspection(null)
    setSelectedKey("")
    setResult(null)
    setError("")
    inspect.mutate({
      port: Number(value),
      signal: inspectionRequest.current.signal,
    })
  }

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!terminate.isPending) {
          reset()
          if (open && initialPort) setPort(String(initialPort))
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" data-kill-port>
          <Unplug aria-hidden="true" data-icon="inline-start" />
          Kill port
        </Button>
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none"
      >
        <DialogHeader>
          <DialogTitle>Inspect and stop a port owner</DialogTitle>
          <DialogDescription>
            Inspecting is read-only. Local Station terminates only the exact
            process identity you confirm.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            inspectCurrentPort()
          }}
        >
          <div className="grid gap-2">
            <label htmlFor={id} className="text-sm font-medium">
              Port number
            </label>
            <Input
              id={id}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              value={port}
              onChange={(event) => changePort(event.target.value)}
              onBlur={() => setTouched(true)}
              aria-invalid={invalid}
              aria-describedby={id + "-hint"}
              className="font-mono"
            />
            <p
              id={id + "-hint"}
              aria-live="polite"
              className={
                invalid
                  ? "text-xs text-destructive"
                  : "text-xs text-muted-foreground"
              }
            >
              {invalid
                ? "Enter a whole number from 1 to 65535."
                : "Pressing Enter inspects only; it never terminates a process."}
            </p>
          </div>
          <Button
            type="submit"
            variant="outline"
            disabled={!valid || inspect.isPending}
          >
            {inspect.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Unplug />
            )}
            Inspect port
          </Button>
        </form>
        {error && (
          <p
            role="alert"
            className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive"
          >
            {error}
          </p>
        )}
        {expired && (
          <p role="status" className="text-sm text-muted-foreground">
            This inspection expired. Inspect the port again to confirm a stop.
          </p>
        )}
        {inspection?.truncated && (
          <p role="status" className="text-sm text-muted-foreground">
            The inventory is incomplete. Termination is unavailable for this
            inspection.
          </p>
        )}
        {result && (
          <div
            role="status"
            className="grid gap-1 rounded-lg bg-muted p-3 text-sm"
          >
            <p className="font-medium">Verified result</p>
            <p>{result.message}</p>
            {result.replacementDetected && (
              <p className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
                <AlertTriangle className="size-4" />A replacement listener was
                not terminated.
              </p>
            )}
          </div>
        )}
        {inspection && inspection.listeners.length === 0 && (
          <div className="rounded-lg bg-muted p-4 text-sm">
            <p className="font-medium">No current listeners</p>
            <p className="text-muted-foreground">
              Nothing was listening on TCP or bound on UDP when inspected. This
              does not reserve the port.
            </p>
          </div>
        )}
        {owners.length > 0 && (
          <fieldset className="grid gap-2">
            <legend id="port-owner-label" className="mb-2 text-sm font-medium">
              {owners.length > 1 ? "Select an owning process" : "Current owner"}
            </legend>
            <RadioGroup aria-labelledby="port-owner-label" value={selectedKey ?? ""} onValueChange={setSelectedKey}>
            {owners.map((owner) => {
              const listener = owner.selected
              return (
                <label
                  key={owner.key}
                  className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 has-[[data-state=checked]]:border-ring"
                >
                  <RadioGroupItem
                    value={owner.key}
                    className="mt-1"
                  />
                  <span className="grid min-w-0 flex-1 gap-1 text-sm">
                    <span>
                      <strong>
                        {listener.process.name ?? "Unresolved process"}
                      </strong>{" "}
                      <span className="font-mono text-xs text-muted-foreground">
                        PID {listener.process.pid}
                      </span>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {listener.ownership.kind}
                      {listener.ownership.kind === "MANAGED"
                        ? ` · ${listener.ownership.projectName} / ${listener.ownership.serviceName}`
                        : ""}
                    </span>
                    <span className="font-mono text-xs">
                      {owner.listeners
                        .map(
                          (item) =>
                            `${item.protocol} ${item.addressFamily === "IPV4" ? "IPv4" : "IPv6"} ${item.localAddress}:${item.localPort}`
                        )
                        .join(" · ")}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {listener.termination.reason}
                    </span>
                  </span>
                  {listener.ownership.kind === "PROTECTED" && (
                    <Shield className="size-4 text-muted-foreground" />
                  )}
                </label>
              )
            })}
            </RadioGroup>
          </fieldset>
        )}
        <AlertDialog
          open={confirming}
          onOpenChange={(open) => {
            if (!terminate.isPending) setConfirming(open)
          }}
        >
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Close</Button>
            </DialogClose>
            <AlertDialogTrigger asChild>
              <Button
                variant="destructive"
                disabled={!confirmationId || expired || terminate.isPending}
              >
                {choice?.ownership.kind === "MANAGED"
                  ? "Stop service…"
                  : "Terminate process…"}
              </Button>
            </AlertDialogTrigger>
          </DialogFooter>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {choice?.ownership.kind === "MANAGED"
                  ? "Stop the complete service execution?"
                  : "Force-stop this external process?"}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {choice?.ownership.kind === "MANAGED"
                  ? `${choice.ownership.projectName} / ${choice.ownership.serviceName} and every process in its owned Job will stop. Other ports from that execution may close.`
                  : `${choice?.process.name ?? "The process"} (PID ${choice?.process.pid ?? "unknown"}) is not managed by Local Station. Forced termination may close its other listeners and lose unsaved state.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel asChild>
                <Button variant="outline" disabled={terminate.isPending}>
                  Cancel
                </Button>
              </AlertDialogCancel>
              <AlertDialogAction asChild>
                <Button
                  variant="destructive"
                  disabled={expired || terminate.isPending}
                  onClick={(event) => {
                    event.preventDefault()
                    if (confirmationId && !expired)
                      terminate.mutate(confirmationId)
                  }}
                >
                  {terminate.isPending && (
                    <LoaderCircle className="animate-spin" />
                  )}
                  {choice?.ownership.kind === "MANAGED"
                    ? "Stop service"
                    : "Terminate process"}
                </Button>
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  )
}
