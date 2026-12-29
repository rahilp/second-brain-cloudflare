async function loadTags() {
  try {
    const res = await fetch(`${WORKER_URL}/tags`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    // Filtering by `kind:episodic` is a thing the brain does, not a thing a
    // person browses by — the dropdown offers the user's own vocabulary only.
    const tags = humanTags(await res.json())
    ;['tag-filter-recent', 'tag-filter-recall'].forEach((id) => {
      const sel = document.getElementById(id)
      if (!sel) return
      sel.innerHTML = `<option value="">${escHtml(t('recall.allTags'))}</option>`
      // T7-E Task 14: "Standing instructions" only on the Memories screen's own
      // filter — recall's tag dropdown (tag-filter-recall) narrows a set of
      // scored matches by an ordinary tag, which GET /standing's firing state
      // is not.
      if (id === 'tag-filter-recent') {
        const standingOpt = document.createElement('option')
        standingOpt.value = STANDING_FILTER_VALUE
        standingOpt.textContent = t('standing.filterLabel')
        sel.appendChild(standingOpt)
      }
      tags.forEach((tagName) => {
        const opt = document.createElement('option')
        opt.value = tagName
        opt.textContent = tagName
        if (tagName === selectedTag) opt.selected = true
        sel.appendChild(opt)
      })
    })
  } catch {}
}

function syncTaskVisibilityControl() {
  const el = document.getElementById('task-visibility-recent')
  if (el) el.value = selectedTaskVisibility
}

function onTaskVisibilityChange(value) {
  selectedTaskVisibility = value === 'exclude-tasks' || value === 'exclude-done' ? value : 'all'
  syncTaskVisibilityControl()
  if (currentTab !== 'memories') return
  if (memoryView === 'graph' && typeof loadGraph === 'function') loadGraph()
  else applyRecentFilters()
}

function onTagChange(tag) {
  selectedTag = tag
  if (typeof isKanbanEnabled !== 'function' || isKanbanEnabled()) {
    selectedTaskVisibility = taskVisibilityForTag(selectedTaskVisibility, tag)
    syncTaskVisibilityControl()
  }
  ;['tag-filter-recent', 'tag-filter-recall'].forEach((id) => {
    const el = document.getElementById(id)
    if (el) el.value = tag
  })
  if (currentTab === 'memories') {
    if (memoryView === 'graph' && typeof loadGraph === 'function') loadGraph()
    else applyRecentFilters()
  }
}

function onTimeRangeChange(val) {
  selectedTimeRange = val
  applyRecentFilters()
}

function applyRecentFilters() {
  // T7-E Task 14: "Standing instructions" is GET /standing's firing state,
  // not a tag to match against the already-loaded list, so it bypasses the
  // client-side narrowing below entirely (recent.js's loadStandingFilter).
  if (selectedTag === STANDING_FILTER_VALUE) {
    if (typeof loadStandingFilter === 'function') loadStandingFilter()
    return
  }
  let entries = allEntries
  if (selectedTag) {
    const tag = selectedTag.replace(/^#/, '').toLowerCase().trim()
    entries = entries.filter((e) => {
      try {
        return JSON.parse(e.tags || '[]').some((t) => t.toLowerCase() === tag)
      } catch {
        return false
      }
    })
  }
  if (selectedTimeRange) {
    const now = Date.now(),
      MS_DAY = 86400000
    let cutoff
    if (selectedTimeRange === 'today') {
      const d = new Date()
      cutoff = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
    } else if (selectedTimeRange === 'month') {
      const d = new Date()
      cutoff = new Date(d.getFullYear(), d.getMonth(), 1).getTime()
    } else {
      cutoff = now - parseInt(selectedTimeRange) * MS_DAY
    }
    entries = entries.filter((e) => e.created_at >= cutoff)
  }
  if (typeof isKanbanEnabled !== 'function' || isKanbanEnabled()) {
    entries = entries.filter((e) => memoryPassesTaskVisibility(e, selectedTaskVisibility))
  }
  renderRecent(entries)
}

function switchTab(tab) {
  if (tab === 'kanban' && typeof isKanbanEnabled === 'function' && !isKanbanEnabled()) tab = 'home'
  const previousTab = currentTab
  currentTab = tab
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'))
  document.querySelectorAll('.nav-tab, .sb-tab').forEach((t) => t.classList.remove('active'))
  document.getElementById('screen-' + tab).classList.add('active')
  document.getElementById('tab-' + tab).classList.add('active')
  const sbTab = document.getElementById('sb-tab-' + tab)
  if (sbTab) sbTab.classList.add('active')
  // Only the projection on screen pays for itself; the graph is the expensive
  // one and stays unfetched until someone asks to see it.
  if (tab === 'memories') memoryView === 'graph' ? loadGraph() : loadRecent()
  // The registry is small and changes rarely, but a project created from an AI
  // tool while this window sat open is exactly what someone arriving here wants.
  // Pressing the tab you are already on is the way back out of a project.
  if (tab === 'kanban' && typeof loadKanbanBoard === 'function' && (typeof isKanbanEnabled !== 'function' || isKanbanEnabled())) loadKanbanBoard()
  if (tab === 'projects' && typeof loadProjects === 'function') {
    if (previousTab === 'projects' && typeof backToProjects === 'function') backToProjects()
    else loadProjects()
  }
  // Home shows counts and a brief that were fetched at startup, so arriving
  // back at it is exactly when they are most likely to be out of date. Rate
  // limited, so tab-flicking does not re-run the brief's queries each time.
  if (tab === 'home') {
    const screen = document.getElementById('screen-home')
    if (screen && !screen.classList.contains('home-visible') && typeof returnHome === 'function') returnHome()
    refreshIfStale()
  }
  // Suspensions and rotations can happen while the window sits open, so the
  // roster refetches on every visit rather than trusting the last one.
  //
  // The activity feed reveals itself here rather than from renderTeam(), so the
  // decision that the Team screen is being looked at stays in the one place
  // that already makes it. Both branches live in maybeRevealActivity: a solo
  // brain gets the section hidden and no request.
  //
  // It waits for loadTeam because loadTeam IS the admin probe. Fired alongside
  // it, the feed's own request goes out before anyone knows whether this member
  // is allowed to make it, and a member pays for a 403 on every Team-tab visit.
  if (tab === 'team') {
    const probe = typeof loadTeam === 'function' ? loadTeam() : null
    if (typeof maybeRevealActivity === 'function') {
      Promise.resolve(probe).then(
        () => maybeRevealActivity(),
        () => maybeRevealActivity(),
      )
    }
  }
}

/**
 * List or graph — the same memories, ordered by time or by connection.
 *
 * The choice sticks, because it is a statement about how someone thinks about
 * their own brain rather than a per-visit decision, and being dropped back into
 * the other one every time would be a small argument on every visit.
 */
function setMemoryView(mode) {
  memoryView = mode === 'graph' ? 'graph' : 'list'
  try {
    localStorage.setItem('sb_memory_view', memoryView)
  } catch {}
  const graphing = memoryView === 'graph'

  document.getElementById('recent-list').hidden = graphing
  document.getElementById('mem-graph').hidden = !graphing
  // Time and tag narrow a list; the graph draws its own slice of the corpus and
  // would silently ignore them, so they step aside for the legend. Task
  // visibility still applies to the graph, so that control stays on screen,
  // unless the board is off, which takes the control away with it.
  document.getElementById('mem-filters').hidden = graphing
  document.getElementById('mem-legend').hidden = !graphing
  const taskVis = document.getElementById('task-visibility-recent')
  if (taskVis) taskVis.hidden = typeof isKanbanEnabled === 'function' && !isKanbanEnabled()
  // Selection is over what is ON SCREEN, and the graph has no cards on it. The
  // mode and its set leave with the list rather than staying live over rows
  // nobody can see: #mem-select-btn is a sibling of #mem-filters and
  // #mem-bulk-bar a sibling of the whole .mem-bar, so neither of the lines
  // above touches them, and a bulk Share over a graph used to post ids off a
  // list that had been hidden two taps ago.
  if (graphing) exitSelectMode()

  const listBtn = document.getElementById('mem-view-list')
  const graphBtn = document.getElementById('mem-view-graph')
  listBtn.classList.toggle('active', !graphing)
  graphBtn.classList.toggle('active', graphing)
  listBtn.setAttribute('aria-selected', String(!graphing))
  graphBtn.setAttribute('aria-selected', String(graphing))

  // Nothing is fetched before the page has credentials. initMemoryView() runs
  // from init() to restore the remembered projection before first paint, and
  // that happens a few lines BEFORE WORKER_URL and AUTH_TOKEN are read out of
  // localStorage — so this branch fired an unauthenticated GET /list?n=50 on
  // every single load, took a 401, and left one in every user's console before
  // showApp() re-issued the same request properly. The restore still happens;
  // only the fetch waits for showApp(), which loads the screen anyway.
  if (!AUTH_TOKEN) return

  // A user whose stored choice is the graph never triggers a list load, so
  // switching over would otherwise land on an empty list that looks like an
  // empty brain. Re-filtering is enough once the entries are in hand.
  if (graphing) loadGraph()
  else if (allEntries.length) applyRecentFilters()
  else loadRecent()
}

/** Restores the remembered projection before the first paint of the screen. */
function initMemoryView() {
  let saved = null
  try {
    saved = localStorage.getItem('sb_memory_view')
  } catch {}
  setMemoryView(saved === 'graph' ? 'graph' : 'list')
}

async function updateStatus() {
  try {
    const res = await fetch(`${WORKER_URL}/count`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    currentCount = data.count ?? 0
    const text =
      currentCount === 0
        ? t('nav.statusEmpty')
        : tPlural('nav.statusCount', currentCount, { n: formatNumberUI(currentCount) })
    document.getElementById('topbar-status').textContent = text
    const sb = document.getElementById('sb-status')
    if (sb) sb.textContent = text
  } catch {}
}

async function checkVectorize() {
  try {
    const res = await fetch(`${WORKER_URL}/health`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    const bannerEl = renderVectorizeBanner(vectorizeHealthBanner(data))
    // Stacked directly under the vectorize banner (0 when it is absent) so
    // the two never overlap — see syncWorkspaceFilterChip in utils.js.
    renderWorkspaceFilterChip(workspaceFilterChip(data), bannerEl ? bannerEl.offsetHeight : 0)
    // The composer's layer toggle and the memories filters only exist when
    // this brain actually has members — solo brains keep the quiet UI.
    maybeRevealHomeLayer(data)
    maybeRevealMemoryLayerFilter(data)
    maybeRevealRecallLayer(data)
    // After TEAM_MODE is set, not before: the name renders only on a team brain,
    // and this is the one place that flag is decided.
    if (typeof loadTeamName === 'function') loadTeamName()
  } catch {}
}

// Thin wrapper over the unit-tested syncVectorizeBanner in utils.js, which
// owns the mount/update/remove + body-offset logic against the real document.
function renderVectorizeBanner(banner) {
  return syncVectorizeBanner(document, banner)
}

// Thin wrapper over the unit-tested syncWorkspaceFilterChip in utils.js. See
// workspaceFilterChip's own comment: this reports degraded ranking quality
// (foreign candidates can consume result slots before SQL filters them back
// out), never data leakage — every hydration stays scoped at the SQL layer.
function renderWorkspaceFilterChip(chip, offsetTop) {
  syncWorkspaceFilterChip(document, chip, offsetTop)
}

// Row overflow menus close on any outside click or Escape — they are transient
// affordances, not state, and leaving one open behind a scroll is a trap.
document.addEventListener('click', () => {
  document.querySelectorAll('.card-overflow-menu').forEach((m) => (m.hidden = true))
  document.querySelectorAll('.card--menu-open').forEach((c) => c.classList.remove('card--menu-open'))
  document.querySelectorAll('.overflow-btn').forEach((b) => b.setAttribute('aria-expanded', 'false'))
})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  document.querySelectorAll('.card-overflow-menu').forEach((m) => (m.hidden = true))
  document.querySelectorAll('.card--menu-open').forEach((c) => c.classList.remove('card--menu-open'))
})
