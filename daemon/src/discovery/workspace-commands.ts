import path from "node:path"
import type { WorkspacePreview } from "../../../lib/contracts/workspace-import.ts"
import type { Evidence } from "./evidence.ts"
import { digest, type Manifest } from "./manifest-reader.ts"
import { parse, record } from "./parsers.ts"

type Command = WorkspacePreview["applications"][number]["commands"][number]
const purposes: [RegExp, Command["purpose"]][] = [
  [/(?:^|[: -])(?:migrate|migration|migrations)(?:$|[: -])/i, "migration"],
  [/(?:^|[: -])seed(?:$|[: -])/i, "seed"],
  [/^(?:test|spec|e2e|vitest|jest)\b/i, "test"],
  [/^(?:lint|analyze|eslint|check)\b/i, "lint"],
  [/^(?:fmt|format|prettier)\b/i, "format"],
  [/^(?:build|compile|bundle|assemble)\b/i, "build"],
  [/^(?:install|restore|sync|pub get|fetch|mod download|ci)\b/i, "install"],
  [
    /^(?:dev|start:dev|serve|watch|worker|queue|runserver|bootRun|spring-boot:run)\b/i,
    "development",
  ],
  [/^(?:start|preview|prod)\b/i, "production"],
]
const startTasks = ["dev", "start:dev", "serve", "start", "preview"]
const roles: Record<string, string[]> = {
  main: startTasks,
  worker: ["worker:dev", "start:worker", "worker"],
  queue: ["queue:dev", "start:queue", "queue"],
}

export async function workspaceCommands(e: Evidence, markers: string[]) {
  const { reader } = e
  const cwd = reader.relative(reader.service)
  const has = (id: string) =>
    e.technologies.some(
      (t) => t.id === id && path.posix.dirname(t.source) === cwd
    )
  const local = (filename: string) => reader.readWorkspaceFile(filename)
  const launches = new Map<string, string>()
  function suggest(
    file: Manifest,
    exe: string,
    args: string[],
    manager: string | null,
    role?: string
  ) {
    e.suggested(file, exe, args, manager)
    if (role) launches.set([exe, ...args].join(" "), role)
  }
  const node = await reader.read(
    reader.service,
    "package.json",
    "Node package",
    true
  )
  const pkg = parse(reader, node, "json")
  const scripts = record(pkg?.scripts)
  const jsManager = e.packageManagers.find((p) => p.cwd === cwd)?.manager
  if (node && pkg && jsManager) suggest(node, jsManager, ["install"], jsManager)
  const pyManagers = ["uv", "poetry", "pipenv", "pip"].filter(has)
  const py = pyManagers[0]
  const pyFile = reader.files.find(
    (f) =>
      f.scope === "service" &&
      /^(requirements\.txt|pyproject\.toml|Pipfile)$/i.test(
        path.posix.basename(f.path)
      )
  )
  if (pyManagers.length > 1) reader.warn("PYTHON_MANAGER_CONFLICT", cwd)
  else if (pyFile && py) {
    const install =
      py === "pip"
        ? ["-m", "pip", "install", "-r", "requirements.txt"]
        : [py === "uv" ? "sync" : "install"]
    suggest({ file: pyFile }, py === "pip" ? "python" : py, install, py)
  }
  function python(file: Manifest, args: string[]) {
    if (pyManagers.length > 1) return
    const wrap = py && py !== "pip"
    suggest(
      file,
      wrap ? py : "python",
      wrap ? ["run", "python", ...args] : args,
      py ?? null,
      "main"
    )
  }
  const rules: [RegExp, (name: string) => Promise<void>][] = [
    [
      /^(?:main|app|streamlit_app|manage)\.py$/i,
      async function pythonEntry(name) {
        const file = await local(name)
        if (!file?.content) return
        const code = file.content
        e.technology(["Python", "language"], file)
        if (
          name === "manage.py" &&
          has("django") &&
          /^\s*from django\.core\.management import execute_from_command_line/m.test(
            code
          )
        )
          python(file, [name, "runserver"])
        else if (has("streamlit") && /^import streamlit\b/m.test(code))
          python(file, ["-m", "streamlit", "run", name])
        else if (
          has("fastapi") &&
          /^app\s*=\s*FastAPI\(/m.test(code) &&
          /^from fastapi import FastAPI\b/m.test(code) &&
          has("uvicorn")
        )
          python(file, [
            "-m",
            "uvicorn",
            path.parse(name).name + ":app",
            "--reload",
          ])
        else if (
          has("flask") &&
          /^app\s*=\s*Flask\(/m.test(code) &&
          /^from flask import Flask\b/m.test(code)
        )
          python(file, ["-m", "flask", "--app", name, "run"])
        else if (/^if __name__\s*==\s*["']__main__["']\s*:/m.test(code))
          suggest(file, "python", [name], null)
      },
    ],
    [
      /^go\.mod$/i,
      async function goEntry() {
        if (
          !e.packages.some(
            (p) => p.scope === "service" && p.source.endsWith("go.mod")
          )
        )
          return
        const main = await local("main.go")
        if (
          main?.content &&
          /^package\s+main\b/m.test(main.content) &&
          /^func\s+main\s*\(\s*\)/m.test(main.content)
        )
          suggest(main, "go", ["run", "."], "go", "main")
      },
    ],
    [
      /^composer\.json$/i,
      async function composer(name) {
        const file = await reader.read(
          reader.service,
          name,
          "Composer package",
          true
        )
        if (file?.file.status === "parsed") {
          suggest(file, "composer", ["install"], "composer")
          if (
            has("laravel") &&
            reader.files.some(
              (f) =>
                path.posix.basename(f.path) === "artisan" &&
                f.status === "presence"
            )
          )
            suggest(file, "php", ["artisan", "serve"], "composer", "main")
        }
      },
    ],
    [
      /^Gemfile$/i,
      async function ruby(name) {
        const file = await local(name)
        if (!file?.content) return
        e.technology(["Ruby", "language"], file)
        e.technology(["Bundler", "package-manager"], file)
        suggest(file, "bundle", ["install"], "bundler")
        if (
          /^[ \t]*gem\s+["']rails["']/m.test(file.content) &&
          (await local("config/application.rb"))?.content?.includes(
            "Rails::Application"
          )
        ) {
          e.technology(["Rails", "framework"], file)
          suggest(
            file,
            "bundle",
            ["exec", "rails", "server"],
            "bundler",
            "main"
          )
        }
      },
    ],
    [
      /^makefile$/i,
      async function make(name) {
        const file = await local(name)
        if (!file?.content) return
        e.technology(["Make", "tooling"], file)
        for (const match of file.content.matchAll(
          /^([A-Za-z0-9_][\w.-]{0,99}):(?!=)/gm
        ))
          suggest(file, "make", ["-f", name, match[1]], null)
      },
    ],
    [
      /^(?:pom\.xml|build\.gradle(?:\.kts)?|[\w.-]+\.[cf]sproj)$/i,
      async function buildProject(name) {
        const file = await local(name)
        if (!file?.content) return
        const body = file.content.replace(
          /<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gm,
          ""
        )
        const maven = name.toLowerCase() === "pom.xml"
        if (name.toLowerCase().endsWith("proj")) {
          e.technology(["NuGet", "package-manager"], file)
          suggest(file, "dotnet", ["restore", "./" + name], "nuget")
          if (/<Project\s+Sdk=["']Microsoft\.NET\.Sdk\.Web["']/i.test(body)) {
            e.technology(["ASP.NET Core", "framework"], file)
            suggest(
              file,
              "dotnet",
              ["run", "--project", "./" + name],
              "nuget",
              "main"
            )
          }
        } else {
          if (/com\.android\.application/.test(body)) {
            e.technology(["Android", "framework"], file)
            suggest(file, "gradle", ["assembleDebug"], "gradle")
          }
          if (
            /org\.jetbrains\.kotlin\.multiplatform|kotlin\(["']multiplatform["']\)/.test(
              body
            )
          )
            e.technology(["Kotlin Multiplatform", "framework"], file)
          if (
            maven
              ? /<artifactId>spring-boot-maven-plugin<\/artifactId>/.test(body)
              : /^\s*id\s*\(?["']org\.springframework\.boot["']/m.test(body)
          ) {
            e.technology(["Spring Boot", "framework"], file)
            suggest(
              file,
              maven ? "mvn" : "gradle",
              [maven ? "spring-boot:run" : "bootRun"],
              maven ? "maven" : "gradle",
              /(?:<mainClass>|^\s*mainClass\s*=\s*["'])[\w.]+/m.test(body)
                ? "main"
                : undefined
            )
          }
        }
      },
    ],
  ]
  for (const name of markers) {
    reader.check()
    const rule = rules.find(([pattern]) => pattern.test(name))
    if (rule) await rule[1](name)
  }
  for (const service of e.composeServices) {
    const file = reader.files.find((f) => f.path === service.source)
    if (file)
      suggest(
        { file },
        "docker",
        [
          "compose",
          "-f",
          path.posix.basename(service.source),
          "up",
          service.name,
        ],
        null
      )
  }

  const ranked = new Map<string, { command: Command; priority: number }[]>()
  const commands = e.commands
    .filter((c) => c.cwd === cwd)
    .map<Command>((c) => {
      const invocation = c.invocation
      const task =
        c.category === "declared"
          ? c.name
          : (invocation?.args.join(" ") ?? c.name)
      let role: string | undefined
      let priority = 0
      const body =
        c.category === "declared" && c.packageManager === jsManager
          ? scripts[c.name]
          : undefined
      const compiler =
        typeof body === "string" &&
        /^(?:tsc|tsup|rollup|vite build)(?:\s|$)/.test(body.trim())
      if (
        invocation &&
        c.category === "declared" &&
        c.packageManager === jsManager
      ) {
        if (
          typeof body === "string" &&
          /^(?:next (?:dev|start)|nuxt(?: dev)?|vite|astro dev|nest start|react-scripts start|expo start|react-native start|ng serve|node(?:mon)? \S+|tsx \S+|ts-node \S+|bun \S+|svelte-kit dev)(?:\s|$)/.test(
            body.trim()
          ) &&
          !/[;&|\r\n]|(?:\s|\/)(?:build|test|lint|--test|migrate|seed)(?:\s|\.|$)/.test(
            body
          )
        ) {
          role = Object.keys(roles).find((key) => roles[key].includes(c.name))
          if (role) priority = roles[role].indexOf(c.name)
        }
      } else if (c.category === "suggested")
        role =
          launches.get(c.name) ??
          (["flutter run", "cargo run"].includes(c.name) ? "main" : undefined)
      const action =
        invocation?.executable === "make"
          ? invocation.args[2]
          : task === "assembleDebug"
            ? "build"
            : task
      const purpose = compiler
        ? "build"
        : role && !["start", "preview"].includes(task)
          ? "development"
          : (purposes.find(([pattern]) => pattern.test(action))?.[1] ??
            (task.startsWith("-m pip install") ? "install" : "custom"))
      const command: Command = {
        ...c,
        // A sibling script edit should not mark every package command as changed.
        fingerprint:
          typeof body === "string"
            ? digest(JSON.stringify([body, invocation]))
            : c.fingerprint,
        purpose,
        mode: role ? "service" : "task",
      }
      if (role)
        ranked.set(role, [...(ranked.get(role) ?? []), { command, priority }])
      return command
    })
  const preferred = new Map<string, Command>()
  for (const [role, choices] of ranked) {
    choices.sort((a, b) => a.priority - b.priority)
    if (choices[1]?.priority === choices[0].priority)
      reader.warn("AMBIGUOUS_LAUNCH", cwd)
    else preferred.set(role, choices[0].command)
  }
  return { commands, preferred }
}
