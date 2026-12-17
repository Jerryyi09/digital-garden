import { test } from "node:test"
import assert from "node:assert/strict"
import { ROOT, resolveEndpoint, isWithinRoot, mediaUrl, trackId, hasTrackMetadata, findProgressRecord, showBookOverview, findGuideInPages } from "./config.js"

test("guide lookup scans later pages and stops after cancellation or the last page", async () => {
  const audio = Array.from({ length: 50 }, (_, i) => ({ name: `Chapter ${i}.mp3`, is_dir: false }))
  let calls = 0
  const fetchPage = async page => { calls++; return { content: page === 1 ? audio : [{ name: "guide.html", is_dir: false }], total: 51 } }
  assert.equal((await findGuideInPages(fetchPage)).name, "guide.html")
  assert.equal(calls, 2)
  calls = 0
  assert.equal(await findGuideInPages(async () => ({ content: audio, total: 50 })), null)
  assert.equal(await findGuideInPages(fetchPage, () => false), null)
  assert.equal(calls, 0)
  let current = true
  assert.equal(await findGuideInPages(async () => { current = false; return { content: [{ name: "guide.html" }] } }, () => current), null)
})

function location(origin) {
  const url = new URL(origin)
  return { origin: url.origin, protocol: url.protocol, hostname: url.hostname }
}

test("Cloudflare uses the public HTTPS library, not a private address", () => {
  assert.equal(resolveEndpoint("auto", location("https://notes.melyi.uk")), "https://melyi.uk:8089/alist")
})

test("NUC HTTP and HTTPS keep their own origin and mapped port", () => {
  assert.equal(resolveEndpoint("auto", location("http://10.0.0.85:8088")), "http://10.0.0.85:8088/alist")
  assert.equal(resolveEndpoint("auto", location("https://melyi.uk")), "https://melyi.uk:8089/alist")
  assert.equal(resolveEndpoint("auto", location("https://melyi.uk:8089")), "https://melyi.uk:8089/alist")
})

test("HTTPS cannot select an insecure LAN endpoint, safely falls back to external HTTPS", () => {
  assert.equal(resolveEndpoint("lan", location("https://notes.melyi.uk")), "https://melyi.uk:8089/alist")
})

test("library path checks reject siblings and traversal", () => {
  assert.ok(isWithinRoot(`${ROOT}/历史/第1节.m4b`))
  for (const path of [`${ROOT}备份/file.mp3`, `${ROOT}/../private`, "/", null]) {
    assert.equal(isWithinRoot(path), false)
  }
})

test("signed URL preserves Chinese, spaces, hash and reserved filename characters", () => {
  const path = `${ROOT}/文学/A #?%& 01.m4b`
  const url = new URL(mediaUrl("https://melyi.uk:8089/alist", { path }, "abc:1+/="))
  assert.equal(decodeURIComponent(url.pathname), `/alist/d${path}`)
  assert.equal(url.searchParams.get("sign"), "abc:1+/=")
  assert.equal(url.hash, "")
  assert.throws(() => mediaUrl("https://melyi.uk:8089/alist", { path: "/secret/file.mp3" }, "abc"))
})

test("replacing a file creates a different progress identity", () => {
  const track = { path: `${ROOT}/book.mp3`, size: 100, modified: "2026-10-18" }
  assert.notEqual(trackId(track), trackId({ ...track, size: 200 }))
  assert.notEqual(trackId(track), trackId({ ...track, modified: "2026-10-19" }))
})

test("findProgressRecord recovers path-matched progress when metadata is missing without breaking file replacement", () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const fullTrack = { path, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  const saved = {
    account: "yjn",
    id: trackId(fullTrack),
    track: fullTrack,
    position: 2886.75,
    updatedAt: 200,
  }
  const otherAccount = { ...saved, account: "bob", position: 99 }
  // Search result omits size & modified: must still find yjn's record, never bob's
  assert.equal(findProgressRecord([otherAccount, saved], "yjn", { path, name: "Robert Pool - Peak.mp3", is_dir: false })?.position, 2886.75)
  // Replaced file with different size/modified must NOT reuse old progress
  assert.equal(findProgressRecord([saved], "yjn", { path, size: 300000000, modified: "2026-12-01" }), undefined)
  // Legacy record saved without metadata is recovered when playing full-metadata track if no exact match exists
  const legacyNoMeta = { account: "yjn", id: trackId({ path }), track: { path, name: "Peak.mp3" }, position: 420, updatedAt: 100 }
  assert.equal(findProgressRecord([legacyNoMeta], "yjn", fullTrack)?.position, 420)
  // Exact match always wins over legacy fallback
  assert.equal(findProgressRecord([legacyNoMeta, saved], "yjn", fullTrack)?.position, 2886.75)
})

test("readalong paths remain strictly within library root", () => {
  const manifestPath = `${ROOT}/心智成长/The Power of Habit - Charles Duhigg/readalong/readalong.manifest.json`
  assert.ok(isWithinRoot(manifestPath))
  assert.equal(isWithinRoot(`${ROOT}/../readalong.manifest.json`), false)
})

test("production resolver reports unmapped intro and outro honestly", async () => {
  const { resolvePlaybackSegment, SYNC_STATE } = await import("./readalong-sync.js")
  const timeline = [
    { start: 16.908, end: 22.588, fragment: "seg1" },
    { start: 22.588, end: 26.788, fragment: "seg2" },
    { start: 26.788, end: 27.748, fragment: "seg3" },
  ]
  assert.equal(resolvePlaybackSegment(timeline, 10).state, SYNC_STATE.BEFORE_START)
  assert.equal(resolvePlaybackSegment(timeline, 18).segment.fragment, "seg1")
  assert.equal(resolvePlaybackSegment(timeline, 22.588).segment.fragment, "seg2")
  assert.equal(resolvePlaybackSegment(timeline, 27).segment.fragment, "seg3")
  assert.equal(resolvePlaybackSegment(timeline, 50).state, SYNC_STATE.AFTER_END)
  assert.equal(resolvePlaybackSegment(timeline, 50).segment, null)
})

test("book overview supports direct audio and metadata-only multivolume folders", () => {
  const book = `${ROOT}/心智成长/心流`
  const volumes = [{ is_dir: true }]
  assert.equal(showBookOverview(book, volumes, true, true, ""), true)
  assert.equal(showBookOverview(`${ROOT}/心智成长/Great Mental Models`, volumes, true, false, ""), true)
  assert.equal(showBookOverview(book, volumes, false, true, ""), true)
  assert.equal(showBookOverview(book, volumes, false, false, "A summary"), true)
  assert.equal(showBookOverview(book, [{ is_dir: false }], false, false, ""), true)
  assert.equal(showBookOverview(`${ROOT}/心智成长`, volumes, false, false, ""), false)
  assert.equal(showBookOverview(ROOT, [{ is_dir: false }], true, true, "summary"), false)
})
