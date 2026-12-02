import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

export class EnvironmentKeyError extends Error {
  constructor() {
    super(
      "Environment encryption is not configured or cannot decrypt stored values."
    )
  }
}

function key(): Buffer {
  const encoded = process.env.DEVSTATION_ENV_ENCRYPTION_KEY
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
  payload: string
): string {
  try {
    const [version, nonce, tag, ciphertext, extra] = payload.split(":")
    if (version !== "v1" || extra !== undefined)
      throw new Error("Invalid payload")
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key(),
      Buffer.from(nonce, "base64")
    )
    decipher.setAAD(associatedData(serviceId, environment, id, name))
    decipher.setAuthTag(Buffer.from(tag, "base64"))
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8")
  } catch {
    throw new EnvironmentKeyError()
  }
}
