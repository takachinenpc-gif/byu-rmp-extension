// ── RMP Schedule Optimizer ────────────────────────────────────────────────────
// Captures sections as the user browses MyMAP, then finds the best conflict-free
// schedule combinations ranked by professor rating + user preferences.

const COLORS = [
  "#2563eb","#7c3aed","#db2777","#d97706","#059669","#0891b2","#dc2626","#65a30d"
];

// courseStore: { [courseKey]: { name, sections: Section[] } }
// Section: { id, course, professor, rating, numRatings, days, startMin, endMin, seatsLeft }
let courseStore = {};
let colorMap    = {}; // courseKey → color
let colorIndex  = 0;

// ── Parse helpers ─────────────────────────────────────────────────────────────

function parseTimeStr(t) {
  // Handles "8a", "12p", "8:50a", "12:30p", "9:00am", etc.
  const m = t.trim().match(/^(\d+)(?::(\d+))?\s*([ap])/i);
  if (!m) return null;
  let h = parseInt(m[1]), min = parseInt(m[2] ?? "0");
  const ap = m[3].toLowerCase();
  if (ap === "p" && h !== 12) h += 12;
  if (ap === "a" && h === 12) h = 0;
  return h * 60 + min;
}

function parseDays(str) {
  // "TTh" → [2,4], "MWF" → [1,3,5], "MW" → [1,3]
  const result = [];
  let i = 0;
  const s = str.trim();
  while (i < s.length) {
    if (s[i] === "T" && s[i + 1] === "h") { result.push(4); i += 2; }
    else if (s[i] === "M")  { result.push(1); i++; }
    else if (s[i] === "T")  { result.push(2); i++; }
    else if (s[i] === "W")  { result.push(3); i++; }
    else if (s[i] === "F")  { result.push(5); i++; }
    else if (s[i] === "S")  { result.push(6); i++; }
    else i++;
  }
  return result;
}

function minutesToLabel(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const ampm = h >= 12 ? "pm" : "am";
  const h12  = h > 12 ? h - 12 : h === 0 ? 12 : h;
  return `${h12}:${String(m).padStart(2, "0")}${ampm}`;
}

// ── Section scraper ───────────────────────────────────────────────────────────

// Words that should never be treated as a course name
const INVALID_COURSE_NAMES = new Set([
  "register","login","mymap","home","schedule","cart","wishlist",
  "planned courses","my plan","more","menu","search","browse","envelopes",
  "add course","add a course","unknown course","fall","winter","spring","summer",
]);

function scrapeCourse() {
  if (!/chooseASection/i.test(location.hash)) return null;

  // Try to get the course name from the most specific heading first,
  // avoiding nav elements that say "Register".
  let courseName = "";

  // Strategy 1: look for a heading that contains "Choose a Section"
  const allHeadings = [...document.querySelectorAll("h1, h2, h3, h4")];
  const chooseEl = allHeadings.find((h) =>
    /choose a section/i.test(h.innerText)
  );
  if (chooseEl) {
    courseName = chooseEl.innerText.replace(/choose a section[:\s]*/i, "").trim();
  }

  // Strategy 2: breadcrumb or subtitle near the section list
  if (!courseName || INVALID_COURSE_NAMES.has(courseName.toLowerCase())) {
    const subtitle = document.querySelector(
      "[class*='subtitle'], [class*='course-title'], [class*='CourseTitle'], [class*='courseName']"
    );
    courseName = subtitle?.innerText?.trim() ?? "";
  }

  // Strategy 3: scan all visible text for a course code pattern like "COMM 1020" or "UNIV 101R"
  const COURSE_CODE_RE = /\b([A-Z]{2,6})\s+(\d{3,4}[A-Z]?R?)\b/;
  if (!courseName || INVALID_COURSE_NAMES.has(courseName.toLowerCase())) {
    // Check headings first, then breadcrumbs/nav, then any element
    const candidates = [
      ...document.querySelectorAll("h1, h2, h3, h4, [class*='breadcrumb'], [class*='Breadcrumb'], [class*='title'], [class*='Title'], [class*='header'], [class*='Header']"),
    ];
    for (const el of candidates) {
      const text = el.innerText?.trim() ?? "";
      const m = text.match(COURSE_CODE_RE);
      if (m) { courseName = `${m[1]} ${m[2]}`; break; }
    }
  }

  // Strategy 4: scan the full page body text for a course code
  if (!courseName || INVALID_COURSE_NAMES.has(courseName.toLowerCase())) {
    const bodyText = document.body.innerText ?? "";
    const m = bodyText.match(COURSE_CODE_RE);
    if (m) courseName = `${m[1]} ${m[2]}`;
  }

  // Strategy 5: parse from the URL hash — path segment before "chooseASection"
  if (!courseName || INVALID_COURSE_NAMES.has(courseName.toLowerCase())) {
    const parts = location.hash.split("/");
    const idx = parts.findIndex((p) => /chooseASection/i.test(p));
    // Grab the curriculum + section IDs from URL as fallback key
    if (idx !== -1 && parts[idx + 1]) {
      courseName = `Course ${parts[idx + 1]}`;
    }
  }

  courseName = (courseName || "Unknown Course").split("\n")[0].trim();

  if (INVALID_COURSE_NAMES.has(courseName.toLowerCase())) return null;

  // Each section card should contain a [data-rmp-attached] badge (from content.js)
  const badges = [...document.querySelectorAll("[data-rmp-attached]")];
  if (badges.length === 0) return null;

  const sections = [];

  badges.forEach((badge, idx) => {
    // Walk up to the section card
    let card = badge;
    for (let i = 0; i < 10; i++) {
      card = card.parentElement;
      if (!card) break;
      if (card.querySelector("button, [class*='Select'], [class*='select']")) break;
    }
    if (!card) return;

    const cardText = card.innerText || "";

    // Professor name — from badge parent's direct text
    let profEl = badge.parentElement;
    const profName = profEl?.innerText?.replace(/[\s\n]+/g, " ").split("RMP")[0].trim() ?? "TBA";

    // Rating — from badge score element
    const scoreEl = badge.querySelector(".rmp-score");
    const rating   = scoreEl ? parseFloat(scoreEl.textContent) || 0 : 0;
    const countEl  = badge.querySelector(".rmp-count");
    const numRatings = countEl ? parseInt(countEl.textContent) || 0 : 0;

    // Days & time — look for patterns like "MWF  9:00a - 9:50a" or "TTh  2:00p - 3:15p"
    const timeMatch = cardText.match(
      /\b(M|T|W|Th|F|S|Su|MW|MWF|TTh|TF|MTWThF|MTWTh|MTWF|MF|MT|WF|TWTh|TThF)+\s+(\d+(?::\d+)?[ap]m?)\s*[-–]\s*(\d+(?::\d+)?[ap]m?)/i
    );

    let days = [], startMin = 0, endMin = 0;
    if (timeMatch) {
      days     = parseDays(timeMatch[1]);
      startMin = parseTimeStr(timeMatch[2]) ?? 0;
      endMin   = parseTimeStr(timeMatch[3]) ?? 0;
    }

    // Seats — "30/120 seats left" or "120/120 seats left"
    const seatsMatch = cardText.match(/(\d+)\/(\d+)\s*seats?\s*left/i);
    const seatsLeft  = seatsMatch ? parseInt(seatsMatch[1]) : 999;
    const seatsTotal = seatsMatch ? parseInt(seatsMatch[2]) : 999;

    // Section number
    const secMatch = cardText.match(/section\s+(\w+)/i);
    const sectionNum = secMatch ? secMatch[1] : String(idx + 1);

    if (days.length === 0 && startMin === 0) return; // skip fully online / TBA

    sections.push({
      id: `${courseName}-${sectionNum}`,
      course: courseName,
      sectionNum,
      professor: profName.replace(/\s+Not on RMP.*$/i, "").trim(),
      rating,
      numRatings,
      days,
      startMin,
      endMin,
      seatsLeft,
      seatsTotal,
    });
  });

  return sections.length > 0 ? { name: courseName, sections } : null;
}

// ── Conflict detection ────────────────────────────────────────────────────────

function conflicts(a, b) {
  const shared = a.days.filter((d) => b.days.includes(d));
  if (shared.length === 0) return false;
  return a.startMin < b.endMin && b.startMin < a.endMin;
}

function scheduleHasConflict(secs) {
  for (let i = 0; i < secs.length; i++)
    for (let j = i + 1; j < secs.length; j++)
      if (conflicts(secs[i], secs[j])) return true;
  return false;
}

// ── Optimizer ─────────────────────────────────────────────────────────────────

function scoreSchedule(secs, prefs) {
  let score = 0;

  // ── RATING: most important, 0–70 pts ──────────────────────────────────────
  const ratedSecs = secs.filter((s) => s.rating > 0);
  if (ratedSecs.length) {
    const avg = ratedSecs.reduce((a, b) => a + b.rating, 0) / ratedSecs.length;
    score += (avg / 5) * 70;
  }

  // ── RATED COVERAGE: prefer schedules with more rated professors, 0–10 pts ─
  // This breaks ties when avg ratings are equal: rated > unrated
  score += (ratedSecs.length / secs.length) * 10;

  // ── EARLIER IS BETTER: 0–22 pts ───────────────────────────────────────────
  // Avg start time: 7am = 22pts, 6pm = 0pts
  const avgStart = secs.reduce((sum, s) => sum + s.startMin, 0) / secs.length;
  score += Math.max(0, 22 - ((avgStart - 7 * 60) / (11 * 60)) * 22);

  // ── FEWER CAMPUS DAYS: 0–8 pts ────────────────────────────────────────────
  const uniqueDays = new Set(secs.flatMap((s) => s.days)).size;
  score += Math.max(0, (5 - uniqueDays) * 2);

  return Math.max(0, Math.round(score));
}

function cartesian(arrays) {
  return arrays.reduce(
    (acc, arr) => acc.flatMap((combo) => arr.map((item) => [...combo, item])),
    [[]]
  );
}

function optimize(prefs) {
  const courses = Object.values(courseStore);
  if (courses.length === 0) return [];

  const sectionGroups = courses.map((c) =>
    c.sections.filter((s) => {
      // Hard filters — violating these removes the section entirely
      if (prefs.requireSeats && s.seatsLeft <= 0) return false;
      if (s.endMin > prefs.noLateAfter) return false;      // class must END before cutoff
      if (s.startMin < prefs.noEarlyBefore) return false;  // class must START after cutoff
      if (prefs.minRating > 0 && s.rating > 0 && s.rating < prefs.minRating) return false;
      return true;
    })
  );

  // If any course has zero valid sections, diagnose which filter blocked it
  const emptyIdx = courses.findIndex((c, i) => sectionGroups[i].length === 0);
  if (emptyIdx !== -1) {
    const emptyCourse = courses[emptyIdx];
    const secs = emptyCourse.sections;
    const reasons = [];
    if (prefs.requireSeats && secs.every((s) => s.seatsLeft <= 0))
      reasons.push("all sections are full");
    if (secs.every((s) => s.endMin > prefs.noLateAfter))
      reasons.push(`all sections end after ${minutesToLabel(prefs.noLateAfter)}`);
    if (secs.every((s) => s.startMin < prefs.noEarlyBefore))
      reasons.push(`all sections start before ${minutesToLabel(prefs.noEarlyBefore)}`);
    if (prefs.minRating > 0 && secs.every((s) => s.rating > 0 && s.rating < prefs.minRating))
      reasons.push(`all professors are rated below ${prefs.minRating}★`);
    const reason = reasons.length ? reasons.join("; ") : "sections don't fit your current filters";
    return [{ empty: true, courseName: emptyCourse.name, reason }];
  }

  // Cap brute-force to avoid freezing
  const total = sectionGroups.reduce((a, g) => a * g.length, 1);
  if (total > 50000) {
    sectionGroups.forEach((g, i) => {
      sectionGroups[i] = g.sort((a, b) => b.rating - a.rating).slice(0, 10);
    });
  }

  const combos  = cartesian(sectionGroups);
  const results = [];
  for (const combo of combos) {
    if (scheduleHasConflict(combo)) continue;
    results.push({ sections: combo, score: scoreSchedule(combo, prefs) });
  }

  return results.sort((a, b) => b.score - a.score).slice(0, 5);
}

// ── Mini calendar rendering ───────────────────────────────────────────────────

const DAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const HOUR_START = 7;  // 7 AM
const HOUR_END   = 20; // 8 PM
const SLOT_H     = 16; // px per 30-min slot

function buildCalendar(sections) {
  const slots = (HOUR_END - HOUR_START) * 2; // 30-min slots

  // Build a 2D grid: [slot][day] = section or null
  const grid = Array.from({ length: slots }, () => Array(5).fill(null));

  sections.forEach((sec) => {
    const startSlot = Math.floor((sec.startMin - HOUR_START * 60) / 30);
    const endSlot   = Math.ceil((sec.endMin - HOUR_START * 60) / 30);
    const color     = colorMap[sec.course] ?? "#888";
    const shortName = sec.course.replace(/[^A-Z0-9]/gi, " ").trim().split(" ").slice(0, 2).join(" ");

    sec.days.forEach((day) => {
      const col = day - 1; // M=0, T=1, W=2, Th=3, F=4
      if (col < 0 || col > 4) return;
      for (let s = startSlot; s < endSlot; s++) {
        if (s >= 0 && s < slots) {
          grid[s][col] = { color, label: s === startSlot ? shortName : "" };
        }
      }
    });
  });

  const table = document.createElement("div");
  table.className = "mini-cal";

  // Header row
  table.appendChild(el("div", "cal-header", ""));
  DAY_LABELS.forEach((d) => table.appendChild(el("div", "cal-header", d)));

  // Time rows
  for (let s = 0; s < slots; s++) {
    const hour = HOUR_START + Math.floor(s / 2);
    const half = s % 2 === 0;
    const timeLabel = half ? minutesToLabel(hour * 60) : "";
    table.appendChild(el("div", "cal-time", timeLabel));

    for (let d = 0; d < 5; d++) {
      const cell  = grid[s][d];
      const slotEl = document.createElement("div");
      slotEl.className = "cal-slot" + (cell ? " busy" : "");
      if (cell) {
        slotEl.style.background = cell.color;
        slotEl.textContent = cell.label;
      }
      table.appendChild(slotEl);
    }
  }

  return table;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

// ── Panel UI ──────────────────────────────────────────────────────────────────

let panel, resultsContainer;
let optimizerEnabled = false; // off by default

function setOptimizerEnabled(val) {
  optimizerEnabled = val;
  chrome.storage.local.set({ optimizerEnabled: val });
  const toggle = document.getElementById("rmp-optimizer-toggle");
  if (toggle) {
    toggle.style.background = val ? "#002e5d" : "#888";
    toggle.title = val ? "Schedule Optimizer ON — click to open" : "Schedule Optimizer OFF — click to enable";
  }
  if (!val && panel) panel.classList.remove("open");
}

function buildPanel() {
  // Floating toggle button
  const toggle = document.createElement("button");
  toggle.id = "rmp-optimizer-toggle";
  toggle.title = "Schedule Optimizer (Alt+S)";
  toggle.innerHTML = `📅 <span id="rmp-opt-count">0</span>`;
  toggle.style.background = "#888";
  toggle.addEventListener("click", () => {
    if (!optimizerEnabled) {
      setOptimizerEnabled(true);
      panel.classList.add("open");
    } else {
      panel.classList.toggle("open");
    }
  });
  document.body.appendChild(toggle);

  // Panel
  panel = document.createElement("div");
  panel.id = "rmp-optimizer-panel";
  panel.innerHTML = `
    <div class="opt-header">
      <div>
        <h2>📅 Schedule Optimizer</h2>
        <p>Captures sections as you browse, then finds the best combo.</p>
      </div>
      <button class="opt-close" id="rmp-opt-close">✕</button>
    </div>
    <div class="opt-body">

      <!-- On/Off -->
      <div class="opt-section">
        <div class="pref-row" style="margin-bottom:0">
          <label style="font-size:13px;font-weight:700;color:#1a1a2e">Auto-capture courses</label>
          <label class="opt-switch">
            <input type="checkbox" id="opt-enabled-toggle" />
            <span class="opt-slider"></span>
          </label>
        </div>
        <p style="font-size:11px;color:#aaa;margin-top:6px">
          When on, visiting a "Choose a Section" page automatically saves that course here.
        </p>
      </div>

      <!-- Courses -->
      <div class="opt-section">
        <h3>Captured Courses</h3>
        <div id="rmp-course-list">
          <div class="opt-capture-hint">
            Turn on auto-capture, then browse to a course's section page.
          </div>
        </div>
      </div>

      <!-- Preferences -->
      <div class="opt-section">
        <h3>Preferences</h3>
        <div class="pref-row">
          <label>No classes before</label>
          <input type="time" id="pref-no-early" value="09:00" />
        </div>
        <div class="pref-row">
          <label>No classes after</label>
          <input type="time" id="pref-no-late" value="17:00" />
        </div>
        <div class="pref-row">
          <label>Min prof rating</label>
          <input type="range" id="pref-min-rating" min="0" max="5" step="0.5" value="3" />
          <span class="range-val" id="pref-min-rating-val">3.0★</span>
        </div>
        <div class="pref-row">
          <label>Only open sections</label>
          <input type="checkbox" id="pref-seats" checked />
        </div>
      </div>

      <!-- Run -->
      <button class="opt-run-btn" id="rmp-opt-run">🔍 Find Best Schedules</button>

      <!-- Results -->
      <div id="rmp-opt-results"></div>
    </div>
  `;
  document.body.appendChild(panel);

  resultsContainer = panel.querySelector("#rmp-opt-results");

  // Wire events
  panel.querySelector("#rmp-opt-close").addEventListener("click", () => panel.classList.remove("open"));

  panel.querySelector("#pref-min-rating").addEventListener("input", (e) => {
    panel.querySelector("#pref-min-rating-val").textContent =
      parseFloat(e.target.value).toFixed(1) + "★";
  });

  const enabledToggle = panel.querySelector("#opt-enabled-toggle");
  enabledToggle.addEventListener("change", () => setOptimizerEnabled(enabledToggle.checked));

  panel.querySelector("#rmp-opt-run").addEventListener("click", runOptimizer);

  // Restore saved state
  chrome.storage.local.get("optimizerEnabled", (res) => {
    const saved = res.optimizerEnabled ?? false;
    enabledToggle.checked = saved;
    setOptimizerEnabled(saved);
  });
}

function timeInputToMin(id) {
  const val = panel.querySelector(`#${id}`)?.value ?? "00:00";
  const [h, m] = val.split(":").map(Number);
  return h * 60 + m;
}

function runOptimizer() {
  const prefs = {
    noEarlyBefore: timeInputToMin("pref-no-early"),
    noLateAfter:   timeInputToMin("pref-no-late"),
    minRating:     parseFloat(panel.querySelector("#pref-min-rating")?.value ?? 3),
    requireSeats:  panel.querySelector("#pref-seats")?.checked ?? true,
  };

  const btn = panel.querySelector("#rmp-opt-run");
  btn.textContent = "⏳ Optimizing…";
  btn.disabled = true;

  // Defer so UI updates before heavy computation
  setTimeout(() => {
    const results = optimize(prefs);
    renderResults(results);
    btn.textContent = "🔍 Find Best Schedules";
    btn.disabled = false;
  }, 50);
}

function renderResults(results) {
  resultsContainer.innerHTML = "";

  if (results.length === 0) {
    resultsContainer.innerHTML = `<div class="opt-empty">No valid schedules found.<br>Try relaxing your time or rating preferences.</div>`;
    return;
  }

  // Special case: a course had no sections passing hard filters
  if (results[0]?.empty) {
    resultsContainer.innerHTML = `
      <div class="opt-empty">
        No sections of <strong>${results[0].courseName}</strong> fit your filters.<br><br>
        Reason: ${results[0].reason ?? "sections don't match your preferences"}.
      </div>`;
    return;
  }

  results.forEach((result, i) => {
    const ratings = result.sections.filter((s) => s.rating > 0).map((s) => s.rating);
    const avgRating = ratings.length
      ? (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1)
      : "N/A";

    const card = document.createElement("div");
    card.className = "result-card";

    card.innerHTML = `
      <div class="result-card-header">
        <div class="result-rank">#${i + 1} Schedule</div>
        <div class="result-meta">★ ${avgRating} avg</div>
        <div class="result-score">${result.score} pts</div>
      </div>
    `;

    // Mini calendar
    card.appendChild(buildCalendar(result.sections));

    // Section rows
    const rows = document.createElement("div");
    rows.className = "result-sections";
    result.sections.forEach((sec) => {
      const color = getRatingColor(sec.rating);
      const row = document.createElement("div");
      row.className = "result-section-row";
      row.innerHTML = `
        <div>
          <div class="result-section-course">${sec.course}</div>
          <div class="result-section-prof">${sec.professor || "TBA"} · ${minutesToLabel(sec.startMin)}–${minutesToLabel(sec.endMin)}</div>
        </div>
        <div class="result-section-rating" style="background:${color}" title="${sec.rating > 0 ? sec.rating.toFixed(1) + '/5 on RMP' : 'Not on RateMyProfessors'}">
          ${sec.rating > 0 ? sec.rating.toFixed(1) : "?"}
        </div>
      `;
      rows.appendChild(row);
    });
    card.appendChild(rows);

    // Select button — copies section IDs to clipboard
    const selectBtn = document.createElement("button");
    selectBtn.className = "result-select-btn";
    selectBtn.textContent = "📋 Copy Section Numbers";
    selectBtn.addEventListener("click", () => {
      const text = result.sections
        .map((s) => `${s.course} — Section ${s.sectionNum} (${s.professor})`)
        .join("\n");
      navigator.clipboard.writeText(text).then(() => {
        selectBtn.textContent = "✅ Copied!";
        setTimeout(() => (selectBtn.textContent = "📋 Copy Section Numbers"), 2000);
      });
    });
    card.appendChild(selectBtn);

    resultsContainer.appendChild(card);
  });
}

function getRatingColor(r) {
  if (!r || r <= 0) return "#888";
  if (r >= 4.0) return "#4caf50";
  if (r >= 3.0) return "#ff9800";
  return "#f44336";
}

// ── Course list UI ────────────────────────────────────────────────────────────

function refreshCourseList() {
  const list = document.getElementById("rmp-course-list");
  if (!list) return;
  const courses = Object.values(courseStore);
  const count   = document.getElementById("rmp-opt-count");
  if (count) count.textContent = courses.length;

  if (courses.length === 0) {
    list.innerHTML = `<div class="opt-capture-hint">Navigate to a course's "Choose a Section" page.<br>It will be captured here automatically.</div>`;
    return;
  }

  list.innerHTML = "";
  courses.forEach((c) => {
    const color = colorMap[c.name];
    const chip  = document.createElement("div");
    chip.className = "course-chip";
    chip.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px">
        <span style="width:10px;height:10px;border-radius:3px;background:${color};flex-shrink:0;display:inline-block"></span>
        <span class="name">${c.name}</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <span class="count">${c.sections.length} sections</span>
        <button class="remove" data-key="${c.name}">✕</button>
      </div>
    `;
    chip.querySelector(".remove").addEventListener("click", (e) => {
      const key = e.target.dataset.key;
      delete courseStore[key];
      delete colorMap[key];
      refreshCourseList();
    });
    list.appendChild(chip);
  });
}

// ── Auto-capture on page change ───────────────────────────────────────────────

function tryCaptureCurrentPage() {
  if (!optimizerEnabled) return;
  if (!/chooseASection/i.test(location.hash)) return;

  // Wait a bit for ratings to load before scraping
  setTimeout(() => {
    const data = scrapeCourse();
    if (!data) return;

    if (!colorMap[data.name]) {
      colorMap[data.name] = COLORS[colorIndex % COLORS.length];
      colorIndex++;
    }
    courseStore[data.name] = data;
    refreshCourseList();

    // Flash the panel open briefly to notify
    if (panel && !panel.classList.contains("open")) {
      panel.classList.add("open");
      setTimeout(() => panel.classList.remove("open"), 2500);
    }
  }, 1500); // give ratings 1.5s to load
}

// ── Init ──────────────────────────────────────────────────────────────────────

buildPanel();
tryCaptureCurrentPage();

window.addEventListener("hashchange", () => setTimeout(tryCaptureCurrentPage, 200));

// Also capture when ratings finish loading (content.js fires this event)
window.addEventListener("rmp:ratingsLoaded", tryCaptureCurrentPage);

// Alt+S — toggle optimizer panel (enable it first if off)
window.addEventListener("keydown", (e) => {
  if (e.altKey && e.key === "s") {
    e.preventDefault();
    if (!optimizerEnabled) {
      setOptimizerEnabled(true);
      const toggle = panel.querySelector("#opt-enabled-toggle");
      if (toggle) toggle.checked = true;
    }
    panel.classList.toggle("open");
  }
});
