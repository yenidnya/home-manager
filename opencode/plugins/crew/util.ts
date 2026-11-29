/** Small value helpers shared by the crew modules. */

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

export function stamp() {
  return new Date().toISOString().slice(0, 16).replace("T", " ")
}
