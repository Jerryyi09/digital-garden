import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import vm from "node:vm"
import { ROOT, trackId, hasTrackMetadata, findProgressRecord, mediaUrl } from "./config.js"

const app = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8")
const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)))

function makeHarness(overrides = {}) {
  const listeners = new Map()
  let currentTimeValue = 0
  let seekingValue = false
  const audio = {
    duration: 36016.82,
    playbackRate: 1,
    paused: true,
    ended: false,
    src: "",
    get currentTime() { return currentTimeValue },
    set currentTime(val) {
      if (audio.onSetCurrentTime) audio.onSetCurrentTime(val)
      else currentTimeValue = val
    },
    get seeking() { return seekingValue },
    set seeking(val) { seekingValue = val },
    setRawCurrentTime(val) { currentTimeValue = val },
    load() {},
    play() { return Promise.resolve() },
    pause() { audio.paused = true },
    addEventListener(name, fn) {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
    },
    emit(name) {
      for (const fn of listeners.get(name) || []) fn()
    },
  }
  const nodes = new Map()
  const el = () => ({ textContent: "", style: {}, hidden: true, value: "", disabled: false, classList: { add() {}, remove() {}, toggle() {} } })
  const storage = new Map()
  const savedCalls = []
  const userSyncCalls = []

  const code = [
    slice("async function openDatabase()", "function persist(record)"),
    slice("function persist(record)", "async function startUserSync()"),
    slice("function saveProgress(completed = audio.ended)", "async function api(route"),
    slice("async function loadTrack(track, preparedUrl)", "async function ensureCurrentLoaded"),
    slice("function finishPositionRestore(target)", "function nextTrack()"),
    slice("// Audio Element Events", "audio.addEventListener(\"timeupdate\""),
  ].join("\n")

  const context = vm.createContext({
    console,
    Date,
    Math,
    JSON,
    Promise,
    Number,
    Set,
    Array,
    Map,
    document: { querySelector: () => null, addEventListener() {} },
    ROOT,
    AUDIO: /\.(mp3|m4a|m4b)$/i,
    JOURNAL: "garden-listen-journal-v1",
    endpoint: "https://melyi.uk:8089/alist",
    prefs: { speed: 1 },
    navigator: { onLine: true },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, v),
    },
    read: (s, k, fb) => { try { return JSON.parse(s.getItem(k)) ?? fb } catch { return fb } },
    write: (s, k, v) => { s.setItem(k, JSON.stringify(v)); return true },
    $: (id) => { if (!nodes.has(id)) nodes.set(id, el()); return nodes.get(id) },
    audio,
    account: () => "yjn",
    isWithinRoot: (p) => typeof p === "string" && p.startsWith(`${ROOT}/`),
    trackId,
    hasTrackMetadata,
    findProgressRecord,
    mediaUrl,
    durationText: (s) => `${Math.floor(s)}s`,
    invalidateReadalong() {},
    updatePlayButtonUI() {},
    resolveBookCoverPath: () => "",
    getSignedCoverUrl: async () => "",
    playAudio() { audio.paused = false },
    prepareNext: async () => "end",
    setupReadalong() {},
    setupPdf() {},
    setupGuide() {},
    renderDrawerTrackList() {},
    syncReadalong() {},
    readalongActive: false,
    directoryPassword: "",
    offlineOwner: "",
    offlineLibrary: null,
    offlineBrowsing: false,
    storesReady: Promise.resolve(),
    databaseLoaded: true,
    syncStoreLoaded: true,
    initialSyncCompleted: true,
    syncStore: null,
    syncAccount: "yjn",
    userSync: {
      save: async (kind, id, val) => {
        userSyncCalls.push({ kind, id, val: structuredClone(val) })
        return val
      },
    },
    scheduleUserSync() {},
    db: null,
    records: [],
    current: null,
    currentBookFolder: "",
    ready: false,
    pendingPosition: null,
    pendingRestoreAttempted: null,
    userExplicitSeek: false,
    lastSave: 0,
    playRequest: 0,
    nextPreparation: null,
    preparedNext: null,
    api: async () => ({ sign: "s1", size: 288232070, modified: "2026-10-18T10:06:28+08:00" }),
    stream: async () => "https://remote/stream.mp3",
    indexedDB: { open: () => ({}) },
    ...overrides,
  })
  vm.runInContext(code, context)
  // Wrap persist to observe writes cleanly
  const origPersist = context.persist
  context.persist = (r) => { savedCalls.push(structuredClone(r)); return origPersist(r) }
  return { context, audio, nodes, storage, savedCalls, userSyncCalls }
}

test("WebKit silent clamp at loadedmetadata keeps pendingPosition and refuses to overwrite with 0s", async () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const track = { path, name: "Robert Pool - Peak.mp3", is_dir: false, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  const existing = { key: JSON.stringify(["yjn", trackId(track)]), account: "yjn", id: trackId(track), track, position: 2886.75, duration: 36016.82, completed: false, updatedAt: 1000, speed: 1 }
  const h = makeHarness({ records: [existing] })

  // Simulate iOS WebKit: on loadedmetadata, setting currentTime silently clamps to 0;
  // on canplay, seeking becomes async and lands at target only when seeked fires.
  let stage = "early"
  h.audio.onSetCurrentTime = (val) => {
    if (stage === "early") {
      h.audio.setRawCurrentTime(0)
      h.audio.seeking = false
    } else {
      h.audio.seeking = true
      h.audio.setRawCurrentTime(val)
    }
  }

  await h.context.loadTrack(track)
  assert.equal(Math.floor(h.context.pendingPosition), 2883)

  h.audio.emit("loadedmetadata")
  assert.equal(h.context.ready, false, "must stay not ready when WebKit clamped currentTime back to 0")
  assert.notEqual(h.context.pendingPosition, null, "must keep pendingPosition for retry")

  // Simulate 3s playing from 0 before seek succeeds: saveProgress must refuse to overwrite 2886.75s
  h.audio.setRawCurrentTime(3.2)
  h.context.saveProgress()
  assert.equal(h.userSyncCalls.length, 0, "must not overwrite server progress with 3.2s")

  // Now canplay fires and async seek succeeds
  stage = "canplay"
  h.audio.emit("canplay")
  assert.equal(h.context.ready, false, "wait for seeked while audio.seeking is true")
  h.audio.seeking = false
  h.audio.emit("seeked")
  assert.equal(h.context.ready, true)
  assert.equal(h.context.pendingPosition, null)
  assert.match(h.nodes.get("player-track-desc").textContent, /已续播/)

  h.context.saveProgress()
  assert.equal(h.userSyncCalls.length, 1)
  assert.ok(h.userSyncCalls[0].val.position >= 2883)
})

test("search-launched track enriches metadata from fs/get and preserves existing progress", async () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const fullTrack = { path, name: "Robert Pool - Peak.mp3", is_dir: false, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  const existing = { key: JSON.stringify(["yjn", trackId(fullTrack)]), account: "yjn", id: trackId(fullTrack), track: fullTrack, position: 2886.75, duration: 36016.82, completed: false, updatedAt: 1000, speed: 1 }
  const h = makeHarness({ records: [existing] })

  // Global search passes track without size/modified
  await h.context.loadTrack({ path, name: "Robert Pool - Peak.mp3", is_dir: false })
  assert.equal(Math.floor(h.context.pendingPosition), 2883)
  assert.equal(h.context.current.size, 288232070)
  assert.equal(h.context.current.modified, "2026-10-18T10:06:28+08:00")
})

test("loadTrack waits for storesReady and falls back to syncStore when records lacked the entry", async () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const fullTrack = { path, name: "Robert Pool - Peak.mp3", is_dir: false, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  let resolveStores
  const storesReady = new Promise((r) => { resolveStores = r })
  const h = makeHarness({
    storesReady,
    records: [],
    syncStore: {
      list: async () => [{
        kind: "progress",
        id: path,
        revision: 1207,
        value: { track: fullTrack, position: 2886.75, duration: 36016.82, completed: false, updatedAt: 1000, speed: 1 },
      }],
    },
  })

  const loading = h.context.loadTrack(fullTrack)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.context.current, null, "loadTrack must wait for storesReady before initializing playback")
  resolveStores()
  await loading
  assert.equal(Math.floor(h.context.pendingPosition), 2883)
})

test("degraded startup without local stores refuses to overwrite remote progress with < 15s", () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const track = { path, name: "Robert Pool - Peak.mp3", is_dir: false, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  const h = makeHarness({
    databaseLoaded: false,
    syncStoreLoaded: false,
    initialSyncCompleted: false,
  })
  h.context.current = track
  h.context.ready = true
  h.context.pendingPosition = null
  h.audio.setRawCurrentTime(4)
  h.context.saveProgress()
  assert.equal(h.userSyncCalls.length, 0, "must not clobber remote progress with 4s when local stores failed to open")

  // Explicit user seek unlocks saving
  h.context.seek(120)
  h.context.saveProgress()
  assert.equal(h.userSyncCalls.length, 1)
  assert.equal(h.userSyncCalls[0].val.position, 120)
})

test("openDatabase does not let a pre-load lower position overwrite existing progress", async () => {
  const path = `${ROOT}/心智成长/刻意练习/Robert Pool - Peak.mp3`
  const track = { path, name: "Robert Pool - Peak.mp3", is_dir: false, size: 288232070, modified: "2026-10-18T10:06:28+08:00" }
  const id = trackId(track)
  const key = JSON.stringify(["yjn", id])
  const stored = [{ key, account: "yjn", id, track, position: 2886.75, duration: 36016.82, completed: false, updatedAt: 1000, speed: 1 }]
  const putRecords = []
  const fakeDb = {
    transaction: () => ({
      objectStore: () => ({
        getAll: () => {
          const req = {}
          queueMicrotask(() => req.onsuccess?.())
          Object.defineProperty(req, "result", { value: structuredClone(stored) })
          return req
        },
        put: (rec) => { putRecords.push(structuredClone(rec)) },
      }),
    }),
  }
  const h = makeHarness({
    records: [{ key, account: "yjn", id, track, position: 3.5, duration: 36016.82, completed: false, updatedAt: 2000, speed: 1 }],
    indexedDB: {
      open: () => {
        const req = { result: fakeDb }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
    },
  })
  await h.context.openDatabase()
  assert.equal(h.context.records[0].position, 2886.75)
  assert.equal(putRecords.length, 0)
})
