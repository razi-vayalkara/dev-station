"use client"

import { useEffect, useId, useRef, useState } from "react"
import { cn } from "@/lib/utils"

export function ResizeSeparator({
  orientation,
  label,
  value,
  minimum,
  maximum,
  onChange,
  onReset,
  resetDescription,
}: {
  orientation: "horizontal" | "vertical"
  label: string
  value: number
  minimum: number
  maximum: number
  onChange(value: number): void
  onReset?(): void
  resetDescription?: string
}) {
  const [dragging, setDragging] = useState(false)
  const resetDescriptionId = useId()
  const drag = useRef<
    | {
        pointer: number
        value: number
        id: number
        target: HTMLDivElement
      }
    | undefined
  >(undefined)
  const latest = useRef({
    maximum,
    minimum,
    onChange,
    orientation,
  })

  useEffect(() => {
    latest.current = {
      maximum,
      minimum,
      onChange,
      orientation,
    }
  }, [maximum, minimum, onChange, orientation])

  useEffect(() => {
    if (!dragging) return
    const move = (event: PointerEvent) => {
      if (!drag.current || event.pointerId !== drag.current.id) return
      const current = latest.current
      const delta =
        current.orientation === "horizontal"
          ? drag.current.pointer - event.clientY
          : drag.current.pointer - event.clientX
      current.onChange(
        Math.min(
          current.maximum,
          Math.max(current.minimum, drag.current.value + delta)
        )
      )
    }
    const finish = (event: PointerEvent) => {
      if (drag.current && event.pointerId === drag.current.id) {
        if (drag.current.target.hasPointerCapture(event.pointerId))
          drag.current.target.releasePointerCapture(event.pointerId)
        drag.current = undefined
        setDragging(false)
      }
    }
    document.body.style.userSelect = "none"
    document.body.style.cursor =
      latest.current.orientation === "horizontal" ? "row-resize" : "col-resize"
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", finish)
    window.addEventListener("pointercancel", finish)
    return () => {
      if (drag.current?.target.hasPointerCapture(drag.current.id))
        drag.current.target.releasePointerCapture(drag.current.id)
      drag.current = undefined
      document.body.style.userSelect = ""
      document.body.style.cursor = ""
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", finish)
      window.removeEventListener("pointercancel", finish)
    }
  }, [dragging])

  const horizontal = orientation === "horizontal"
  return (
    <>
      <div
        role="separator"
        aria-label={label}
        aria-orientation={orientation}
        aria-valuemin={minimum}
        aria-valuemax={maximum}
        aria-valuenow={Math.round(value)}
        aria-describedby={
          onReset && resetDescription ? resetDescriptionId : undefined
        }
        title={onReset ? resetDescription : undefined}
        tabIndex={0}
        data-resize-orientation={orientation}
        className={cn(
          "group relative z-10 shrink-0 touch-none bg-border outline-none focus-visible:bg-ring",
          horizontal ? "h-1.5 cursor-row-resize" : "w-1.5 cursor-col-resize"
        )}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = {
            pointer: horizontal ? event.clientY : event.clientX,
            value,
            id: event.pointerId,
            target: event.currentTarget,
          }
          setDragging(true)
          event.preventDefault()
        }}
        onDoubleClick={() => onReset?.()}
        onKeyDown={(event) => {
          if (onReset && event.key === "Enter") {
            event.preventDefault()
            onReset()
            return
          }
          const decrease = horizontal ? "ArrowDown" : "ArrowRight"
          const increase = horizontal ? "ArrowUp" : "ArrowLeft"
          if (![decrease, increase, "Home", "End"].includes(event.key)) return
          event.preventDefault()
          const step = event.shiftKey ? 40 : 10
          onChange(
            event.key === "Home"
              ? minimum
              : event.key === "End"
                ? maximum
                : Math.min(
                    maximum,
                    Math.max(
                      minimum,
                      value + (event.key === increase ? step : -step)
                    )
                  )
          )
        }}
      />
      {onReset && resetDescription && (
        <span id={resetDescriptionId} className="sr-only">
          {resetDescription}
        </span>
      )}
    </>
  )
}
