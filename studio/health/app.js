import { resolveAlistEndpoint, resolveHealthApiBase } from "./config.js"
import { mountInteractiveChart, renderSparkline } from "./charts.js"

const PREF_KEY = "garden-health-prefs-v1"
const AUTH_KEY = "garden-health-auth-v1"
const LISTEN_AUTH_KEY = "garden-listen-auth-v1"
const CACHE_PREFIX = "garden-health-snap-v1:"
const DEVICE_KEY = "garden-health-device"

const DEFAULT_TAGS = ["游泳", "控碳饮食", "餐后快走", "抗阻训练", "熬夜", "晚餐饮酒", "出差"]

function readStore(store, key, fallback) {
  try {
    const raw = store.getItem(key)
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}

function writeStore(store, key, val) {
  try {
    store.setItem(key, JSON.stringify(val))
  } catch {
    /* ignore quota errors */
  }
}

function removeStore(store, key) {
  try {
    store.removeItem(key)
  } catch {
    /* ignore */
  }
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function formatMarkdown(text) {
  const safe = esc(text || "")
  return safe
    .split(/\n{2,}/)
    .map((p) => {
      const html = p
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.+?)\*/g, "<em>$1</em>")
        .replace(/\n/g, "<br>")
      return `<p>${html}</p>`
    })
    .join("")
}

function todayIso() {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function shiftIsoDate(iso, deltaDays) {
  const parts = String(iso || todayIso()).split("-").map(Number)
  const dt = new Date(parts[0], (parts[1] || 1) - 1, parts[2] || 1)
  dt.setDate(dt.getDate() + deltaDays)
  const y = dt.getFullYear()
  const m = String(dt.getMonth() + 1).padStart(2, "0")
  const d = String(dt.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function formatIsoCN(iso) {
  const parts = String(iso || todayIso()).split("-").map(Number)
  const dt = new Date(parts[0], (parts[1] || 1) - 1, parts[2] || 1)
  const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
  return `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日 · ${days[dt.getDay()]}`
}

function formatDateCN(d = new Date()) {
  const days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
  return `${d.getMonth() + 1}月${d.getDate()}日 · ${days[d.getDay()]}`
}

function formatRelativeTime(ms) {
  if (!ms) return "尚未经 Apple Health 推送"
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 60) return "刚刚经 Apple Health 同步"
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前经 Apple Health 同步`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前经 Apple Health 同步`
  const dt = new Date(ms)
  return `${dt.getMonth() + 1}/${dt.getDate()} 经 Apple Health 同步`
}

let stableDevice = readStore(localStorage, DEVICE_KEY, "")
if (!stableDevice) {
  stableDevice = `garden-health-${Date.now()}-${Math.random().toString(36).slice(2)}`
  writeStore(localStorage, DEVICE_KEY, stableDevice)
}

const state = {
  prefs: readStore(localStorage, PREF_KEY, { mode: "auto", theme: "system", remember: true, username: "" }),
  auth: readStore(sessionStorage, AUTH_KEY, null) || readStore(localStorage, AUTH_KEY, null),
  snapshot: null,
  loading: false,
  syncError: "",
  activeTab: "today",
  diaryDate: todayIso(),
  diaryData: null,
  diaryLoading: false,
  quickLogDate: "",
  trendsMode: "labs", // 'labs' | 'daily'
  labCategory: "all", // 'all' | 'lipids' | 'glucose' | 'liver' | 'kidney' | 'imaging'
  labChartKey: "lipids", // 'lipids' | 'fpg' | 'ggt' | 'custom:<code>'
  lipidDetailCode: "LDL-C", // sub-selector when labChartKey === 'lipids'
  dailyRange: 14,
  dailyMetric: "glucose", // 'glucose' | 'bp' | 'weight'
  dailyListFilter: "all", // 'all' | 'glucose' | 'bp' | 'weight' | 'activity'
  clinicRole: "cardio", // 'cardio' | 'endo' | 'general'
  ocrDraft: null,
  ocrFile: null,
  mealPhoto: null,
  chatPending: false,
  viewerBlobUrl: null,
}

let toastTimer = null
let countdownTimer = null

function applyTheme() {
  const t = state.prefs.theme || "system"
  if (t === "light" || t === "dark") {
    document.documentElement.setAttribute("data-theme", t)
  } else {
    document.documentElement.removeAttribute("data-theme")
  }
}

function showToast(msg, ms = 2400) {
  const el = document.getElementById("toast")
  if (!el) return
  el.textContent = msg
  el.classList.add("show")
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.remove("show"), ms)
}

function apiBase() {
  return resolveHealthApiBase(state.prefs.mode)
}

function alistBase() {
  return resolveAlistEndpoint(state.prefs.mode)
}

function authHeaders(extra = {}) {
  const h = { "Client-Id": stableDevice, ...extra }
  if (state.auth?.token) h.Authorization = state.auth.token
  if (state.auth?.deviceKey) h["Device-Key"] = state.auth.deviceKey
  return h
}

async function apiFetch(path, options = {}) {
  const url = `${apiBase()}${path}`
  const headers = authHeaders(options.headers || {})
  if (options.body && typeof options.body === "object" && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json"
  }
  const resp = await fetch(url, {
    ...options,
    headers,
    body: options.body && typeof options.body === "object" ? JSON.stringify(options.body) : options.body,
    cache: "no-store",
    credentials: "omit",
  })
  if (resp.status === 401) {
    throw Object.assign(new Error("登录状态已过期，请重新登录 AList 账号"), { status: 401 })
  }
  const ct = resp.headers.get("Content-Type") || ""
  if (ct.includes("application/json")) {
    const data = await resp.json()
    if (!resp.ok) throw new Error(data.error || `请求失败 (${resp.status})`)
    return data
  }
  if (!resp.ok) throw new Error(`请求失败 (${resp.status})`)
  return resp
}

async function loginWithAlist(username, password, remember) {
  const base = alistBase()
  const resp = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Client-Id": stableDevice },
    body: JSON.stringify({ username, password }),
    cache: "no-store",
    credentials: "omit",
  })
  const data = await resp.json()
  if (data.code !== 200 || !data.data?.token) {
    throw new Error(data.message || "账号或密码错误")
  }
  const nextAuth = {
    token: data.data.token,
    username,
    deviceKey: data.data.device_key || "",
    savedAt: Date.now(),
  }
  state.auth = nextAuth
  state.prefs.username = username
  state.prefs.remember = remember
  writeStore(localStorage, PREF_KEY, state.prefs)
  writeStore(sessionStorage, AUTH_KEY, nextAuth)
  if (remember) {
    writeStore(localStorage, AUTH_KEY, nextAuth)
  } else {
    removeStore(localStorage, AUTH_KEY)
  }
}

function signOut() {
  state.auth = null
  state.snapshot = null
  removeStore(sessionStorage, AUTH_KEY)
  removeStore(localStorage, AUTH_KEY)
  closeSheet()
  render()
  showToast("已退出当前账号")
}

async function loadDiary(dateStr = state.diaryDate, silent = true) {
  if (!state.auth?.token) return
  const target = /^\d{4}-\d{2}-\d{2}$/.test(dateStr || "") ? dateStr : todayIso()
  state.diaryDate = target
  state.diaryLoading = true
  if (state.activeTab === "diary" && !state.diaryData) render()
  try {
    const data = await apiFetch(`/diary?date=${encodeURIComponent(target)}`)
    if (state.diaryDate === target) {
      state.diaryData = data
    }
  } catch (err) {
    if (!silent) showToast(err.message || "加载日记失败", 2800)
  } finally {
    state.diaryLoading = false
    if (state.activeTab === "diary") render()
  }
}

async function loadBootstrap(silent = false) {
  if (!state.auth?.token) {
    // Check if user is already signed in to 花园听书 on the same origin
    const listenAuth = readStore(sessionStorage, LISTEN_AUTH_KEY, null) || readStore(localStorage, LISTEN_AUTH_KEY, null)
    if (listenAuth?.token) {
      state.auth = { ...listenAuth, reusedFromListen: true }
    } else {
      render()
      return
    }
  }

  // Instant paint from account-scoped local cache before network returns
  const cacheKey = `${CACHE_PREFIX}${state.auth.username || "default"}`
  if (!state.snapshot) {
    const cached = readStore(localStorage, cacheKey, null)
    if (cached) {
      state.snapshot = cached
      render()
    }
  }

  state.loading = true
  state.syncError = ""
  const syncIcon = document.getElementById("syncIcon")
  if (syncIcon) syncIcon.classList.add("spin")

  try {
    const snap = await apiFetch("/bootstrap")
    state.snapshot = snap
    writeStore(localStorage, cacheKey, snap)
    const lbl = document.getElementById("sidebarAccountLabel")
    if (lbl) lbl.textContent = snap.account?.username ? `账号：${snap.account.username}` : "账号与同步设置"
    if (state.activeTab === "diary") {
      await loadDiary(state.diaryDate, true)
    }
    if (!silent) showToast("数据已同步")
  } catch (err) {
    if (err.status === 401) {
      state.auth = null
      removeStore(sessionStorage, AUTH_KEY)
      removeStore(localStorage, AUTH_KEY)
      state.syncError = err.message
    } else {
      state.syncError = err.message || "无法连接健康服务"
      if (!silent) showToast(state.syncError, 3200)
    }
  } finally {
    state.loading = false
    if (syncIcon) syncIcon.classList.remove("spin")
    render()
  }
}

// =========================================================================
// HELPERS FOR CLINICAL VIEW COMPUTATION
// =========================================================================

function findRuler(code) {
  return (state.snapshot?.dual_rulers || []).find(
    (r) => r.indicator_code.toUpperCase() === code.toUpperCase() || r.indicator_code.toUpperCase().includes(code.toUpperCase()),
  )
}

function statusPill(status, label) {
  const cls = status === "alert" ? "alert" : status === "warn" ? "warn" : "ok"
  return `<span class="status-pill ${cls}">${esc(label)}</span>`
}

function computeTodayAIBrief(snap) {
  if (!snap) return "正在载入个人健康数据..."
  const tags = snap.today_tags?.tags || []
  const ldl = findRuler("LDL-C")
  const fpg = findRuler("FPG")
  const parts = []
  if (tags.includes("控碳饮食") || tags.includes("餐后快走") || tags.includes("游泳")) {
    parts.push("今日已落实控碳或有氧活动，有助于平抑餐后 2 小时血糖峰值并改善甘油三酯代谢。")
  }
  if (tags.includes("熬夜") || tags.includes("晚餐饮酒")) {
    parts.push("监测到「熬夜/饮酒」标签，明晨空腹血糖与 GGT 负荷可能短期波动，建议多饮水并记录晨起血压。")
  }
  if (!parts.length) {
    if (ldl && fpg) {
      parts.push(`当前核心管理焦点为 LDL-C (${ldl.value} ${ldl.unit}，目标 <${ldl.optimal_max}) 与空腹血糖 (${fpg.value} ${fpg.unit})。点选下方场景标签或按「+」补录早晚家庭血压，让趋势分析更精准。`)
    } else {
      parts.push("欢迎使用「爱健康」。点击底部「+」快速记录血压、血糖、饮食或上传体检报告，也可在「档案」中接入 Apple Health 自动同步。")
    }
  }
  return parts.join(" ")
}

function getActiveMealReminder(snap) {
  const now = Date.now()
  const meals = snap?.meals || []
  for (const m of meals) {
    if (m.remind_at && m.remind_at > now && m.ppg_2h == null) {
      const mins = Math.max(1, Math.ceil((m.remind_at - now) / 60000))
      return { meal: m, mins }
    }
  }
  return null
}

// =========================================================================
// MAIN RENDERER
// =========================================================================

function render() {
  applyTheme()
  const vp = document.getElementById("mainViewport")
  if (!vp) return

  document.querySelectorAll("[data-tab]").forEach((btn) => {
    const t = btn.dataset.tab
    const isMobileToday = btn.classList.contains("tab-btn") && t === "today" && state.activeTab === "diary"
    btn.classList.toggle("active", t === state.activeTab || isMobileToday)
  })

  if (!state.auth?.token) {
    vp.innerHTML = renderAuthGate()
    return
  }

  if (!state.snapshot) {
    vp.innerHTML = `
      <div class="ios-card" style="text-align:center;padding:48px 20px;margin-top:24px">
        <div style="font-size:17px;font-weight:700;margin-bottom:8px">${state.loading ? "正在安全载入个人健康档案…" : "暂未连接到健康后端"}</div>
        <p style="font-size:14px;color:var(--label-secondary);margin:0 0 18px">${esc(state.syncError || "所有病历均经 AList 鉴权加密传输，仅在当前登录账号可见。")}</p>
        <button type="button" class="primary-btn" data-action="refresh-sync">重新连接</button>
      </div>
    `
    return
  }

  if (state.activeTab === "today") {
    vp.innerHTML = renderTodayView(state.snapshot)
  } else if (state.activeTab === "diary") {
    vp.innerHTML = renderDiaryView(state.snapshot)
  } else if (state.activeTab === "trends") {
    vp.innerHTML = renderTrendsView(state.snapshot)
    mountActiveTrendsChart(state.snapshot)
  } else if (state.activeTab === "records") {
    vp.innerHTML = renderRecordsView(state.snapshot)
  } else if (state.activeTab === "ai") {
    vp.innerHTML = renderAIView(state.snapshot)
  }
}

function renderAuthGate() {
  const mode = state.prefs.mode || "auto"
  return `
    <div class="auth-gate ios-card">
      <div class="auth-logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
      </div>
      <h1 style="margin:0 0 6px;font-size:26px;font-weight:800;letter-spacing:-0.02em">登录「爱健康」</h1>
      <p style="margin:0 0 22px;font-size:14px;color:var(--label-secondary);line-height:1.5">
        使用家庭 AList 账号鉴权，个人体检与原件仅存在您的 NUC 私有库并按账号严格隔离。
      </p>
      ${state.syncError ? `<div class="alert-banner" style="margin-bottom:14px;text-align:left">${esc(state.syncError)}</div>` : ""}
      <form id="loginForm" class="stack-sm" style="text-align:left">
        <div class="field">
          <label>AList 用户名</label>
          <input name="username" type="text" required autocomplete="username" value="${esc(state.prefs.username || "")}" placeholder="请输入用户名" />
        </div>
        <div class="field">
          <label>密码</label>
          <input name="password" type="password" required autocomplete="current-password" placeholder="请输入密码" />
        </div>
        <div class="field">
          <label>连接线路</label>
          <select name="mode">
            <option value="auto" ${mode === "auto" ? "selected" : ""}>自动识别（推荐）</option>
            <option value="external" ${mode === "external" ? "selected" : ""}>外网 HTTPS (melyi.uk:8089)</option>
            <option value="lan" ${mode === "lan" ? "selected" : ""}>局域网直连 (10.0.0.85:8088)</option>
          </select>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:14px;color:var(--label-secondary);margin:4px 0 8px">
          <input name="remember" type="checkbox" ${state.prefs.remember !== false ? "checked" : ""} style="width:18px;height:18px;accent-color:var(--ios-blue)" />
          <span>记住此设备（添加到 iPhone 主屏幕后免重复登录）</span>
        </label>
        <button type="submit" class="primary-btn full pink">安全登录</button>
      </form>
    </div>
  `
}

// =========================================================================
// TAB 1: TODAY (Apple Health Summary Style)
// =========================================================================

function renderTodayView(snap) {
  const fpgRuler = findRuler("FPG")
  const ldlRuler = findRuler("LDL-C")
  const ggtRuler = findRuler("GGT")
  const lv = snap.latest_vitals || {}

  const fpgVal = lv.fpg ? lv.fpg.value : (fpgRuler ? fpgRuler.value : "--")
  const fpgDate = lv.fpg ? String(lv.fpg.recorded_at).slice(0, 10) : (fpgRuler?.checkup_date || "暂无")
  const fpgStatus = typeof fpgVal === "number" ? (fpgVal <= 5.6 ? ["ok", "达标"] : fpgVal <= 6.1 ? ["warn", "偏高"] : ["alert", "警惕"]) : ["ok", "待录"]

  const sbpVal = lv.sbp ? Math.round(lv.sbp.value) : null
  const dbpVal = lv.dbp ? Math.round(lv.dbp.value) : null
  const bpText = sbpVal && dbpVal ? `${sbpVal}/${dbpVal}` : "--/--"
  const bpStatus = sbpVal && dbpVal ? (sbpVal < 130 && dbpVal < 85 ? ["ok", "达标"] : sbpVal < 140 ? ["warn", "偏高"] : ["alert", "警惕"]) : ["ok", "待录"]
  const bpDate = lv.sbp ? String(lv.sbp.recorded_at).slice(0, 10) : "待补录近期"

  const ldlVal = ldlRuler ? ldlRuler.value : "--"
  const ldlStatus = ldlRuler ? [ldlRuler.status, ldlRuler.status_label] : ["ok", "待录"]

  const wtVal = lv.weight ? lv.weight.value : "--"
  const ggtBadge = ggtRuler ? [ggtRuler.status, `GGT ${ggtRuler.value}`] : ["ok", "体重"]

  const fpgSpark = renderSparkline((fpgRuler?.series || []).map((p) => p.value), "#FF9500")
  const ldlSpark = renderSparkline((ldlRuler?.series || []).map((p) => p.value), "#FF2D55")

  const lowStockMeds = (snap.medications || []).filter((m) => m.low_stock)
  const alerts = [
    ...(snap.baseline_alerts || []).map((a) => a.message),
    ...lowStockMeds.map((m) => `药盒余量预警：「${m.name}」仅剩约 ${m.remaining_units} 天用量，请提前续配。`),
  ]
  const activeReminder = getActiveMealReminder(snap)

  const activeTags = snap.today_tags?.tags || []
  const todos = snap.todos || []
  const doneTodos = todos.filter((t) => t.done).length
  const energy = snap.today_tags?.energy_score ?? 4

  return `
    <div class="stack">
      <div class="page-header">
        <div>
          <div class="page-kicker">${formatDateCN()} · ${esc(snap.profile?.display_name || snap.account?.username || "个人档案")}</div>
          <h1 class="page-title">今日摘要</h1>
        </div>
        <span class="section-meta tabular">${snap.counts?.labs || 0} 条检验 · ${snap.counts?.reports || 0} 份报告</span>
      </div>

      <div class="segmented">
        <button type="button" class="seg-btn active" data-action="switch-today-mode" data-tab-target="today">今日摘要</button>
        <button type="button" class="seg-btn" data-action="switch-today-mode" data-tab-target="diary">每日日记</button>
      </div>

      <div class="sync-bar">
        <div class="sync-left">
          <span class="live-dot ${state.syncError ? "offline" : ""}"></span>
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(state.syncError || formatRelativeTime(snap.settings?.last_apple_sync_at))}</span>
        </div>
        <button type="button" class="section-action" style="font-size:12.5px" data-action="open-webhook-guide">桥接配置</button>
      </div>

      ${alerts.map((msg) => `
        <div class="alert-banner">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
          <span>${esc(msg)}</span>
        </div>
      `).join("")}

      ${activeReminder ? `
        <div class="ios-card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--soft-blue-bg);border-color:rgba(0,122,255,0.25)">
          <div>
            <div style="font-size:12px;font-weight:700;color:var(--ios-blue)">⏱ 餐后 2 小时测血糖倒计时</div>
            <div style="font-size:15px;font-weight:700;margin-top:2px">${esc(activeReminder.meal.title)}</div>
            <div style="font-size:12.5px;color:var(--label-secondary);margin-top:2px">距离餐后 2h 测量还剩约 <b class="tabular">${activeReminder.mins} 分钟</b></div>
          </div>
          <button type="button" class="primary-btn" data-action="quick-sub" data-sub="vitals">立即补录</button>
        </div>
      ` : ""}

      <!-- 2x2 (Desktop 4-Col) Apple Health Core Metric Cards -->
      <div class="metrics-grid">
        <button type="button" class="metric-card" data-action="jump-lab" data-chart="fpg">
          <div class="metric-head">
            <span class="metric-title-wrap">
              <span class="metric-icon" style="background:var(--soft-warn-bg);color:var(--ios-orange)">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>
              </span>
              <span>空腹血糖</span>
            </span>
            ${statusPill(fpgStatus[0], fpgStatus[1])}
          </div>
          <div class="metric-val-row">
            <div><span class="metric-number">${esc(fpgVal)}</span><span class="metric-unit">mmol/L</span></div>
            ${fpgSpark}
          </div>
          <div class="metric-sub">最优 &lt;5.60 · ${esc(fpgDate)}</div>
        </button>

        <button type="button" class="metric-card" data-action="jump-daily" data-metric="bp">
          <div class="metric-head">
            <span class="metric-title-wrap">
              <span class="metric-icon" style="background:var(--soft-pink-bg);color:var(--ios-pink)">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>
              </span>
              <span>家庭血压</span>
            </span>
            ${statusPill(bpStatus[0], bpStatus[1])}
          </div>
          <div class="metric-val-row">
            <div><span class="metric-number">${esc(bpText)}</span><span class="metric-unit">mmHg</span></div>
          </div>
          <div class="metric-sub">${lv.pulse || lv.rhr ? `心率 ${Math.round((lv.pulse || lv.rhr).value)} bpm · ` : ""}${esc(bpDate)}</div>
        </button>

        <button type="button" class="metric-card" data-action="jump-lab" data-chart="lipids">
          <div class="metric-head">
            <span class="metric-title-wrap">
              <span class="metric-icon" style="background:var(--soft-alert-bg);color:var(--ios-red)">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
              </span>
              <span>LDL-C</span>
            </span>
            ${statusPill(ldlStatus[0], ldlStatus[1])}
          </div>
          <div class="metric-val-row">
            <div><span class="metric-number">${esc(ldlVal)}</span><span class="metric-unit">mmol/L</span></div>
            ${ldlSpark}
          </div>
          <div class="metric-sub">目标 &lt;2.60 · ${esc(ldlRuler?.checkup_date || "体检基线")}</div>
        </button>

        <button type="button" class="metric-card" data-action="jump-lab" data-chart="custom:Weight">
          <div class="metric-head">
            <span class="metric-title-wrap">
              <span class="metric-icon" style="background:var(--soft-purple-bg);color:var(--ios-purple)">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 3"/></svg>
              </span>
              <span>体重</span>
            </span>
            ${statusPill(ggtBadge[0], ggtBadge[1])}
          </div>
          <div class="metric-val-row">
            <div><span class="metric-number">${esc(wtVal)}</span><span class="metric-unit">kg</span></div>
          </div>
          <div class="metric-sub">${lv.weight ? `${String(lv.weight.recorded_at).slice(0, 10)} · ` : ""}点击查看完整历史与修订</div>
        </button>
      </div>

      <!-- AI Daily Brief -->
      <div class="ai-brief-card">
        <div class="ai-brief-head">
          <span class="ai-brief-label">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>
            <span>今日 AI 简评</span>
          </span>
          <button type="button" class="ai-brief-pill" data-action="quick-sub" data-sub="mood">精力 ${energy}/5 · 调整</button>
        </div>
        <p class="ai-brief-text">${esc(computeTodayAIBrief(snap))}</p>
      </div>

      <div class="desktop-two-col">
        <!-- Quick Scene Tags -->
        <div class="ios-card">
          <div class="section-header" style="padding:0 0 10px">
            <h2 class="section-title" style="font-size:17px">一键场景标签</h2>
            <span class="section-meta">用于次日指标归因</span>
          </div>
          <div class="tags-wrap">
            ${DEFAULT_TAGS.map((tag) => {
              const on = activeTags.includes(tag)
              return `<button type="button" class="tag-pill ${on ? "active" : ""}" data-action="toggle-tag" data-tag="${esc(tag)}">${on ? "✓ " : "+ "}${esc(tag)}</button>`
            }).join("")}
          </div>
        </div>

        <!-- Today's Todos & Med Quick Check -->
        <div class="stack-sm">
          <div class="section-header" style="padding:2px 4px">
            <h2 class="section-title" style="font-size:17px">今日待办与提醒</h2>
            <span class="section-meta tabular">${doneTodos}/${todos.length} 已完成</span>
          </div>
          <div class="ios-list">
            ${todos.length ? todos.map((t) => `
              <button type="button" class="ios-list-row" data-action="toggle-todo" data-id="${t.id}" data-done="${t.done ? "1" : "0"}">
                <span class="check-circle ${t.done ? "done" : ""}">
                  ${t.done ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>` : ""}
                </span>
                <div class="row-body">
                  <div class="row-title ${t.done ? "done" : ""}">${esc(t.title)}</div>
                  ${t.subtitle ? `<div class="row-sub">${esc(t.subtitle)}</div>` : ""}
                </div>
              </button>
            `).join("") : `<div style="padding:18px;text-align:center;color:var(--label-tertiary);font-size:14px">今日暂无待办，保持好节奏</div>`}
          </div>
        </div>
      </div>

      <button type="button" class="diary-entry-link" data-action="open-diary-date" data-date="${todayIso()}">
        <div style="display:flex;align-items:center;gap:12px;min-width:0">
          <span style="width:40px;height:40px;border-radius:12px;background:var(--soft-blue-bg);color:var(--ios-blue);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-size:20px">📖</span>
          <div>
            <div style="font-size:15.5px;font-weight:700">查看 / 编辑每日健康日记</div>
            <div style="font-size:12.5px;color:var(--label-secondary);margin-top:2px">按日期回溯并修订三餐饮食、日常测量、服药打卡与随记</div>
          </div>
        </div>
        <span style="font-size:18px;color:var(--label-tertiary);font-weight:600">›</span>
      </button>
    </div>
  `
}

// =========================================================================
// TAB 1B: DAILY HEALTH DIARY (Apple Journal / Health Style)
// =========================================================================

function buildWeekStrip(anchorIso, activeDates = {}) {
  const today = todayIso()
  // Center the 7-day strip on anchorIso, capped so future dates aren't stretched unnecessarily
  const endCandidate = shiftIsoDate(anchorIso, 3)
  const endIso = endCandidate > today ? today : endCandidate
  const startIso = shiftIsoDate(endIso, -6)
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"]
  const items = []
  for (let i = 0; i < 7; i++) {
    const iso = shiftIsoDate(startIso, i)
    const parts = iso.split("-").map(Number)
    const dt = new Date(parts[0], parts[1] - 1, parts[2])
    const info = activeDates[iso] || {}
    items.push({
      iso,
      wk: iso === today ? "今" : weekdays[dt.getDay()],
      dom: parts[2],
      isToday: iso === today,
      isSelected: iso === anchorIso,
      dots: {
        vitals: (info.vitals || 0) > 0,
        meals: (info.meals || 0) > 0,
        meds: (info.meds || 0) > 0,
        tags: (info.tags || 0) > 0,
        labs: (info.labs || 0) > 0,
      },
    })
  }
  return items
}

function renderDiaryView(snap) {
  const target = state.diaryDate || todayIso()
  const today = todayIso()
  const isToday = target === today
  const d = state.diaryData && state.diaryData.date === target ? state.diaryData : null
  const activeDates = d?.active_dates || state.diaryData?.active_dates || {}
  const week = buildWeekStrip(target, activeDates)

  const ts = d?.tags_symptoms || { tags: [], energy_score: 4, sleep_score: 4, comfort_score: 5, symptom_note: "" }
  const vitals = d?.vitals || []
  const meals = d?.meals || []
  const meds = d?.medications || []
  const todos = d?.todos || []
  const labs = d?.labs || []
  const reports = d?.reports || []
  const takenMedCnt = meds.filter((m) => m.taken_on_date).length

  const totalCarbs = Math.round(meals.reduce((s, m) => s + Number(m.est_carbs_g || 0), 0))
  const totalProtein = Math.round(meals.reduce((s, m) => s + Number(m.est_protein_g || 0), 0))
  const totalKcal = Math.round(meals.reduce((s, m) => s + Number(m.est_kcal || 0), 0))

  return `
    <div class="stack">
      <div class="page-header">
        <div>
          <div class="page-kicker">${formatIsoCN(target)}${isToday ? " · 今天" : ""}</div>
          <h1 class="page-title">每日日记</h1>
        </div>
        ${!isToday ? `<button type="button" class="secondary-btn" data-action="diary-set-date" data-date="${today}">回到今天</button>` : `<span class="section-meta">${state.diaryLoading ? "载入中…" : "支持回溯任意一天"}</span>`}
      </div>

      <div class="segmented">
        <button type="button" class="seg-btn" data-action="switch-today-mode" data-tab-target="today">今日摘要</button>
        <button type="button" class="seg-btn active" data-action="switch-today-mode" data-tab-target="diary">每日日记</button>
      </div>

      <!-- Date Navigator & 7-Day Activity Strip -->
      <div class="ios-card">
        <div class="diary-date-nav">
          <div class="diary-nav-group">
            <button type="button" class="diary-arrow-btn" data-action="diary-shift" data-delta="-1" aria-label="前一天">‹</button>
            <input id="diaryDatePicker" type="date" class="diary-date-input" value="${esc(target)}" aria-label="选择日期" />
            <button type="button" class="diary-arrow-btn" data-action="diary-shift" data-delta="1" aria-label="后一天">›</button>
          </div>
          <span class="section-meta tabular">${isToday ? "今日实时" : esc(target)}</span>
        </div>

        <div class="diary-week-strip">
          ${week.map((w) => `
            <button type="button" class="diary-day-pill ${w.isSelected ? "active" : ""} ${w.isToday ? "today" : ""}" data-action="diary-set-date" data-date="${w.iso}">
              <span class="diary-wk">${w.wk}</span>
              <span class="diary-dom">${w.dom}</span>
              <span class="diary-dots">
                ${w.dots.vitals ? `<i class="d-dot vitals"></i>` : ""}
                ${w.dots.meals ? `<i class="d-dot meals"></i>` : ""}
                ${w.dots.meds ? `<i class="d-dot meds"></i>` : ""}
                ${w.dots.tags ? `<i class="d-dot tags"></i>` : ""}
                ${w.dots.labs ? `<i class="d-dot labs"></i>` : ""}
              </span>
            </button>
          `).join("")}
        </div>

        <div class="diary-legend-row">
          <div class="diary-legend-items">
            <span><i class="d-dot vitals"></i>测量</span>
            <span><i class="d-dot meals"></i>三餐</span>
            <span><i class="d-dot meds"></i>服药</span>
            <span><i class="d-dot tags"></i>随记</span>
            <span><i class="d-dot labs"></i>检验</span>
          </div>
          <span class="tabular">共 ${vitals.length + meals.length + takenMedCnt + labs.length} 项记录</span>
        </div>
      </div>

      ${!d && state.diaryLoading ? `
        <div class="ios-card" style="text-align:center;padding:34px 16px;color:var(--label-secondary)">正在载入 ${esc(target)} 的健康日记…</div>
      ` : `
        <div class="diary-summary-banner">
          <span class="diary-stat-chip">测量 <b>${vitals.length}</b></span>
          <span class="diary-stat-chip">三餐 <b>${meals.length}</b></span>
          <span class="diary-stat-chip">服药 <b>${takenMedCnt}/${meds.length}</b></span>
          <span class="diary-stat-chip">待办 <b>${todos.filter((t) => t.done).length}/${todos.length}</b></span>
          ${labs.length ? `<span class="diary-stat-chip" style="color:var(--ios-pink)">体检检验 <b>${labs.length}</b></span>` : ""}
        </div>

        <div class="desktop-two-col">
          <div class="stack">
            <!-- Section 1: Meals -->
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <div>
                  <h2 class="section-title" style="font-size:17px">🍽 三餐饮食</h2>
                  ${meals.length ? `<div class="section-meta tabular">${totalCarbs}g 碳水 · ${totalProtein}g 蛋白 · ${totalKcal} kcal</div>` : `<div class="section-meta">记录早/午/晚/加餐与餐后 2h 血糖</div>`}
                </div>
                <button type="button" class="section-action" data-action="quick-sub" data-sub="meal" data-date="${esc(target)}">+ 补录餐食</button>
              </div>
              <div class="stack-sm">
                ${meals.length ? meals.map((m) => {
                  const cls = m.meal_score >= 80 ? "good" : m.meal_score >= 60 ? "mid" : "low"
                  const tm = String(m.eaten_at || "").replace("T", " ").slice(11, 16)
                  return `
                    <div class="diary-meal-row">
                      <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px">
                        <div style="min-width:0">
                          <div style="font-size:12px;color:var(--label-tertiary);font-weight:600">${esc(m.meal_type)}${tm ? ` · ${esc(tm)}` : ""}</div>
                          <div style="font-size:15px;font-weight:700;margin-top:2px">${esc(m.title)}</div>
                        </div>
                        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                          <div class="score-badge ${cls}" style="padding:4px 7px;min-width:44px">
                            <div class="score-num" style="font-size:15px">${m.meal_score}</div>
                          </div>
                          <button type="button" class="edit-mini-btn" data-action="edit-meal" data-id="${m.id}">编辑</button>
                        </div>
                      </div>
                      <div class="macro-row" style="font-size:12.5px">
                        <span>碳水 <b>${m.est_carbs_g}g</b></span>
                        <span>蛋白 <b>${m.est_protein_g}g</b></span>
                        <span>热量 <b>${Math.round(m.est_kcal)} kcal</b></span>
                        <span>餐后2h <b>${m.ppg_2h != null ? `${m.ppg_2h} mmol/L` : "未录"}</b></span>
                      </div>
                      ${m.ai_summary ? `<div style="font-size:12.5px;color:var(--label-secondary);line-height:1.45">${esc(m.ai_summary)}</div>` : ""}
                      ${m.photo_file_id ? `<button type="button" class="file-chip" style="align-self:flex-start" data-action="preview-file" data-file-id="${m.photo_file_id}" data-name="${esc(m.title)}" data-mime="image/jpeg">📷 查看照片</button>` : ""}
                    </div>
                  `
                }).join("") : `<div class="diary-empty">当日暂无饮食记录，点右上角「+ 补录餐食」添加</div>`}
              </div>
            </div>

            <!-- Section 2: Daily Vitals -->
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <div>
                  <h2 class="section-title" style="font-size:17px">📏 日常测量</h2>
                  <div class="section-meta">血压、血糖、体重、心率、步数与睡眠</div>
                </div>
                <button type="button" class="section-action" data-action="quick-sub" data-sub="vitals" data-date="${esc(target)}">+ 补录测量</button>
              </div>
              <div class="history-list">
                ${vitals.length ? vitals.map((v) => {
                  const label = VITAL_LABELS[v.metric_type]?.[0] || v.metric_type
                  const tm = String(v.recorded_at || "").replace("T", " ").slice(11, 16)
                  return `
                    <div class="history-row">
                      <div class="history-main">
                        <div class="history-top">
                          <span class="history-date">${esc(label)}</span>
                          ${sourceBadge(v.source)}
                        </div>
                        <div class="history-sub">${esc(tm || "全天")} · ${esc(v.context || "记录")}${v.note ? ` · ${esc(v.note)}` : ""}</div>
                      </div>
                      <div class="history-right">
                        <div class="history-val">${esc(v.value)}<small>${esc(v.unit)}</small></div>
                        <button type="button" class="edit-mini-btn" data-action="edit-history-record" data-type="vital" data-id="${v.id}" data-code="">修订</button>
                      </div>
                    </div>
                  `
                }).join("") : `<div class="diary-empty">当日暂无测量数据，可点右上角「+ 补录测量」或从 Apple Health 同步</div>`}
              </div>
            </div>
          </div>

          <div class="stack">
            <!-- Section 3: Medications -->
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <div>
                  <h2 class="section-title" style="font-size:17px">💊 服药记录</h2>
                  <div class="section-meta">支持回溯补打卡与记录当日体感/副作用</div>
                </div>
                <button type="button" class="section-action" data-action="open-new-med">+ 药物</button>
              </div>
              <div class="stack-sm">
                ${meds.length ? meds.map((m) => `
                  <div style="padding:11px 12px;border-radius:13px;background:var(--bg-secondary);border:0.5px solid var(--separator)">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                      <div style="min-width:0">
                        <div style="font-size:14.5px;font-weight:700">${esc(m.name)}</div>
                        <div style="font-size:12px;color:var(--label-secondary);margin-top:2px">${esc(m.dose)} · ${esc(m.schedule_time)}</div>
                      </div>
                      <div style="display:flex;gap:6px;flex-shrink:0">
                        <button type="button" class="edit-mini-btn" style="background:var(--bg-tertiary);color:var(--label-primary)" data-action="edit-med-note" data-id="${m.id}">备注</button>
                        <button type="button" class="${m.taken_on_date ? "secondary-btn" : "primary-btn"}" style="padding:6px 11px;font-size:12.5px;${m.taken_on_date ? "background:var(--soft-ok-bg);color:var(--soft-ok-fg)" : ""}" data-action="toggle-med-date" data-id="${m.id}" data-date="${esc(target)}">
                          ${m.taken_on_date ? "✓ 已服" : "打卡"}
                        </button>
                      </div>
                    </div>
                    ${m.side_effect_note ? `<div style="font-size:12px;color:var(--label-secondary);margin-top:6px;padding-top:6px;border-top:0.5px solid var(--separator)">备注：${esc(m.side_effect_note)}</div>` : ""}
                  </div>
                `).join("") : `<div class="diary-empty">暂未添加常用药物，点右上角「+ 药物」配置</div>`}
              </div>
            </div>

            <!-- Section 4: Journal Note, Tags & Mood -->
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <div>
                  <h2 class="section-title" style="font-size:17px">📝 当日随记与体感</h2>
                  <div class="section-meta">标签会用于次日指标变化归因</div>
                </div>
                <button type="button" class="section-action" data-action="quick-sub" data-sub="mood" data-date="${esc(target)}">调评分</button>
              </div>
              <div class="tags-wrap">
                ${DEFAULT_TAGS.map((tag) => {
                  const on = (ts.tags || []).includes(tag)
                  return `<button type="button" class="tag-pill ${on ? "active" : ""}" style="padding:6px 11px;font-size:13px" data-action="diary-toggle-tag" data-tag="${esc(tag)}" data-date="${esc(target)}">${on ? "✓ " : "+ "}${esc(tag)}</button>`
                }).join("")}
              </div>
              <div class="diary-scores-row">
                <div class="diary-score-box">
                  <div class="diary-score-label">精力</div>
                  <div class="diary-score-val">${ts.energy_score}/5</div>
                </div>
                <div class="diary-score-box">
                  <div class="diary-score-label">睡眠</div>
                  <div class="diary-score-val">${ts.sleep_score}/5</div>
                </div>
                <div class="diary-score-box">
                  <div class="diary-score-label">舒适度</div>
                  <div class="diary-score-val">${ts.comfort_score}/5</div>
                </div>
              </div>
              <form id="diaryNoteForm" class="stack-sm">
                <input type="hidden" name="log_date" value="${esc(target)}" />
                <textarea name="symptom_note" class="diary-note-input" placeholder="记下今天的身体感受、作息变化、饮食体会或服药反应…">${esc(ts.symptom_note || "")}</textarea>
                <button type="submit" class="secondary-btn" style="align-self:flex-end;background:var(--soft-blue-bg);color:var(--ios-blue);font-weight:700">保存当日随记</button>
              </form>
            </div>

            <!-- Section 5: Daily Todos -->
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <h2 class="section-title" style="font-size:17px">☑ 当日待办</h2>
                <span class="section-meta tabular">${todos.filter((t) => t.done).length}/${todos.length} 已完成</span>
              </div>
              <div class="stack-sm">
                ${todos.length ? todos.map((t) => `
                  <div style="display:flex;align-items:center;gap:8px;padding:9px 10px;border-radius:12px;background:var(--bg-secondary)">
                    <button type="button" style="display:flex;align-items:center;gap:10px;flex:1;min-width:0;text-align:left" data-action="diary-toggle-todo" data-id="${t.id}" data-done="${t.done ? "1" : "0"}">
                      <span class="check-circle ${t.done ? "done" : ""}" style="width:22px;height:22px">
                        ${t.done ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>` : ""}
                      </span>
                      <div class="row-body">
                        <div class="row-title ${t.done ? "done" : ""}" style="font-size:14px">${esc(t.title)}</div>
                        ${t.subtitle ? `<div class="row-sub" style="font-size:12px">${esc(t.subtitle)}</div>` : ""}
                      </div>
                    </button>
                    <button type="button" class="diary-del-btn" data-action="delete-todo" data-id="${t.id}" aria-label="删除待办">×</button>
                  </div>
                `).join("") : `<div class="diary-empty">当日无待办事项</div>`}
              </div>
              <form id="diaryAddTodoForm" class="diary-inline-add">
                <input type="hidden" name="log_date" value="${esc(target)}" />
                <input name="title" type="text" placeholder="添加 ${esc(target)} 的待办…" required />
                <button type="submit" class="primary-btn" style="padding:8px 14px;font-size:13.5px">添加</button>
              </form>
            </div>
          </div>
        </div>

        ${(labs.length || reports.length) ? `
          <div class="ios-card">
            <div class="section-header" style="padding:0 0 8px">
              <div>
                <h2 class="section-title" style="font-size:17px">🩺 当日体检与化验记录 (${labs.length} 项)</h2>
                <div class="section-meta">${esc(target)} 的门诊/体检检验结果，支持直接修订</div>
              </div>
            </div>
            ${reports.length ? `
              <div class="file-chip-list" style="margin:0 0 10px">
                ${reports.flatMap((r) => (r.files || []).map((f) => `
                  <button type="button" class="file-chip" data-action="preview-file" data-file-id="${f.id}" data-name="${esc(f.orig_name)}" data-mime="${esc(f.mime_type)}">
                    <span>📄 ${esc(f.orig_name)}</span>
                  </button>
                `)).join("")}
              </div>
            ` : ""}
            <div class="history-list">
              ${labs.map((l) => `
                <div class="history-row">
                  <div class="history-main">
                    <div class="history-top">
                      <span class="history-date">${esc(l.indicator_cn)}</span>
                      <span class="source-chip">${esc(l.indicator_code)}</span>
                      ${l.abnormal_flag && l.abnormal_flag !== "正常" ? `<span class="status-pill ${l.abnormal_flag.includes("高") || l.abnormal_flag.includes("异常") ? "warn" : "ok"}" style="padding:1px 6px;font-size:10.5px">${esc(l.abnormal_flag)}</span>` : ""}
                    </div>
                    <div class="history-sub">${esc(l.institution || "")}${l.notes ? ` · ${esc(l.notes)}` : ""}</div>
                  </div>
                  <div class="history-right">
                    <div class="history-val">${esc(l.value_num != null ? l.value_num : l.value_text)}<small>${esc(l.unit)}</small></div>
                    <button type="button" class="edit-mini-btn" data-action="edit-history-record" data-type="lab" data-id="${l.id}" data-code="${esc(l.indicator_code)}">修订</button>
                  </div>
                </div>
              `).join("")}
            </div>
          </div>
        ` : ""}
      `}
    </div>
  `
}

// =========================================================================
// TAB 2: TRENDS (Dual-Track: Longitudinal Labs + Daily Monitoring)
// =========================================================================

function renderDualRulerCard(ind) {
  const span = (ind.scale_max - ind.scale_min) || 1
  const clamp = (x) => Math.max(3, Math.min(97, ((x - ind.scale_min) / span) * 100))
  const valPct = clamp(ind.value)
  const isLow = ind.direction === "low"
  const optPct = clamp(isLow ? ind.optimal_max : ind.optimal_min)
  const clinPct = clamp(isLow ? ind.clinical_max : ind.clinical_min)
  const selected = state.labChartKey === `custom:${ind.indicator_code}` ||
    (state.labChartKey === "lipids" && ["LDL-C", "TC", "TG", "HDL-C"].includes(ind.indicator_code)) ||
    (state.labChartKey === "fpg" && ind.indicator_code.includes("FPG")) ||
    (state.labChartKey === "ggt" && ind.indicator_code === "GGT")

  return `
    <button type="button" class="ruler-card ${selected ? "selected" : ""}" data-action="select-indicator-chart" data-code="${esc(ind.indicator_code)}">
      <div class="ruler-top">
        <div>
          <span class="ruler-name">${esc(ind.indicator_cn)}</span>
          <span class="ruler-code">${esc(ind.indicator_code)}</span>
        </div>
        <div class="ruler-right">
          <span class="ruler-val">${ind.value} <span class="ruler-unit">${esc(ind.unit)}</span></span>
          ${statusPill(ind.status, ind.status_label)}
        </div>
      </div>

      <div class="ruler-track">
        ${isLow ? `
          <div class="ruler-seg green left" style="left:0;width:${optPct}%"></div>
          <div class="ruler-seg amber" style="left:${optPct}%;width:${Math.max(0, clinPct - optPct)}%"></div>
          <div class="ruler-seg red right" style="left:${clinPct}%;right:0"></div>
        ` : `
          <div class="ruler-seg red left" style="left:0;width:${clinPct}%"></div>
          <div class="ruler-seg amber" style="left:${clinPct}%;width:${Math.max(0, optPct - clinPct)}%"></div>
          <div class="ruler-seg green right" style="left:${optPct}%;right:0"></div>
        `}
        <div class="ruler-pin ${ind.status}" style="left:${valPct}%"></div>
      </div>

      <div class="ruler-bounds">
        <span class="opt">${esc(ind.optimal_text)}</span>
        <span>${esc(ind.clinical_text)}</span>
      </div>
      <div class="ruler-note">
        ${esc(ind.checkup_date)} · 共 ${ind.count} 次（均值 ${ind.avg} / 峰值 ${ind.peak}）${ind.latest_notes ? ` · ${esc(ind.latest_notes)}` : ""}
      </div>
    </button>
  `
}

function sourceBadge(src) {
  if (src === "apple_health") return `<span class="source-chip ah">Apple Health</span>`
  if (src === "manual") return `<span class="source-chip manual">自录</span>`
  if (src === "ocr") return `<span class="source-chip ocr">OCR</span>`
  if (src === "meal") return `<span class="source-chip manual">单餐</span>`
  return `<span class="source-chip">体检档案</span>`
}

function activeDetailIndicator(snap) {
  const catalog = snap.indicator_catalog || []
  let targetCode = ""
  if (state.labChartKey.startsWith("custom:")) {
    targetCode = state.labChartKey.slice(7)
  } else if (state.labChartKey === "fpg") {
    targetCode = "FPG/GLU"
  } else if (state.labChartKey === "ggt") {
    targetCode = "GGT"
  } else {
    targetCode = state.lipidDetailCode || "LDL-C"
  }
  return catalog.find((c) => c.code.toUpperCase() === targetCode.toUpperCase()) || catalog[0] || null
}

function renderIndicatorHistoryCard(snap) {
  const item = activeDetailIndicator(snap)
  if (!item) return ""
  const records = [...(item.all_records || item.series || [])].reverse()
  const lipidTabs = state.labChartKey === "lipids" ? `
    <div class="h-scroll" style="margin-bottom:10px">
      ${["LDL-C", "TC", "TG", "HDL-C"].map((code) => `
        <button type="button" class="filter-pill ${item.code === code ? "active" : ""}" style="padding:5px 11px;font-size:12px" data-action="set-lipid-detail" data-code="${code}">${code}</button>
      `).join("")}
    </div>
  ` : ""

  return `
    <div class="ios-card">
      <div class="section-header" style="padding:0 0 8px">
        <div>
          <h2 class="section-title" style="font-size:17px">${esc(item.name)} <span style="font-size:13px;color:var(--label-tertiary);font-weight:600">${esc(item.code)}</span></h2>
          <div class="section-meta tabular">共 ${records.length} 条历年记录 · 均值 ${item.avg} / 峰值 ${item.peak} ${esc(item.unit)}</div>
        </div>
        <button type="button" class="secondary-btn" style="padding:6px 11px;font-size:12.5px" data-action="open-add-indicator-record" data-code="${esc(item.code)}">+ 补录一条</button>
      </div>
      ${lipidTabs}
      <div class="history-list">
        ${records.map((rec) => {
          const valDisp = rec.value != null ? rec.value : (rec.value_text || "—")
          const flagHtml = rec.flag && rec.flag !== "正常" ? `<span class="status-pill ${rec.flag.includes("高") || rec.flag.includes("异常") ? "warn" : "ok"}" style="padding:1px 6px;font-size:10.5px">${esc(rec.flag)}</span>` : ""
          return `
            <div class="history-row">
              <div class="history-main">
                <div class="history-top">
                  <span class="history-date">${esc(rec.date)}</span>
                  ${sourceBadge(rec.source)}
                  ${flagHtml}
                </div>
                <div class="history-sub">${esc(rec.institution || "未标注机构")}${rec.notes ? ` · ${esc(rec.notes)}` : ""}</div>
              </div>
              <div class="history-right">
                <div class="history-val">${esc(valDisp)}<small>${esc(rec.unit || item.unit)}</small></div>
                <button type="button" class="edit-mini-btn" data-action="edit-history-record" data-type="${esc(rec.record_type)}" data-id="${rec.id}" data-code="${esc(item.code)}">修订</button>
              </div>
            </div>
          `
        }).join("")}
      </div>
    </div>
  `
}

const VITAL_LABELS = {
  fpg: ["空腹血糖", "glucose"],
  ppg_2h: ["餐后2h血糖", "glucose"],
  glucose: ["血糖", "glucose"],
  sbp: ["收缩压", "bp"],
  dbp: ["舒张压", "bp"],
  weight: ["体重", "weight"],
  bmi: ["BMI", "weight"],
  body_fat: ["体脂率", "weight"],
  waist: ["腰围", "weight"],
  steps: ["步数", "activity"],
  pulse: ["心率", "activity"],
  rhr: ["静息心率", "activity"],
  hrv: ["HRV", "activity"],
  sleep_min: ["睡眠时长", "activity"],
  exercise_min: ["运动分钟", "activity"],
  height: ["身高", "weight"],
}

function renderDailyVitalsLedger(snap) {
  const all = snap.vitals_list || []
  const filtered = all.filter((v) => {
    if (state.dailyListFilter === "all") return true
    const grp = VITAL_LABELS[v.metric_type]?.[1] || "other"
    return grp === state.dailyListFilter
  }).slice(0, 30)

  const filters = [
    { id: "all", label: "全部" },
    { id: "glucose", label: "血糖" },
    { id: "bp", label: "血压" },
    { id: "weight", label: "体重/体成分" },
    { id: "activity", label: "步数/心率/睡眠" },
  ]

  return `
    <div class="ios-card">
      <details open>
        <summary class="archive-summary">
          <div>
            <strong style="font-size:17px">近期日常体征明细与修订</strong>
            <div class="section-meta" style="margin-top:2px">点击「修订」可修正数值、时间或删除误录</div>
          </div>
          <span style="font-size:12.5px;color:var(--ios-blue);font-weight:600">${all.length} 条 ›</span>
        </summary>
        <div class="h-scroll" style="margin:10px 0 6px">
          ${filters.map((f) => `<button type="button" class="filter-pill ${state.dailyListFilter === f.id ? "active" : ""}" style="padding:5px 11px;font-size:12px" data-action="set-daily-list-filter" data-filter="${f.id}">${f.label}</button>`).join("")}
        </div>
        <div class="history-list">
          ${filtered.length ? filtered.map((v) => {
            const label = VITAL_LABELS[v.metric_type]?.[0] || v.metric_type
            const dt = String(v.recorded_at || "").replace("T", " ").slice(0, 16)
            return `
              <div class="history-row">
                <div class="history-main">
                  <div class="history-top">
                    <span class="history-date">${esc(label)}</span>
                    ${sourceBadge(v.source)}
                  </div>
                  <div class="history-sub">${esc(dt)} · ${esc(v.context || "记录")}${v.note ? ` · ${esc(v.note)}` : ""}</div>
                </div>
                <div class="history-right">
                  <div class="history-val">${esc(v.value)}<small>${esc(v.unit)}</small></div>
                  <button type="button" class="edit-mini-btn" data-action="edit-history-record" data-type="vital" data-id="${v.id}" data-code="">修订</button>
                </div>
              </div>
            `
          }).join("") : `<div style="padding:14px 0;text-align:center;color:var(--label-tertiary);font-size:13.5px">该分类暂无体征记录</div>`}
        </div>
      </details>
    </div>
  `
}

function renderTrendsView(snap) {
  const isLabs = state.trendsMode === "labs"

  if (isLabs) {
    const cats = [
      { id: "all", label: "全部" },
      { id: "lipids", label: "血脂心血管" },
      { id: "glucose", label: "糖代谢" },
      { id: "liver", label: "肝胆功能" },
      { id: "kidney", label: "肾功与炎症" },
      { id: "imaging", label: "血管与心超影像" },
    ]
    const rulers = (snap.dual_rulers || []).filter((r) => state.labCategory === "all" || r.system_group === state.labCategory)
    const catalog = snap.indicator_catalog || []
    const imaging = snap.imaging || []
    const echo = snap.echo_comparisons || []

    const chartBtns = [
      { key: "lipids", label: "血脂四项" },
      { key: "fpg", label: "空腹血糖" },
      { key: "ggt", label: "GGT 肝功" },
      { key: "custom:Weight", label: "体重" },
    ]

    return `
      <div class="stack">
        <div class="page-header">
          <div>
            <div class="page-kicker">长短周期联合洞察</div>
            <h1 class="page-title">双轨趋势</h1>
          </div>
          <button type="button" class="secondary-btn" data-action="open-intervention">+ 干预锚点</button>
        </div>

        <div class="segmented">
          <button type="button" class="seg-btn active" data-action="set-trends-mode" data-mode="labs">体检档案 (1997–2026)</button>
          <button type="button" class="seg-btn" data-action="set-trends-mode" data-mode="daily">日常监测 (配对与实验)</button>
        </div>

        <!-- Interactive Longitudinal SVG Chart Card -->
        <div class="ios-card">
          <div class="section-header" style="padding:0 0 10px">
            <div>
              <h2 class="section-title" style="font-size:17px">跨年纵向趋势图谱</h2>
              <span class="section-meta">单指按住曲线横向拖动查看精确年份与数值</span>
            </div>
            <select id="indicatorPicker" aria-label="切换任意指标" style="max-width:150px;padding:6px 10px;border-radius:10px;border:0.5px solid var(--separator-strong);background:var(--bg-secondary);font-size:12.5px;font-weight:600">
              <option value="">全部 ${catalog.length} 项指标…</option>
              ${catalog.map((c) => `<option value="custom:${esc(c.code)}" ${state.labChartKey === `custom:${c.code}` ? "selected" : ""}>${esc(c.name)} (${esc(c.code)} · ${c.count}次)</option>`).join("")}
            </select>
          </div>

          <div class="segmented" style="margin-bottom:12px">
            ${chartBtns.map((b) => `<button type="button" class="seg-btn ${state.labChartKey === b.key ? "active" : ""}" data-action="set-lab-chart" data-chart="${b.key}">${b.label}</button>`).join("")}
          </div>

          <div id="trendsChartHost"></div>

          ${(snap.interventions || []).length ? `
            <div class="tags-wrap" style="margin-top:10px;padding-top:10px;border-top:0.5px solid var(--separator)">
              ${snap.interventions.map((iv) => `<span class="cite-tag">⚑ ${esc(iv.event_date)} ${esc(iv.label)}</span>`).join("")}
            </div>
          ` : ""}
        </div>

        <!-- Single-Indicator Full Historical Ledger & Revision -->
        ${renderIndicatorHistoryCard(snap)}

        <!-- Organ System Filter Pills -->
        <div class="h-scroll">
          ${cats.map((c) => `<button type="button" class="filter-pill ${state.labCategory === c.id ? "active" : ""}" data-action="set-lab-cat" data-cat="${c.id}">${c.label}</button>`).join("")}
        </div>

        ${state.labCategory !== "imaging" ? `
          <div class="stack-sm">
            <div class="section-header">
              <h2 class="section-title" style="font-size:17px">临床正常 vs 个人最优双标尺</h2>
              <span class="section-meta">点卡片联动曲线</span>
            </div>
            ${rulers.length ? rulers.map(renderDualRulerCard).join("") : `<div class="ios-card" style="text-align:center;color:var(--label-tertiary)">该分类暂无结构化指标</div>`}
          </div>
        ` : ""}

        ${(state.labCategory === "all" || state.labCategory === "imaging") ? `
          ${echo.length ? `
            <div class="ios-card">
              <div class="section-header" style="padding:0 0 8px">
                <h2 class="section-title" style="font-size:17px">超声心动图十年对比</h2>
                <span class="section-meta">2016 协和 vs 2026 近期</span>
              </div>
              <div style="overflow-x:auto">
                <table class="echo-table">
                  <thead><tr><th>参数</th><th>2016</th><th>2026</th><th>变化</th><th>备注</th></tr></thead>
                  <tbody>
                    ${echo.map((e) => `
                      <tr>
                        <td><strong>${esc(e.param_cn)}</strong> <span style="color:var(--label-tertiary);font-size:11.5px">${esc(e.param_code)}</span></td>
                        <td>${esc(e.val_2016 || "—")}</td>
                        <td><strong>${esc(e.val_2026 || "—")}</strong> <span style="color:var(--label-tertiary);font-size:11px">${esc(e.unit)}</span></td>
                        <td>${esc(e.delta || "—")}</td>
                        <td style="color:var(--label-secondary);font-size:12px">${esc(e.notes)}</td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>
              </div>
            </div>
          ` : ""}

          ${imaging.length ? `
            <div class="stack-sm">
              <div class="section-header">
                <h2 class="section-title" style="font-size:17px">心脑血管与专科影像时间轴</h2>
                <span class="section-meta">${imaging.length} 项记录</span>
              </div>
              ${imaging.map((im) => `
                <div class="ios-card">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
                    <span style="font-size:13px;font-weight:700;color:var(--ios-blue)">${esc(im.exam_date)} · ${esc(im.institution)}</span>
                    ${statusPill(im.status, im.status_label)}
                  </div>
                  <div style="font-size:15.5px;font-weight:700">${esc(im.item_name)}</div>
                  ${im.quantitative_summary ? `<div style="font-size:13px;font-weight:600;color:var(--label-primary);margin-top:4px">${esc(im.quantitative_summary)}</div>` : ""}
                  <div style="font-size:13.5px;color:var(--label-secondary);margin-top:4px;line-height:1.5">${esc(im.findings)}</div>
                </div>
              `).join("")}
            </div>
          ` : ""}
        ` : ""}
      </div>
    `
  }

  // Daily Monitoring View
  const dailySeries = (snap.daily_series || []).slice(-state.dailyRange)
  const ppgVals = dailySeries.map((d) => d.ppg).filter((v) => v != null)
  const fpgVals = dailySeries.map((d) => d.fpg).filter((v) => v != null)
  const inRange = fpgVals.filter((v) => v <= 6.1).length + ppgVals.filter((v) => v <= 7.8).length
  const totalG = fpgVals.length + ppgVals.length
  const tir = totalG ? Math.round((inRange / totalG) * 100) : null
  const impacts = snap.tag_impacts || []
  const meals = snap.meals || []
  const experiments = snap.experiments || []

  return `
    <div class="stack">
      <div class="page-header">
        <div>
          <div class="page-kicker">日常监测 · 平滑趋势与单餐反馈</div>
          <h1 class="page-title">双轨趋势</h1>
        </div>
        <button type="button" class="secondary-btn" data-action="quick-sub" data-sub="vitals">+ 补录</button>
      </div>

      <div class="segmented">
        <button type="button" class="seg-btn" data-action="set-trends-mode" data-mode="labs">体检档案 (1997–2026)</button>
        <button type="button" class="seg-btn active" data-action="set-trends-mode" data-mode="daily">日常监测 (配对与实验)</button>
      </div>

      <div class="ios-card">
        <div style="margin-bottom:10px">
          <h2 class="section-title" style="font-size:17px">日常体征与 EMA 平滑线</h2>
          <div class="section-meta" style="margin-top:2px">${tir != null ? `近期血糖达标率 TIR ${tir}% · ` : ""}单指按住曲线滑动查看精确数值</div>
        </div>
        <div class="h-scroll" style="margin-bottom:10px">
          ${[7, 14, 30, 90].map((r) => `<button type="button" class="filter-pill ${state.dailyRange === r ? "active" : ""}" style="padding:5px 12px;font-size:12.5px" data-action="set-daily-range" data-range="${r}">近 ${r} 天</button>`).join("")}
        </div>

        <div class="segmented" style="margin-bottom:12px">
          <button type="button" class="seg-btn ${state.dailyMetric === "glucose" ? "active" : ""}" data-action="set-daily-metric" data-metric="glucose">空腹 vs 餐后血糖</button>
          <button type="button" class="seg-btn ${state.dailyMetric === "bp" ? "active" : ""}" data-action="set-daily-metric" data-metric="bp">血压收缩/舒张</button>
          <button type="button" class="seg-btn ${state.dailyMetric === "weight" ? "active" : ""}" data-action="set-daily-metric" data-metric="weight">体重平滑趋势</button>
        </div>

        <div id="trendsChartHost"></div>
      </div>

      <!-- Daily Vitals Ledger & Revision -->
      ${renderDailyVitalsLedger(snap)}

      <!-- Tag Attribution Insights -->
      <div class="ios-card">
        <div class="section-header" style="padding:0 0 10px">
          <h2 class="section-title" style="font-size:17px">场景标签归因洞察</h2>
          <span class="section-meta">对比标记次日指标差异</span>
        </div>
        ${impacts.length ? `
          <div class="stack-sm">
            ${impacts.map((imp) => `
              <div style="display:flex;align-items:center;justify-content:space-between;padding:11px 13px;border-radius:14px;background:${imp.direction === "good" ? "var(--soft-ok-bg)" : imp.direction === "bad" ? "var(--soft-alert-bg)" : "var(--bg-secondary)"}">
                <div>
                  <div style="font-size:14.5px;font-weight:700">${esc(imp.tag)} <span style="font-size:12px;font-weight:500;color:var(--label-secondary)">(累计 ${imp.count} 次)</span></div>
                  <div style="font-size:12px;color:var(--label-secondary)">${esc(imp.metric)}变化</div>
                </div>
                <div class="tabular" style="font-size:16px;font-weight:800;color:${imp.direction === "good" ? "var(--soft-ok-fg)" : imp.direction === "bad" ? "var(--soft-alert-fg)" : "var(--label-primary)"}">
                  ${imp.delta > 0 ? "+" : ""}${imp.delta} ${esc(imp.unit)}
                </div>
              </div>
            `).join("")}
          </div>
        ` : `
          <p style="margin:0;font-size:13.5px;color:var(--label-secondary);line-height:1.55">
            继续在「今日」点选场景标签（如餐后快走、熬夜、晚餐饮酒）并同步次日空腹血糖或血压，同一标签累计记录 2–5 次后将自动呈现个性化影响幅度。
          </p>
        `}
      </div>

      <!-- Single-Meal Glucose Cards (Levels style) -->
      <div class="stack-sm">
        <div class="section-header">
          <h2 class="section-title" style="font-size:17px">单餐饮食与餐后反馈</h2>
          <button type="button" class="section-action" data-action="quick-sub" data-sub="meal">+ 拍照记一餐</button>
        </div>
        ${meals.length ? meals.map((m) => {
          const cls = m.meal_score >= 80 ? "good" : m.meal_score >= 60 ? "mid" : "low"
          return `
            <div class="ios-card meal-card">
              <div class="meal-head">
                <div>
                  <div style="font-size:12px;color:var(--label-tertiary)">${esc(m.eaten_at)} · ${esc(m.meal_type)}</div>
                  <div style="font-size:15.5px;font-weight:700;margin-top:2px">${esc(m.title)}</div>
                </div>
                <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                  <button type="button" class="edit-mini-btn" data-action="edit-meal" data-id="${m.id}">编辑</button>
                  <div class="score-badge ${cls}">
                    <div class="score-num">${m.meal_score}</div>
                    <div class="score-lbl">单餐分</div>
                  </div>
                </div>
              </div>
              <div class="macro-row">
                <span>碳水 <b>${m.est_carbs_g}g</b></span>
                <span>蛋白 <b>${m.est_protein_g}g</b></span>
                <span>热量 <b>${Math.round(m.est_kcal)} kcal</b></span>
                <span>餐后2h <b>${m.ppg_2h != null ? `${m.ppg_2h} mmol/L` : "待补录"}</b></span>
              </div>
              ${m.ai_summary ? `<div style="font-size:13px;color:var(--label-secondary);line-height:1.45">${esc(m.ai_summary)}</div>` : ""}
              ${m.photo_file_id ? `<button type="button" class="file-chip" style="align-self:flex-start" data-action="preview-file" data-file-id="${m.photo_file_id}" data-name="${esc(m.title)}" data-mime="image/jpeg">📷 查看餐食照片</button>` : ""}
            </div>
          `
        }).join("") : `
          <div class="ios-card" style="text-align:center;color:var(--label-secondary);font-size:14px">
            尚未记录餐食，点击「+ 拍照记一餐」即可估算碳水并绑定餐后 2h 血糖提醒。
          </div>
        `}
      </div>

      <!-- N=1 Habit Micro-Experiments -->
      <div class="ios-card">
        <div class="section-header" style="padding:0 0 10px">
          <div>
            <h2 class="section-title" style="font-size:17px">N=1 习惯微实验</h2>
            <span class="section-meta">对照日 vs 实验日，用自己的数据验证习惯</span>
          </div>
          <button type="button" class="section-action" data-action="open-new-experiment">+ 发起实验</button>
        </div>
        ${experiments.length ? `
          <div class="stack-sm">
            ${experiments.map((ex) => {
              const expDays = (ex.days || []).filter((d) => d.arm === "experiment")
              const ctrlDays = (ex.days || []).filter((d) => d.arm === "control")
              const avg = (arr) => arr.length ? (arr.reduce((s, x) => s + x.value, 0) / arr.length).toFixed(2) : "—"
              return `
                <div style="padding:13px;border-radius:14px;background:var(--bg-secondary);border:0.5px solid var(--separator)">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                    <strong style="font-size:15px">${esc(ex.title)}</strong>
                    <button type="button" class="secondary-btn" style="padding:5px 10px;font-size:12px" data-action="log-experiment" data-id="${ex.id}" data-title="${esc(ex.title)}">记录今日</button>
                  </div>
                  <div style="font-size:12.5px;color:var(--label-secondary);margin-top:4px">${esc(ex.hypothesis || "7–14 天个人对照实验")} · 起始 ${esc(ex.start_date)}</div>
                  <div class="macro-row" style="margin-top:8px">
                    <span>实验日均值 (${expDays.length}天): <b style="color:var(--soft-ok-fg)">${avg(expDays)}</b></span>
                    <span>对照日均值 (${ctrlDays.length}天): <b>${avg(ctrlDays)}</b></span>
                  </div>
                </div>
              `
            }).join("")}
          </div>
        ` : `<p style="margin:0;font-size:13.5px;color:var(--label-secondary)">示例：发起「晚饭后快走 15 分钟 vs 久坐」7 天实验，自动对比餐后 2h 血糖均值。</p>`}
      </div>
    </div>
  `
}

function mountActiveTrendsChart(snap) {
  const host = document.getElementById("trendsChartHost")
  if (!host) return

  if (state.trendsMode === "labs") {
    const catalog = snap.indicator_catalog || []
    const findSeries = (code) => catalog.find((c) => c.code.toUpperCase() === code.toUpperCase())?.series || []
    const interventions = snap.interventions || []

    const mapAnnotations = (labels) => {
      const anns = []
      interventions.forEach((iv) => {
        const yr = String(iv.event_date).slice(0, 4)
        const idx = labels.findIndex((l) => String(l).includes(yr))
        if (idx >= 0) anns.push({ index: idx, label: iv.label })
      })
      return anns
    }

    if (state.labChartKey.startsWith("custom:")) {
      const code = state.labChartKey.slice(7)
      const item = catalog.find((c) => c.code === code)
      const ruler = findRuler(code)
      if (!item) return
      const labels = item.series.map((p) => p.date)
      const thresholds = []
      if (ruler?.optimal_max != null) thresholds.push({ label: `最优 <${ruler.optimal_max}`, value: ruler.optimal_max, color: "#34C759" })
      if (ruler?.clinical_max != null) thresholds.push({ label: `临床上限 ${ruler.clinical_max}`, value: ruler.clinical_max, color: "#FF9500" })
      if (ruler?.optimal_min != null) thresholds.push({ label: `最优 ≥${ruler.optimal_min}`, value: ruler.optimal_min, color: "#34C759" })
      mountInteractiveChart(host, {
        labels,
        unit: ` ${item.unit}`,
        datasets: [{ label: `${item.name} (${item.code})`, shortLabel: item.code, color: "#007AFF", data: item.series.map((p) => p.value), fill: true }],
        thresholds,
        annotations: mapAnnotations(labels),
      })
      return
    }

    if (state.labChartKey === "lipids") {
      const tc = findSeries("TC")
      const ldl = findSeries("LDL-C")
      const tg = findSeries("TG")
      const dateSet = new Map()
      ;[...tc, ...ldl, ...tg].forEach((p) => dateSet.set(p.date, p.year))
      const labels = [...dateSet.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map((x) => x[0])
      const align = (arr) => {
        const m = new Map(arr.map((p) => [p.date, p.value]))
        return labels.map((d) => (m.has(d) ? m.get(d) : null))
      }
      mountInteractiveChart(host, {
        labels,
        unit: " mmol/L",
        datasets: [
          { label: "TC 总胆固醇", shortLabel: "TC", color: "#007AFF", data: align(tc) },
          { label: "LDL-C 低密度", shortLabel: "LDL", color: "#FF2D55", data: align(ldl) },
          { label: "TG 甘油三酯", shortLabel: "TG", color: "#FF9500", data: align(tg) },
        ],
        thresholds: [{ label: "LDL 最优 <2.6", value: 2.6, color: "#34C759" }],
        annotations: mapAnnotations(labels),
      })
    } else if (state.labChartKey === "fpg") {
      const fpg = findSeries("FPG/GLU")
      const labels = fpg.map((p) => p.date)
      mountInteractiveChart(host, {
        labels,
        unit: " mmol/L",
        yMin: 4.4,
        yMax: 7.0,
        datasets: [{ label: "空腹血糖 FPG", shortLabel: "FPG", color: "#007AFF", data: fpg.map((p) => p.value), fill: true }],
        thresholds: [
          { label: "个人最优 <5.6", value: 5.6, color: "#34C759" },
          { label: "临床上限 6.05", value: 6.05, color: "#FF9500" },
        ],
        annotations: mapAnnotations(labels),
      })
    } else {
      const ggt = findSeries("GGT")
      const labels = ggt.map((p) => p.date)
      mountInteractiveChart(host, {
        labels,
        unit: " U/L",
        yMin: 0,
        datasets: [{ label: "GGT γ-谷氨酰转移酶", shortLabel: "GGT", color: "#AF52DE", data: ggt.map((p) => p.value), fill: true }],
        thresholds: [{ label: "临床上限 60", value: 60, color: "#FF9500" }],
        annotations: mapAnnotations(labels),
      })
    }
    return
  }

  // Daily chart
  const pts = (snap.daily_series || []).slice(-state.dailyRange)
  const labels = pts.map((p) => p.date)
  if (state.dailyMetric === "glucose") {
    mountInteractiveChart(host, {
      labels,
      unit: " mmol/L",
      datasets: [
        { label: "餐后 2h 血糖", shortLabel: "餐后", color: "#FF9500", data: pts.map((p) => p.ppg) },
        { label: "空腹原始值", shortLabel: "空腹", color: "#93C5FD", data: pts.map((p) => p.fpg), dashed: true, width: 1.8 },
        { label: "空腹平滑趋势 (EMA)", shortLabel: "平滑", color: "#007AFF", data: pts.map((p) => p.fpg_ema), width: 2.8, hideDots: true },
      ],
      thresholds: [
        { label: "空腹最优 5.6", value: 5.6, color: "#34C759" },
        { label: "餐后目标 7.8", value: 7.8, color: "#FF9500" },
      ],
    })
  } else if (state.dailyMetric === "bp") {
    mountInteractiveChart(host, {
      labels,
      unit: " mmHg",
      yMin: 50,
      yMax: 150,
      datasets: [
        { label: "收缩压 (高压)", shortLabel: "高压", color: "#FF2D55", data: pts.map((p) => p.sbp) },
        { label: "舒张压 (低压)", shortLabel: "低压", color: "#5856D6", data: pts.map((p) => p.dbp) },
      ],
      thresholds: [{ label: "家庭血压 <135", value: 135, color: "#FF9500" }],
    })
  } else {
    mountInteractiveChart(host, {
      labels,
      unit: " kg",
      datasets: [
        { label: "原始体重", shortLabel: "体重", color: "#A78BFA", data: pts.map((p) => p.weight), dashed: true, width: 1.8 },
        { label: "平滑趋势线 (EMA)", shortLabel: "平滑", color: "#30B0C7", data: pts.map((p) => p.weight_ema), width: 2.8, fill: true, hideDots: true },
      ],
    })
  }
}

// =========================================================================
// TAB 3: RECORDS (Clinic Brief, Rechecks, Meds, Originals, Data Mgmt)
// =========================================================================

function renderRecordsView(snap) {
  const rechecks = snap.recheck_items || []
  const doneCount = rechecks.filter((r) => r.done).length
  const pct = rechecks.length ? Math.round((doneCount / rechecks.length) * 100) : 0
  const meds = snap.medications || []
  const reports = snap.reports || []
  const unlinked = snap.unlinked_files || []
  const advice = (snap.profile?.clinical_advice_md || "").trim()

  return `
    <div class="stack">
      <div class="page-header">
        <div>
          <div class="page-kicker">病历原件 · 用药与复诊中枢</div>
          <h1 class="page-title">健康档案</h1>
        </div>
      </div>

      <!-- 1-Page Clinic Summary CTA -->
      <div class="clinic-cta">
        <div>
          <div class="clinic-cta-kicker">门诊 3 分钟高效沟通</div>
          <div class="clinic-cta-title">一键生成 1 页复诊摘要</div>
          <div class="clinic-cta-sub">按心内科 / 内分泌科视角自动汇总历年异常、斑块演变、用药与待确认问题，支持直接打印 PDF</div>
        </div>
        <button type="button" class="primary-btn" data-action="open-clinic-summary">生成简报</button>
      </div>

      <div class="desktop-two-col">
        <!-- Recheck Schedule Checklist -->
        <div class="ios-card">
          <div class="section-header" style="padding:0 0 8px">
            <h2 class="section-title" style="font-size:17px">复查排期清单</h2>
            <div style="display:flex;align-items:center;gap:8px">
              <span class="section-meta tabular" style="color:var(--ios-blue);font-weight:700">${doneCount}/${rechecks.length} (${pct}%)</span>
              <button type="button" class="section-action" data-action="open-new-recheck">+ 新增</button>
            </div>
          </div>
          <div class="progress-bar" style="margin-bottom:12px">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>
          <div class="stack-sm">
            ${rechecks.map((r) => `
              <button type="button" class="ios-list-row" style="padding:10px;border-radius:14px;background:var(--bg-secondary)" data-action="toggle-recheck" data-id="${r.id}" data-done="${r.done ? "1" : "0"}">
                <span class="check-circle ${r.done ? "done" : ""}">
                  ${r.done ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>` : ""}
                </span>
                <div class="row-body">
                  <div class="row-title ${r.done ? "done" : ""}" style="font-size:14px">${esc(r.title)}</div>
                  <div class="row-sub">${esc(r.due_label)}${r.notes ? ` · ${esc(r.notes)}` : ""}</div>
                </div>
              </button>
            `).join("")}
          </div>
        </div>

        <!-- Medications & Supply Tracker -->
        <div class="ios-card">
          <div class="section-header" style="padding:0 0 10px">
            <h2 class="section-title" style="font-size:17px">当前用药与药盒余量</h2>
            <button type="button" class="section-action" data-action="open-new-med">+ 新增药物</button>
          </div>
          <div class="stack-sm">
            ${meds.map((m) => {
              const ratio = Math.max(0, Math.min(100, Math.round((m.remaining_units / Math.max(1, m.total_units)) * 100)))
              return `
                <div style="padding:13px;border-radius:15px;background:var(--bg-secondary);border:0.5px solid var(--separator)">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:10px">
                    <div style="min-width:0">
                      <div style="font-size:15px;font-weight:700">${esc(m.name)}</div>
                      <div style="font-size:12.5px;color:var(--label-secondary);margin-top:2px">${esc(m.dose)} · ${esc(m.schedule_time)}</div>
                    </div>
                    <button type="button" class="${m.taken_today ? "secondary-btn" : "primary-btn"}" style="padding:7px 12px;font-size:13px;${m.taken_today ? "background:var(--soft-ok-bg);color:var(--soft-ok-fg)" : ""}" data-action="toggle-med" data-id="${m.id}">
                      ${m.taken_today ? "✓ 已服" : "打卡"}
                    </button>
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;margin:9px 0 5px">
                    <span class="tabular" style="color:${m.low_stock ? "var(--soft-warn-fg)" : "var(--label-secondary)"};font-weight:${m.low_stock ? "700" : "500"}">
                      ${m.low_stock ? "⚠ 余量偏低：" : "药盒余量："}约 ${m.remaining_units} / ${m.total_units} 天
                    </span>
                    <button type="button" class="section-action" style="font-size:12px;padding:0" data-action="refill-med" data-id="${m.id}" data-total="${m.total_units}">续配补满</button>
                  </div>
                  <div class="progress-bar"><div class="progress-fill ${m.low_stock ? "warn" : "ok"}" style="width:${ratio}%"></div></div>
                </div>
              `
            }).join("")}
          </div>
        </div>
      </div>

      <!-- Original Report Archive (1997-2026) with Secure Inline Viewer -->
      <div class="ios-card">
        <div class="section-header" style="padding:0 0 8px">
          <h2 class="section-title" style="font-size:17px">历年体检与门诊原件库 (${reports.length} 份)</h2>
          <button type="button" class="section-action" data-action="quick-sub" data-sub="ocr">+ 上传新报告</button>
        </div>
        <div>
          ${reports.map((rep, idx) => `
            <details class="archive-details" ${idx === 0 ? "open" : ""}>
              <summary class="archive-summary">
                <div style="display:flex;align-items:center;gap:10px;min-width:0">
                  <span class="archive-year">${esc(rep.checkup_date)}</span>
                  <strong style="font-size:14.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(rep.institution)}</strong>
                </div>
                <span style="font-size:12px;color:var(--label-tertiary);flex-shrink:0">${rep.files?.length ? `${rep.files.length} 个原件 ›` : "详情 ›"}</span>
              </summary>
              <div class="archive-body">
                <div>${esc(rep.summary)}</div>
                ${rep.files?.length ? `
                  <div class="file-chip-list">
                    ${rep.files.map((f) => `
                      <button type="button" class="file-chip" data-action="preview-file" data-file-id="${f.id}" data-name="${esc(f.orig_name)}" data-mime="${esc(f.mime_type)}">
                        <span>${f.orig_name.endsWith(".pdf") ? "📄" : /\.(jpe?g|png)$/i.test(f.orig_name) ? "🖼" : "📑"} ${esc(f.orig_name)}</span>
                      </button>
                    `).join("")}
                  </div>
                ` : ""}
              </div>
            </details>
          `).join("")}
        </div>
        ${unlinked.length ? `
          <div style="margin-top:12px;padding-top:12px;border-top:0.5px solid var(--separator)">
            <div style="font-size:13px;font-weight:700;color:var(--label-secondary);margin-bottom:8px">其他归档文档</div>
            <div class="file-chip-list">
              ${unlinked.map((f) => `
                <button type="button" class="file-chip" data-action="preview-file" data-file-id="${f.id}" data-name="${esc(f.orig_name)}" data-mime="${esc(f.mime_type)}">
                  <span>📑 ${esc(f.orig_name)}</span>
                </button>
              `).join("")}
            </div>
          </div>
        ` : ""}
      </div>

      ${advice ? `
        <div class="ios-card">
          <details>
            <summary class="archive-summary">
              <strong style="font-size:16px">临床综合评估与诊疗建议全文</strong>
              <span style="font-size:13px;color:var(--ios-blue);font-weight:600">展开阅读 ›</span>
            </summary>
            <div style="margin-top:12px;font-size:14px;line-height:1.7;color:var(--label-secondary)">${formatMarkdown(advice)}</div>
          </details>
        </div>
      ` : ""}

      <!-- Data Sovereignty & Apple Health Webhook Management -->
      <div class="ios-card">
        <div class="section-header" style="padding:0 0 10px">
          <h2 class="section-title" style="font-size:17px">数据主权与 Apple Health 桥接</h2>
        </div>
        <div class="tags-wrap">
          <button type="button" class="secondary-btn" data-action="open-webhook-guide">🍎 Apple Health Webhook 配置</button>
          <button type="button" class="secondary-btn" data-action="export-data" data-fmt="csv">📊 导出 Excel / CSV</button>
          <button type="button" class="secondary-btn" data-action="export-data" data-fmt="json">💾 导出全量 JSON 备份</button>
          <button type="button" class="secondary-btn" data-action="open-csv-import">📥 导入 CSV 数据</button>
        </div>
      </div>
    </div>
  `
}

// =========================================================================
// TAB 4: AI HEALTH ADVISOR
// =========================================================================

function renderAIView(snap) {
  const quickPrompts = [
    "分析我 29 年血脂与颈动脉斑块演变",
    "空腹血糖与糖化血红蛋白趋势如何？",
    "对比 2016 和 2026 超声心动图变化",
    "GGT 孤立升高和肝功安全性怎么看？",
    "下次心内科和内分泌科复诊重点问什么？",
  ]
  const msgs = snap.ai_messages || []
  const engineLabel = snap.settings?.llm_configured ? `大模型已连接 (${snap.settings.llm_engine})` : "本地真实病历引擎"

  return `
    <div class="stack">
      <div class="page-header">
        <div>
          <div class="page-kicker">已挂载 ${snap.counts?.labs || 0} 条体检 · ${snap.counts?.vitals || 0} 条体征</div>
          <h1 class="page-title">AI 健康顾问</h1>
        </div>
        ${msgs.length ? `<button type="button" class="secondary-btn" data-action="clear-chat">清空对话</button>` : ""}
      </div>

      <div class="sync-bar">
        <div class="sync-left">
          <span class="live-dot"></span>
          <span>推理模式：<strong>${esc(engineLabel)}</strong></span>
        </div>
      </div>

      <div class="h-scroll">
        ${quickPrompts.map((q) => `<button type="button" class="filter-pill" style="color:var(--ios-blue);border-color:rgba(0,122,255,0.28)" data-action="ask-quick" data-q="${esc(q)}">${esc(q)}</button>`).join("")}
      </div>

      <div id="chatFeed" class="chat-feed">
        <div class="bubble-row ai">
          <div class="bubble ai">
            <p>您好！已为您挂载个人健康数据库（含 ${snap.counts?.labs || 0} 条历年检验、${snap.imaging?.length || 0} 条心脑血管影像与近期日常体征）。点击上方快捷问题或直接输入，我将严格引用真实日期与数值为您整理分析。</p>
          </div>
        </div>
        ${msgs.map((m) => `
          <div class="bubble-row ${m.role === "user" ? "user" : "ai"}">
            <div class="bubble ${m.role === "user" ? "user" : "ai"}">
              ${m.role === "user" ? `<p>${esc(m.content)}</p>` : formatMarkdown(m.content)}
              ${m.citations?.length ? `<div class="cite-row">${m.citations.map((c) => `<span class="cite-tag">${esc(c)}</span>`).join("")}</div>` : ""}
            </div>
          </div>
        `).join("")}
        ${state.chatPending ? `<div class="bubble-row ai"><div class="bubble ai"><p>正在检索个人病历并生成分析…</p></div></div>` : ""}
      </div>

      <form id="aiChatForm" class="chat-composer">
        <input id="aiChatInput" type="text" placeholder="语音听写或输入问题，如：分析血脂与斑块..." autocomplete="off" ${state.chatPending ? "disabled" : ""} />
        <button type="submit" class="chat-send-btn" aria-label="发送" ${state.chatPending ? "disabled" : ""}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
        </button>
      </form>

      <p style="margin:0;font-size:12px;color:var(--label-tertiary);text-align:center">
        仅供个人健康记录与复诊沟通参考，不替代执业医师诊断与处方调整。
      </p>
    </div>
  `
}

// =========================================================================
// BOTTOM SHEETS & MODALS (Quick-Log, Clinic Summary, Webhook, Settings)
// =========================================================================

function openSheet(htmlContent) {
  const overlay = document.getElementById("sheetOverlay")
  const content = document.getElementById("sheetContent")
  if (!overlay || !content) return
  content.innerHTML = htmlContent
  overlay.hidden = false
}

function closeSheet() {
  const overlay = document.getElementById("sheetOverlay")
  if (overlay) overlay.hidden = true
}

function openQuickLog(sub = "menu", targetDate = "") {
  const snap = state.snapshot
  const lv = snap?.latest_vitals || {}
  if (targetDate) state.quickLogDate = targetDate
  const effectiveDate = state.quickLogDate || (state.activeTab === "diary" ? state.diaryDate : todayIso())
  const nowTime = `${String(new Date().getHours()).padStart(2, "0")}:${String(new Date().getMinutes()).padStart(2, "0")}`
  const isTodayTarget = effectiveDate === todayIso()
  const tags = (state.activeTab === "diary" && state.diaryData?.date === effectiveDate
    ? state.diaryData.tags_symptoms
    : snap?.today_tags) || { energy_score: 4, sleep_score: 4, comfort_score: 5, symptom_note: "" }

  if (sub === "menu") {
    openSheet(`
      <div class="sheet-header">
        <h2 class="sheet-title">10 秒极速录入</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="关闭">✕</button>
      </div>
      <div class="quick-grid">
        <button type="button" class="quick-tile" data-action="quick-sub" data-sub="vitals">
          <div class="quick-tile-icon" style="background:var(--ios-blue)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
          </div>
          <div class="quick-tile-title">补录体征</div>
          <div class="quick-tile-sub">血糖 / 血压 / 体重 / 步数</div>
        </button>
        <button type="button" class="quick-tile" data-action="quick-sub" data-sub="meal">
          <div class="quick-tile-icon" style="background:var(--ios-green)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
          </div>
          <div class="quick-tile-title">拍照记饮食</div>
          <div class="quick-tile-sub">AI 估算碳水 + 2h 测糖提醒</div>
        </button>
        <button type="button" class="quick-tile" data-action="quick-sub" data-sub="ocr">
          <div class="quick-tile-icon" style="background:var(--ios-purple)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>
          </div>
          <div class="quick-tile-title">传体检报告 OCR</div>
          <div class="quick-tile-sub">PDF / 拍照识别 + 人工校对</div>
        </button>
        <button type="button" class="quick-tile" data-action="quick-sub" data-sub="mood">
          <div class="quick-tile-icon" style="background:var(--ios-orange)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="4" x2="20" y1="21" y2="21"/><line x1="4" x2="20" y1="14" y2="14"/><line x1="4" x2="20" y1="7" y2="7"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="14" r="2"/><circle cx="16" cy="21" r="2"/></svg>
          </div>
          <div class="quick-tile-title">用药与体感滑块</div>
          <div class="quick-tile-sub">精力 / 睡眠 / 症状与服药</div>
        </button>
      </div>
    `)
    return
  }

  if (sub === "vitals") {
    openSheet(`
      <div class="sheet-header">
        <button type="button" class="section-action" data-action="quick-sub" data-sub="menu">‹ 返回</button>
        <h2 class="sheet-title">补录日常体征</h2>
        <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
      </div>
      <form id="vitalsForm" class="stack-sm">
        <div class="field">
          <label>测量日期与时间</label>
          <input name="recorded_at" type="datetime-local" value="${esc(`${effectiveDate}T${nowTime}`)}" required />
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label>血糖 (mmol/L)</label>
            <input name="glucose" type="number" step="0.1" placeholder="如 5.8" />
          </div>
          <div class="field">
            <label>血糖时段</label>
            <select name="gctx">
              <option value="fpg">空腹血糖</option>
              <option value="ppg_2h">餐后 2 小时</option>
            </select>
          </div>
        </div>
        <div class="form-grid-3">
          <div class="field"><label>收缩压 (高压)</label><input name="sbp" type="number" placeholder="${lv.sbp ? Math.round(lv.sbp.value) : 112}" /></div>
          <div class="field"><label>舒张压 (低压)</label><input name="dbp" type="number" placeholder="${lv.dbp ? Math.round(lv.dbp.value) : 72}" /></div>
          <div class="field"><label>脉搏 (bpm)</label><input name="pulse" type="number" placeholder="68" /></div>
        </div>
        <div class="form-grid-3">
          <div class="field"><label>体重 (kg)</label><input name="weight" type="number" step="0.1" placeholder="${lv.weight ? lv.weight.value : 67.5}" /></div>
          <div class="field"><label>步数</label><input name="steps" type="number" placeholder="8000" /></div>
          <div class="field"><label>睡眠 (分钟)</label><input name="sleep_min" type="number" placeholder="450" /></div>
        </div>
        <div class="field"><label>备注（可选）</label><input name="note" type="text" placeholder="如：晨起静息、晚餐后快走 20 分钟" /></div>
        <button type="submit" class="primary-btn full">保存并更新趋势</button>
      </form>
    `)
    return
  }

  if (sub === "meal") {
    state.mealPhoto = null
    openSheet(`
      <div class="sheet-header">
        <button type="button" class="section-action" data-action="quick-sub" data-sub="menu">‹ 返回</button>
        <h2 class="sheet-title">拍照记饮食</h2>
        <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
      </div>
      <form id="mealForm" class="stack-sm">
        <div class="field">
          <label>就餐日期与时间</label>
          <input name="eaten_at" type="datetime-local" value="${esc(`${effectiveDate}T${nowTime}`)}" required />
        </div>
        <div class="field">
          <label>拍餐食照片 / 从相册选择（可选）</label>
          <input id="mealPhotoInput" type="file" accept="image/*" capture="environment" />
        </div>
        <div class="form-grid-2">
          <div class="field">
            <label>餐次</label>
            <select name="meal_type"><option>早餐</option><option selected>午餐</option><option>晚餐</option><option>加餐</option></select>
          </div>
          <div class="field">
            <label>餐后 2h 血糖（可选）</label>
            <input name="ppg_2h" type="number" step="0.1" placeholder="稍后补录可留空" />
          </div>
        </div>
        <div class="field">
          <label>餐食描述</label>
          <div style="display:flex;gap:8px">
            <input id="mealTitleInput" name="title" type="text" required placeholder="如：杂粮饭半碗 + 清蒸鲈鱼 + 西兰花" style="flex:1" />
            <button type="button" class="secondary-btn" data-action="analyze-meal">AI 估算</button>
          </div>
        </div>
        <div class="form-grid-3">
          <div class="field"><label>碳水 (g)</label><input id="mealCarbs" name="est_carbs_g" type="number" step="0.5" value="38" /></div>
          <div class="field"><label>蛋白 (g)</label><input id="mealProtein" name="est_protein_g" type="number" step="0.5" value="24" /></div>
          <div class="field"><label>热量 (kcal)</label><input id="mealKcal" name="est_kcal" type="number" value="440" /></div>
        </div>
        <input id="mealSummary" name="ai_summary" type="hidden" value="" />
        <label style="display:flex;align-items:center;gap:8px;font-size:13.5px;color:var(--label-secondary)">
          <input name="enable_reminder" type="checkbox" ${isTodayTarget ? "checked" : ""} style="width:18px;height:18px;accent-color:var(--ios-green)" />
          <span>保存后开启「餐后 2 小时测血糖」倒计时提醒</span>
        </label>
        <button type="submit" class="primary-btn full green">生成单餐卡片</button>
      </form>
    `)
    return
  }

  if (sub === "ocr") {
    const draft = state.ocrDraft
    openSheet(`
      <div class="sheet-header">
        <button type="button" class="section-action" data-action="quick-sub" data-sub="menu">‹ 返回</button>
        <h2 class="sheet-title">上传体检报告 OCR 校对</h2>
        <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
      </div>
      <div class="stack-sm">
        <div class="field">
          <label>选择医院 PDF 或拍照上传化验单</label>
          <input id="ocrFileInput" type="file" accept=".pdf,image/*" />
        </div>
        <div class="field">
          <label>或粘贴化验单文字（如：LDL-C 3.12, FPG 5.85, GGT 54）</label>
          <textarea id="ocrRawText" rows="2" placeholder="可选：粘贴短信/电子报告指标文本，点击识别自动结构化"></textarea>
        </div>
        <button type="button" class="secondary-btn" data-action="run-ocr">✨ 提取指标并进入校对</button>

        ${draft ? `
          <form id="ocrCommitForm" class="stack-sm" style="margin-top:8px;padding-top:12px;border-top:0.5px solid var(--separator)">
            ${draft.notice ? `<div style="font-size:12.5px;color:var(--ios-purple);background:var(--soft-purple-bg);padding:9px 12px;border-radius:12px">${esc(draft.notice)}</div>` : ""}
            <div class="form-grid-2">
              <div class="field"><label>检查日期</label><input name="checkup_date" type="text" value="${esc(draft.checkup_date || "")}" required /></div>
              <div class="field"><label>医院 / 机构</label><input name="institution" type="text" value="${esc(draft.institution || "门诊复查")}" required /></div>
            </div>
            <div id="ocrRows" class="stack-sm">
              ${(draft.items || []).map((it, i) => `
                <div class="form-grid-3" style="padding:10px;border-radius:12px;background:var(--bg-secondary)">
                  <div class="field"><label>指标名</label><input name="cn_${i}" type="text" value="${esc(it.indicator_cn)}" required /></div>
                  <div class="field"><label>数值</label><input name="val_${i}" type="number" step="0.01" value="${it.value_num ?? ""}" placeholder="数值" /></div>
                  <div class="field"><label>单位</label><input name="unit_${i}" type="text" value="${esc(it.unit || "")}" /></div>
                  <input name="code_${i}" type="hidden" value="${esc(it.indicator_code || it.indicator_cn)}" />
                  <input name="cat_${i}" type="hidden" value="${esc(it.category || "其他")}" />
                  <input name="ref_${i}" type="hidden" value="${esc(it.ref_range || "")}" />
                </div>
              `).join("")}
            </div>
            <input name="row_count" type="hidden" value="${(draft.items || []).length}" />
            <button type="submit" class="primary-btn full purple">人工核对无误 · 写入体检档案</button>
          </form>
        ` : ""}
      </div>
    `)
    return
  }

  if (sub === "mood") {
    const meds = (state.activeTab === "diary" && state.diaryData?.date === effectiveDate
      ? state.diaryData.medications
      : snap?.medications) || []
    openSheet(`
      <div class="sheet-header">
        <button type="button" class="section-action" data-action="quick-sub" data-sub="menu">‹ 返回</button>
        <h2 class="sheet-title">用药与 5 秒体感滑块</h2>
        <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
      </div>
      <div class="stack-sm">
        ${meds.length ? `
          <div class="stack-sm">
            <div style="font-size:13px;font-weight:700;color:var(--label-secondary)">${esc(effectiveDate)} 用药一键打卡</div>
            ${meds.map((m) => {
              const taken = m.taken_on_date !== undefined ? m.taken_on_date : m.taken_today
              return `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-radius:12px;background:var(--bg-secondary)">
                  <div><div style="font-size:14px;font-weight:700">${esc(m.name)}</div><div style="font-size:12px;color:var(--label-secondary)">余量 ${m.remaining_units} 天</div></div>
                  <button type="button" class="${taken ? "secondary-btn" : "primary-btn"}" style="padding:6px 12px;font-size:13px" data-action="toggle-med-date" data-id="${m.id}" data-date="${esc(effectiveDate)}">${taken ? "✓ 已服" : "打卡"}</button>
                </div>
              `
            }).join("")}
          </div>
        ` : ""}
        <form id="moodForm" class="stack-sm" style="margin-top:6px">
          <input type="hidden" name="log_date" value="${esc(effectiveDate)}" />
          <div>
            <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:600;margin-bottom:4px"><span>今日精力</span><span id="lblEnergy" class="tabular">${tags.energy_score} / 5</span></div>
            <input name="energy_score" type="range" min="1" max="5" value="${tags.energy_score}" style="width:100%;accent-color:var(--ios-blue)" />
          </div>
          <div>
            <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:600;margin-bottom:4px"><span>睡眠主观质量</span><span id="lblSleep" class="tabular">${tags.sleep_score} / 5</span></div>
            <input name="sleep_score" type="range" min="1" max="5" value="${tags.sleep_score}" style="width:100%;accent-color:var(--ios-indigo)" />
          </div>
          <div>
            <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:600;margin-bottom:4px"><span>身体舒适度（无胸闷头晕）</span><span id="lblComfort" class="tabular">${tags.comfort_score} / 5</span></div>
            <input name="comfort_score" type="range" min="1" max="5" value="${tags.comfort_score}" style="width:100%;accent-color:var(--ios-green)" />
          </div>
          <div class="field">
            <label>体感 / 副作用备注（复诊对照）</label>
            <input name="symptom_note" type="text" value="${esc(tags.symptom_note || "")}" placeholder="如：精力充沛，无肌肉酸痛或头晕" />
          </div>
          <button type="submit" class="primary-btn full">保存今日体感</button>
        </form>
      </div>
    `)
  }
}

function buildClinicSummaryData(snap, role) {
  const prof = snap.profile || {}
  const ldl = findRuler("LDL-C")
  const tc = findRuler("TC")
  const tg = findRuler("TG")
  const nonHdl = findRuler("nonHDL-C")
  const fpg = findRuler("FPG")
  const hba1c = findRuler("HbA1c")
  const ggt = findRuler("GGT")
  const alt = findRuler("ALT")
  const egfr = findRuler("eGFR")
  const hcy = findRuler("HCY")
  const plaque = (snap.imaging || []).find((i) => i.findings.includes("斑块") || i.item_name.includes("颈"))
  const echoEf = (snap.echo_comparisons || []).find((e) => e.param_code === "LVEF")
  const meds = (snap.medications || []).map((m) => `${m.name} (${m.dose})`).join("；") || "暂无长期处方药"
  const roleName = role === "cardio" ? "心内科复诊版" : role === "endo" ? "内分泌科复诊版" : "综合全科复诊版"

  const points = []
  if (role === "cardio") {
    if (ldl && tg && tc) {
      points.push(`血脂跨年轨迹：LDL-C 最新 ${ldl.value} ${ldl.unit}（峰值 ${ldl.peak}，共 ${ldl.count} 次，目标 <2.6）；TC ${tc.value}、TG ${tg.value}（峰值 ${tg.peak}）${nonHdl ? `、non-HDL-C ${nonHdl.value}` : ""}${hcy ? `、HCY ${hcy.value} μmol/L` : ""}。`)
    }
    if (plaque || echoEf) {
      points.push(`血管与心功能：${plaque ? `${plaque.exam_date} ${plaque.item_name}提示「${plaque.quantitative_summary || plaque.findings}」；` : ""}${echoEf ? `超声心动图 LVEF ${echoEf.val_2016}% → ${echoEf.val_2026}%，心内结构及收缩舒张功能正常。` : ""}`)
    }
    points.push(`安全基线：${alt ? `ALT ${alt.value} U/L、` : ""}${ggt ? `GGT ${ggt.value} U/L、` : ""}${egfr ? `eGFR ${egfr.value} mL/min` : ""}；当前用药：${meds}。`)
    points.push("本次门诊核心请教：1）结合颈动脉斑块与 LDL-C 基线，是否建议启动中等强度他汀（如匹伐他汀或瑞舒伐他汀）及设定 LDL-C 目标值（<2.6 还是 <1.8）？2）用药 4–6 周后复查肝功与 CK 安排。")
  } else if (role === "endo") {
    if (fpg) {
      points.push(`糖代谢轨迹：直系亲属糖尿病史；空腹血糖 FPG 共 ${fpg.count} 次记录，均值 ${fpg.avg}、峰值 ${fpg.peak}，最新 ${fpg.value} ${fpg.unit}（${fpg.checkup_date}）。`)
    }
    if (hba1c) {
      points.push(`糖化血红蛋白：HbA1c 最新 ${hba1c.value}%（${hba1c.checkup_date}），目前待补齐 75g OGTT 与餐后 2 小时血糖精准分型。`)
    }
    points.push(`伴随代谢指标：TG ${tg?.value ?? "--"} / LDL-C ${ldl?.value ?? "--"} / GGT ${ggt?.value ?? "--"}；当前用药：${meds}。`)
    points.push("本次门诊核心请教：1）是否安排 75g OGTT + 空腹胰岛素/C 肽明确分型？2）当前阶段以控碳+抗阻有氧观察为主，还是考虑二甲双胍/阿卡波糖干预？")
  } else {
    points.push(`核心异常聚焦：LDL-C ${ldl?.value ?? "--"}、TG ${tg?.value ?? "--"}、FPG ${fpg?.value ?? "--"}、HbA1c ${hba1c?.value ?? "--"}%、GGT ${ggt?.value ?? "--"}。`)
    if (plaque) points.push(`重要影像：${plaque.exam_date} ${plaque.item_name} — ${plaque.quantitative_summary || plaque.findings}。`)
    points.push(`器官储备良好项：ALT ${alt?.value ?? "--"}、eGFR ${egfr?.value ?? "--"}${echoEf ? `、心超 LVEF ${echoEf.val_2026}%` : ""}。`)
    points.push(`当前用药：${meds}。`)
  }
  return {
    title: `${prof.display_name || "个人"} · 1 页复诊摘要（${roleName}）`,
    meta: `${prof.gender ? `性别：${prof.gender} | ` : ""}${prof.birth_date ? `出生：${prof.birth_date} | ` : ""}${prof.family_history ? `家族史：${prof.family_history} | ` : ""}生成日期：${new Date().toISOString().slice(0, 10)}`,
    points,
    rulers: (snap.dual_rulers || []).slice(0, 8),
  }
}

function openClinicSummary() {
  const snap = state.snapshot
  if (!snap) return
  const data = buildClinicSummaryData(snap, state.clinicRole)

  // Populate dedicated print sheet
  const printHost = document.getElementById("printClinicSheet")
  if (printHost) {
    printHost.innerHTML = `
      <h1>${esc(data.title)}</h1>
      <div style="color:#52525b;margin-bottom:10px">${esc(data.meta)}</div>
      <h2>一、核心病情与门诊沟通要点</h2>
      ${data.points.map((p, i) => `<p style="margin:4px 0"><strong>${i + 1}. </strong>${esc(p)}</p>`).join("")}
      <h2>二、关键体检指标快照（临床参考 vs 个人目标）</h2>
      <table>
        <thead><tr><th>指标</th><th>最新值</th><th>日期</th><th>历史峰值/均值</th><th>个人最优</th><th>状态</th></tr></thead>
        <tbody>
          ${data.rulers.map((r) => `<tr><td>${esc(r.indicator_cn)} (${esc(r.indicator_code)})</td><td><strong>${r.value} ${esc(r.unit)}</strong></td><td>${esc(r.checkup_date)}</td><td>${r.peak} / ${r.avg} (${r.count}次)</td><td>${esc(r.optimal_text)}</td><td>${esc(r.status_label)}</td></tr>`).join("")}
        </tbody>
      </table>
      <p style="margin-top:12px;font-size:10.5px;color:#71717a">由「爱健康」个人健康中枢基于私有体检库自动汇总，仅供门诊复诊沟通参考，不替代执业医师诊断。</p>
    `
  }

  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">1 页复诊摘要预览</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <div class="segmented" style="margin-bottom:14px">
      <button type="button" class="seg-btn ${state.clinicRole === "cardio" ? "active" : ""}" data-action="set-clinic-role" data-role="cardio">心内科视角</button>
      <button type="button" class="seg-btn ${state.clinicRole === "endo" ? "active" : ""}" data-action="set-clinic-role" data-role="endo">内分泌科</button>
      <button type="button" class="seg-btn ${state.clinicRole === "general" ? "active" : ""}" data-action="set-clinic-role" data-role="general">综合全科</button>
    </div>
    <div style="padding:14px;border-radius:16px;background:var(--bg-secondary);border:0.5px solid var(--separator);font-size:13.5px;line-height:1.6">
      <div style="font-weight:700;font-size:15px;margin-bottom:4px">${esc(data.title)}</div>
      <div style="font-size:12px;color:var(--label-secondary);padding-bottom:10px;margin-bottom:10px;border-bottom:0.5px solid var(--separator)">${esc(data.meta)}</div>
      ${data.points.map((p, i) => `<p style="margin:0 0 8px"><strong>${i + 1}. </strong>${esc(p)}</p>`).join("")}
    </div>
    <div class="form-grid-2" style="margin-top:14px">
      <button type="button" class="secondary-btn" data-action="copy-clinic-summary">📋 复制文本摘要</button>
      <button type="button" class="primary-btn" data-action="print-clinic-summary">🖨 打印 / 存为 1 页 PDF</button>
    </div>
  `)
}

function openWebhookGuide() {
  const token = state.snapshot?.settings?.webhook_token || ""
  const webhookUrl = `${apiBase()}/webhook/apple-health`
  const shortcutJson = JSON.stringify(
    { metrics: [{ metric_type: "fpg", value: 5.8, unit: "mmol/L", context: "空腹" }, { metric_type: "sbp", value: 112, unit: "mmHg" }, { metric_type: "dbp", value: 72, unit: "mmHg" }] },
    null,
    2,
  )
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">Apple Health 自动桥接配置</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <div class="stack-sm" style="font-size:13.5px;line-height:1.55">
      <p style="margin:0;color:var(--label-secondary)">支持 <strong>Health Auto Export</strong>（REST API 自动推送）与免费 <strong>iOS 快捷指令</strong> 定时推送血糖、血压、体重、步数、睡眠与心率。</p>
      <div class="field">
        <label>Webhook POST 地址</label>
        <div style="display:flex;gap:8px">
          <input type="text" readonly value="${esc(webhookUrl)}" style="flex:1;font-size:12.5px" />
          <button type="button" class="secondary-btn" data-action="copy-text" data-text="${esc(webhookUrl)}">复制</button>
        </div>
      </div>
      <div class="field">
        <label>鉴权请求头（Authorization）</label>
        <div style="display:flex;gap:8px">
          <input type="text" readonly value="Bearer ${esc(token)}" style="flex:1;font-size:12.5px" />
          <button type="button" class="secondary-btn" data-action="copy-text" data-text="Bearer ${esc(token)}">复制</button>
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end">
        <button type="button" class="section-action" style="font-size:12.5px;color:var(--ios-red)" data-action="rotate-webhook">↻ 重新生成密钥</button>
      </div>
      <div style="padding:12px;border-radius:14px;background:var(--bg-secondary);font-size:12px">
        <div style="font-weight:700;margin-bottom:5px">iOS 快捷指令 JSON 模板：</div>
        <pre style="margin:0;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace">${esc(shortcutJson)}</pre>
      </div>
    </div>
  `)
}

function openEditMealSheet(mealId) {
  const m = (state.diaryData?.meals || []).find((x) => Number(x.id) === Number(mealId))
    || (state.snapshot?.meals || []).find((x) => Number(x.id) === Number(mealId))
  if (!m) return showToast("未找到该餐食记录")
  const eatenLocal = String(m.eaten_at || "").replace(" ", "T").slice(0, 16)
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">编辑饮食记录</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <form id="editMealForm" class="stack-sm">
      <input type="hidden" name="meal_id" value="${m.id}" />
      <div class="form-grid-2">
        <div class="field">
          <label>餐次</label>
          <select name="meal_type">
            ${["早餐", "午餐", "晚餐", "加餐"].map((t) => `<option ${m.meal_type === t ? "selected" : ""}>${t}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>就餐时间</label>
          <input name="eaten_at" type="datetime-local" value="${esc(eatenLocal)}" required />
        </div>
      </div>
      <div class="field"><label>餐食内容</label><input name="title" type="text" value="${esc(m.title)}" required /></div>
      <div class="form-grid-3">
        <div class="field"><label>碳水 (g)</label><input name="est_carbs_g" type="number" step="0.5" value="${m.est_carbs_g ?? 0}" /></div>
        <div class="field"><label>蛋白 (g)</label><input name="est_protein_g" type="number" step="0.5" value="${m.est_protein_g ?? 0}" /></div>
        <div class="field"><label>热量 (kcal)</label><input name="est_kcal" type="number" value="${Math.round(m.est_kcal || 0)}" /></div>
      </div>
      <div class="form-grid-2">
        <div class="field"><label>脂肪 (g)</label><input name="est_fat_g" type="number" step="0.5" value="${m.est_fat_g ?? 0}" /></div>
        <div class="field"><label>餐后 2h 血糖 (mmol/L)</label><input name="ppg_2h" type="number" step="0.1" value="${m.ppg_2h ?? ""}" placeholder="可留空" /></div>
      </div>
      <div class="field"><label>备注 / 点评</label><input name="ai_summary" type="text" value="${esc(m.ai_summary || "")}" placeholder="可选备注" /></div>
      <div class="form-grid-2" style="margin-top:6px">
        <button type="button" class="danger-btn" data-action="delete-meal" data-id="${m.id}">删除此餐</button>
        <button type="submit" class="primary-btn green">保存修改</button>
      </div>
    </form>
  `)
}

function openMedNoteSheet(medId) {
  const m = (state.diaryData?.medications || []).find((x) => Number(x.id) === Number(medId))
  if (!m) return showToast("未找到该药物")
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">服药备注 · ${esc(m.name)}</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <form id="medNoteForm" class="stack-sm">
      <input type="hidden" name="med_id" value="${m.id}" />
      <input type="hidden" name="log_date" value="${esc(state.diaryDate)}" />
      <div style="font-size:13px;color:var(--label-secondary)">日期：<strong>${esc(state.diaryDate)}</strong> · 剂量：${esc(m.dose)}</div>
      <div class="field">
        <label>服药体感 / 副作用 / 实际服用时间备注</label>
        <textarea name="side_effect_note" rows="3" placeholder="如：饭后 20:30 服用，无肌肉酸痛或胃部不适">${esc(m.side_effect_note || "")}</textarea>
      </div>
      <p style="margin:0;font-size:12px;color:var(--label-tertiary)">若当日尚未打卡，保存备注时会自动标记为已服并扣减 1 天余量。</p>
      <button type="submit" class="primary-btn full">保存服药备注</button>
    </form>
  `)
}

function openEditRecordSheet(recordType, recordId, indicatorCode) {
  const snap = state.snapshot
  if (!snap) return
  if (recordType === "vital") {
    const v = (snap.vitals_list || []).find((x) => Number(x.id) === Number(recordId))
      || (state.diaryData?.vitals || []).find((x) => Number(x.id) === Number(recordId))
    if (!v) return showToast("未找到该条体征记录")
    const label = VITAL_LABELS[v.metric_type]?.[0] || v.metric_type
    openSheet(`
      <div class="sheet-header">
        <h2 class="sheet-title">修订体征 · ${esc(label)}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
      </div>
      <form id="editRecordForm" class="stack-sm">
        <input type="hidden" name="record_type" value="vital" />
        <input type="hidden" name="record_id" value="${v.id}" />
        <div class="form-grid-2">
          <div class="field"><label>实测数值</label><input name="value" type="number" step="0.01" value="${esc(v.value)}" required /></div>
          <div class="field"><label>单位</label><input name="unit" type="text" value="${esc(v.unit || "")}" /></div>
        </div>
        <div class="field"><label>测量时间（YYYY-MM-DD HH:MM）</label><input name="recorded_at" type="text" value="${esc(String(v.recorded_at || "").replace("T", " ").slice(0, 16))}" required /></div>
        <div class="field"><label>场景 / 来源说明</label><input name="context" type="text" value="${esc(v.context || "")}" /></div>
        <div class="field"><label>备注</label><input name="note" type="text" value="${esc(v.note || "")}" placeholder="可选备注" /></div>
        <div class="form-grid-2" style="margin-top:6px">
          <button type="button" class="danger-btn" data-action="delete-history-record" data-type="vital" data-id="${v.id}">删除此条</button>
          <button type="submit" class="primary-btn">保存修订</button>
        </div>
      </form>
    `)
    return
  }

  const cat = (snap.indicator_catalog || []).find((c) => c.code === indicatorCode)
  let rec = (cat?.all_records || cat?.series || []).find((r) => r.record_type === "lab" && Number(r.id) === Number(recordId))
  let recName = cat?.name || ""
  let recUnit = cat?.unit || ""
  if (!rec) {
    const dLab = (state.diaryData?.labs || []).find((r) => Number(r.id) === Number(recordId))
    if (dLab) {
      rec = {
        id: dLab.id,
        date: dLab.checkup_date,
        institution: dLab.institution,
        value: dLab.value_num,
        value_text: dLab.value_text,
        unit: dLab.unit,
        ref_range: dLab.ref_range,
        flag: dLab.abnormal_flag,
        notes: dLab.notes,
      }
      recName = dLab.indicator_cn
      recUnit = dLab.unit || ""
    }
  }
  if (!rec) return showToast("未找到该条检验记录")
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">修订历史 · ${esc(recName)}</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <form id="editRecordForm" class="stack-sm">
      <input type="hidden" name="record_type" value="lab" />
      <input type="hidden" name="record_id" value="${rec.id}" />
      <div class="form-grid-2">
        <div class="field"><label>检查日期</label><input name="checkup_date" type="text" value="${esc(rec.date)}" required /></div>
        <div class="field"><label>医院 / 机构</label><input name="institution" type="text" value="${esc(rec.institution || "")}" /></div>
      </div>
      <div class="form-grid-3">
        <div class="field"><label>数值</label><input name="value_num" type="number" step="0.01" value="${rec.value ?? ""}" /></div>
        <div class="field"><label>单位</label><input name="unit" type="text" value="${esc(rec.unit || recUnit)}" /></div>
        <div class="field"><label>状态标记</label><input name="abnormal_flag" type="text" value="${esc(rec.flag || "正常")}" /></div>
      </div>
      <div class="form-grid-2">
        <div class="field"><label>参考范围</label><input name="ref_range" type="text" value="${esc(rec.ref_range || "")}" /></div>
        <div class="field"><label>文本结果（非数值项）</label><input name="value_text" type="text" value="${esc(rec.value_text || "")}" /></div>
      </div>
      <div class="field"><label>临床备注</label><input name="notes" type="text" value="${esc(rec.notes || "")}" /></div>
      <div class="form-grid-2" style="margin-top:6px">
        <button type="button" class="danger-btn" data-action="delete-history-record" data-type="lab" data-id="${rec.id}">删除此条</button>
        <button type="submit" class="primary-btn">保存修订</button>
      </div>
    </form>
  `)
}

function openAddIndicatorRecordSheet(code) {
  const cat = (state.snapshot?.indicator_catalog || []).find((c) => c.code === code)
  if (!cat) return
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">补录 · ${esc(cat.name)} (${esc(cat.code)})</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <form id="addSingleLabForm" class="stack-sm">
      <input type="hidden" name="indicator_cn" value="${esc(cat.name)}" />
      <input type="hidden" name="indicator_code" value="${esc(cat.code)}" />
      <input type="hidden" name="category" value="${esc(cat.category || "其他")}" />
      <div class="form-grid-2">
        <div class="field"><label>检查日期</label><input name="checkup_date" type="date" value="${new Date().toISOString().slice(0, 10)}" required /></div>
        <div class="field"><label>医院 / 机构</label><input name="institution" type="text" value="自测 / 门诊复查" /></div>
      </div>
      <div class="form-grid-2">
        <div class="field"><label>实测数值 (${esc(cat.unit)})</label><input name="value_num" type="number" step="0.01" required placeholder="输入数值" /></div>
        <div class="field"><label>单位</label><input name="unit" type="text" value="${esc(cat.unit || "")}" /></div>
      </div>
      <div class="field"><label>备注（可选）</label><input name="notes" type="text" placeholder="如：空腹晨测 / 换药后复查" /></div>
      <button type="submit" class="primary-btn full">保存到历史曲线</button>
    </form>
  `)
}

function openSettingsSheet() {
  const p = state.prefs
  const acct = state.snapshot?.account || state.auth
  openSheet(`
    <div class="sheet-header">
      <h2 class="sheet-title">账号与外观设置</h2>
      <button type="button" class="sheet-close" data-action="close-sheet">✕</button>
    </div>
    <div class="stack">
      <div style="padding:14px;border-radius:16px;background:var(--bg-secondary);display:flex;justify-content:space-between;align-items:center">
        <div>
          <div style="font-size:15px;font-weight:700">${esc(acct?.username || "未登录")}</div>
          <div style="font-size:12.5px;color:var(--label-secondary)">接口：${esc(apiBase())}</div>
        </div>
        ${state.auth?.token ? `<button type="button" class="secondary-btn" style="color:var(--ios-red)" data-action="sign-out">退出登录</button>` : ""}
      </div>

      <div class="field">
        <label>外观主题</label>
        <div class="segmented">
          <button type="button" class="seg-btn ${p.theme === "system" ? "active" : ""}" data-action="set-theme" data-theme="system">跟随系统</button>
          <button type="button" class="seg-btn ${p.theme === "light" ? "active" : ""}" data-action="set-theme" data-theme="light">浅色</button>
          <button type="button" class="seg-btn ${p.theme === "dark" ? "active" : ""}" data-action="set-theme" data-theme="dark">深色</button>
        </div>
      </div>

      <div class="field">
        <label>NUC 服务线路</label>
        <div class="segmented">
          <button type="button" class="seg-btn ${p.mode === "auto" ? "active" : ""}" data-action="set-mode" data-mode="auto">自动</button>
          <button type="button" class="seg-btn ${p.mode === "external" ? "active" : ""}" data-action="set-mode" data-mode="external">外网 HTTPS</button>
          <button type="button" class="seg-btn ${p.mode === "lan" ? "active" : ""}" data-action="set-mode" data-mode="lan">局域网</button>
        </div>
      </div>
    </div>
  `)
}

// =========================================================================
// SECURE AUTHENTICATED ORIGINAL REPORT VIEWER
// =========================================================================

async function previewOriginalFile(fileId, origName, mime) {
  const overlay = document.getElementById("viewerOverlay")
  const titleEl = document.getElementById("viewerTitle")
  const bodyEl = document.getElementById("viewerBody")
  const dlEl = document.getElementById("viewerDownload")
  if (!overlay || !bodyEl) return

  if (state.viewerBlobUrl) {
    URL.revokeObjectURL(state.viewerBlobUrl)
    state.viewerBlobUrl = null
  }
  titleEl.textContent = origName || "原始报告预览"
  bodyEl.innerHTML = `<div style="color:#fff;font-size:15px">正在安全解密加载原件…</div>`
  overlay.hidden = false

  try {
    const ext = (origName || "").toLowerCase()
    const isHtmlRender = ext.endsWith(".docx") || ext.endsWith(".mht")
    const resp = await apiFetch(`/files/${fileId}${isHtmlRender ? "?render=html" : ""}`)
    const blob = await resp.blob()
    const url = URL.createObjectURL(blob)
    state.viewerBlobUrl = url
    dlEl.href = url
    dlEl.download = origName || "report"

    if ((mime || "").startsWith("image/") || /\.(jpe?g|png|webp)$/i.test(ext)) {
      bodyEl.innerHTML = `<img src="${url}" alt="${esc(origName)}" />`
    } else {
      bodyEl.innerHTML = `<iframe src="${url}" title="${esc(origName)}"></iframe>`
    }
  } catch (err) {
    bodyEl.innerHTML = `<div style="color:#ff9f0a;font-size:14px">原件加载失败：${esc(err.message)}</div>`
  }
}

function closeViewer() {
  const overlay = document.getElementById("viewerOverlay")
  if (overlay) overlay.hidden = true
  if (state.viewerBlobUrl) {
    URL.revokeObjectURL(state.viewerBlobUrl)
    state.viewerBlobUrl = null
  }
}

async function readFileAsBase64(file, maxDim = 1600) {
  if (file.type.startsWith("image/")) {
    return await new Promise((resolve, reject) => {
      const img = new Image()
      const objUrl = URL.createObjectURL(file)
      img.onload = () => {
        URL.revokeObjectURL(objUrl)
        let { width, height } = img
        if (Math.max(width, height) > maxDim) {
          const scale = maxDim / Math.max(width, height)
          width = Math.round(width * scale)
          height = Math.round(height * scale)
        }
        const canvas = document.createElement("canvas")
        canvas.width = width
        canvas.height = height
        canvas.getContext("2d").drawImage(img, 0, 0, width, height)
        const dataUrl = canvas.toDataURL("image/jpeg", 0.84)
        resolve({ base64: dataUrl.split(",")[1], mime: "image/jpeg" })
      }
      img.onerror = reject
      img.src = objUrl
    })
  }
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const res = String(reader.result || "")
      resolve({ base64: res.split(",")[1] || "", mime: file.type || "application/octet-stream" })
    }
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

async function copyClipboard(text, msg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement("textarea")
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand("copy")
    ta.remove()
  }
  showToast(msg)
}

// =========================================================================
// GLOBAL EVENT DELEGATION
// =========================================================================

document.addEventListener("click", async (e) => {
  const tabBtn = e.target.closest("[data-tab]")
  if (tabBtn) {
    state.activeTab = tabBtn.dataset.tab
    if (state.activeTab === "diary") {
      loadDiary(state.diaryDate, true)
    }
    render()
    window.scrollTo({ top: 0, behavior: "instant" })
    return
  }

  const el = e.target.closest("[data-action]")
  if (!el) return
  const act = el.dataset.action

  try {
    if (act === "refresh-sync") {
      await loadBootstrap(false)
    } else if (act === "switch-today-mode") {
      state.activeTab = el.dataset.tabTarget
      if (state.activeTab === "diary") loadDiary(state.diaryDate, true)
      render()
    } else if (act === "open-diary-date") {
      state.activeTab = "diary"
      state.diaryDate = el.dataset.date || todayIso()
      loadDiary(state.diaryDate, true)
      render()
      window.scrollTo({ top: 0, behavior: "instant" })
    } else if (act === "diary-set-date") {
      const next = el.dataset.date || todayIso()
      await loadDiary(next, false)
    } else if (act === "diary-shift") {
      const next = shiftIsoDate(state.diaryDate, Number(el.dataset.delta || 0))
      await loadDiary(next, false)
    } else if (act === "diary-toggle-tag") {
      const tag = el.dataset.tag
      const dt = el.dataset.date || state.diaryDate
      const cur = state.diaryData?.tags_symptoms?.tags || []
      const next = cur.includes(tag) ? cur.filter((t) => t !== tag) : [...cur, tag]
      if (state.diaryData?.tags_symptoms) state.diaryData.tags_symptoms.tags = next
      if (dt === todayIso() && state.snapshot?.today_tags) state.snapshot.today_tags.tags = next
      render()
      await apiFetch("/tags", { method: "POST", body: { log_date: dt, tags: next } })
      await loadDiary(dt, true)
      showToast(`已更新 ${dt} 标签：${tag}`)
    } else if (act === "diary-toggle-todo") {
      const id = Number(el.dataset.id)
      const nextDone = el.dataset.done !== "1"
      const row = (state.diaryData?.todos || []).find((t) => t.id === id)
      if (row) row.done = nextDone ? 1 : 0
      if (state.diaryDate === todayIso()) {
        const snapRow = (state.snapshot?.todos || []).find((t) => t.id === id)
        if (snapRow) snapRow.done = nextDone ? 1 : 0
      }
      render()
      await apiFetch(`/todos/${id}`, { method: "PATCH", body: { done: nextDone } })
    } else if (act === "delete-todo") {
      const id = Number(el.dataset.id)
      await apiFetch(`/todos/${id}`, { method: "DELETE" })
      await loadDiary(state.diaryDate, true)
      if (state.diaryDate === todayIso()) await loadBootstrap(true)
      showToast("已删除该待办")
    } else if (act === "toggle-med-date") {
      const id = Number(el.dataset.id)
      const dt = el.dataset.date || state.diaryDate
      const res = await apiFetch(`/meds/${id}/toggle`, { method: "POST", body: { log_date: dt } })
      await loadDiary(dt, true)
      if (dt === todayIso()) {
        const m = state.snapshot?.medications?.find((x) => x.id === id)
        if (m) {
          m.taken_today = res.taken_on_date
          m.remaining_units = res.remaining_units
          m.low_stock = m.remaining_units <= m.warn_days
        }
      }
      showToast(res.taken_on_date ? `已补录 ${dt} 服药打卡` : `已取消 ${dt} 服药打卡`)
    } else if (act === "edit-med-note") {
      openMedNoteSheet(el.dataset.id)
    } else if (act === "edit-meal") {
      openEditMealSheet(el.dataset.id)
    } else if (act === "delete-meal") {
      if (!confirm("确定要删除这条饮食记录吗？")) return
      await apiFetch(`/meals/${el.dataset.id}`, { method: "DELETE" })
      closeSheet()
      await loadBootstrap(true)
      showToast("饮食记录已删除")
    } else if (act === "open-quick") {
      openQuickLog("menu", state.activeTab === "diary" ? state.diaryDate : todayIso())
    } else if (act === "quick-sub") {
      openQuickLog(el.dataset.sub, el.dataset.date || "")
    } else if (act === "close-sheet") {
      closeSheet()
    } else if (act === "close-viewer") {
      closeViewer()
    } else if (act === "open-settings") {
      openSettingsSheet()
    } else if (act === "sign-out") {
      signOut()
    } else if (act === "set-theme") {
      state.prefs.theme = el.dataset.theme
      writeStore(localStorage, PREF_KEY, state.prefs)
      applyTheme()
      openSettingsSheet()
    } else if (act === "set-mode") {
      state.prefs.mode = el.dataset.mode
      writeStore(localStorage, PREF_KEY, state.prefs)
      openSettingsSheet()
      await loadBootstrap(false)
    } else if (act === "toggle-tag") {
      const tag = el.dataset.tag
      const cur = state.snapshot.today_tags.tags || []
      const next = cur.includes(tag) ? cur.filter((t) => t !== tag) : [...cur, tag]
      state.snapshot.today_tags.tags = next
      render()
      await apiFetch("/tags", { method: "POST", body: { tags: next } })
      showToast(`已更新今日标签：${tag}`)
    } else if (act === "toggle-todo") {
      const id = Number(el.dataset.id)
      const nextDone = el.dataset.done !== "1"
      const row = state.snapshot.todos.find((t) => t.id === id)
      if (row) row.done = nextDone ? 1 : 0
      render()
      await apiFetch(`/todos/${id}`, { method: "PATCH", body: { done: nextDone } })
    } else if (act === "jump-lab") {
      state.activeTab = "trends"
      state.trendsMode = "labs"
      state.labChartKey = el.dataset.chart || "lipids"
      render()
    } else if (act === "jump-daily") {
      state.activeTab = "trends"
      state.trendsMode = "daily"
      if (el.dataset.metric) state.dailyMetric = el.dataset.metric
      render()
    } else if (act === "set-trends-mode") {
      state.trendsMode = el.dataset.mode
      render()
    } else if (act === "set-lab-cat") {
      state.labCategory = el.dataset.cat
      render()
    } else if (act === "set-lab-chart") {
      state.labChartKey = el.dataset.chart
      render()
    } else if (act === "set-lipid-detail") {
      state.lipidDetailCode = el.dataset.code
      render()
    } else if (act === "set-daily-list-filter") {
      state.dailyListFilter = el.dataset.filter
      render()
    } else if (act === "edit-history-record") {
      openEditRecordSheet(el.dataset.type, el.dataset.id, el.dataset.code)
    } else if (act === "open-add-indicator-record") {
      openAddIndicatorRecordSheet(el.dataset.code)
    } else if (act === "delete-history-record") {
      const rtype = el.dataset.type
      const rid = el.dataset.id
      if (!confirm("确定要删除这条历史记录吗？删除后无法撤销。")) return
      await apiFetch(rtype === "vital" ? `/vitals/${rid}` : `/labs/${rid}`, { method: "DELETE" })
      closeSheet()
      await loadBootstrap(true)
      showToast("历史记录已删除，曲线已更新")
    } else if (act === "select-indicator-chart") {
      state.labChartKey = `custom:${el.dataset.code}`
      render()
      document.getElementById("trendsChartHost")?.scrollIntoView({ behavior: "smooth", block: "center" })
    } else if (act === "set-daily-range") {
      state.dailyRange = Number(el.dataset.range)
      render()
    } else if (act === "set-daily-metric") {
      state.dailyMetric = el.dataset.metric
      render()
    } else if (act === "toggle-recheck") {
      const id = Number(el.dataset.id)
      const nextDone = el.dataset.done !== "1"
      const item = state.snapshot.recheck_items.find((r) => r.id === id)
      if (item) item.done = nextDone ? 1 : 0
      render()
      await apiFetch(`/rechecks/${id}`, { method: "PATCH", body: { done: nextDone } })
    } else if (act === "toggle-med") {
      const id = Number(el.dataset.id)
      const res = await apiFetch(`/meds/${id}/toggle`, { method: "POST", body: {} })
      const m = state.snapshot.medications.find((x) => x.id === id)
      if (m) {
        m.taken_today = res.taken_today
        m.remaining_units = res.remaining_units
        m.low_stock = m.remaining_units <= m.warn_days
      }
      render()
      showToast(res.taken_today ? "用药已打卡，药盒余量已扣减" : "已撤销今日打卡")
    } else if (act === "refill-med") {
      const id = Number(el.dataset.id)
      const total = Number(el.dataset.total) || 30
      await apiFetch(`/meds/${id}`, { method: "PATCH", body: { remaining_units: total } })
      await loadBootstrap(true)
      showToast(`药盒余量已续配至 ${total} 天`)
    } else if (act === "open-clinic-summary") {
      openClinicSummary()
    } else if (act === "set-clinic-role") {
      state.clinicRole = el.dataset.role
      openClinicSummary()
    } else if (act === "copy-clinic-summary") {
      const data = buildClinicSummaryData(state.snapshot, state.clinicRole)
      await copyClipboard(`${data.title}\n${data.meta}\n\n${data.points.map((p, i) => `${i + 1}. ${p}`).join("\n")}`, "复诊摘要已复制")
    } else if (act === "print-clinic-summary") {
      closeSheet()
      setTimeout(() => window.print(), 120)
    } else if (act === "preview-file") {
      await previewOriginalFile(el.dataset.fileId, el.dataset.name, el.dataset.mime)
    } else if (act === "open-webhook-guide") {
      openWebhookGuide()
    } else if (act === "copy-text") {
      await copyClipboard(el.dataset.text || "")
    } else if (act === "rotate-webhook") {
      const res = await apiFetch("/webhook/rotate", { method: "POST", body: {} })
      state.snapshot.settings.webhook_token = res.webhook_token
      openWebhookGuide()
      showToast("已生成新的 Webhook 密钥")
    } else if (act === "export-data") {
      const fmt = el.dataset.fmt || "json"
      const resp = await apiFetch(`/export?format=${fmt}`)
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `ai-health-${new Date().toISOString().slice(0, 10)}.${fmt}`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 3000)
      showToast(`已导出 ${fmt.toUpperCase()} 备份`)
    } else if (act === "open-csv-import") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">导入 CSV 健康数据</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="csvImportForm" class="stack-sm">
          <div class="field"><label>选择标准化体检 CSV 或 Apple Health CSV</label><input id="csvFileInput" type="file" accept=".csv,text/csv" required /></div>
          <button type="submit" class="primary-btn full">开始导入</button>
        </form>
      `)
    } else if (act === "open-new-med") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">添加常用药物</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="newMedForm" class="stack-sm">
          <div class="field"><label>药物名称</label><input name="name" type="text" required placeholder="如：匹伐他汀钙片" /></div>
          <div class="form-grid-2">
            <div class="field"><label>剂量</label><input name="dose" type="text" placeholder="2mg · 1片" /></div>
            <div class="field"><label>服药时段</label><input name="schedule_time" type="text" value="每晚睡前" /></div>
          </div>
          <div class="form-grid-2">
            <div class="field"><label>当前余量 (天)</label><input name="remaining_units" type="number" value="30" /></div>
            <div class="field"><label>总片数/天</label><input name="total_units" type="number" value="30" /></div>
          </div>
          <button type="submit" class="primary-btn full">添加药物</button>
        </form>
      `)
    } else if (act === "open-new-recheck") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">新增复查项目</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="newRecheckForm" class="stack-sm">
          <div class="field"><label>复查项目</label><input name="title" type="text" required placeholder="如：血脂四项 + 肝功 + CK" /></div>
          <div class="form-grid-2">
            <div class="field"><label>复查周期提示</label><input name="due_label" type="text" value="3 个月后复查" /></div>
            <div class="field"><label>间隔天数</label><input name="interval_days" type="number" value="90" /></div>
          </div>
          <div class="field"><label>备注</label><input name="notes" type="text" placeholder="如：空腹抽血" /></div>
          <button type="submit" class="primary-btn full">加入复查排期</button>
        </form>
      `)
    } else if (act === "open-intervention") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">添加时间轴干预锚点</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="interventionForm" class="stack-sm">
          <div class="field"><label>事件日期</label><input name="event_date" type="date" value="${new Date().toISOString().slice(0, 10)}" required /></div>
          <div class="field"><label>干预事件名称</label><input name="label" type="text" required placeholder="如：开始控碳饮食 / 启动匹伐他汀" /></div>
          <button type="submit" class="primary-btn full">标注到趋势图</button>
        </form>
      `)
    } else if (act === "open-new-experiment") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">发起 N=1 习惯微实验</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="newExpForm" class="stack-sm">
          <div class="field"><label>实验名称</label><input name="title" type="text" required placeholder="如：晚饭后快走 15 分钟 vs 久坐" /></div>
          <div class="field"><label>观察假设</label><input name="hypothesis" type="text" placeholder="如：观察餐后 2h 血糖峰值是否下降" /></div>
          <div class="field"><label>周期 (天)</label><input name="duration_days" type="number" value="14" /></div>
          <button type="submit" class="primary-btn full">开始实验</button>
        </form>
      `)
    } else if (act === "log-experiment") {
      openSheet(`
        <div class="sheet-header"><h2 class="sheet-title">记录实验日数值</h2><button type="button" class="sheet-close" data-action="close-sheet">✕</button></div>
        <form id="logExpForm" class="stack-sm">
          <input name="exp_id" type="hidden" value="${esc(el.dataset.id)}" />
          <div style="font-size:14px;font-weight:600;color:var(--label-secondary)">${esc(el.dataset.title)}</div>
          <div class="form-grid-2">
            <div class="field">
              <label>分组</label>
              <select name="arm"><option value="experiment">实验日（执行习惯）</option><option value="control">对照日（常规）</option></select>
            </div>
            <div class="field"><label>目标指标数值</label><input name="value" type="number" step="0.1" required placeholder="如餐后血糖 7.2" /></div>
          </div>
          <button type="submit" class="primary-btn full">记录今日对照数据</button>
        </form>
      `)
    } else if (act === "analyze-meal") {
      const desc = document.getElementById("mealTitleInput")?.value || ""
      const photoInput = document.getElementById("mealPhotoInput")
      let imgObj = state.mealPhoto
      if (photoInput?.files?.[0] && !imgObj) {
        imgObj = await readFileAsBase64(photoInput.files[0], 1024)
        state.mealPhoto = imgObj
      }
      showToast("正在估算营养成分…", 1800)
      const res = await apiFetch("/meals/analyze", {
        method: "POST",
        body: { description: desc, image_base64: imgObj?.base64 || "", mime_type: imgObj?.mime || "image/jpeg" },
      })
      if (document.getElementById("mealTitleInput")) document.getElementById("mealTitleInput").value = res.title || desc
      if (document.getElementById("mealCarbs")) document.getElementById("mealCarbs").value = res.est_carbs_g
      if (document.getElementById("mealProtein")) document.getElementById("mealProtein").value = res.est_protein_g
      if (document.getElementById("mealKcal")) document.getElementById("mealKcal").value = res.est_kcal
      if (document.getElementById("mealSummary")) document.getElementById("mealSummary").value = res.ai_summary || ""
      showToast("营养估算已填充，可微调后保存")
    } else if (act === "run-ocr") {
      const fileEl = document.getElementById("ocrFileInput")
      const rawText = document.getElementById("ocrRawText")?.value || ""
      let fileObj = null
      if (fileEl?.files?.[0]) {
        fileObj = await readFileAsBase64(fileEl.files[0], 1800)
        fileObj.filename = fileEl.files[0].name
        state.ocrFile = fileObj
      }
      showToast("正在提取检验单字段…", 2000)
      state.ocrDraft = await apiFetch("/labs/ocr", {
        method: "POST",
        body: {
          raw_text: rawText,
          image_base64: fileObj?.base64 || "",
          mime_type: fileObj?.mime || "image/jpeg",
          filename: fileObj?.filename || "",
        },
      })
      openQuickLog("ocr")
    } else if (act === "ask-quick") {
      await sendAIChat(el.dataset.q)
    } else if (act === "clear-chat") {
      await apiFetch("/ai/chat", { method: "DELETE" })
      state.snapshot.ai_messages = []
      render()
      showToast("对话已清空")
    }
  } catch (err) {
    showToast(err.message || "操作失败", 3000)
  }
})

document.addEventListener("change", (e) => {
  if (e.target.id === "indicatorPicker" && e.target.value) {
    state.labChartKey = e.target.value
    render()
  } else if (e.target.id === "diaryDatePicker" && e.target.value) {
    loadDiary(e.target.value, false)
  }
})

document.addEventListener("input", (e) => {
  if (e.target.name === "energy_score") {
    const el = document.getElementById("lblEnergy")
    if (el) el.textContent = `${e.target.value} / 5`
  } else if (e.target.name === "sleep_score") {
    const el = document.getElementById("lblSleep")
    if (el) el.textContent = `${e.target.value} / 5`
  } else if (e.target.name === "comfort_score") {
    const el = document.getElementById("lblComfort")
    if (el) el.textContent = `${e.target.value} / 5`
  }
})

async function sendAIChat(question) {
  const q = String(question || "").trim()
  if (!q || state.chatPending) return
  state.chatPending = true
  state.snapshot.ai_messages = [...(state.snapshot.ai_messages || []), { role: "user", content: q, citations: [] }]
  render()
  try {
    const res = await apiFetch("/ai/chat", { method: "POST", body: { question: q } })
    state.snapshot.ai_messages.push({ role: "ai", content: res.reply, citations: res.citations || [] })
  } catch (err) {
    showToast(err.message || "AI 助手暂不可用", 3000)
  } finally {
    state.chatPending = false
    render()
  }
}

document.addEventListener("submit", async (e) => {
  e.preventDefault()
  const form = e.target
  const fd = new FormData(form)
  try {
    if (form.id === "loginForm") {
      state.prefs.mode = String(fd.get("mode") || "auto")
      await loginWithAlist(String(fd.get("username") || "").trim(), String(fd.get("password") || ""), fd.get("remember") === "on")
      await loadBootstrap(false)
    } else if (form.id === "vitalsForm") {
      const items = []
      const rawAt = String(fd.get("recorded_at") || "").trim().replace(" ", "T")
      const recIso = rawAt ? (rawAt.length === 16 ? `${rawAt}:00` : rawAt.slice(0, 19)) : new Date().toISOString().slice(0, 19)
      const note = String(fd.get("note") || "")
      const add = (key, mtype, unit, ctx) => {
        const raw = fd.get(key)
        if (raw !== null && String(raw).trim() !== "") {
          items.push({ metric_type: mtype, value: Number(raw), unit, context: ctx, recorded_at: recIso, note })
        }
      }
      const gctx = String(fd.get("gctx") || "fpg")
      add("glucose", gctx, "mmol/L", gctx === "fpg" ? "空腹" : "餐后2h")
      add("sbp", "sbp", "mmHg", "家庭自测")
      add("dbp", "dbp", "mmHg", "家庭自测")
      add("pulse", "pulse", "bpm", "家庭自测")
      add("weight", "weight", "kg", "晨起")
      add("steps", "steps", "步", "今日")
      add("sleep_min", "sleep_min", "min", "昨晚")
      if (!items.length) return showToast("请至少填写一项体征数值")
      await apiFetch("/vitals", { method: "POST", body: { items } })
      closeSheet()
      await loadBootstrap(true)
      showToast(`已保存 ${items.length} 项体征并同步趋势`)
    } else if (form.id === "mealForm") {
      const photoInput = document.getElementById("mealPhotoInput")
      let imgObj = state.mealPhoto
      if (photoInput?.files?.[0] && !imgObj) {
        imgObj = await readFileAsBase64(photoInput.files[0], 1024)
      }
      const eatenAt = String(fd.get("eaten_at") || "").trim().replace(" ", "T").slice(0, 16)
      await apiFetch("/meals", {
        method: "POST",
        body: {
          title: String(fd.get("title") || "").trim(),
          meal_type: String(fd.get("meal_type") || "正餐"),
          eaten_at: eatenAt || undefined,
          est_carbs_g: Number(fd.get("est_carbs_g") || 40),
          est_protein_g: Number(fd.get("est_protein_g") || 20),
          est_kcal: Number(fd.get("est_kcal") || 420),
          ppg_2h: fd.get("ppg_2h") ? Number(fd.get("ppg_2h")) : null,
          ai_summary: String(fd.get("ai_summary") || ""),
          enable_reminder: fd.get("enable_reminder") === "on",
          image_base64: imgObj?.base64 || "",
          mime_type: imgObj?.mime || "image/jpeg",
        },
      })
      state.mealPhoto = null
      closeSheet()
      if (state.activeTab !== "diary") {
        state.activeTab = "trends"
        state.trendsMode = "daily"
      } else if (eatenAt) {
        state.diaryDate = eatenAt.slice(0, 10)
      }
      await loadBootstrap(true)
      showToast("单餐卡片已保存")
    } else if (form.id === "ocrCommitForm") {
      const count = Number(fd.get("row_count") || 0)
      const items = []
      for (let i = 0; i < count; i++) {
        const cn = String(fd.get(`cn_${i}`) || "").trim()
        const val = fd.get(`val_${i}`)
        if (cn && val !== null && String(val).trim() !== "") {
          items.push({
            indicator_cn: cn,
            indicator_code: String(fd.get(`code_${i}`) || cn),
            category: String(fd.get(`cat_${i}`) || "其他"),
            value_num: Number(val),
            unit: String(fd.get(`unit_${i}`) || ""),
            ref_range: String(fd.get(`ref_${i}`) || ""),
          })
        }
      }
      if (!items.length) return showToast("请至少填写一项有效检验数值")
      await apiFetch("/labs", {
        method: "POST",
        body: {
          checkup_date: String(fd.get("checkup_date") || ""),
          institution: String(fd.get("institution") || "门诊复查"),
          items,
          file_base64: state.ocrFile?.base64 || "",
          filename: state.ocrFile?.filename || "",
          mime_type: state.ocrFile?.mime || "application/octet-stream",
        },
      })
      state.ocrDraft = null
      state.ocrFile = null
      closeSheet()
      await loadBootstrap(true)
      showToast(`已成功入库 ${items.length} 项体检指标`)
    } else if (form.id === "moodForm") {
      const targetDate = String(fd.get("log_date") || (state.activeTab === "diary" ? state.diaryDate : todayIso()))
      await apiFetch("/tags", {
        method: "POST",
        body: {
          log_date: targetDate,
          energy_score: Number(fd.get("energy_score")),
          sleep_score: Number(fd.get("sleep_score")),
          comfort_score: Number(fd.get("comfort_score")),
          symptom_note: String(fd.get("symptom_note") || ""),
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast(`已保存 ${targetDate} 主观状态`)
    } else if (form.id === "diaryNoteForm") {
      const targetDate = String(fd.get("log_date") || state.diaryDate)
      await apiFetch("/tags", {
        method: "POST",
        body: { log_date: targetDate, symptom_note: String(fd.get("symptom_note") || "").trim() },
      })
      await loadDiary(targetDate, true)
      if (targetDate === todayIso() && state.snapshot?.today_tags) {
        state.snapshot.today_tags.symptom_note = String(fd.get("symptom_note") || "").trim()
      }
      showToast("当日随记已保存")
    } else if (form.id === "diaryAddTodoForm") {
      const targetDate = String(fd.get("log_date") || state.diaryDate)
      const title = String(fd.get("title") || "").trim()
      if (!title) return
      await apiFetch("/todos", { method: "POST", body: { log_date: targetDate, title } })
      await loadDiary(targetDate, true)
      if (targetDate === todayIso()) await loadBootstrap(true)
      showToast("已添加待办")
    } else if (form.id === "editMealForm") {
      const mid = String(fd.get("meal_id"))
      const ppgRaw = fd.get("ppg_2h")
      await apiFetch(`/meals/${mid}`, {
        method: "PATCH",
        body: {
          meal_type: String(fd.get("meal_type") || "正餐"),
          eaten_at: String(fd.get("eaten_at") || "").trim().replace(" ", "T").slice(0, 16),
          title: String(fd.get("title") || "").trim(),
          est_carbs_g: Number(fd.get("est_carbs_g") || 0),
          est_protein_g: Number(fd.get("est_protein_g") || 0),
          est_fat_g: Number(fd.get("est_fat_g") || 0),
          est_kcal: Number(fd.get("est_kcal") || 0),
          ppg_2h: ppgRaw !== null && String(ppgRaw).trim() !== "" ? Number(ppgRaw) : null,
          ai_summary: String(fd.get("ai_summary") || "").trim(),
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("饮食记录已更新")
    } else if (form.id === "medNoteForm") {
      const medId = String(fd.get("med_id"))
      const targetDate = String(fd.get("log_date") || state.diaryDate)
      await apiFetch(`/meds/${medId}/log`, {
        method: "PATCH",
        body: { log_date: targetDate, side_effect_note: String(fd.get("side_effect_note") || "").trim() },
      })
      closeSheet()
      await loadDiary(targetDate, true)
      if (targetDate === todayIso()) await loadBootstrap(true)
      showToast("服药备注已保存")
    } else if (form.id === "aiChatForm") {
      const input = document.getElementById("aiChatInput")
      const q = input?.value || ""
      if (input) input.value = ""
      await sendAIChat(q)
    } else if (form.id === "newMedForm") {
      await apiFetch("/meds", {
        method: "POST",
        body: {
          name: String(fd.get("name")),
          dose: String(fd.get("dose")),
          schedule_time: String(fd.get("schedule_time")),
          remaining_units: Number(fd.get("remaining_units") || 30),
          total_units: Number(fd.get("total_units") || 30),
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("已添加常用药物")
    } else if (form.id === "newRecheckForm") {
      await apiFetch("/rechecks", {
        method: "POST",
        body: {
          title: String(fd.get("title")),
          due_label: String(fd.get("due_label")),
          interval_days: Number(fd.get("interval_days") || 90),
          notes: String(fd.get("notes") || ""),
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("已加入复查排期")
    } else if (form.id === "interventionForm") {
      await apiFetch("/interventions", {
        method: "POST",
        body: { event_date: String(fd.get("event_date")), label: String(fd.get("label")) },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("已在跨年趋势图添加干预锚点")
    } else if (form.id === "newExpForm") {
      await apiFetch("/experiments", {
        method: "POST",
        body: {
          title: String(fd.get("title")),
          hypothesis: String(fd.get("hypothesis")),
          duration_days: Number(fd.get("duration_days") || 14),
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("N=1 习惯微实验已启动")
    } else if (form.id === "logExpForm") {
      const id = Number(fd.get("exp_id"))
      await apiFetch(`/experiments/${id}`, {
        method: "PATCH",
        body: { add_day: { arm: String(fd.get("arm")), value: Number(fd.get("value")) } },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("今日实验数据已记录")
    } else if (form.id === "editRecordForm") {
      const rtype = String(fd.get("record_type"))
      const rid = String(fd.get("record_id"))
      if (rtype === "vital") {
        await apiFetch(`/vitals/${rid}`, {
          method: "PATCH",
          body: {
            recorded_at: String(fd.get("recorded_at") || "").trim().replace(" ", "T"),
            value: Number(fd.get("value")),
            unit: String(fd.get("unit") || "").trim(),
            context: String(fd.get("context") || "").trim(),
            note: String(fd.get("note") || "").trim(),
          },
        })
      } else {
        const rawVal = fd.get("value_num")
        await apiFetch(`/labs/${rid}`, {
          method: "PATCH",
          body: {
            checkup_date: String(fd.get("checkup_date") || "").trim(),
            institution: String(fd.get("institution") || "").trim(),
            value_num: rawVal !== null && String(rawVal).trim() !== "" ? Number(rawVal) : null,
            value_text: String(fd.get("value_text") || "").trim(),
            unit: String(fd.get("unit") || "").trim(),
            ref_range: String(fd.get("ref_range") || "").trim(),
            abnormal_flag: String(fd.get("abnormal_flag") || "").trim(),
            notes: String(fd.get("notes") || "").trim(),
          },
        })
      }
      closeSheet()
      await loadBootstrap(true)
      showToast("历史数据已修订，曲线与统计已刷新")
    } else if (form.id === "addSingleLabForm") {
      await apiFetch("/labs", {
        method: "POST",
        body: {
          checkup_date: String(fd.get("checkup_date") || ""),
          institution: String(fd.get("institution") || "自测 / 门诊"),
          items: [
            {
              indicator_cn: String(fd.get("indicator_cn")),
              indicator_code: String(fd.get("indicator_code")),
              category: String(fd.get("category") || "其他"),
              value_num: Number(fd.get("value_num")),
              unit: String(fd.get("unit") || ""),
              notes: String(fd.get("notes") || ""),
            },
          ],
        },
      })
      closeSheet()
      await loadBootstrap(true)
      showToast("已补录至该指标历史曲线")
    } else if (form.id === "csvImportForm") {
      const file = document.getElementById("csvFileInput")?.files?.[0]
      if (!file) return
      const text = await file.text()
      const res = await apiFetch("/import/csv", { method: "POST", body: { csv_text: text } })
      closeSheet()
      await loadBootstrap(true)
      showToast(`已成功导入 ${res.imported} 条健康记录`)
    }
  } catch (err) {
    showToast(err.message || "提交失败", 3200)
  }
})

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const viewer = document.getElementById("viewerOverlay")
    const sheet = document.getElementById("sheetOverlay")
    if (viewer && !viewer.hidden) {
      closeViewer()
    } else if (sheet && !sheet.hidden) {
      closeSheet()
    }
  }
})

// Boot sequence (non-blocking)
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {})
}

window.addEventListener("DOMContentLoaded", () => {
  applyTheme()
  // Allow dev testing override (?dev_token=1)
  try {
    const qs = new URLSearchParams(window.location.search)
    if (qs.get("dev_token")) {
      state.auth = { token: qs.get("dev_token"), username: qs.get("dev_user") || "admin" }
    }
  } catch {
    /* ignore */
  }
  loadBootstrap(true)
  countdownTimer = setInterval(() => {
    if (state.activeTab === "today" && getActiveMealReminder(state.snapshot)) render()
  }, 60000)
})
