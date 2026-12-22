import assert from "node:assert/strict"
import { mkdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { createTemporaryProjectDirectory } from "./project-fixture.ts"
import { planWorkspace } from "../../daemon/src/discovery/workspace-planner.ts"

async function fixture(t: TestContext, files: Record<string, unknown>) {
  const rootPath = await createTemporaryProjectDirectory("Gold Store 金 ")
  t.after(() => rm(rootPath, { recursive: true, force: true }))
  async function put(file: string, value: unknown) {
    const absolute = path.join(rootPath, file)
    await mkdir(path.dirname(absolute), { recursive: true })
    await writeFile(
      absolute,
      typeof value === "string" ? value : JSON.stringify(value)
    )
  }
  for (const [file, value] of Object.entries(files)) await put(file, value)
  return { put, plan: () => planWorkspace({ rootPath }) }
}

test("mobile and JVM evidence stays local and Python conflicts require review", async (t) => {
  const { plan } = await fixture(t, {
    "android/build.gradle.kts":
      'plugins { id("com.android.application"); kotlin("multiplatform") }',
    "api/requirements.txt": "fastapi\nuvicorn",
    "api/main.py": "from fastapi import FastAPI\napp = FastAPI()",
    "conflict/requirements.txt": "streamlit",
    "conflict/uv.lock": "",
    "conflict/app.py": "import streamlit as st",
    "mobile/package.json": {
      dependencies: { expo: "52", "react-native": "0.76" },
      scripts: { start: "expo start" },
    },
    "server/pom.xml":
      "<project><artifactId>spring-boot-maven-plugin</artifactId><mainClass>example.App</mainClass></project>",
  })
  const preview = await plan()
  const [android, api, conflict, mobile, server] = preview.applications
  assert.ok(android.technologies.some((t) => t.name === "Kotlin Multiplatform"))
  assert.equal(android.suggestions.length, 0)
  assert.deepEqual(api.suggestions[0].configuration.arguments, [
    "-m",
    "uvicorn",
    "main:app",
    "--reload",
  ])
  assert.ok(preview.warnings.some((w) => w.code === "PYTHON_MANAGER_CONFLICT"))
  assert.equal(conflict.suggestions.length, 0)
  assert.ok(mobile.technologies.some((t) => t.name === "React Native"))
  assert.equal(mobile.suggestions[0].configuration.category, "FRONTEND")
  assert.equal(server.suggestions[0].configuration.executable, "mvn")
})

test("Gold Store suggests local development services and keeps tasks separate", async (t) => {
  const { plan } = await fixture(t, {
    "admin/.git/HEAD": "",
    "app/.git/HEAD": "",
    "backend/.git/HEAD": "",
    "admin/package.json": {
      dependencies: { next: "15" },
      scripts: {
        dev: "next dev",
        start: "next start",
        build: "next build",
        lint: "eslint",
        test: "vitest",
        format: "prettier",
        "db:migrate": "command",
        "db:seed": "command",
        other: "NEVER_EXPOSE",
      },
    },
    "backend/package.json": {
      dependencies: { "@nestjs/core": "11" },
      scripts: {
        "start:dev": "nest start --watch",
        worker: "node worker.js",
        queue: "tsx queue.ts",
      },
    },
    "app/pubspec.yaml":
      "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
    "app/lib/main.dart": "",
    "documentation/README.md": "",
  })
  const preview = await plan()
  assert.deepEqual(preview.warnings, [])
  const [admin, app, api, docs] = preview.applications
  assert.equal(preview.structure, "multi-repository")
  assert.equal(admin.suggestions[0].configuration.category, "FRONTEND")
  assert.deepEqual(admin.suggestions[0].configuration.arguments, ["run", "dev"])
  assert.deepEqual(
    admin.commands.map((c) => c.purpose),
    [
      "development",
      "production",
      "build",
      "lint",
      "test",
      "format",
      "migration",
      "seed",
      "custom",
      "install",
    ]
  )
  assert.ok(admin.commands.slice(2).every((c) => c.mode === "task"))
  assert.equal(app.suggestions[0].configuration.executable, "flutter")
  assert.deepEqual(
    api.suggestions.map((s) => s.configuration.category),
    ["BACKEND", "WORKER", "WORKER"]
  )
  assert.equal(docs.kind, "documentation")
  assert.ok(!JSON.stringify(preview).includes("NEVER_EXPOSE"))
  assert.equal((await plan()).revision, preview.revision)
})

test("manager inheritance stops at nested repositories and conflicts disable suggestions", async (t) => {
  const { plan, put } = await fixture(t, {
    "package.json": {
      workspaces: ["packages/*"],
      scripts: { dev: "turbo dev" },
    },
    "pnpm-lock.yaml": "",
    "packages/app/package.json": { scripts: { dev: "vite" } },
    "packages/lib/package.json": {
      name: "shared",
      scripts: { dev: "tsc -w", build: "tsc" },
    },
    "packages/other/.git/HEAD": "",
    "packages/other/package.json": {
      packageManager: "bun@1.0.0",
      scripts: { dev: "next dev" },
    },
  })
  const first = await plan()
  const [root, app, library, other] = first.applications
  assert.equal(root.suggestions.length, 0)
  assert.equal(app.suggestions[0].configuration.executable, "pnpm")
  assert.equal(library.suggestions.length, 0)
  assert.equal(library.kind, "library")
  assert.equal(library.commands[0].purpose, "build")
  assert.equal(other.suggestions[0].configuration.executable, "bun")
  await put("packages/app/yarn.lock", "")
  const changed = await plan()
  assert.notEqual(changed.revision, first.revision)
  assert.ok(changed.warnings.some((w) => w.code === "PACKAGE_MANAGER_CONFLICT"))
  assert.equal(changed.applications[1].suggestions.length, 0)
})

test("entry points distinguish applications from framework dependencies", async (t) => {
  const { plan } = await fixture(t, {
    "a/requirements.txt": "Django==5.0",
    "a/manage.py":
      "from django.core.management import execute_from_command_line",
    "b/requirements.txt": "Django==5.0",
    "c/go.mod": "module example.org/test\n",
    "c/main.go": "package main\nfunc main() {}",
    "d/composer.json": { require: { "laravel/framework": "11" } },
    "d/artisan": "",
    "e/Gemfile": "gem 'rails'",
    "e/config/application.rb": "class Application < Rails::Application",
    "f/Web.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web" />',
    "g/package.json": "{broken",
    "h/Makefile": "build:\n\t@echo NEVER_EXPOSE\ncustom:\n",
    "i/compose.yml": "services:\n  redis:\n    image: redis\n",
  })
  const preview = await plan()
  assert.deepEqual(
    preview.applications.map((a) =>
      a.suggestions.map((s) => s.configuration.executable)
    ),
    [["python"], [], ["go"], ["php"], ["bundle"], ["dotnet"], [], [], []]
  )
  assert.equal(preview.status, "partial")
  assert.ok(preview.warnings.some((w) => w.code === "MALFORMED_MANIFEST"))
  assert.deepEqual(
    preview.applications[7].commands.map((c) => c.purpose),
    ["build", "custom"]
  )
  assert.equal(preview.applications[8].kind, "infrastructure")
  assert.ok(!JSON.stringify(preview).includes("NEVER_EXPOSE"))
})
