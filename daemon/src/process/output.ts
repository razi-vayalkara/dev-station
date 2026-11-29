export class BoundedOutput {
  private value = ""

  constructor(private readonly maxBytes = 16 * 1024) {}

  append(chunk: Uint8Array | string): void {
    this.value += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    const bytes = Buffer.byteLength(this.value)
    if (bytes <= this.maxBytes) return
    const buffer = Buffer.from(this.value)
    this.value = buffer.subarray(buffer.length - this.maxBytes).toString("utf8")
  }

  text(): string {
    return this.value
  }
}
