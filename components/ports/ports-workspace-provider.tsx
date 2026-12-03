"use client"

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react"
import { useQuery } from "@tanstack/react-query"
import { useSearchParams } from "next/navigation"

import { PortTerminalPresentation } from "@/components/terminals/terminal-panel-provider"
import {
  portSelectionIdSchema,
  type DevelopmentPort,
} from "@/lib/contracts/ports"
import {
  fetchDevelopmentPorts,
  portKeys,
  PortApiError,
} from "@/lib/ports/browser-client"

type PortStatus = "listening" | "stopped" | "unavailable"

function usePorts() {
  const params = useSearchParams()
  const requestedPort =
    params.getAll("port").length === 1 ? params.get("port") : null
  const numericPort =
    requestedPort &&
    /^[1-9][0-9]{0,4}$/.test(requestedPort) &&
    Number(requestedPort) <= 65_535
      ? Number(requestedPort)
      : undefined
  const requestedId =
    params.getAll("listener").length === 1
      ? portSelectionIdSchema.safeParse(params.get("listener")).data
      : undefined
  const invalidSelection = params.has("listener") && !requestedId
  const [search, setSearch] = useState("")
  const [retained, setRetained] = useState<DevelopmentPort>()
  const running = useQuery({
    queryKey: portKeys.development(),
    queryFn: ({ signal }) => fetchDevelopmentPorts(undefined, signal),
    retry: false,
    staleTime: 0,
    refetchInterval: 5_000,
  })
  const explicit = useQuery({
    queryKey: portKeys.development(numericPort ?? 0),
    queryFn: ({ signal }) => fetchDevelopmentPorts(numericPort!, signal),
    enabled: numericPort !== undefined,
    staleTime: 0,
    retry: false,
    refetchInterval: 5_000,
  })
  const query = numericPort === undefined ? running : explicit
  // Loader/cache results can describe a listener from an earlier visit.
  const currentData =
    !query.isError && !query.isPaused && query.isFetchedAfterMount
      ? query.data
      : undefined
  const candidates = numericPort ? (currentData?.listeners ?? []) : []
  const soleCandidate =
    candidates.length === 1 &&
    !currentData?.truncated &&
    ["MANAGED", "EXTERNAL"].includes(candidates[0].ownership.kind)
      ? candidates[0]
      : undefined
  const current = requestedId
    ? currentData?.listeners.find((port) => port.id === requestedId)
    : invalidSelection
      ? undefined
      : soleCandidate
  if (current && retained !== current) setRetained(current)
  const selected =
    current ?? (retained?.id === requestedId ? retained : undefined)
  const status: PortStatus = current
    ? "listening"
    : currentData && !currentData.truncated
      ? "stopped"
      : "unavailable"

  useEffect(() => {
    if (!requestedId && !invalidSelection && soleCandidate && numericPort) {
      const currentLocation = new URL(window.location.href)
      if (
        currentLocation.pathname !== "/ports" ||
        currentLocation.searchParams.getAll("port").length !== 1 ||
        currentLocation.searchParams.get("port") !== String(numericPort) ||
        currentLocation.searchParams.has("listener")
      )
        return
      window.history.replaceState(
        null,
        "",
        `/ports?port=${numericPort}&listener=${soleCandidate.id}`
      )
    }
  }, [requestedId, invalidSelection, soleCandidate, numericPort])

  const live =
    !running.isError && !running.isPaused && running.isFetchedAfterMount
      ? running.data
      : undefined
  const error = running.error
  const daemonUnavailable =
    running.isPaused ||
    (error instanceof PortApiError &&
      ["DAEMON_UNAVAILABLE", "DAEMON_NOT_CONFIGURED"].includes(error.code))

  return {
    selected,
    status,
    requestedId,
    invalidSelection,
    numericPort,
    candidates,
    search,
    setSearch,
    inspectionError: explicit.isError || explicit.isPaused,
    inspectionLoading:
      numericPort !== undefined &&
      !currentData &&
      !explicit.isError &&
      !explicit.isPaused,
    partialInspection: explicit.data?.truncated === true,
    running: live?.listeners ?? [],
    truncated: live?.truncated === true,
    loading: !live && !running.isError && !running.isPaused,
    error,
    daemonUnavailable,
    refresh: running.refetch,
  }
}

const PortsContext = createContext<ReturnType<typeof usePorts> | null>(null)

export function PortsWorkspaceProvider({ children }: { children: ReactNode }) {
  const state = usePorts()
  const ownership = state.selected?.ownership
  const logScope =
    ownership?.kind === "MANAGED" && ownership.capturedLogs
      ? ownership
      : undefined
  return (
    <PortsContext.Provider value={state}>
      <PortTerminalPresentation service={logScope}>
        {children}
      </PortTerminalPresentation>
    </PortsContext.Provider>
  )
}

export function usePortsWorkspace() {
  return useContext(PortsContext)
}
