import assert from "node:assert/strict"
import test from "node:test"
import { resolveAlistEndpoint, resolveHealthApiBase } from "./config.js"

test("resolves external HTTPS endpoints on Cloudflare Pages", () => {
  const loc = { protocol: "https:", hostname: "notes.melyi.uk", port: "", origin: "https://notes.melyi.uk", search: "" }
  assert.equal(resolveAlistEndpoint("auto", loc), "https://melyi.uk:8089/alist")
  assert.equal(resolveHealthApiBase("auto", loc), "https://melyi.uk:8089/health/v1")
})

test("resolves same-origin endpoints on NUC HTTPS and LAN HTTP", () => {
  const nucHttps = { protocol: "https:", hostname: "melyi.uk", port: "8089", origin: "https://melyi.uk:8089", search: "" }
  assert.equal(resolveHealthApiBase("auto", nucHttps), "https://melyi.uk:8089/health/v1")

  const lanHttp = { protocol: "http:", hostname: "10.0.0.85", port: "8088", origin: "http://10.0.0.85:8088", search: "" }
  assert.equal(resolveHealthApiBase("auto", lanHttp), "http://10.0.0.85:8088/health/v1")
  assert.equal(resolveAlistEndpoint("lan", lanHttp), "http://10.0.0.85:8088/alist")
})

test("supports safe local dev override via ?api=", () => {
  const dev = { protocol: "http:", hostname: "127.0.0.1", port: "8766", origin: "http://127.0.0.1:8766", search: "?api=http://127.0.0.1:8792" }
  assert.equal(resolveHealthApiBase("auto", dev), "http://127.0.0.1:8792/health/v1")
})
