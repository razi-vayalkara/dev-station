"use client"

import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import type { ServiceSummary } from "@/lib/contracts/services"
import { projectKeys } from "@/lib/projects/browser-client"
import { removeService, ServiceApiError, serviceKeys } from "@/lib/services/browser-client"

export function RemoveServiceDialog({ service, children }: { service: ServiceSummary; children: React.ReactNode }) {
  const [open, setOpen] = useState(false); const [error, setError] = useState(""); const client = useQueryClient()
  const mutation = useMutation({ mutationFn: () => removeService(service.projectId, service.id), onSuccess: async () => { await Promise.all([client.invalidateQueries({ queryKey: serviceKeys.all(service.projectId) }), client.invalidateQueries({ queryKey: projectKeys.detail(service.projectId) }), client.invalidateQueries({ queryKey: projectKeys.all })]); setOpen(false) }, onError: (cause) => setError(cause instanceof ServiceApiError ? cause.message : "The service configuration could not be removed.") })
  return <AlertDialog open={open} onOpenChange={(next) => { if (!mutation.isPending) setOpen(next) }}><AlertDialogTrigger asChild>{children}</AlertDialogTrigger><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Remove {service.name}?</AlertDialogTitle><AlertDialogDescription>This removes only the DevStation service configuration. It does not delete source files, the working directory, or the project registration.</AlertDialogDescription></AlertDialogHeader>{error && <p role="alert" className="text-sm text-destructive">{error}</p>}<AlertDialogFooter><AlertDialogCancel asChild><Button variant="outline" disabled={mutation.isPending}>Cancel</Button></AlertDialogCancel><AlertDialogAction asChild><Button variant="destructive" disabled={mutation.isPending} onClick={(event) => { event.preventDefault(); mutation.mutate() }}>{mutation.isPending && <LoaderCircle className="animate-spin" />}Remove service</Button></AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
}
