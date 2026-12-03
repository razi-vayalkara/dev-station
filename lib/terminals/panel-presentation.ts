export const PANEL_MIN_HEIGHT = 180
export const PANEL_MIN_MAIN_HEIGHT = 120
export const PANEL_DEFAULT_HEIGHT = 320
export const SESSION_LIST_MIN_WIDTH = 160
export const SESSION_LIST_MAX_WIDTH = 420
export const TERMINAL_MIN_WIDTH = 240

export type PanelSizeState = {
  height: number
  maximized: boolean
}

export type PanelSizeAction =
  | { type: "reset" }
  | { type: "resize"; height: number }
  | { type: "maximize"; value: boolean }

export function defaultPanelSizeState(): PanelSizeState {
  return { height: PANEL_DEFAULT_HEIGHT, maximized: false }
}

export function reducePanelSize(
  state: PanelSizeState,
  action: PanelSizeAction
): PanelSizeState {
  if (action.type === "reset") return defaultPanelSizeState()
  if (action.type === "resize")
    return { height: action.height, maximized: false }
  return { ...state, maximized: action.value }
}

export function clampPanelHeight(height: number, availableHeight: number) {
  const maximum = Math.max(
    PANEL_MIN_HEIGHT,
    availableHeight - PANEL_MIN_MAIN_HEIGHT
  )
  return Math.round(Math.min(Math.max(height, PANEL_MIN_HEIGHT), maximum))
}

export function clampSessionListWidth(width: number, availableWidth: number) {
  const maximum = Math.max(
    SESSION_LIST_MIN_WIDTH,
    Math.min(SESSION_LIST_MAX_WIDTH, availableWidth - TERMINAL_MIN_WIDTH)
  )
  return Math.round(Math.min(Math.max(width, SESSION_LIST_MIN_WIDTH), maximum))
}
