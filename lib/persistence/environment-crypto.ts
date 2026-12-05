import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

export class EnvironmentKeyError extends Error {
  constructor() {
    super(
      "Environment encryption is not configured or cannot decrypt stored values."
    )
  }
}

function key(encoded = process.env.DEVSTATION_ENV_ENCRYPTION_KEY): Buffer {
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded))
    throw new EnvironmentKeyError()
  const bytes = Buffer.from(encoded, "base64")
  if (bytes.length !== 32 || bytes.toString("base64") !== encoded)
    throw new EnvironmentKeyError()
  return bytes
}

function associatedData(
  serviceId: string,
  environment: string,
  id: string,
  name: string
): Buffer {
  return Buffer.from(
    JSON.stringify([serviceId, environment, id, name.toUpperCase()])
  )
}

export function encryptEnvironmentValue(
  serviceId: string,
  environment: string,
  id: string,
  name: string,
  value: string
): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key(), nonce)
  cipher.setAAD(associatedData(serviceId, environment, id, name))
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ])
  return `v1:${nonce.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`
}

export function decryptEnvironmentValue(
  serviceId: string,
  environment: string,
  id: string,
  name: string,
  payload: string,
  suppliedKey?: string
): string {
  const clear = decryptEnvironmentBytes(
    serviceId,
    environment,
    id,
    name,
    payload,
    suppliedKey
  )
  try {
    return clear.toString("utf8")
  } finally {
    clear.fill(0)
  }
}

export function verifyEnvironmentValue(
  serviceId: string,
  environment: string,
  id: string,
  name: string,
  payload: string,
  suppliedKey: string
) {
  decryptEnvironmentBytes(
    serviceId,
    environment,
    id,
    name,
    payload,
    suppliedKey
  ).fill(0)
}

function decryptEnvironmentBytes(
  serviceId: string,
  environment: string,
  id: string,
  name: string,
  payload: string,
  suppliedKey?: string
): Buffer {
  let secret: Buffer | undefined
  let partial: Buffer | undefined
  let final: Buffer | undefined
  try {
    const [version, nonce, tag, ciphertext, extra] = payload.split(":")
    if (version !== "v1" || extra !== undefined)
      throw new Error("Invalid payload")
    secret = key(suppliedKey)
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      Buffer.from(nonce, "base64"),
      { authTagLength: 16 }
    )
    decipher.setAAD(associatedData(serviceId, environment, id, name))
    decipher.setAuthTag(Buffer.from(tag, "base64"))
    partial = decipher.update(Buffer.from(ciphertext, "base64"))
    final = decipher.final()
    return Buffer.concat([partial, final])
  } catch {
    throw new EnvironmentKeyError()
  } finally {
    secret?.fill(0)
    partial?.fill(0)
    final?.fill(0)
  }
}
