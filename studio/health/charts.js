/**
 * Interactive SVG Chart Engine (Zero CDN dependencies, high-DPI, Apple Health visual language).
 * Supports multi-series lines, threshold bands, intervention anchors, and 1-finger horizontal scrubbing.
 */

function lblFormat(lbl) {
  return String(lbl ?? "")
    .replace(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/, "$1/$2")
    .replace(/^(\d{4})年.*/, "$1")
    .replace(/近期$/, "")
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

export function renderSparkline(values = [], color = "#007AFF", width = 88, height = 28) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v))
  if (nums.length < 2) return ""
  const min = Math.min(...nums)
  const max = Math.max(...nums)
  const span = max - min || 1
  const pad = 3
  const pts = nums.map((v, i) => {
    const x = pad + (i / (nums.length - 1)) * (width - pad * 2)
    const y = height - pad - ((v - min) / span) * (height - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const last = pts[pts.length - 1].split(",")
  return `
    <svg class="sparkline" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
      <polyline fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts.join(" ")}" opacity="0.88" />
      <circle cx="${last[0]}" cy="${last[1]}" r="3" fill="${color}" />
    </svg>
  `
}

/**
 * Mounts an interactive touch-scrubbable SVG line chart inside `container`.
 * @param {HTMLElement} container
 * @param {Object} cfg
 *   - labels: string[]
 *   - datasets: Array<{ label, color, data: (number|null)[], dashed?: boolean, fill?: boolean, width?: number, unit?: string }>
 *   - thresholds?: Array<{ label, value, color }>
 *   - annotations?: Array<{ index: number, label: string }>
 *   - yMin?: number, yMax?: number, unit?: string
 */
export function mountInteractiveChart(container, cfg) {
  if (!container) return
  const labels = cfg.labels || []
  const datasets = cfg.datasets || []
  const thresholds = cfg.thresholds || []
  const annotations = cfg.annotations || []

  if (!labels.length || !datasets.some((d) => (d.data || []).some((v) => v != null))) {
    container.innerHTML = `<div class="chart-empty">暂无足够数据绘制趋势图，点击底部「+」开始记录。</div>`
    return
  }

  const allVals = []
  datasets.forEach((d) => (d.data || []).forEach((v) => { if (v != null && Number.isFinite(v)) allVals.push(v) }))
  thresholds.forEach((t) => { if (Number.isFinite(t.value)) allVals.push(t.value) })

  const rawMin = Math.min(...allVals)
  const rawMax = Math.max(...allVals)
  const rawSpan = rawMax - rawMin || Math.max(1, Math.abs(rawMax) * 0.2)
  const yMin = cfg.yMin != null ? Math.min(cfg.yMin, rawMin - rawSpan * 0.1) : Math.max(0, rawMin - rawSpan * 0.16)
  const yMax = cfg.yMax != null ? Math.max(cfg.yMax, rawMax + rawSpan * 0.1) : rawMax + rawSpan * 0.16
  const ySpan = yMax - yMin || 1

  const W = 600
  const H = 236
  const padL = 42
  const padR = 26
  const padT = 18
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const xAt = (i) => labels.length === 1 ? padL + plotW / 2 : padL + (i / (labels.length - 1)) * plotW
  const yAt = (v) => padT + plotH - ((v - yMin) / ySpan) * plotH

  // Grid lines (4 steps)
  const yTicks = []
  for (let i = 0; i <= 4; i++) {
    const val = yMin + (ySpan * i) / 4
    const y = yAt(val)
    const fmt = ySpan < 5 ? val.toFixed(1) : Math.round(val)
    yTicks.push(`
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="chart-grid-line" />
      <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="chart-axis-text">${fmt}</text>
    `)
  }

  // X ticks (non-overlapping, right-aligned last tick so edges never clip)
  const xTicks = []
  const maxTicks = Math.min(5, labels.length)
  const chosen = new Set([0, labels.length - 1])
  if (maxTicks > 2) {
    for (let k = 1; k < maxTicks - 1; k++) {
      chosen.add(Math.round((k / (maxTicks - 1)) * (labels.length - 1)))
    }
  }
  const sortedIdx = [...chosen].sort((a, b) => a - b)
  let lastX = -999
  sortedIdx.forEach((i, pos) => {
    const x = xAt(i)
    const isFirst = pos === 0
    const isLast = pos === sortedIdx.length - 1
    if (!isFirst && !isLast && (x - lastX < 74 || xAt(labels.length - 1) - x < 74)) return
    lastX = x
    const anchor = isFirst ? "start" : isLast ? "end" : "middle"
    const shortLbl = String(lblFormat(labels[i]))
    xTicks.push(`<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${anchor}" class="chart-axis-text">${esc(shortLbl)}</text>`)
  })

  // Reference threshold lines
  const threshSvg = thresholds.map((t) => {
    const y = yAt(t.value)
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${t.color}" stroke-width="1.4" stroke-dasharray="5 4" opacity="0.85" />
      <rect x="${W - padR - 92}" y="${(y - 16).toFixed(1)}" width="90" height="15" rx="4" fill="${t.color}" opacity="0.14" />
      <text x="${W - padR - 4}" y="${(y - 5).toFixed(1)}" text-anchor="end" font-size="10" font-weight="600" fill="${t.color}">${esc(t.label)}</text>
    `
  }).join("")

  // Intervention event markers
  const annSvg = annotations.map((a) => {
    const x = xAt(a.index)
    return `
      <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="#5856D6" stroke-width="1.3" stroke-dasharray="3 3" opacity="0.7" />
      <circle cx="${x.toFixed(1)}" cy="${padT + 4}" r="3.5" fill="#5856D6" />
    `
  }).join("")

  // Series paths & dots
  const uid = `g${Math.random().toString(36).slice(2, 8)}`
  const defs = []
  const seriesSvg = datasets.map((ds, dsIdx) => {
    const pts = []
    ;(ds.data || []).forEach((v, i) => {
      if (v != null && Number.isFinite(v)) pts.push({ i, x: xAt(i), y: yAt(v), v })
    })
    if (!pts.length) return ""
    const pathD = pts.map((p, k) => `${k === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")
    let fillSvg = ""
    if (ds.fill && pts.length >= 2) {
      const gid = `${uid}_${dsIdx}`
      defs.push(`
        <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${ds.color}" stop-opacity="0.22" />
          <stop offset="100%" stop-color="${ds.color}" stop-opacity="0.01" />
        </linearGradient>
      `)
      const areaD = `${pathD} L${pts[pts.length - 1].x.toFixed(1)},${(H - padB).toFixed(1)} L${pts[0].x.toFixed(1)},${(H - padB).toFixed(1)} Z`
      fillSvg = `<path d="${areaD}" fill="url(#${gid})" />`
    }
    const strokeW = ds.width || 2.5
    const dash = ds.dashed ? `stroke-dasharray="5 4"` : ""
    const dots = ds.hideDots
      ? ""
      : pts.map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.6" fill="var(--bg-card)" stroke="${ds.color}" stroke-width="2.2" />`).join("")
    return `${fillSvg}<path d="${pathD}" fill="none" stroke="${ds.color}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" ${dash} />${dots}`
  }).join("")

  const legendHtml = datasets.map((ds) => `
    <span class="chart-legend-item">
      <i class="chart-legend-dot" style="background:${ds.color}"></i>
      <span>${esc(ds.label)}</span>
    </span>
  `).join("")

  container.innerHTML = `
    <div class="svg-chart-wrap">
      <div class="chart-scrub-pill" hidden></div>
      <svg class="svg-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="趋势折线图">
        <defs>${defs.join("")}</defs>
        ${yTicks.join("")}
        ${xTicks.join("")}
        ${threshSvg}
        ${annSvg}
        ${seriesSvg}
        <g class="chart-crosshair" style="display:none">
          <line class="chart-crosshair-line" x1="0" y1="${padT}" x2="0" y2="${H - padB}" />
        </g>
      </svg>
      <div class="chart-legend">${legendHtml}</div>
    </div>
  `

  const svg = container.querySelector(".svg-chart")
  const pill = container.querySelector(".chart-scrub-pill")
  const cross = container.querySelector(".chart-crosshair")
  const crossLine = container.querySelector(".chart-crosshair-line")

  function updateScrub(clientX) {
    const rect = svg.getBoundingClientRect()
    const relX = ((clientX - rect.left) / rect.width) * W
    const clamped = Math.max(padL, Math.min(W - padR, relX))
    const ratio = (clamped - padL) / plotW
    const idx = labels.length === 1 ? 0 : Math.round(ratio * (labels.length - 1))
    const cx = xAt(idx)
    cross.style.display = ""
    crossLine.setAttribute("x1", cx.toFixed(1))
    crossLine.setAttribute("x2", cx.toFixed(1))

    const rows = datasets
      .map((ds) => {
        const val = ds.data?.[idx]
        if (val == null || !Number.isFinite(val)) return null
        return `<span class="scrub-val"><i style="background:${ds.color}"></i>${esc(ds.shortLabel || ds.label)} <b>${val}</b>${esc(ds.unit || cfg.unit || "")}</span>`
      })
      .filter(Boolean)
    const ann = annotations.find((a) => a.index === idx)
    const annHtml = ann ? `<span class="scrub-ann">⚑ ${esc(ann.label)}</span>` : ""
    pill.hidden = false
    pill.innerHTML = `<span class="scrub-date">${esc(labels[idx])}</span>${rows.join("")}${annHtml}`
  }

  function hideScrub() {
    cross.style.display = "none"
    pill.hidden = true
  }

  let dragging = false
  svg.addEventListener("pointerdown", (e) => {
    dragging = true
    svg.setPointerCapture?.(e.pointerId)
    updateScrub(e.clientX)
  })
  svg.addEventListener("pointermove", (e) => {
    if (dragging || e.pointerType === "mouse") updateScrub(e.clientX)
  })
  svg.addEventListener("pointerup", () => { dragging = false })
  svg.addEventListener("pointerleave", () => { if (!dragging) hideScrub() })
}
