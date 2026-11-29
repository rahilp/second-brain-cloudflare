// ── "Your Second Brain is out of date" banner (4.0.4) ──────────────────────
//
// Self-hosted brains only update when their owner redeploys, and nothing told
// them a fix was waiting. This compares the version the Worker reports in
// GET /health (the body renderRailNote already fetched) with SB_VERSION on the
// repository's main branch, and shows a line above the board tiles when the
// brain is behind.
//
// The latest version is read from raw.githubusercontent.com (CORS: *), not the
// GitHub releases API: releases are tagged for the desktop app
// (installer-v<version>), and a Worker-only release has no release at all.
// src/env.ts on main is what a redeploy actually installs. Cached per browser
// for 12 hours, and any failure (offline, rate limited) shows nothing.
//
// A brain older than UPDATE_BANNER_CRITICAL_BELOW gets wording about the OAuth
// expiry and no dismiss button: its AI tool connections stop working after 90
// days until it is updated. Any other gap is dismissible, per latest version.

const UPDATE_BANNER_SOURCE = 'https://raw.githubusercontent.com/rahilp/second-brain-cloudflare/main/src/env.ts';
const UPDATE_BANNER_CHANGELOG = 'https://github.com/rahilp/second-brain-cloudflare/blob/main/CHANGELOG.md';
const UPDATE_BANNER_CACHE_KEY = 'sb-latest-worker-version';
const UPDATE_BANNER_DISMISS_KEY = 'sb-update-banner-dismissed';
const UPDATE_BANNER_CACHE_MS = 12 * 60 * 60 * 1000;
/** Versions below this lose their AI tool connections (the 90-day OAuth expiry fixed in 4.0.4). */
const UPDATE_BANNER_CRITICAL_BELOW = '4.0.4';

/** -1, 0 or 1; null when either side is not a plain x.y.z. */
function compareVersions(a, b) {
  const pa = String(a || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  const pb = String(b || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

async function fetchLatestWorkerVersion() {
  try {
    const cached = JSON.parse(localStorage.getItem(UPDATE_BANNER_CACHE_KEY) || 'null');
    if (cached && typeof cached.v === 'string' && Date.now() - cached.at < UPDATE_BANNER_CACHE_MS) return cached.v;
  } catch {}
  try {
    const res = await fetch(UPDATE_BANNER_SOURCE, { cache: 'no-cache' });
    if (!res.ok) return null;
    const m = (await res.text()).match(/SB_VERSION\s*=\s*["'](\d+\.\d+\.\d+)["']/);
    if (!m) return null;
    try { localStorage.setItem(UPDATE_BANNER_CACHE_KEY, JSON.stringify({ v: m[1], at: Date.now() })); } catch {}
    return m[1];
  } catch {
    return null;
  }
}

function hideUpdateBanner() {
  const el = document.getElementById('update-banner');
  if (el) el.hidden = true;
}

function dismissUpdateBanner(latest) {
  try { localStorage.setItem(UPDATE_BANNER_DISMISS_KEY, String(latest)); } catch {}
  hideUpdateBanner();
}

function ensureUpdateBanner() {
  let el = document.getElementById('update-banner');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'update-banner';
  // Same card as the what's-new line, so it sits in the same slot with the
  // same spacing rules (css/trash.css), plus its own accent for the urgent case.
  el.className = 'whats-new-line update-banner';
  if (typeof el.setAttribute === 'function') el.setAttribute('role', 'status');
  const tiles = document.getElementById('board-tiles');
  if (tiles && tiles.parentNode) tiles.parentNode.insertBefore(el, tiles);
  else if (document.body) document.body.appendChild(el);
  return el;
}

/**
 * @param {{version?: string}|null|undefined} health the /health body
 *   renderRailNote already fetched.
 */
async function renderUpdateBanner(health) {
  const current = health && health.version;
  if (!current) return hideUpdateBanner();
  const latest = await fetchLatestWorkerVersion();
  if (!latest || compareVersions(current, latest) !== -1) return hideUpdateBanner();

  const critical = compareVersions(current, UPDATE_BANNER_CRITICAL_BELOW) === -1;
  if (!critical) {
    let dismissed = null;
    try { dismissed = localStorage.getItem(UPDATE_BANNER_DISMISS_KEY); } catch {}
    if (dismissed === latest) return hideUpdateBanner();
  }

  const el = ensureUpdateBanner();
  el.classList.toggle('update-banner-critical', critical);
  const text = critical ? t('updateBanner.critical', { current, latest }) : t('updateBanner.line', { current, latest });
  el.innerHTML = `
    <span class="whats-new-text">${escHtml(text)}</span>
    <a class="whats-new-see" href="${escAttr(UPDATE_BANNER_CHANGELOG)}" target="_blank" rel="noopener noreferrer">${escHtml(t('updateBanner.howTo'))}</a>` +
    (critical ? '' : `
    <button type="button" class="whats-new-dismiss" onclick="dismissUpdateBanner('${escAttr(latest)}')" aria-label="${escAttr(t('updateBanner.dismissLabel'))}" title="${escAttr(t('updateBanner.dismissLabel'))}"><i class="ti ti-x"></i></button>`);
  el.hidden = false;
}
