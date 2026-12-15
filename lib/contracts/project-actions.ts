import { z } from "zod"
import { successEnvelopeSchema } from "./api.ts"

export const editorNames = {
  vscode: "Visual Studio Code",
  "vscode-insiders": "Visual Studio Code Insiders",
  cursor: "Cursor",
  windsurf: "Windsurf",
  zed: "Zed",
  idea: "IntelliJ IDEA",
  pycharm: "PyCharm",
  webstorm: "WebStorm",
  rider: "Rider",
  goland: "GoLand",
  clion: "CLion",
  phpstorm: "PhpStorm",
  rubymine: "RubyMine",
  datagrip: "DataGrip",
  rustrover: "RustRover",
  custom: "Custom editor",
} as const

export type EditorId = keyof typeof editorNames
const editorIds = Object.keys(editorNames) as EditorId[]
export const editorIdSchema = z.enum(editorIds)

export const editorListResponseSchema = successEnvelopeSchema(z.object({
  editors: z.array(z.object({
    id: editorIdSchema,
    icon: z.string().max(16_384).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
  })).max(editorIds.length),
  customEditorUnavailable: z.boolean(),
}))

export const projectActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("explorer") }),
  z.strictObject({ action: z.literal("editor"), editor: editorIdSchema }),
])
export const projectActionResponseSchema = successEnvelopeSchema(z.object({ opened: z.literal(true) }))

export type ProjectAction = z.infer<typeof projectActionSchema>
