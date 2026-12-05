import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { run, powershell, system32 } from "./windows-package-process.mjs"
import { sha256 } from "./windows-package-runtime.mjs"
import { encryptEnvironmentValue } from "../lib/persistence/environment-crypto.ts"

export async function verifySecureConfiguration({
  admin,
  database,
  snapshotBasis,
  inventory,
  primary,
  caFile,
  runtimeRoot,
  helper,
  inheritedEnv,
}) {
  const id = randomUUID()
  const fixture = id.replaceAll("-", "")
  const local = await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Environment]::GetFolderPath('LocalApplicationData')",
    ],
    { capture: true, timeout: 10_000 }
  )
  const root = join(await realpath(local), "DevStation.StageC." + fixture)
  const config = join(root, "Config")
  const current = join(config, "current.json")
  const journal = join(config, "Setup", "provisioning.json")
  const installed = join(
    await realpath(local),
    "DevStation-StageC-Runtime." + fixture
  )
  for (const path of [root, installed])
    assert.equal(
      await lstat(path).then(
        () => true,
        () => false
      ),
      false
    )
  const manifestSha256 = await sha256(
    join(runtimeRoot, "runtime-manifest.json")
  )
  const environmentKey = randomBytes(32).toString("base64")
  const wrongKey = randomBytes(32).toString("base64")
  const name = "secure_target"
  const project = randomUUID(),
    service = randomUUID(),
    variable = randomUUID()
  await snapshotBasis(admin, inventory, name)
  const db = await database(name)
  let ciphertext
  try {
    const old = process.env.DEVSTATION_ENV_ENCRYPTION_KEY
    try {
      process.env.DEVSTATION_ENV_ENCRYPTION_KEY = environmentKey
      ciphertext = encryptEnvironmentValue(
        service,
        "DEVELOPMENT",
        variable,
        "FIXTURE",
        "existing encrypted environment"
      )
    } finally {
      if (old === undefined) delete process.env.DEVSTATION_ENV_ENCRYPTION_KEY
      else process.env.DEVSTATION_ENV_ENCRYPTION_KEY = old
    }
    await db.query(
      'INSERT INTO public."Project" (id,name,"rootPath","normalizedRootPath","updatedAt") VALUES ($1,\'fixture\',\'fixture\',\'fixture\',now())',
      [project]
    )
    await db.query(
      `INSERT INTO public."Service" (id,"projectId",name,category,"workingDirectory",executable,"updatedAt")
      VALUES ($1,$2,'fixture','BACKEND','fixture','fixture',now())`,
      [service, project]
    )
    await db.query(
      `INSERT INTO public."ServiceEnvironmentVariable" (id,"serviceId",environment,key,"normalizedKey","encryptedValue",position,"updatedAt")
      VALUES ($1,$2,'DEVELOPMENT','FIXTURE','FIXTURE',$3,0,now())`,
      [variable, service, ciphertext]
    )
  } finally {
    await db.end()
  }

  const base = {
    packageRoot: runtimeRoot,
    manifestSha256,
    installationId: id,
    runtimeRoot: installed,
    endpoint: {
      host: "localhost",
      port: primary.port,
      database: name,
      tls: "verify-full",
      caSha256: null,
    },
    username: primary.user,
    password: primary.password,
    caSource: caFile,
  }
  const verifyRequest = {
    operation: "verify",
    packageRoot: runtimeRoot,
    manifestSha256,
  }
  function call(request) {
    return new Promise((resolve, reject) => {
      const child = spawn(helper, ["--test-config", fixture], {
        env: {
          ...inheritedEnv,
          DATABASE_URL: "invalid-configuration-canary",
          DEVSTATION_ENV_ENCRYPTION_KEY: "invalid-credential-canary",
          PGSSLMODE: "disable",
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      })
      let safe = "",
        diagnostic = ""
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        safe += chunk
      })
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        diagnostic += chunk
      })
      child.once("error", reject)
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error("Secure setup verification timed out."))
      }, 65_000)
      child.stdin.on("error", reject)
      child.stdin.end(JSON.stringify(request) + "\n")
      child.once("close", () => {
        clearTimeout(timer)
        try {
          for (const secret of [
            environmentKey,
            wrongKey,
            primary.password,
            ciphertext,
          ]) {
            assert(
              !safe.includes(secret) && !diagnostic.includes(secret),
              "Secret found in setup output"
            )
          }
          assert.equal(diagnostic, "")
          resolve(JSON.parse(safe))
        } catch (error) {
          reject(error)
        }
      })
    })
  }
  const started = performance.now()
  try {
    const preview = await call({ operation: "preview", ...base })
    assert(preview.ok && preview.state === "preview", JSON.stringify(preview))
    assert.equal(preview.classification, "compatible")
    const configure = {
      operation: "configure",
      ...base,
      confirmation: preview.confirmation,
    }
    assert.equal(
      (await call({ ...configure, keyImport: null })).code,
      "DB_ENVIRONMENT_KEY_REQUIRED"
    )
    assert.equal(
      (
        await call({
          ...configure,
          keyImport: { mode: "provided", key: wrongKey },
        })
      ).code,
      "DB_ENVIRONMENT_KEY_INVALID"
    )

    const approved = {
      ...configure,
      keyImport: { mode: "provided", key: environmentKey },
    }
    const concurrent = await Promise.all([call(approved), call(approved)])
    const verified = concurrent.find((result) => result.ok)
    assert(verified, JSON.stringify(concurrent))
    for (const result of concurrent)
      assert(
        result.ok || result.code === "CONFIGURATION_BUSY",
        JSON.stringify(result)
      )
    assert.equal(verified.state, "configuration-prepared")
    assert.equal(verified.database.selection.database, name)
    const generation = join(
      config,
      "gen-" + verified.generation.replaceAll("-", "")
    )
    const registration = join(generation, "installation.json")
    const protectedPath = join(generation, "secrets.bin")
    const [metadata, protectedSecret, checkpoint, selector] = await Promise.all(
      [registration, protectedPath, journal, current].map((path) =>
        readFile(path)
      )
    )
    assert.equal(JSON.parse(checkpoint).stage, "complete")
    for (const bytes of [metadata, protectedSecret, checkpoint, selector]) {
      for (const secret of [environmentKey, primary.password, ciphertext])
        assert(!bytes.includes(secret))
    }
    assert.equal((await call(verifyRequest)).generation, verified.generation)
    assert.equal((await call(approved)).generation, verified.generation)
    assert.deepEqual(await readFile(protectedPath), protectedSecret)
    await mkdir(installed)
    const launcher = join(installed, "DevStation.exe")
    await copyFile(join(runtimeRoot, "DevStation.exe"), launcher)
    await new Promise((resolve, reject) => {
      const child = spawn(
        launcher,
        ["--validate-test-secure-config", fixture],
        {
          env: inheritedEnv,
          windowsHide: true,
          stdio: ["ignore", "ignore", "pipe"],
        }
      )
      let output = ""
      child.stderr.setEncoding("ascii").on("data", (text) => {
        output += text
      })
      child.once("error", reject)
      child.once("close", (code) => {
        try {
          assert.equal(code, 0)
          assert.match(output, /^DEVSTATION_LAUNCHER CONFIGURATION_VALID/)
          resolve()
        } catch (error) {
          reject(error)
        }
      })
    })

    // Uncommitted generations are invisible even if a previous attempt created part of a pair.
    const interrupted = join(config, "gen-" + randomUUID().replaceAll("-", ""))
    await mkdir(interrupted)
    await writeFile(join(interrupted, "installation.json"), metadata)
    assert.equal((await call(verifyRequest)).generation, verified.generation)
    await writeFile(
      current,
      JSON.stringify({ schemaVersion: 2, generation: interrupted.slice(-32) })
    )
    assert.equal((await call(verifyRequest)).ok, false)
    await writeFile(current, selector)
    await writeFile(protectedPath, Buffer.from("corrupt DPAPI fixture"))
    assert.equal((await call(verifyRequest)).ok, false)
    assert.equal((await call(approved)).ok, false)
    assert.equal(
      (await readFile(protectedPath)).toString(),
      "corrupt DPAPI fixture"
    )
    await writeFile(protectedPath, protectedSecret)
    const parsed = JSON.parse(metadata)
    for (const change of [
      { installationId: randomUUID() },
      { unexpected: true },
      { webPort: parsed.daemonPort },
    ]) {
      await writeFile(registration, JSON.stringify({ ...parsed, ...change }))
      assert.equal((await call(verifyRequest)).ok, false)
    }
    await writeFile(registration, metadata)
    const widen = (allow) =>
      run(
        join(system32, "icacls.exe"),
        [
          registration,
          ...(allow ? ["/grant", "*S-1-1-0:(R)"] : ["/remove:g", "*S-1-1-0"]),
        ],
        { env: inheritedEnv, capture: true, timeout: 15_000 }
      )
    await widen(true)
    try {
      assert.equal((await call(verifyRequest)).code, "UNSAFE_CONFIG_PATH")
    } finally {
      await widen(false)
    }
    const saved = generation + "-saved"
    await rename(generation, saved)
    try {
      await symlink(saved, generation, "junction")
      assert.equal((await call(verifyRequest)).ok, false)
    } finally {
      if (
        await lstat(generation).then(
          () => true,
          () => false
        )
      )
        await rm(generation)
      await rename(saved, generation)
    }
    assert.equal((await call(verifyRequest)).generation, verified.generation)
    const recheck = await database(name)
    try {
      const result = await recheck.query(
        'SELECT "encryptedValue" FROM public."ServiceEnvironmentVariable" WHERE id=$1',
        [variable]
      )
      assert.equal(result.rows[0].encryptedValue, ciphertext)
    } finally {
      await recheck.end()
    }
    await admin.query(
      "COMMENT ON DATABASE secure_target IS 'replaced fixture marker'"
    )
    assert.equal(
      (await call(verifyRequest)).code,
      "DB_DATABASE_IDENTITY_MISMATCH"
    )
    console.log(
      `secure DPAPI setup, adoption, concurrent lease, interrupted generations, and mismatch checks passed in ${Math.round(performance.now() - started)} ms`
    )
  } finally {
    for (const path of [root, installed]) {
      const resolved = await realpath(path).catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (resolved) {
        assert.equal(resolved, path)
        await rm(path, { recursive: true, maxRetries: 3 })
      }
      assert.equal(
        await lstat(path).then(
          () => true,
          () => false
        ),
        false
      )
    }
  }
}
