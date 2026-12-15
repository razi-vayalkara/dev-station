import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { powershell, run } from "./windows-package-process.mjs"

function peContent(bytes, signed, originalSize) {
  assert.equal(bytes.readUInt16LE(0), 0x5a4d)
  const pe = bytes.readUInt32LE(0x3c)
  assert.equal(bytes.readUInt32LE(pe), 0x4550)
  const optional = pe + 24
  const magic = bytes.readUInt16LE(optional)
  assert([0x10b, 0x20b].includes(magic), "Unsupported PE optional header")
  const checksum = optional + 64
  const certificate = optional + (magic === 0x20b ? 112 : 96) + 32
  const start = bytes.readUInt32LE(certificate)
  const size = bytes.readUInt32LE(certificate + 4)
  if (signed) {
    assert.equal(start, Math.ceil(originalSize / 8) * 8)
    assert(
      size > 8 && start + size === bytes.length,
      "Invalid PE certificate table"
    )
    assert(bytes.subarray(originalSize, start).every((byte) => byte === 0))
  } else {
    assert(start === 0 && size === 0, "Expected an unsigned PE input")
  }
  bytes.fill(0, checksum, checksum + 4)
  bytes.fill(0, certificate, certificate + 8)
  return createHash("sha256")
    .update(bytes.subarray(0, originalSize ?? bytes.length))
    .digest("hex")
}

export async function verifyAuthenticode(path, { certificateSha256, sandbox }) {
  assert.match(certificateSha256, /^[a-f0-9]{64}$/)
  const result = JSON.parse(
    await run(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          "Import-Module -Name (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')",
          "$s = Get-AuthenticodeSignature -LiteralPath $env:DEVSTATION_SIGN_FILE",
          "if ($s.Status -ne 'Valid' -or $s.SignatureType -ne 'Authenticode') { throw 'Invalid embedded Authenticode signature' }",
          "$sha = [Security.Cryptography.SHA256]::Create()",
          "[ordered]@{ certificateSha256 = ([BitConverter]::ToString($sha.ComputeHash($s.SignerCertificate.RawData))).Replace('-', '').ToLowerInvariant(); publisher = $s.SignerCertificate.Subject; timestamped = $null -ne $s.TimeStamperCertificate } | ConvertTo-Json -Compress",
        ].join("; "),
      ],
      {
        env: { ...process.env, DEVSTATION_SIGN_FILE: path },
        capture: true,
        timeout: 60_000,
      }
    )
  )
  assert.equal(
    result.certificateSha256,
    certificateSha256,
    "Unexpected Authenticode signer"
  )
  assert(
    sandbox || result.timestamped,
    "A trusted Authenticode timestamp is required"
  )
  return result
}

export async function signAuthenticode(path, { adapter, ...policy }) {
  assert(
    isAbsolute(adapter),
    "An absolute trusted Authenticode adapter is required"
  )
  const before = await readFile(path)
  const originalDigest = peContent(before, false)
  await run(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      adapter,
      "-Path",
      path,
    ],
    { timeout: 300_000 }
  )
  assert.equal(
    peContent(await readFile(path), true, before.length),
    originalDigest,
    "Signing changed PE content outside the signature fields"
  )
  return verifyAuthenticode(path, policy)
}
