// Optional clickable http(s) links in memory text.
//
// Default off: cards and the detail sheet keep the existing plain-text
// rendering. When the Settings switch is on, only http: and https: URLs
// become anchors. javascript:, data:, and markup stay escaped text.

const CLICKABLE_LINKS_DEFAULT = false
const CLICKABLE_LINKS_KEY = 'sb_clickable_links'
const URL_CANDIDATE = /https?:\/\/[^\s<>"'`]+/gi
const TRAILING_PUNCT = '.,;:!?]}'

function escapeLinkHtml(s) {
  if (typeof escHtml === 'function') return escHtml(s)
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isClickableLinksEnabled() {
  try {
    const stored = localStorage.getItem(CLICKABLE_LINKS_KEY)
    if (stored === '1' || stored === 'true') return true
    if (stored === '0' || stored === 'false') return false
  } catch {}
  return CLICKABLE_LINKS_DEFAULT
}

function setClickableLinksEnabled(on) {
  try {
    localStorage.setItem(CLICKABLE_LINKS_KEY, on ? '1' : '0')
  } catch {}
  applyClickableLinksEnabled()
}

function isSafeHttpUrl(href) {
  try {
    const parsed = new URL(String(href || ''))
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function countChar(text, ch) {
  let n = 0
  for (let i = 0; i < text.length; i++) if (text[i] === ch) n++
  return n
}

/** Drop sentence punctuation, keeping a trailing ) only when it closes a ( in the URL. */
function trimUrlCandidate(raw) {
  let url = String(raw || '')
  while (url.length) {
    const last = url[url.length - 1]
    if (TRAILING_PUNCT.indexOf(last) !== -1) {
      url = url.slice(0, -1)
      continue
    }
    if (last === ')') {
      if (countChar(url, ')') > countChar(url, '(')) {
        url = url.slice(0, -1)
        continue
      }
    }
    break
  }
  return url
}

function linkifyHttpUrls(text) {
  const src = String(text == null ? '' : text)
  URL_CANDIDATE.lastIndex = 0
  let out = ''
  let last = 0
  let match
  while ((match = URL_CANDIDATE.exec(src))) {
    const raw = match[0]
    const href = trimUrlCandidate(raw)
    out += escapeLinkHtml(src.slice(last, match.index))
    if (href && isSafeHttpUrl(href)) {
      const safeHref = escapeLinkHtml(href)
      out +=
        '<a class="memory-link" href="' +
        safeHref +
        '" target="_blank" rel="noopener noreferrer">' +
        escapeLinkHtml(href) +
        '</a>'
      out += escapeLinkHtml(raw.slice(href.length))
    } else {
      out += escapeLinkHtml(raw)
    }
    last = match.index + raw.length
  }
  out += escapeLinkHtml(src.slice(last))
  return out
}

/** Unique safe URLs in a memory, in order of appearance. */
function memoryUrls(text) {
  const found = String(text == null ? '' : text).match(URL_CANDIDATE) || []
  return [...new Set(found.map(trimUrlCandidate).filter(isSafeHttpUrl))]
}

// Card titles and previews drop URLs (stripToPlainText) and can truncate, so a
// card lists its links in a row of its own, built from the full content.
function syncMemoryCardLinks(card, content) {
  if (!card || typeof card.querySelector !== 'function') return
  if (content !== undefined) card.memoryContent = content
  const old = card.querySelector('.card-links')
  if (old) old.remove()
  if (!isClickableLinksEnabled()) return
  const anchor = card.querySelector('.card-content')
  const urls = memoryUrls(card.memoryContent)
  if (!anchor || !urls.length) return
  const row = document.createElement('div')
  row.className = 'card-links'
  row.innerHTML = urls.slice(0, 3).map(linkifyHttpUrls).join('')
  anchor.after(row)
  bindMemoryLinkClicks(row)
}

function memoryDisplayHtml(text) {
  if (isClickableLinksEnabled()) return linkifyHttpUrls(text)
  return escapeLinkHtml(text)
}

function fillMemoryViewContent(text) {
  const el = typeof document !== 'undefined' ? document.getElementById('view-content-text') : null
  if (!el) return
  const value = String(text == null ? '' : text)
  if (isClickableLinksEnabled()) {
    el.innerHTML = linkifyHttpUrls(value)
    bindMemoryLinkClicks(el)
  } else {
    el.textContent = value
  }
}

function bindMemoryLinkClicks(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return
  root.querySelectorAll('a.memory-link').forEach((anchor) => {
    anchor.addEventListener('click', (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
    })
  })
}

function memoryCardContentClick(ev, open) {
  const target = ev && ev.target
  if (target && typeof target.closest === 'function' && target.closest('a')) {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
    return
  }
  if (typeof open === 'function') open()
}

function refreshPlainOrLinkedText(el, linked) {
  if (!el) return
  const text = el.textContent
  if (linked) {
    el.innerHTML = linkifyHttpUrls(text)
    bindMemoryLinkClicks(el)
  } else {
    el.textContent = text
  }
}

function refreshVisibleMemoryLinks() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
  const linked = isClickableLinksEnabled()
  document.querySelectorAll('.card-title, .card-preview').forEach((el) => refreshPlainOrLinkedText(el, linked))
  document.querySelectorAll('.memory-card .card-content').forEach((el) => {
    if (el.querySelector && el.querySelector('.card-title')) return
    refreshPlainOrLinkedText(el, linked)
  })
  document.querySelectorAll('.memory-card').forEach((card) => syncMemoryCardLinks(card))
  const sheet = document.getElementById('view-sheet')
  const open = sheet && sheet.classList && typeof sheet.classList.contains === 'function' && sheet.classList.contains('open')
  if (open) {
    const view = document.getElementById('view-content-text')
    if (view) fillMemoryViewContent(view.textContent)
  }
}

function applyClickableLinksEnabled() {
  const on = isClickableLinksEnabled()
  const toggle = typeof document !== 'undefined' ? document.getElementById('clickable-links-toggle') : null
  if (toggle) toggle.checked = on
  refreshVisibleMemoryLinks()
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CLICKABLE_LINKS_DEFAULT,
    CLICKABLE_LINKS_KEY,
    isClickableLinksEnabled,
    setClickableLinksEnabled,
    isSafeHttpUrl,
    trimUrlCandidate,
    linkifyHttpUrls,
    memoryDisplayHtml,
    memoryUrls,
    syncMemoryCardLinks,
    fillMemoryViewContent,
    bindMemoryLinkClicks,
    memoryCardContentClick,
    applyClickableLinksEnabled,
  }
}
