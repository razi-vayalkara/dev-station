import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { dirname, isAbsolute, join, parse, resolve } from "node:path"

const host = "127.0.0.1"
const adminRole = "devstation_ci_admin"
const clusterPrefix = "devstation-ci-pg-"

// The runner also defines PGDATA for its system service. Use only explicit
// job-local paths and connection parameters, including when run locally.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^PG/i.test(name))
)

function pgTool(name) {
  const bin = process.env.PGBIN
  if (!bin || !isAbsolute(bin))
    throw new Error("PGBIN must name an absolute PostgreSQL bin directory.")
  const path = join(bin, `${name}.exe`)
  if (!existsSync(path)) throw new Error(`Missing PostgreSQL tool ${path}.`)
  return path
}

function run(tool, args, options = {}) {
  return spawnSync(pgTool(tool), args, {
    encoding: "utf8",
    env: cleanEnv,
    timeout: 15_000,
    windowsHide: true,
    ...options,
  })
}

function checked(tool, args, options) {
  const result = run(tool, args, options)
  if (result.status !== 0) {
    const reason = result.error?.code ?? result.signal ?? result.status
    // psql input can contain generated passwords. Keep its raw output out of logs.
    const output =
      tool === "psql"
        ? ""
        : ` ${result.stderr?.trim() || result.stdout?.trim() || ""}`
    throw new Error(`${tool} ${args[0]} failed (${reason}).${output}`)
  }
  return result.stdout?.trim()
}

function runnerTemp() {
  const temp = process.env.RUNNER_TEMP
  if (!temp || !isAbsolute(temp))
    throw new Error("RUNNER_TEMP must name an absolute temporary directory.")
  return realpathSync(temp)
}

async function freeLoopbackPort() {
  const server = createServer()
  return new Promise((resolvePort, reject) => {
    server.once("error", reject)
    server.listen(0, host, () => {
      const { port } = server.address()
      server.close((error) => (error ? reject(error) : resolvePort(port)))
    })
  })
}

function connect(port, database, user, password, sql) {
  return checked(
    "psql",
    [
      "--no-psqlrc",
      "--no-password",
      "--no-align",
      "--tuples-only",
      "--quiet",
      "--set=ON_ERROR_STOP=1",
      "--host",
      host,
      "--port",
      String(port),
      "--dbname",
      database,
      "--username",
      user,
    ],
    {
      input: sql,
      env: { ...cleanEnv, PGPASSWORD: password, PGCONNECT_TIMEOUT: "5" },
    }
  )
}

function mask(value) {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${value}`)
}

function tempSubdirectory(path) {
  const absolute = resolve(path)
  if (
    dirname(absolute) !== runnerTemp() ||
    !/^devstation-ci-pg-[A-Za-z0-9]{6}$/.test(parse(absolute).base)
  ) {
    throw new Error(
      "Refusing to clean up a path outside the CI PostgreSQL directory."
    )
  }
  if (!existsSync(absolute)) return
  if (
    !lstatSync(absolute).isDirectory() ||
    realpathSync(absolute) !== absolute
  ) {
    throw new Error(
      "Refusing to clean up a redirected CI PostgreSQL directory."
    )
  }
  return absolute
}

function stop(path) {
  if (!path) return
  const directory = tempSubdirectory(path)
  if (!directory) return
  const data = join(directory, "data")
  if (existsSync(data)) {
    if (!lstatSync(data).isDirectory() || realpathSync(data) !== data) {
      throw new Error(
        "Refusing to stop a redirected CI PostgreSQL data directory."
      )
    }
    if (existsSync(join(data, "PG_VERSION"))) {
      const status = run("pg_ctl", ["status", "-D", data])
      if (status.status === 0) {
        checked(
          "pg_ctl",
          ["stop", "-D", data, "-m", "fast", "-w", "-t", "30"],
          { timeout: 35_000 }
        )
      } else if (status.status !== 3) {
        throw new Error("Could not establish the CI PostgreSQL server status.")
      }
      if (
        run("pg_ctl", ["status", "-D", data]).status !== 3 ||
        existsSync(join(data, "postmaster.pid"))
      ) {
        throw new Error("CI PostgreSQL shutdown could not be verified.")
      }
    }
  }
  rmSync(directory, { recursive: true, maxRetries: 3, retryDelay: 250 })
  console.log("Stopped and removed the isolated PostgreSQL cluster.")
}

async function start() {
  const envFile = process.env.GITHUB_ENV
  if (!envFile)
    throw new Error("GITHUB_ENV must point to the step environment file.")
  const major = process.env.CI_POSTGRES_MAJOR ?? "17"
  for (const tool of ["initdb", "pg_ctl", "postgres", "psql"]) {
    const toolVersion = checked(tool, ["--version"])
    if (toolVersion.match(/\(PostgreSQL\) (\d+)\./)?.[1] !== major) {
      throw new Error(
        `Expected PostgreSQL ${major} at ${pgTool(tool)}, found ${toolVersion}.`
      )
    }
  }
  console.log(`Verified PostgreSQL ${major} tools in ${process.env.PGBIN}.`)

  const port = await freeLoopbackPort()
  const directory = mkdtempSync(join(runnerTemp(), clusterPrefix))
  const data = join(directory, "data")
  const passwordFile = join(directory, "init-password")
  const adminPassword = randomBytes(32).toString("hex")
  try {
    mask(adminPassword)
    appendFileSync(envFile, `CI_POSTGRES_DIR=${directory}\n`)
    writeFileSync(passwordFile, `${adminPassword}\n`, { flag: "wx" })
    try {
      checked(
        "initdb",
        [
          "-D",
          data,
          "--username",
          adminRole,
          "--pwfile",
          passwordFile,
          "--auth=scram-sha-256",
          "--encoding=UTF8",
          "--no-locale",
        ],
        { timeout: 60_000 }
      )
    } finally {
      rmSync(passwordFile, { force: true })
    }
    checked(
      "pg_ctl",
      [
        "start",
        "-D",
        data,
        "-l",
        join(directory, "postgres.log"),
        "-w",
        "-t",
        "60",
        "-o",
        `-h ${host} -p ${port} -c password_encryption=scram-sha-256`,
      ],
      // Windows postgres can inherit pg_ctl's handles even when -l is set.
      // Pipes would keep spawnSync waiting after pg_ctl exits.
      { timeout: 65_000, stdio: "ignore" }
    )

    const actualData = connect(
      port,
      "postgres",
      adminRole,
      adminPassword,
      "SHOW data_directory;"
    )
    if (realpathSync(actualData) !== realpathSync(data))
      throw new Error("PostgreSQL cluster identity mismatch.")

    const env = {
      DAEMON_AUTH_TOKEN: randomBytes(32).toString("base64url"),
      DEVSTATION_ENV_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    }
    for (const secret of Object.values(env)) mask(secret)
    for (const [key, database] of [
      ["DATABASE_URL", "devstation"],
      ["TEST_DATABASE_URL", "devstation_test"],
    ]) {
      const role = `${database}_ci`
      const password = randomBytes(32).toString("hex")
      mask(password)
      connect(
        port,
        "postgres",
        adminRole,
        adminPassword,
        `
        CREATE ROLE ${role} LOGIN PASSWORD '${password}';
        CREATE DATABASE ${database} OWNER ${role};
        REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC;
      `
      )
      const url = new URL(
        `postgresql://${host}:${port}/${database}?schema=public`
      )
      url.username = role
      url.password = password
      env[key] = url.href
      mask(env[key])
    }
    for (const key of ["DATABASE_URL", "TEST_DATABASE_URL"]) {
      const url = new URL(env[key])
      const database = url.pathname.slice(1)
      const otherDatabase =
        database === "devstation" ? "devstation_test" : "devstation"
      const identity = connect(
        port,
        database,
        url.username,
        url.password,
        `
        SELECT current_database(), current_user, has_database_privilege('${otherDatabase}', 'CONNECT');
      `
      )
      if (identity !== `${database}|${url.username}|f`)
        throw new Error(`Database isolation check failed for ${key}.`)
    }
    appendFileSync(
      envFile,
      Object.entries(env)
        .map(([key, value]) => `${key}=${value}\n`)
        .join("")
    )
    console.log(
      "Verified separate devstation and devstation_test databases on the job-local cluster."
    )
  } catch (error) {
    try {
      stop(directory)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "PostgreSQL startup and cleanup both failed."
      )
    }
    throw error
  }
}

if (process.platform !== "win32")
  throw new Error("CI PostgreSQL provisioning requires Windows.")
switch (process.argv[2]) {
  case "start":
    await start()
    break
  case "stop":
    stop(process.env.CI_POSTGRES_DIR)
    break
  default:
    throw new Error("Use ci-postgresql.mjs start or stop.")
}
