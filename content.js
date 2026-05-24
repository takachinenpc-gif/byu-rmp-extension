// BYU RateMyProfessors Chrome Extension - Content Script

const BYU_SCHOOL_ID = "U2Nob29sLTEzMQ=="; // School-131
const CACHE_KEY_PREFIX = "rmp_cache_v6_"; // bump to invalidate stale data
const CACHE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

// ── Navigation Fix ──────────────────────────────────────────────────────────
// MyMAP uses hash-based routing: #/register/addACourse/chooseASection/...
(function fixNavigation() {
  const COURSE_LIST_RE = /addACourse/i;

  let lastCoursePath = null;

  function currentHash() { return location.hash || "#/"; }

  function saveIfCoursePage() {
    const h = currentHash();
    if (COURSE_LIST_RE.test(h)) {
      const match = h.match(/(#\/register\/addACourse)/i);
      if (match) {
        lastCoursePath = match[1];
        sessionStorage.setItem("byu_rmp_course_hash", lastCoursePath);
      }
    }
  }

  const stored = sessionStorage.getItem("byu_rmp_course_hash");
  if (stored) lastCoursePath = stored;

  window.addEventListener("hashchange", () => {
    const h = currentHash();
    const path = h.replace(/^#\/?/, "");
    if ((path === "" || path === "home") && lastCoursePath) {
      location.hash = lastCoursePath;
    } else {
      saveIfCoursePage();
    }
  });

  saveIfCoursePage();
})();

// ── RateMyProfessors Integration ────────────────────────────────────────────

const ratingCache = new Map();

async function getCachedRating(name) {
  if (ratingCache.has(name)) return ratingCache.get(name);
  try {
    const raw = localStorage.getItem(CACHE_KEY_PREFIX + name);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Date.now() - parsed.timestamp < CACHE_DURATION_MS) {
        ratingCache.set(name, parsed.data);
        return parsed.data;
      }
    }
  } catch (_) {}
  return null;
}

async function setCachedRating(name, data) {
  ratingCache.set(name, data);
  try {
    localStorage.setItem(CACHE_KEY_PREFIX + name, JSON.stringify({ timestamp: Date.now(), data }));
  } catch (_) {}
}

async function fetchProfessorRating(professorName) {
  const cached = await getCachedRating(professorName);
  if (cached !== null) return cached;

  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: "RMP_FETCH", name: professorName, schoolID: BYU_SCHOOL_ID },
        (response) => {
          if (chrome.runtime.lastError) {
            // Extension was reloaded — silently skip
            resolve(null);
            return;
          }
          if (!response || !response.ok) {
            resolve(null);
            return;
          }

          const edges = response.json?.data?.newSearch?.teachers?.edges ?? [];
          if (edges.length === 0) {
            setCachedRating(professorName, null);
            resolve(null);
            return;
          }

          const nameLower     = professorName.toLowerCase();
          const parts         = professorName.trim().split(/\s+/);
          const searchLast    = parts[parts.length - 1].toLowerCase();
          const searchFirstLetter = parts[0][0].toLowerCase();

          // 1. Exact full-name match
          let best = null;
          for (const { node } of edges) {
            if (!node) continue;
            if (`${node.firstName} ${node.lastName}`.toLowerCase() === nameLower) {
              best = node; break;
            }
          }

          // 2. Same last name + same first initial (handles nicknames like Matthew→Mike)
          if (!best) {
            const lastAndInitial = edges
              .map(({ node }) => node)
              .filter((n) =>
                n && n.lastName.toLowerCase() === searchLast &&
                (n.firstName[0] || "").toLowerCase() === searchFirstLetter
              )
              .sort((a, b) => (b.numRatings || 0) - (a.numRatings || 0));
            if (lastAndInitial.length) best = lastAndInitial[0];
          }

          // 3. Same last name only — pick highest-rated as best guess
          if (!best) {
            const lastOnly = edges
              .map(({ node }) => node)
              .filter((n) => n && n.lastName.toLowerCase() === searchLast)
              .sort((a, b) => (b.numRatings || 0) - (a.numRatings || 0));
            if (lastOnly.length) best = lastOnly[0];
          }

          // 4. No match at all
          if (!best) {
            setCachedRating(professorName, null);
            resolve(null);
            return;
          }

          const result = {
            name: `${best.firstName} ${best.lastName}`,
            avgRating: best.avgRating,
            numRatings: best.numRatings,
            avgDifficulty: best.avgDifficulty,
            wouldTakeAgainPercent: best.wouldTakeAgainPercent,
            department: best.department,
            rmpId: best.id,
            campusLabel: response.campusLabel ?? null,
          };
          setCachedRating(professorName, result);
          resolve(result);
        }
      );
    } catch (_) {
      // Extension context invalidated (reloaded while tab was open)
      resolve(null);
    }
  });
}

function getRatingColor(r) {
  if (!r || r <= 0) return "#888";
  if (r >= 4.0) return "#4caf50";
  if (r >= 3.0) return "#ff9800";
  return "#f44336";
}

function buildBadge(data, professorName) {
  const badge = document.createElement("span");
  badge.className = "rmp-badge";
  badge.setAttribute("data-rmp-attached", "true");

  if (!data) {
    badge.classList.add("rmp-badge--none");
    const encodedName = encodeURIComponent(professorName + " BYU professor");
    const googleUrl = `https://www.google.com/search?q=${encodedName}`;
    const rmpSearchUrl = `https://www.ratemyprofessors.com/search/professors?q=${encodeURIComponent(professorName)}`;
    badge.innerHTML = `
      <span class="rmp-no-data-label">Not on RMP</span>
      <span class="rmp-no-data-links">
        <a href="${googleUrl}" target="_blank" rel="noopener">Google</a>
        <span class="rmp-sep">·</span>
        <a href="${rmpSearchUrl}" target="_blank" rel="noopener">RMP</a>
      </span>
    `;
    return badge;
  }

  if (data.numRatings === 0) {
    badge.classList.add("rmp-badge--none");
    const rmpPageId = atob(data.rmpId).replace("Teacher-", "");
    badge.innerHTML = `
      <span class="rmp-no-data-label">No reviews yet</span>
      <span class="rmp-no-data-links">
        <a href="https://www.ratemyprofessors.com/professor/${rmpPageId}" target="_blank" rel="noopener">Rate on RMP</a>
      </span>
    `;
    return badge;
  }

  const rating = data.avgRating ? data.avgRating.toFixed(1) : "N/A";
  const color = getRatingColor(data.avgRating);
  const rmpPageId = atob(data.rmpId).replace("Teacher-", "");

  badge.innerHTML = `
    <span class="rmp-score" style="background:${color}">${rating}</span>
    <span class="rmp-meta">
      <span class="rmp-count">${data.numRatings} rating${data.numRatings !== 1 ? "s" : ""}</span>
      ${data.wouldTakeAgainPercent >= 0
        ? `<span class="rmp-again">${Math.round(data.wouldTakeAgainPercent)}% again</span>`
        : ""}
      ${data.campusLabel
        ? `<span class="rmp-campus">${data.campusLabel}</span>`
        : ""}
    </span>
  `;

  const linkedinUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(data.name + " BYU professor")}`;

  const tooltip = document.createElement("div");
  tooltip.className = "rmp-tooltip";
  tooltip.innerHTML = `
    <div class="rmp-tooltip-inner">
      <div class="rmp-tooltip-name">${data.name}</div>
      ${data.department ? `<div class="rmp-tooltip-dept">${data.department}</div>` : ""}
      ${data.campusLabel ? `<div class="rmp-tooltip-campus">⚠️ Ratings from ${data.campusLabel}</div>` : ""}
      <div class="rmp-tooltip-row">
        <span>Overall Rating</span>
        <span style="color:${color};font-weight:700">${rating} / 5</span>
      </div>
      <div class="rmp-tooltip-row">
        <span>Difficulty</span>
        <span>${data.avgDifficulty ? data.avgDifficulty.toFixed(1) + " / 5" : "N/A"}</span>
      </div>
      <div class="rmp-tooltip-row">
        <span>Would Take Again</span>
        <span>${data.wouldTakeAgainPercent >= 0 ? Math.round(data.wouldTakeAgainPercent) + "%" : "N/A"}</span>
      </div>
      <div class="rmp-tooltip-row">
        <span>Based on</span>
        <span>${data.numRatings} rating${data.numRatings !== 1 ? "s" : ""}</span>
      </div>
      <div class="rmp-tooltip-links">
        <a class="rmp-tooltip-link rmp-tooltip-link--rmp"
           href="https://www.ratemyprofessors.com/professor/${rmpPageId}"
           target="_blank" rel="noopener">RateMyProfessors ↗</a>
        <a class="rmp-tooltip-link rmp-tooltip-link--linkedin"
           href="${linkedinUrl}"
           target="_blank" rel="noopener">LinkedIn ↗</a>
      </div>
    </div>
  `;
  badge.appendChild(tooltip);
  return badge;
}

// ── Name detection ──────────────────────────────────────────────────────────

// Each word: starts Uppercase, then lowercase, then anything.
// Each word must be ≥4 characters to eliminate short UI tokens like "All", "Add", "Use".
const NAME_WORD = '[A-Z][a-z][a-zA-Z\'\'\\-]{1,}';
const NAME_RE   = new RegExp(`^${NAME_WORD}(?:\\s+${NAME_WORD}){1,3}$`);

// Common Title-Case words that appear in BYU MyMAP UI but are NOT professor names
const SKIP_WORDS = new Set([
  // Academic structure
  "program","programs","course","courses","business","science","engineering",
  "major","minor","certificate","honors","department","school","college",
  "institute","center","section","sections","semester","prerequisite",
  "requirement","sequencing","activity","lecture","laboratory","online",
  "hybrid","blended","campus","heritage","language","arts","studies",
  "management","technology","education","health","family","political",
  "history","geography","music","theatre","dance","accounting","finance",
  "marketing","strategy","ethics","global","international",
  // Course/degree requirement names (prevent course titles being detected as professor names)
  "student","students","success","writing","written","oral","foundations",
  "quantitative","reasoning","cultural","general","social","natural",
  "spiritual","physical","behavioral","american","first","second","year",
  "advanced","introduction","principles","fundamentals","survey","topics",
  "research","analysis","theory","practice","methods","skills","concepts",
  "leadership","communication","composition","literature","development",
  // Registration UI labels
  "standing","registration","enrollment","schedule","cart","wishlist",
  "planned","commitment","endorsement","elective","credits","credit",
  "welcome","fall","winter","spring","summer","search",
  "browse","envelopes","builder","planner",
  // Action words
  "select","collapse","expand","return","continue","cancel","submit",
  "delete","remove","notes","note","comments","comment","details",
  "deadline","priority","waitlisted","delivery",
  // Generic
  "valid","expired","pending","active","inactive","good","great",
]);

const SKIP_TAGS = new Set([
  "SCRIPT","STYLE","NOSCRIPT","IFRAME","OBJECT",
  "INPUT","TEXTAREA","BUTTON","SELECT","OPTION",
  "NAV","HEADER","FOOTER","HEAD",
  "A",      // skip links — course names on the browse page are in <a> tags and would false-positive
  "LABEL",
]);

const processed = new WeakSet();

function getDisplayText(el) {
  const raw = el.innerText;
  if (!raw) return "";
  return raw.replace(/[\s\n\r\t]+/g, " ").trim();
}

function looksLikeName(text) {
  if (!text || text.length < 4 || text.length > 40) return false;
  if (/\d/.test(text)) return false;           // reject anything with numbers
  if (!NAME_RE.test(text)) return false;        // must match strict name pattern
  const words = text.toLowerCase().split(/\s+/);
  if (words.length < 2) return false;           // must have at least first + last
  // Reject if any word (or hyphen-part) is a common non-name UI word
  const parts = words.flatMap((w) => w.split("-"));
  if (parts.some((p) => SKIP_WORDS.has(p.replace(/['\-]/g, "")))) return false;
  return true;
}

function normalizeName(raw) {
  const t = raw.trim();
  if (t.includes(",")) {
    const [last, first] = t.split(",").map((s) => s.trim());
    return `${first} ${last}`;
  }
  return t;
}

async function processElement(el) {
  if (processed.has(el)) return;
  if (SKIP_TAGS.has(el.tagName)) return;
  if (el.closest(".rmp-badge, .rmp-tooltip")) return;
  if (el.querySelector("[data-rmp-attached]")) return;
  // Skip anything inside nav, header, tabs, or role=navigation/banner
  if (el.closest('nav, header, [role="navigation"], [role="banner"], [role="tablist"], [role="tab"]')) return;

  // Use innerText (rendered text), normalize whitespace
  const text = getDisplayText(el);
  if (!looksLikeName(text)) return;

  // Avoid re-processing a parent that has the same text as a child we already processed
  // by checking if any descendant has been processed with the same text
  if (processed.has(el)) return;
  processed.add(el);

  const fullName = normalizeName(text);
  console.log("[BYU-RMP] Detected professor:", fullName, el);

  const placeholder = document.createElement("span");
  placeholder.className = "rmp-badge rmp-badge--loading";
  placeholder.textContent = "RMP…";
  el.appendChild(placeholder);

  const data = await fetchProfessorRating(fullName);
  placeholder.replaceWith(buildBadge(data, fullName));

  // Notify optimizer that a rating finished loading
  window.dispatchEvent(new CustomEvent("rmp:ratingsLoaded"));
}

// ── Scan using TreeWalker ──────────────────────────────────────────────────

function scanPage() {
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT,
    {
      acceptNode(node) {
        if (SKIP_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
        if (node.classList?.contains("rmp-badge") ||
            node.classList?.contains("rmp-tooltip")) return NodeFilter.FILTER_REJECT;
        if (node.hasAttribute("data-rmp-attached")) return NodeFilter.FILTER_REJECT;
        if (node.closest?.('nav, header, [role="navigation"], [role="banner"], [role="tablist"], [role="tab"]'))
          return NodeFilter.FILTER_REJECT;
        if (processed.has(node)) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  const toProcess = [];
  let node;
  while ((node = walker.nextNode())) toProcess.push(node);

  // Process smallest elements first (most likely to be the actual name element,
  // not a container). Sort by child element count ascending.
  toProcess.sort((a, b) => a.children.length - b.children.length);

  for (const el of toProcess) processElement(el);
}

let scanTimer = null;
function debouncedScan() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanPage, 400);
}

scanPage();

const observer = new MutationObserver(debouncedScan);
observer.observe(document.body, { childList: true, subtree: true });

window.addEventListener("hashchange", () => setTimeout(scanPage, 600));

// ── Sort by rating (free for all) ─────────────────────────────────────────────

injectSortButton(); // inject once into body, show/hide based on route
updateSortButtonVisibility();
// Angular may not have finished routing yet — re-check after short delays
setTimeout(updateSortButtonVisibility, 300);
setTimeout(updateSortButtonVisibility, 1000);

window.addEventListener("hashchange", updateSortButtonVisibility);
window.addEventListener("rmp:ratingsLoaded", updateSortButtonVisibility);

function getSectionCards() {
  // Walk up from each badge until the PARENT contains multiple badges.
  // That means the current element is one individual section card.
  const seen = new Set();
  return [...document.querySelectorAll("[data-rmp-attached]")]
    .map((badge) => {
      let el = badge;
      while (el && el.parentElement && el.parentElement !== document.body) {
        if (el.parentElement.querySelectorAll("[data-rmp-attached]").length > 1) {
          return el; // el's parent holds all cards → el is the card
        }
        el = el.parentElement;
      }
      return null;
    })
    .filter((el) => {
      if (!el || seen.has(el)) return false;
      seen.add(el);
      return true;
    });
}

function getRatingFromCard(card) {
  const score = card.querySelector(".rmp-score");
  if (!score) return -1;
  return parseFloat(score.textContent) || -1;
}

function injectSortButton() {
  if (document.getElementById("rmp-sort-btn")) return;

  const btn = document.createElement("button");
  btn.id = "rmp-sort-btn";
  btn.type = "button";
  btn.textContent = "⭐ Sort by Rating";
  btn.style.cssText = `
    position: fixed;
    bottom: 24px;
    left: 24px;
    z-index: 999998;
    background: #002e5d;
    color: #fff;
    border: none;
    border-radius: 50px;
    padding: 12px 20px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(0,0,0,.25);
    transition: background .15s, transform .1s;
    display: none;
  `;
  btn.onmouseenter = () => (btn.style.transform = "translateY(-2px)");
  btn.onmouseleave = () => (btn.style.transform = "");
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    sortAndHighlight();
  });

  document.body.appendChild(btn);
}

function updateSortButtonVisibility() {
  const btn = document.getElementById("rmp-sort-btn");
  if (!btn) return;
  const onSectionPage = /chooseASection/i.test(location.hash);
  // Also require at least 2 badges on the page (avoid showing on My Plan etc.)
  const badgeCount = document.querySelectorAll("[data-rmp-attached]").length;
  btn.style.display = (onSectionPage && badgeCount >= 2) ? "block" : "none";
}

function sortAndHighlight() {
  const btn = document.getElementById("rmp-sort-btn");
  const cards = getSectionCards();

  if (cards.length === 0) {
    if (btn) { btn.textContent = "⭐ No sections found"; setTimeout(() => { btn.textContent = "⭐ Sort by Rating"; }, 2000); }
    return;
  }

  const rated = cards
    .map((card) => ({ card, rating: getRatingFromCard(card) }))
    .sort((a, b) => b.rating - a.rating);

  // Remove previous state
  cards.forEach((c) => {
    c.style.removeProperty("box-shadow");
    c.style.removeProperty("border-radius");
    c.querySelector(".rmp-best-tag")?.remove();
    c.querySelector(".rmp-rank-pill")?.remove();
  });

  // Detect layout: vertical list (all cards share one parent) vs. horizontal grid
  const parent = rated[0].card.parentElement;
  const isVertical = parent && rated.every(({ card }) => card.parentElement === parent);

  if (isVertical) {
    // Full DOM reorder — works for vertical section lists
    rated.forEach(({ card }) => parent.appendChild(card));
  } else {
    // Horizontal/grid layout — add rank pills instead of moving nodes
    rated.forEach(({ card }, i) => {
      const badge = card.querySelector("[data-rmp-attached]");
      if (!badge) return;
      const pill = document.createElement("span");
      pill.className = "rmp-rank-pill";
      pill.textContent = `#${i + 1}`;
      pill.style.cssText = `
        display: inline-block; background: #002e5d; color: #fff;
        border-radius: 4px; padding: 1px 5px; font-size: 10px;
        font-weight: 700; margin-right: 4px; vertical-align: middle;
      `;
      badge.before(pill);
    });
  }

  // Highlight #1 and scroll to it
  const best = rated.find((r) => r.rating > 0);
  if (best) {
    best.card.style.boxShadow = "0 0 0 3px #4caf50";
    best.card.style.borderRadius = "8px";
    const tag = document.createElement("span");
    tag.className = "rmp-best-tag";
    tag.textContent = "⭐ Top Rated";
    tag.style.cssText = `
      display: inline-block; background: #4caf50; color: #fff;
      font-size: 10px; font-weight: 700; padding: 2px 8px;
      border-radius: 20px; margin-left: 8px; vertical-align: middle;
    `;
    const nameBadge = best.card.querySelector("[data-rmp-attached]");
    if (nameBadge) nameBadge.after(tag);
    best.card.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  if (btn) {
    btn.textContent = `✅ Sorted ${cards.length} sections`;
    setTimeout(() => { btn.textContent = "⭐ Sort by Rating"; }, 2000);
  }
}
