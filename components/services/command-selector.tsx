"use client"

import { useId, useRef, useState } from "react"
import { Check, ChevronsUpDown } from "lucide-react"
import { Popover } from "radix-ui"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DirectoryDiscoveryResult } from "@/lib/contracts/discovery"
import type { CommandChoice } from "@/lib/services/recommendations"
import { ArgumentEditor } from "./argument-editor"

type Option = { value: string; label: string; group: string; detail?: string }

function SearchSelector({
  id,
  name,
  options,
  selected,
  label,
  disabled,
  invalid,
  onSelect,
}: {
  id: string
  name: string
  options: Option[]
  selected?: string
  label: string
  disabled?: boolean
  invalid?: boolean
  onSelect: (value: string) => void
}) {
  const listId = useId()
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [active, setActive] = useState(0)
  const groups = new Map<string, Option[]>()
  for (const option of options) {
    if (
      ![option.label, option.group, option.detail]
        .join(" ")
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    )
      continue
    const group = groups.get(option.group) ?? []
    group.push(option)
    groups.set(option.group, group)
  }
  const visible = Array.from(groups.values()).flat()
  const optionId = (index: number) => listId + "-" + index
  const select = (value: string) => {
    onSelect(value)
    setOpen(false)
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) {
          setSearch("")
          setActive(0)
        }
      }}
    >
      <Popover.Trigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          size="sm"
          className="w-full min-w-0 justify-between bg-background font-normal"
          disabled={disabled}
          aria-label={name}
          aria-invalid={invalid}
        >
          <span className="min-w-0 truncate">{label}</span>
          <ChevronsUpDown
            aria-hidden
            className="shrink-0 text-muted-foreground"
          />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          aria-label={name + " options"}
          className="z-50 flex max-h-(--radix-popover-content-available-height) w-[min(18rem,var(--radix-popover-content-available-width))] flex-col gap-1 overflow-hidden rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            input.current?.focus()
          }}
        >
          <Input
            ref={input}
            role="combobox"
            aria-label={"Search " + name.toLowerCase()}
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={
              visible[active] ? optionId(active) : undefined
            }
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setActive(0)
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault()
                if (!visible.length) return
                const next =
                  (active +
                    (event.key === "ArrowDown" ? 1 : -1) +
                    visible.length) %
                  visible.length
                setActive(next)
                document
                  .getElementById(optionId(next))
                  ?.scrollIntoView({ block: "nearest" })
              } else if (event.key === "Enter") {
                event.preventDefault()
                if (visible[active]) select(visible[active].value)
              } else if (event.key === "Tab") {
                setOpen(false)
              }
            }}
          />
          <div
            id={listId}
            role="listbox"
            aria-label={name}
            className="min-h-0 overflow-y-auto overscroll-contain"
          >
            {Array.from(groups, ([group, entries]) => (
              <div role="group" aria-label={group} key={group}>
                <div
                  aria-hidden
                  className="px-2 pt-1 text-xs font-medium text-muted-foreground"
                >
                  {group}
                </div>
                {entries.map((option) => {
                  const index = visible.indexOf(option)
                  return (
                    <button
                      key={option.value}
                      id={optionId(index)}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected === option.value}
                      aria-label={option.label}
                      aria-describedby={
                        option.detail ? optionId(index) + "-detail" : undefined
                      }
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm data-[active=true]:bg-accent"
                      data-active={active === index}
                      onPointerMove={() => setActive(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => select(option.value)}
                    >
                      <span className="min-w-0 flex-1 wrap-anywhere">
                        {option.label}
                        {option.detail && (
                          <span
                            id={optionId(index) + "-detail"}
                            className="block text-xs text-muted-foreground"
                          >
                            {option.detail}
                          </span>
                        )}
                      </span>
                      {selected === option.value && (
                        <Check aria-hidden className="size-4 shrink-0" />
                      )}
                    </button>
                  )
                })}
              </div>
            ))}
            {!visible.length && (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                No matches.
              </p>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

export type CommandDraft = {
  executable: string
  arguments: string[]
  ready: boolean
  customExecutable: boolean
  customArguments: boolean
}

export const emptyCommand: CommandDraft = {
  executable: "",
  arguments: [],
  ready: false,
  customExecutable: false,
  customArguments: false,
}

export function CommandSelector({
  id,
  name,
  value,
  discovery,
  commands,
  recommended,
  error,
  onChange,
}: {
  id: string
  name: string
  value: CommandDraft
  discovery?: DirectoryDiscoveryResult
  commands: CommandChoice[]
  recommended?: CommandChoice
  error?: string
  onChange: (value: CommandDraft, manual?: boolean) => void
}) {
  const detected = new Set([
    ...commands.map(({ executable }) => executable),
    ...(discovery?.technologies.map(({ id }) =>
      id.replace(/-package-manager$/, "")
    ) ?? []),
    ...(discovery?.packageManagers.flatMap(({ evidence }) =>
      evidence.map(({ manager }) => manager)
    ) ?? []),
  ])
  const availability = discovery?.executables ?? []
  const executables = availability.flatMap<Option>(
    ({ executable, status, kind }) => {
      const isRecommended = recommended?.executable === executable
      const detail =
        status === "resolvable"
          ? kind === "node-wrapper"
            ? "Resolvable package-manager wrapper"
            : "Resolvable on daemon PATH"
          : status === "unsupported"
            ? "Launcher unsupported by managed execution"
            : status === "missing"
              ? "Launcher could not be resolved"
              : "Availability unverified"
      if (status !== "resolvable" && !detected.has(executable)) return []
      return [
        {
          value: executable,
          label: executable,
          group: isRecommended
            ? "Recommended"
            : status === "resolvable"
              ? "Available executables"
              : "Detected executables",
          detail,
        },
      ]
    }
  )
  executables.sort(
    (left, right) =>
      Number(right.group === "Recommended") -
      Number(left.group === "Recommended")
  )
  if (
    !value.customExecutable &&
    value.executable &&
    !executables.some(
      ({ value: executable }) => executable === value.executable
    )
  )
    executables.unshift({
      value: value.executable,
      label: value.executable,
      group: "Configured executable",
      detail: "Availability unverified",
    })
  executables.push({
    value: "custom:executable",
    label: "Custom executable",
    group: "Manual configuration",
  })
  const commandChoices = commands.filter(
    ({ executable }) => executable === value.executable
  )
  const matching =
    value.ready &&
    commandChoices.find(
      ({ args }) =>
        args.length === value.arguments.length &&
        args.every((item, index) => item === value.arguments[index])
    )
  const commandOptions = commandChoices.map<Option>((choice) => ({
    value: choice.id,
    label: choice.label,
    group: choice.id === recommended?.id ? "Recommended" : choice.group,
  }))
  commandOptions.sort(
    (left, right) =>
      Number(right.group === "Recommended") -
      Number(left.group === "Recommended")
  )
  commandOptions.push({
    value: "custom:command",
    label: "Custom command",
    group: "Manual configuration",
  })
  return (
    <div className="grid min-w-0 gap-2">
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <SearchSelector
          id={id + "-executable-choice"}
          name={name + " executable"}
          options={executables}
          selected={
            value.customExecutable ? "custom:executable" : value.executable
          }
          label={
            value.customExecutable
              ? "Custom executable"
              : value.executable || "Select executable"
          }
          invalid={!!error && !value.executable}
          onSelect={(executable) => {
            const customExecutable = executable === "custom:executable"
            onChange(
              {
                ...value,
                executable: customExecutable ? value.executable : executable,
                customExecutable,
                customArguments:
                  value.ready &&
                  (value.customArguments || value.executable !== executable),
              },
              customExecutable
            )
          }}
        />
        <SearchSelector
          id={id + "-command-choice"}
          name={name + " command"}
          options={commandOptions}
          selected={
            value.customArguments
              ? "custom:command"
              : matching
                ? matching.id
                : undefined
          }
          label={
            value.customArguments
              ? "Custom command"
              : matching
                ? matching.label
                : value.ready
                  ? "Configured command"
                  : "Select command"
          }
          disabled={!value.executable.trim()}
          invalid={!!error && !value.ready}
          onSelect={(choice) => {
            const preset = commandChoices.find(({ id }) => id === choice)
            onChange(
              {
                ...value,
                ready: true,
                customArguments: !preset,
                arguments: preset ? [...preset.args] : value.arguments,
              },
              !preset
            )
          }}
        />
      </div>
      {value.customExecutable && (
        <label className="grid min-w-0 gap-1 text-xs font-medium">
          {name} custom executable
          <Input
            id={id === "base" ? "service-executable" : id + "-executable"}
            className="font-mono"
            aria-invalid={!!error}
            value={value.executable}
            onChange={(event) =>
              onChange({ ...value, executable: event.target.value }, true)
            }
          />
        </label>
      )}
      {value.customArguments ? (
        <ArgumentEditor
          id={id}
          label="Command arguments"
          value={value.arguments}
          onChange={(args) => onChange({ ...value, arguments: args }, true)}
        />
      ) : (
        value.ready && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="w-fit"
            onClick={() => onChange({ ...value, customArguments: true }, true)}
          >
            Edit arguments
          </Button>
        )
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  )
}
