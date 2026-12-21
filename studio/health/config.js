export const EXTERNAL_ORIGIN = "https://melyi.uk:8089"
export const LAN_ORIGIN = "http://10.0.0.85:8088"

export function resolveBaseOrigin(mode = "auto", loc = window.location) {
  try {
    const qs = new URLSearchParams(loc.search || "")
    const override = qs.get("api")
    if (override && /^https?:\/\/(127\.0\.0\.1|localhost|10\.|192\.168\.|melyi\.uk)/i.test(override)) {
      return override.replace(/\/+$/, "")
    }
  } catch {
    /* ignore */
  }

  const isHttps = loc.protocol === "https:"
  const local = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(loc.hostname)

  if (mode === "external") return EXTERNAL_ORIGIN
  if (mode === "lan") {
    return isHttps ? EXTERNAL_ORIGIN : LAN_ORIGIN
  }
  if (local) return loc.origin
  if (loc.hostname === "melyi.uk") {
    const port = loc.port || "8089"
    return `${loc.protocol}//${loc.hostname}:${port}`
  }
  return EXTERNAL_ORIGIN
}

export function resolveAlistEndpoint(mode = "auto", loc = window.location) {
  return `${resolveBaseOrigin(mode, loc)}/alist`
}

export function resolveHealthApiBase(mode = "auto", loc = window.location) {
  return `${resolveBaseOrigin(mode, loc)}/health/v1`
}
