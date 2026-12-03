export type ProcessErrorCode =
  | "PROJECT_NOT_FOUND"
  | "SERVICE_NOT_FOUND"
  | "SERVICE_ALREADY_RUNNING"
  | "SERVICE_BUSY"
  | "SERVICE_NOT_RUNNING"
  | "INVALID_RUNTIME_CONFIGURATION"
  | "PREPARATION_CAPACITY"
  | "START_ADMISSION_TIMEOUT"
  | "EXECUTABLE_NOT_FOUND"
  | "UNSUPPORTED_EXECUTABLE"
  | "PROCESS_START_FAILED"
  | "PROCESS_STOP_FAILED"
  | "PROCESS_TERMINATION_UNVERIFIED"
  | "PROCESS_OWNERSHIP_CHANGED"
  | "PORT_CONFLICT"
  | "ACTIVE_SERVICE_CONFIGURATION_LOCKED"
  | "DAEMON_SHUTTING_DOWN"

export class ProcessControlError extends Error {
  constructor(
    readonly code: ProcessErrorCode,
    message: string
  ) {
    super(message)
    this.name = "ProcessControlError"
  }
}

export function sanitizedError(error: unknown): string {
  if (error instanceof ProcessControlError) return error.message.slice(0, 1_024)
  if (error instanceof Error && error.name === "AbortError")
    return "The operation timed out."
  return "The process operation failed."
}
