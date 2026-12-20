// Kanban board for #task memories.
//
// Open loops already live in GET /loops, but that queue hides anything tagged
// task:done and pages only unfinished work. The board needs every #task row,
// including completed ones, so it pages GET /list?tag=task when the Kanban tab
// is opened and never on dashboard boot.
//
// Column membership is a tag convention on top of the existing task / task:done
// pair. The brain already owns the status: namespace for lifecycle
// (canonical / draft / deprecated), and POST /update keeps those tags even
// when a replacement omits them, so a board cannot swap status:open for
// status:in-progress through the existing update API. Workflow tags therefore
// live beside task:done:
//   task:in-progress, task:in-review, task:blocked, task:done
// To Do is a #task with none of those. Classification still READS the
// KanbanFlow-style status:open / status:in-progress / status:in-review /
// status:blocked names if a row already carries them, so imported boards
// land in the right column.

const KANBAN_COLUMNS = ['todo', 'progress', 'review', 'blocked', 'done']
/** Dashboard preference, on by default. Set this to false to make the board opt-in. */
const KANBAN_ENABLED_DEFAULT = true
const KANBAN_ENABLED_KEY = 'sb_kanban_enabled'
const KANBAN_PAGE = 100
const KANBAN_MAX_PAGES = 20
// Agent logs, not commitments. Same list GET /loops excludes (src/memory/loops.ts).
const KANBAN_AGENT_LOG_TAGS = ['claude-response', 'codex-response', 'devin-response', 'build-log', 'resume-playbook']
const KANBAN_WORKFLOW_TAGS = ['task:open', 'task:in-progress', 'task:in-review', 'task:blocked', 'task:done']
const KANBAN_READ_STATUS = {
  'status:open': 'todo',
  'status:in-progress': 'progress',
  'status:in-review': 'review',
  'status:blocked': 'blocked',
}
const KANBAN_WORKER_PREFIXES = ['kind:', 'status:', 'volatility:', 'stale:', 'capsule:', 'capsule-slot:', 'quarantine:', 'edited-canonical:', 'standing:', 'ledger:', 'confidence:', 'confidence-source:', 'outcome:', 'review-rearms:', 'counterparty:']
const KANBAN_WORKER_NAMES = ['auto-pattern', 'auto-insight', 'synthesized', 'rolled-up', 'duplicate-candidate', 'contradiction-resolved', 'user-edited', 'conflict-held', 'owed-to-me', 'retracted-source']

let kanbanEntries = []
let kanbanLoaded = false
let kanbanLoading = false
let kanbanTruncated = false
let kanbanProjectFilter = ''
let kanbanTagFilter = ''
let kanbanSearch = ''
let kanbanAddColumn = 'todo'
let kanbanDragId = null
let kanbanMoveLock = false

function isKanbanEnabled() {
  try {
    const stored = localStorage.getItem(KANBAN_ENABLED_KEY)
    if (stored === '0' || stored === 'false') return false
    if (stored === '1' || stored === 'true') return true
  } catch {}
  return KANBAN_ENABLED_DEFAULT
}

function setKanbanEnabled(on) {
  try {
    localStorage.setItem(KANBAN_ENABLED_KEY, on ? '1' : '0')
  } catch {}
  applyKanbanEnabled()
}

function applyKanbanEnabled() {
  const on = isKanbanEnabled()
  ;['sb-tab-kanban', 'tab-kanban'].forEach((id) => {
    const el = document.getElementById(id)
    if (el) el.style.display = on ? '' : 'none'
  })
  const selector = document.getElementById('task-visibility-recent')
  if (selector) selector.hidden = !on
  const toggle = document.getElementById('kanban-enabled-toggle')
  if (toggle) toggle.checked = on
  if (!on && typeof currentTab !== 'undefined' && currentTab === 'kanban' && typeof switchTab === 'function') {
    switchTab('home')
    return
  }
  if (typeof currentTab !== 'undefined' && currentTab === 'memories') {
    if (typeof memoryView !== 'undefined' && memoryView === 'graph' && typeof loadGraph === 'function') loadGraph()
    else if (typeof applyRecentFilters === 'function') applyRecentFilters()
  }
}

function parseKanbanTags(tags) {
  if (Array.isArray(tags)) return tags.map((t) => String(t))
  if (typeof tags !== 'string' || !tags) return []
  try {
    const parsed = JSON.parse(tags)
    return Array.isArray(parsed) ? parsed.map((t) => String(t)) : []
  } catch {
    return []
  }
}

function kanbanTagSet(tags) {
  return new Set(parseKanbanTags(tags).map((t) => t.trim().toLowerCase()).filter(Boolean))
}

function isKanbanTask(entry) {
  const tags = kanbanTagSet(entry && entry.tags)
  if (!tags.has('task')) return false
  if (tags.has('status:deprecated')) return false
  if (KANBAN_AGENT_LOG_TAGS.some((t) => tags.has(t))) return false
  return true
}

function classifyKanbanColumn(entry) {
  const tags = kanbanTagSet(entry && entry.tags)
  if (tags.has('task:done')) return 'done'
  if (tags.has('task:blocked')) return 'blocked'
  if (tags.has('task:in-review')) return 'review'
  if (tags.has('task:in-progress')) return 'progress'
  if (tags.has('task:open')) return 'todo'
  if (tags.has('status:blocked')) return 'blocked'
  if (tags.has('status:in-review')) return 'review'
  if (tags.has('status:in-progress')) return 'progress'
  return 'todo'
}

function isKanbanWorkflowTag(tag) {
  const t = String(tag || '')
    .trim()
    .toLowerCase()
  return KANBAN_WORKFLOW_TAGS.includes(t) || Object.prototype.hasOwnProperty.call(KANBAN_READ_STATUS, t)
}

function isKanbanWorkerOwnedTag(tag) {
  const t = String(tag || '')
    .trim()
    .toLowerCase()
  if (!t) return false
  if (KANBAN_WORKER_NAMES.includes(t)) return true
  return KANBAN_WORKER_PREFIXES.some((p) => t.startsWith(p))
}

function workflowTagForColumn(column) {
  if (column === 'progress') return 'task:in-progress'
  if (column === 'review') return 'task:in-review'
  if (column === 'blocked') return 'task:blocked'
  if (column === 'done') return 'task:done'
  return null
}

/**
 * Replacement tags for POST /update. Worker-owned tags are omitted because
 * applyTagReplacement puts them back; sending them would duplicate. project:
 * tags are included because they are user-owned and the editor's humanTags()
 * list would otherwise drop them.
 */
function tagsAfterKanbanMove(tags, column) {
  if (!KANBAN_COLUMNS.includes(column)) return parseKanbanTags(tags)
  const out = []
  const seen = new Set()
  for (const raw of parseKanbanTags(tags)) {
    const t = String(raw).trim()
    if (!t) continue
    const lower = t.toLowerCase()
    if (isKanbanWorkflowTag(lower) || isKanbanWorkerOwnedTag(lower)) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(t)
  }
  if (!seen.has('task')) out.push('task')
  const add = workflowTagForColumn(column)
  if (add) out.push(add)
  return out
}

function kanbanTaskCode(content) {
  const plain = String(content || '')
    .replace(/<[^>]+>/g, ' ')
    .trim()
  const m = plain.match(/^([A-Za-z]{1,8}-\d+)\b/)
  return m ? m[1].toUpperCase() : ''
}

function kanbanTitleParts(content) {
  const raw = String(content || '').trim()
  const code = kanbanTaskCode(raw)
  const first = raw.split(/\n/)[0] || raw
  const headed = typeof titleLine === 'function' ? titleLine(raw, 72) : first
  let title = headed
  if (code && title.toUpperCase().startsWith(code)) {
    title = title.slice(code.length).replace(/^[\s:.\-]+/, '').trim() || headed
  }
  let preview = ''
  if (typeof previewAfterTitle === 'function') preview = previewAfterTitle(raw, headed) || ''
  else preview = raw.slice(first.length).trim()
  if (preview && (preview === title || preview === headed || preview === raw)) preview = ''
  if (preview.length > 110) preview = preview.slice(0, 109) + '…'
  return { code, title, preview }
}

function kanbanColumnLabel(column) {
  if (column === 'todo') return t('kanban.todo')
  if (column === 'progress') return t('kanban.progress')
  if (column === 'review') return t('kanban.review')
  if (column === 'blocked') return t('kanban.blocked')
  if (column === 'done') return t('kanban.done')
  return column
}

function kanbanMatchesFilters(entry) {
  const tags = parseKanbanTags(entry.tags)
  const lower = tags.map((t) => t.toLowerCase())
  if (kanbanProjectFilter) {
    const want = 'project:' + kanbanProjectFilter.toLowerCase()
    if (!lower.includes(want)) return false
  }
  if (kanbanTagFilter) {
    const want = kanbanTagFilter.replace(/^#/, '').toLowerCase()
    if (!lower.includes(want)) return false
  }
  if (kanbanSearch) {
    const q = kanbanSearch.toLowerCase()
    const hay = (String(entry.content || '') + ' ' + tags.join(' ')).toLowerCase()
    if (!hay.includes(q)) return false
  }
  return true
}

function visibleKanbanEntries() {
  return kanbanEntries.filter((e) => isKanbanTask(e) && kanbanMatchesFilters(e))
}

async function fetchKanbanPage(before) {
  const params = new URLSearchParams({ n: String(KANBAN_PAGE), tag: 'task' })
  if (before !== undefined) params.set('before', String(before))
  const res = await fetch(`${WORKER_URL}/list?${params}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  if (!res.ok) throw new Error(String(res.status))
  const data = await res.json()
  return Array.isArray(data) ? data : []
}

async function loadKanbanBoard() {
  if (!isKanbanEnabled()) return
  const board = document.getElementById('kanban-board')
  if (!board) return
  if (kanbanLoading) return
  kanbanLoading = true
  if (!kanbanLoaded) {
    board.innerHTML = `<p class="kanban-status">${escHtml(t('kanban.loading'))}</p>`
  }
  try {
    const collected = []
    const seen = new Set()
    let before
    kanbanTruncated = false
    for (let page = 0; page < KANBAN_MAX_PAGES; page++) {
      const rows = await fetchKanbanPage(before)
      if (!rows.length) break
      for (const row of rows) {
        if (!row || !row.id || seen.has(row.id)) continue
        seen.add(row.id)
        collected.push(row)
      }
      if (rows.length < KANBAN_PAGE) break
      const oldest = rows[rows.length - 1]
      const stamp = Number(oldest && oldest.created_at)
      if (!Number.isFinite(stamp)) break
      before = stamp - 1
      if (page === KANBAN_MAX_PAGES - 1) kanbanTruncated = true
    }
    kanbanEntries = collected
    kanbanLoaded = true
    fillKanbanFilters()
    renderKanbanBoard()
  } catch {
    if (!kanbanLoaded) board.innerHTML = `<p class="kanban-status">${escHtml(t('kanban.loadFailed'))}</p>`
    else if (typeof showToast === 'function') showToast(t('kanban.loadFailed'))
  } finally {
    kanbanLoading = false
  }
}

function fillKanbanFilters() {
  const projectSel = document.getElementById('kanban-project-filter')
  const tagSel = document.getElementById('kanban-tag-filter')
  const projects = new Set()
  const tags = new Set()
  for (const entry of kanbanEntries) {
    if (!isKanbanTask(entry)) continue
    const list = parseKanbanTags(entry.tags)
    if (typeof projectTagsOf === 'function') {
      projectTagsOf(list).forEach((slug) => projects.add(slug))
    }
    const human = typeof humanTags === 'function' ? humanTags(list) : list
    human.forEach((tag) => {
      const lower = String(tag).toLowerCase()
      if (lower === 'task' || isKanbanWorkflowTag(lower)) return
      tags.add(tag)
    })
  }
  if (projectSel) {
    const current = kanbanProjectFilter
    projectSel.innerHTML = `<option value="">${escHtml(t('kanban.allProjects'))}</option>`
    ;[...projects].sort().forEach((slug) => {
      const opt = document.createElement('option')
      opt.value = slug
      opt.textContent = typeof projectName === 'function' ? projectName(slug) : slug
      if (slug === current) opt.selected = true
      projectSel.appendChild(opt)
    })
  }
  if (tagSel) {
    const current = kanbanTagFilter
    tagSel.innerHTML = `<option value="">${escHtml(t('kanban.allTags'))}</option>`
    ;[...tags].sort((a, b) => a.localeCompare(b)).forEach((tag) => {
      const opt = document.createElement('option')
      opt.value = tag
      opt.textContent = tag
      if (tag === current) opt.selected = true
      tagSel.appendChild(opt)
    })
  }
}

function onKanbanProjectFilter(value) {
  kanbanProjectFilter = value || ''
  renderKanbanBoard()
}

function onKanbanTagFilter(value) {
  kanbanTagFilter = value || ''
  renderKanbanBoard()
}

function onKanbanSearch(value) {
  kanbanSearch = String(value || '').trim()
  renderKanbanBoard()
}

function renderKanbanBoard() {
  const board = document.getElementById('kanban-board')
  if (!board) return
  const visible = visibleKanbanEntries()
  const grouped = { todo: [], progress: [], review: [], blocked: [], done: [] }
  visible.forEach((entry) => {
    grouped[classifyKanbanColumn(entry)].push(entry)
  })
  const note = document.getElementById('kanban-truncated')
  if (note) note.hidden = !kanbanTruncated
  if (!kanbanEntries.filter(isKanbanTask).length) {
    board.innerHTML = `<div class="empty-state"><i class="ti ti-layout-kanban"></i><span>${escHtml(t('kanban.empty'))}</span></div>`
    return
  }
  board.innerHTML = ''
  KANBAN_COLUMNS.forEach((column) => {
    board.appendChild(renderKanbanColumn(column, grouped[column]))
  })
}

function renderKanbanColumn(column, entries) {
  const col = document.createElement('section')
  col.className = 'kanban-col'
  col.dataset.column = column
  col.setAttribute('aria-label', kanbanColumnLabel(column))
  col.addEventListener('dragover', (ev) => {
    ev.preventDefault()
    col.classList.add('kanban-col--drop')
  })
  col.addEventListener('dragleave', () => col.classList.remove('kanban-col--drop'))
  col.addEventListener('drop', (ev) => {
    ev.preventDefault()
    col.classList.remove('kanban-col--drop')
    const id = (ev.dataTransfer && ev.dataTransfer.getData('text/plain')) || kanbanDragId
    if (id) moveKanbanCard(id, column)
  })

  const head = document.createElement('header')
  head.className = 'kanban-col-head'
  head.innerHTML = `<h3>${escHtml(kanbanColumnLabel(column))}</h3><span class="kanban-count num">${entries.length}</span>`
  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'kanban-add-btn'
  addBtn.setAttribute('aria-label', t('kanban.addTo', { column: kanbanColumnLabel(column) }))
  addBtn.innerHTML = '<i class="ti ti-plus"></i>'
  addBtn.onclick = () => focusKanbanAdd(column)
  head.appendChild(addBtn)
  col.appendChild(head)

  const list = document.createElement('div')
  list.className = 'kanban-col-list'
  if (!entries.length) {
    const empty = document.createElement('p')
    empty.className = 'kanban-col-empty'
    empty.textContent = t('kanban.columnEmpty')
    list.appendChild(empty)
  } else {
    entries.forEach((entry) => list.appendChild(renderKanbanCard(entry, column)))
  }
  col.appendChild(list)
  return col
}

function renderKanbanCard(entry, column) {
  const tags = parseKanbanTags(entry.tags)
  const parts = kanbanTitleParts(entry.content)
  const locked = entry.can_edit === false
  const card = document.createElement('article')
  card.className = 'kanban-card'
  card.dataset.id = entry.id
  card.tabIndex = 0
  if (!locked) {
    card.draggable = true
    card.addEventListener('dragstart', (ev) => {
      kanbanDragId = entry.id
      card.classList.add('kanban-card--dragging')
      if (ev.dataTransfer) {
        ev.dataTransfer.setData('text/plain', entry.id)
        ev.dataTransfer.effectAllowed = 'move'
      }
    })
    card.addEventListener('dragend', () => {
      kanbanDragId = null
      card.classList.remove('kanban-card--dragging')
    })
  }

  const titleHtml = parts.code
    ? `<span class="kanban-code">${escHtml(parts.code)}</span> ${escHtml(parts.title)}`
    : escHtml(parts.title)
  const projects = typeof projectChipsHtml === 'function' ? projectChipsHtml(tags) : ''
  const chips = (typeof humanTags === 'function' ? humanTags(tags) : tags)
    .filter((tag) => {
      const lower = String(tag).toLowerCase()
      return lower !== 'task' && !isKanbanWorkflowTag(lower)
    })
    .slice(0, 4)
    .map((tag) => `<span class="tag-chip">${escHtml(tag)}</span>`)
    .join('')

  const moveOptions = KANBAN_COLUMNS.filter((c) => c !== column)
    .map((c) => `<option value="${c}">${escHtml(kanbanColumnLabel(c))}</option>`)
    .join('')

  card.innerHTML = `
    <button type="button" class="kanban-card-main">
      <span class="kanban-card-title">${titleHtml}</span>
      ${parts.preview ? `<span class="kanban-card-preview">${escHtml(parts.preview)}</span>` : ''}
      <span class="kanban-card-meta">${projects}${chips}</span>
    </button>
    <label class="kanban-move">
      <span class="kanban-move-label">${escHtml(t('kanban.move'))}</span>
      <select class="kanban-move-select" ${locked ? 'disabled' : ''} aria-label="${escAttr(t('kanban.moveCard'))}">
        <option value="">${escHtml(t('kanban.move'))}</option>
        ${moveOptions}
      </select>
    </label>
  `
  card.querySelector('.kanban-card-main').onclick = () => {
    if (typeof openView === 'function') openView({ id: entry.id, content: entry.content, tags, created_at: entry.created_at, workspace: entry.workspace, can_edit: entry.can_edit }, card)
  }
  const select = card.querySelector('.kanban-move-select')
  select.onchange = () => {
    const next = select.value
    select.value = ''
    if (next) moveKanbanCard(entry.id, next)
  }
  select.onclick = (ev) => ev.stopPropagation()
  return card
}

function focusKanbanAdd(column) {
  kanbanAddColumn = KANBAN_COLUMNS.includes(column) ? column : 'todo'
  const input = document.getElementById('kanban-add-input')
  const hint = document.getElementById('kanban-add-hint')
  if (hint) hint.textContent = t('kanban.addHint', { column: kanbanColumnLabel(kanbanAddColumn) })
  if (input) input.focus()
}

async function submitKanbanAdd(event) {
  if (event) event.preventDefault()
  const input = document.getElementById('kanban-add-input')
  const text = input ? input.value.trim() : ''
  if (!text) return
  const btn = document.getElementById('kanban-add-submit')
  if (btn) btn.disabled = true
  try {
    const tags = ['task']
    const workflow = workflowTagForColumn(kanbanAddColumn)
    if (workflow) tags.push(workflow)
    if (kanbanProjectFilter) tags.push('project:' + kanbanProjectFilter)
    const result = await apiCapture(text, tags, 'web-ui', typeof homeLayer !== 'undefined' ? homeLayer : null, kanbanProjectFilter || undefined)
    if (!result || result.ok === false) throw new Error((result && (result.message || result.error)) || 'failed')
    if (input) input.value = ''
    kanbanLoaded = false
    await loadKanbanBoard()
    if (typeof showToast === 'function') showToast(t('kanban.added'))
  } catch (e) {
    if (typeof showToast === 'function') showToast(t('kanban.addFailed', { message: e.message || '' }))
  } finally {
    if (btn) btn.disabled = false
  }
}

async function moveKanbanCard(id, column) {
  if (!KANBAN_COLUMNS.includes(column) || kanbanMoveLock) return
  const entry = kanbanEntries.find((e) => e.id === id)
  if (!entry) return
  if (entry.can_edit === false) {
    if (typeof showToast === 'function') showToast(t('kanban.moveLocked'))
    return
  }
  const from = classifyKanbanColumn(entry)
  if (from === column) return
  const previousTags = entry.tags
  const nextTags = tagsAfterKanbanMove(entry.tags, column)
  entry.tags = nextTags
  kanbanMoveLock = true
  renderKanbanBoard()
  try {
    const res = await fetch(`${WORKER_URL}/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ id: entry.id, content: entry.content, tags: nextTags }),
    })
    if (!res.ok) {
      let data = {}
      try {
        data = await res.json()
      } catch {}
      throw new Error(data.error || t('auth.serverError', { status: res.status }))
    }
    if (typeof undoToast === 'function') {
      undoToast(t('undo.saved'), entry.id, {
        onUndone: () => {
          kanbanLoaded = false
          loadKanbanBoard()
        },
      })
    }
  } catch (e) {
    entry.tags = previousTags
    renderKanbanBoard()
    if (typeof showToast === 'function') showToast(t('kanban.moveFailed', { message: e.message || '' }))
  } finally {
    kanbanMoveLock = false
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    KANBAN_COLUMNS,
    KANBAN_ENABLED_DEFAULT,
    isKanbanEnabled,
    parseKanbanTags,
    isKanbanTask,
    classifyKanbanColumn,
    tagsAfterKanbanMove,
    workflowTagForColumn,
    kanbanTaskCode,
    kanbanTitleParts,
    isKanbanWorkflowTag,
  }
}
