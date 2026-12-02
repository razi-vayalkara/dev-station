import type { Detector } from "./evidence.ts"
import { detectDocker } from "./detectors/docker.ts"
import { detectDotnet } from "./detectors/dotnet.ts"
import { detectFlutter } from "./detectors/flutter.ts"
import { detectGo } from "./detectors/go.ts"
import { detectJvm } from "./detectors/jvm.ts"
import { detectNode } from "./detectors/node.ts"
import { detectPhp } from "./detectors/php.ts"
import { detectPython } from "./detectors/python.ts"
import { detectRust } from "./detectors/rust.ts"

export const detectors: readonly Detector[] = [
  detectNode,
  detectFlutter,
  detectPython,
  detectJvm,
  detectGo,
  detectRust,
  detectDotnet,
  detectPhp,
  detectDocker,
]
