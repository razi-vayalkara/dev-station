"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, LoaderCircle } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ServiceSummary } from "@/lib/contracts/services"
import { projectKeys } from "@/lib/projects/browser-client"
import {
  ServiceApiError,
  serviceKeys,
  updateService,
} from "@/lib/services/browser-client"

export function QuickPortEditor({
  service,
  disabled = false,
}: {
  service: ServiceSummary
  disabled?: boolean
}) {
  const [value, setValue] = useState(service.configuredPort?.toString() ?? "")
  const [error, setError] = useState("")
  const client = useQueryClient()
  const mutation = useMutation({
    mutationFn: () =>
      updateService(service.projectId, service.id, {
        configuredPort: value === "" ? null : Number(value),
      }),
    onSuccess: async () => {
      setError("")
      await Promise.all([
        client.invalidateQueries({
          queryKey: serviceKeys.all(service.projectId),
        }),
        client.invalidateQueries({
          queryKey: serviceKeys.detail(service.projectId, service.id),
        }),
        client.invalidateQueries({
          queryKey: projectKeys.detail(service.projectId),
        }),
      ])
    },
    onError: (cause) =>
      setError(
        cause instanceof ServiceApiError ? cause.message : "Port update failed."
      ),
  })
  const cannotClear = service.portStrategy !== "MONITOR_ONLY"
  return (
    <div className="grid gap-1">
      <form
        className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault()
          setError("")
          if (value === "" && cannotClear) {
            setError("Change the strategy in Edit before clearing this port.")
            return
          }
          mutation.mutate()
        }}
      >
        <Input
          aria-label={`Port for ${service.name}`}
          className="w-24 font-mono"
          type="number"
          min={1}
          max={65535}
          value={value}
          disabled={disabled}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button
          type="submit"
          variant="ghost"
          size="icon"
          aria-label={`Save port for ${service.name}`}
          disabled={
            disabled ||
            mutation.isPending ||
            value === (service.configuredPort?.toString() ?? "")
          }
        >
          {mutation.isPending ? (
            <LoaderCircle className="animate-spin" />
          ) : (
            <Check />
          )}
        </Button>
      </form>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
      {disabled && (
        <span className="text-xs text-muted-foreground">
          Stop the service before editing its port.
        </span>
      )}
      {service.portStrategy === "MONITOR_ONLY" && (
        <span className="text-xs text-muted-foreground">
          Expected port only; this does not change the listener.
        </span>
      )}
    </div>
  )
}
