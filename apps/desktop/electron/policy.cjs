'use strict'

const ID = '[A-Za-z0-9:_-]{1,160}'
const SOURCE_ID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const SOURCE_FILTERS = new Set(['q', 'kind', 'notebook_id', 'tag', 'limit', 'offset'])
const ANCHOR_FILTERS = new Set(['page', 'phrase', 'occurrence'])
const SUGGESTION_FILTERS = new Set(['day', 'tz_offset_minutes', 'session_id'])
const READER_LEVELS = new Set(['brief', 'core', 'deep'])
const ID_VALUE = /^[A-Za-z0-9:_-]{1,160}$/
// R4-T13/T16/T17: three renderer paths reach the core with a bounded query.
// Each entry names the exact keys and the per-key value rule; a route not in
// this table keeps the strict "no query string" treatment, so the normal
// rejects stay rejects. Nothing here loosens the method+path allowlist above.
const QUERY_ROUTES = [
  {
    base: new RegExp(`^/api/notebooks/${ID}/reading-depth$`),
    values: {
      artifact_id: value => ID_VALUE.test(value),
      revision_id: value => ID_VALUE.test(value),
      default_depth: value => READER_LEVELS.has(value),
    },
  },
  {
    base: new RegExp(`^/api/notebooks/${ID}/style-rules$`),
    values: {
      genre: value => value.length > 0 && value.length <= 160 && !/\p{Cc}/u.test(value),
    },
  },
  {
    base: new RegExp(`^/api/artifacts/${ID}/revisions/${ID}/article-export$`),
    values: { level: value => READER_LEVELS.has(value) },
  },
  {
    // R3-T19: the calendar export defaults to due items that were not skipped
    // this round; the full schedule is an explicit, bounded opt-in.
    base: new RegExp(`^/api/notebooks/${ID}/review-queue/export$`),
    values: { scope: value => value === 'due' || value === 'all' },
  },
]
const APP_RENDERER_URL = 'notebook://app/index.html'
const SOURCE_CHAT = `/api/notebooks/${ID}/sources/${ID}/chat/sessions`
const DATA_TABLES = `/api/notebooks/${ID}/data-tables`
const MIND_MAPS = `/api/notebooks/${ID}/mind-maps`
const QUIZZES = `/api/notebooks/${ID}/quizzes`
const LEARNING_OVERVIEWS = `/api/notebooks/${ID}/learning-overviews`
const SHORT_VIDEOS = `/api/notebooks/${ID}/short-videos`
const INFOGRAPHICS = `/api/notebooks/${ID}/infographics`
const CINEMATIC_VIDEOS = `/api/notebooks/${ID}/cinematic-videos`
const VISUAL_ANSWERS = `/api/notebooks/${ID}/visual-answers`
const VISUAL_SOURCE = `/api/notebooks/${ID}/sources/${ID}`
const rules = [
  ['GET', '^/api/(?:health|notebooks|providers|sources|transformations|source-imports|source-import-settings)$'],
  ['POST', '^/api/(?:notebooks|sources|search|notes|sessions|chat|providers|transformations|import|source-imports)$'],
  ['POST', '^/api/providers/(?:test|models)$'],
  ['GET', '^/api/transformations/default-prompt$'],
  ['PUT', '^/api/transformations/default-prompt$'],
  ['GET', '^/api/search/index$'],
  ['POST', '^/api/search/index$'],
  ['GET', `^/api/search/ask(?:/${SOURCE_ID})?$`],
  ['POST', `^/api/search/ask(?:/${SOURCE_ID}/save)?$`],
  ['GET', `^/api/search/ask/${SOURCE_ID}/citations/[0-9]{1,6}/resolve$`],
  ['PATCH', '^/api/source-import-settings$'],
  ['PATCH', `^/api/(?:notebooks|notes|sessions|transformations)/${ID}$`],
  ['DELETE', `^/api/(?:notebooks|notes|sessions|providers|transformations)/${ID}$`],
  ['GET', `^/api/learning-cards/${ID}/review-events$`],
  ['POST', `^/api/learning-cards/${ID}/review-events$`],
  ['GET', '^/api/outbound-tools$'],
  ['GET', `^/api/notebooks/${ID}/outbound-tools/grants$`],
  ['POST', `^/api/notebooks/${ID}/outbound-tools/grants$`],
  ['DELETE', `^/api/outbound-tools/grants/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/outbound-tools/call$`],
  ['GET', `^/api/notebooks/${ID}/outbound-tools/audit$`],
  ['GET', `^/api/notebooks/${ID}/interactive-artifacts$`],
  ['POST', `^/api/notebooks/${ID}/interactive-artifacts$`],
  ['GET', `^/api/interactive-artifacts/${ID}$`],
  ['GET', `^/api/interactive-artifacts/${ID}/export$`],
  ['GET', `^/api/notebooks/${ID}/data-table-analyses$`],
  ['POST', `^/api/notebooks/${ID}/data-table-analyses$`],
  ['GET', `^/api/data-table-analyses/${ID}$`],
  ['POST', `^/api/data-table-analyses/${ID}/replay$`],
  ['GET', `^/api/notebooks/${ID}/review-queue$`],
  ['GET', `^/api/notebooks/${ID}/review-queue/export$`],
  ['POST', `^/api/notebooks/${ID}/review-queue/${ID}/skip$`],
  ['POST', `^/api/notebooks/${ID}/review-queue/${ID}/defer$`],
  // phase-3 review: the read projections, the explicit local day and the
  // editable daily journal; the ICS export returns text the renderer saves
  // locally, never a network reference.
  ['GET', `^/api/notebooks/${ID}/learning-progress$`],
  ['GET', `^/api/notebooks/${ID}/learning-plan/${ID}/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/learning-journal$`],
  ['GET', `^/api/notebooks/${ID}/learning-journal/${ID}/${ID}$`],
  ['PUT', `^/api/notebooks/${ID}/learning-journal/${ID}/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/learning-journal/${ID}/${ID}/generate$`],
  ['GET', `^/api/notebooks/${ID}/learning-objectives$`],
  ['POST', `^/api/notebooks/${ID}/learning-objectives$`],
  // phase-3 task-memory: the opt-in per-notebook learning memory document.
  // It lives in app_settings and is injected only into this notebook's own
  // requests; the renderer can inspect, edit, toggle and delete every entry.
  ['GET', `^/api/notebooks/${ID}/memory$`],
  ['PUT', `^/api/notebooks/${ID}/memory$`],
  ['POST', `^/api/notebooks/${ID}/memory/entries$`],
  ['DELETE', `^/api/notebooks/${ID}/memory/entries$`],
  ['PATCH', `^/api/notebooks/${ID}/memory/entries/${ID}$`],
  // R4-T16: per-concept reading depth with an explicit preview.
  ['POST', `^/api/notebooks/${ID}/context-preview$`],
  ['GET', `^/api/notebooks/${ID}/reading-depth$`],
  ['POST', `^/api/notebooks/${ID}/reading-depth$`],
  ['DELETE', `^/api/notebooks/${ID}/reading-depth$`],
  // R4-T17: trusted author samples and explicit edit intents.
  ['GET', `^/api/notebooks/${ID}/writing-samples$`],
  ['POST', `^/api/notebooks/${ID}/writing-samples$`],
  ['DELETE', `^/api/notebooks/${ID}/writing-samples/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/edit-signals$`],
  ['POST', `^/api/notebooks/${ID}/edit-signals/${ID}/exclude$`],
  // R4-T18: per-genre style rules and blind A/B review.
  ['GET', `^/api/notebooks/${ID}/style-rules$`],
  ['POST', `^/api/notebooks/${ID}/style-genre$`],
  ['POST', `^/api/notebooks/${ID}/style-rules/${ID}/decision$`],
  ['GET', `^/api/notebooks/${ID}/style-reviews$`],
  ['POST', `^/api/notebooks/${ID}/style-reviews$`],
  ['GET', `^/api/notebooks/${ID}/style-reviews/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/style-reviews/${ID}/decision$`],
  // R4-T20: low-disturbance suggestions and the local weekly review.
  ['GET', `^/api/notebooks/${ID}/suggestions$`],
  ['PATCH', `^/api/notebooks/${ID}/suggestions/preferences$`],
  ['PATCH', `^/api/notebooks/${ID}/suggestions/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/weekly-review/[^/]+/[^/]+$`],
  ['DELETE', `^/api/notebooks/${ID}/memory/entries/${ID}$`],
  // phase-3 task-lessons: prerequisite edges between the same notebook's
  // objectives, the deterministic path projection and the continue-learning
  // entry. Relations live in app_settings, so every call here stays local.
  ['GET', `^/api/notebooks/${ID}/learning-objectives/relations$`],
  ['POST', `^/api/notebooks/${ID}/learning-objectives/relations$`],
  ['DELETE', `^/api/notebooks/${ID}/learning-objectives/relations/${ID}/${ID}$`],
  ['DELETE', `^/api/notebooks/${ID}/learning-objectives/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/learning-path$`],
  ['GET', `^/api/notebooks/${ID}/learning-continue$`],
  ['GET', `^/api/notebooks/${ID}/learning-objectives/${ID}$`],
  ['PATCH', `^/api/notebooks/${ID}/learning-objectives/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/learning-objectives/${ID}/evidence$`],
  ['POST', `^/api/notebooks/${ID}/quizzes/${ID}/attempts/${ID}/help$`],
  // The wrong-answer book reads the derived projection and edits only the user
  // note on one collected error; the original answers stay read-only.
  ['GET', `^/api/notebooks/${ID}/wrong-answers$`],
  ['PUT', `^/api/notebooks/${ID}/wrong-answers/${ID}/questions/${ID}/note$`],
  ['GET', `^/api/notebooks/${ID}/(?:workspace|export|delete-preview|podcasts)$`],
  ['POST', `^/api/notebooks/${ID}/podcasts$`],
  ['GET', `^/api/notebooks/${ID}/podcasts/${ID}$`],
  ['PATCH', `^/api/notebooks/${ID}/podcasts/${ID}/lines/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/speak$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/voice$`],
  ['GET', `^/api/notebooks/${ID}/podcasts/${ID}/playback$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/playback/interrupt$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/playback/voice-pause$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/playback/voice-interrupt$`],
  ['POST', `^/api/notebooks/${ID}/podcasts/${ID}/playback/resume$`],
  ['POST', '^/api/credentials/decrypt$'],
  ['GET', '^/api/podcasts/speakers$'],
  ['GET', `^/api/(?:sources|sessions|notes|jobs|transformations)/${ID}$`],
  // G41: a note's edit history, restoring one revision, and the standalone file.
  ['GET', `^/api/notes/${ID}/revisions$`],
  ['POST', `^/api/notes/${ID}/restore$`],
  ['GET', `^/api/notes/${ID}/export-markdown$`],
  ['POST', `^/api/sources/${ID}/embed$`],
  ['POST', `^/api/sources/${SOURCE_ID}/imported-insights$`],
  ['POST', `^/api/sessions/${ID}/imported-turns$`],
  ['PATCH', `^/api/sources/${SOURCE_ID}$`],
  ['DELETE', `^/api/sources/${SOURCE_ID}$`],
  ['GET', `^/api/sources/${SOURCE_ID}/reprocess$`],
  ['GET', `^/api/sources/${SOURCE_ID}/insights(?:/${ID})?$`],
  // G22: the labels a source carries, their basis, and one classification.
  ['GET', `^/api/sources/${SOURCE_ID}/tags$`],
  ['POST', `^/api/sources/${SOURCE_ID}/tags$`],
  ['PATCH', `^/api/sources/${SOURCE_ID}/tags$`],
  ['POST', `^/api/sources/${SOURCE_ID}/tags/classify$`],
  // G21: the source guide and its scope.
  ['GET', `^/api/sources/${SOURCE_ID}/guide$`],
  ['POST', `^/api/sources/${SOURCE_ID}/guide$`],
  ['POST', `^/api/sources/${SOURCE_ID}/(?:notebooks|reprocess)$`],
  ['POST', `^/api/jobs/${ID}/(?:cancel|retry)$`],
  ['POST', `^/api/transformations/${ID}/(?:run|preview)$`],
  ['POST', `^/api/notebooks/${ID}/sources/${ID}$`],
  ['DELETE', `^/api/notebooks/${ID}/sources/${ID}$`],
  ['GET', `^/api/notebooks/${ID}/sources/${ID}/insights(?:/${ID})?$`],
  ['POST', `^/api/notebooks/${ID}/sources/${ID}/insights(?:/${ID}/save-as-note)?$`],
  // Exactly the one route that saves a committed answer as a note.
  ['POST', `^/api/notebooks/${ID}/messages/${ID}/save-as-note$`],
  ['POST', `^${SOURCE_CHAT}/${ID}/messages/${ID}/save-as-note$`],
  ['GET', `^/api/notebooks/${ID}/(?:messages|notes)/${ID}/citations/[0-9]{1,6}/resolve$`],
  // Reading one immutable parse of a source.
  ['GET', `^/api/source-versions/${ID}$`],
  // The in-page box of one occurrence of a phrase.
  ['GET', `^/api/sources/${ID}/anchors$`],
  ['GET', `^/api/sources/${ID}/cells$`],
  // Where recorded audio may be sent.
  ['GET', '^/api/egress-policy$'],
  ['PATCH', '^/api/egress-policy$'],
  // Reading one immutable parse of a source.
  ['GET', `^/api/source-versions/${ID}$`],
  // Where recorded audio may be sent.
  ['GET', '^/api/egress-policy$'],
  ['PATCH', '^/api/egress-policy$'],
  ['GET', `^/api/jobs/${ID}/usage$`],
  ['GET', `^/api/notebooks/${ID}/usage$`],
  ['PATCH', `^/api/notebooks/${ID}/usage$`],
  ['POST', `^/api/videos/${ID}/scenes/${ID}/reviews$`],
  ['GET', '^/api/jobs/center$'],
  ['GET', '^/api/jobs/notifications$'],
  ['GET', `^/api/jobs/${ID}/(?:steps|events)$`],
  ['POST', `^/api/jobs/${SOURCE_ID}/notification/read$`],
  // The static scheduler control route is private to the main process.
  ['POST', `^/api/jobs/(?!scheduler/resume$)${ID}/resume$`],
  ['POST', `^/api/notebooks/${ID}/digest-job$`],
  ['GET', `^/api/notebooks/${ID}/digest$`],
  ['POST', `^/api/notebooks/${ID}/research-runs$`],
  ['GET', `^/api/research-runs/${ID}$`],
  ['POST', `^/api/research-runs/${ID}/candidates/${ID}/read$`],
  ['POST', `^/api/research-runs/${ID}/decide$`],
  ['GET', `^/api/notebooks/${ID}/comparisons$`],
  ['POST', `^/api/notebooks/${ID}/comparisons$`],
  ['GET', `^/api/notebooks/${ID}/research-reports$`],
  ['POST', `^/api/notebooks/${ID}/research-reports$`],
  ['GET', `^/api/research-reports/${ID}$`],
  ['POST', `^/api/research-reports/${ID}/candidates$`],
  ['POST', `^/api/research-reports/${ID}/candidates/${ID}/read$`],
  ['POST', `^/api/research-reports/${ID}/candidates/${ID}/approve$`],
  ['POST', `^/api/research-reports/${ID}/candidates/${ID}/reject$`],
  ['GET', `^/api/notebooks/${ID}/portable-manifest$`],
  ['POST', `^/api/notebooks/${ID}/portable-copy$`],
  ['POST', '^/api/portable-copy/import$'],
  ['GET', '^/api/connectors$'],
  ['POST', '^/api/connectors$'],
  ['GET', `^/api/connectors/${ID}$`],
  ['DELETE', `^/api/connectors/${ID}$`],
  ['GET', `^/api/connectors/${ID}/audit$`],
  ['GET', `^/api/notebooks/${ID}/artifacts$`],
  ['POST', `^/api/notebooks/${ID}/artifacts$`],
  // R4-T12: deterministic evidence-plan preview before generating a report.
  ['POST', `^/api/notebooks/${ID}/report-plans$`],
  ['POST', `^/api/notebooks/${ID}/artifacts/schedule$`],
  ['POST', `^/api/notebooks/${ID}/artifacts/import-markdown$`],
  // phase-3 task-studio-reuse: continue one evidence row into a new artifact.
  ['POST', `^/api/notebooks/${ID}/artifacts/continue$`],
  ['GET', `^/api/artifacts/${ID}$`],
  ['DELETE', `^/api/artifacts/${ID}$`],
  ['GET', `^/api/artifacts/${ID}/export-markdown$`],
  ['GET', `^/api/artifacts/${ID}/export-html$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/export-markdown$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/export-html$`],
  // R4-T13: layered reading projection and static offline export.
  ['GET', `^/api/artifacts/${ID}/article$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/article$`],
  ['GET', `^/api/artifacts/${ID}/article-export$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/article-export$`],
  ['POST', `^/api/artifacts/${ID}/revisions/${ID}/article/preview$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/evidence/${ID}/resolve$`],
  // phase-3 task-studio-reuse: per-unit dependency projection and single-unit
  // regeneration opened from the artifact editor.
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}/dependencies$`],
  ['POST', `^/api/artifacts/${ID}/sections/${ID}/regenerate$`],
  ['GET', `^/api/artifacts/${ID}/revisions/${ID}$`],
  ['GET', `^${DATA_TABLES}(?:/${ID})?$`],
  ['POST', `^${DATA_TABLES}(?:/${ID}/restore)?$`],
  ['PATCH', `^${DATA_TABLES}/${ID}/cells$`],
  ['GET', `^${DATA_TABLES}/${ID}/revisions/${ID}(?:/xlsx|/cells/[0-9]{1,4}/[0-9]{1,4}/resolve)?$`],
  ['GET', `^${MIND_MAPS}(?:/${ID}(?:/nodes/${ID}/citations/[0-9]{1,6}/resolve)?)?$`],
  ['POST', `^${MIND_MAPS}$`],
  ['PATCH', `^${MIND_MAPS}/${ID}/nodes/${ID}$`],
  ['GET', `^${QUIZZES}(?:/${ID}(?:/attempts/${ID}(?:/questions/${ID}/citations/[0-9]{1,6}/resolve)?)?)?$`],
  ['POST', `^${QUIZZES}(?:/${ID}/(?:regenerate|attempts(?:/${ID}/submit)?))?$`],
  ['PATCH', `^${QUIZZES}/${ID}/attempts/${ID}$`],
  ['GET', `^${LEARNING_OVERVIEWS}(?:/${ID}(?:/chapters/${ID}/citations/[0-9]{1,6}/resolve)?)?$`],
  ['POST', `^${LEARNING_OVERVIEWS}$`],
  ['PATCH', `^${LEARNING_OVERVIEWS}/${ID}/progress$`],
  ['GET', `^${SHORT_VIDEOS}(?:/${ID}(?:/media|/scenes/${ID}/citations/[0-9]{1,6}/resolve)?)?$`],
  ['POST', `^${SHORT_VIDEOS}(?:/${ID}/render)?$`],
  ['PATCH', `^${SHORT_VIDEOS}/${ID}$`],
  ['GET', `^${INFOGRAPHICS}(?:/${ID}(?:/cards/${ID}/citations/[0-9]{1,6}/resolve)?)?$`],
  ['POST', `^${INFOGRAPHICS}$`],
  ['PATCH', `^${INFOGRAPHICS}/${ID}$`],
  ['GET', `^${CINEMATIC_VIDEOS}(?:/${ID}(?:/media|/scenes/${ID}/(?:media|citations/[0-9]{1,6}/resolve))?)?$`],
  ['POST', `^${CINEMATIC_VIDEOS}(?:/${ID}/(?:render|cancel|scenes/${ID}/(?:generate|upload|approve)))?$`],
  ['PATCH', `^${CINEMATIC_VIDEOS}/${ID}$`],
  ['GET', `^${VISUAL_ANSWERS}(?:/${ID}(?:/evidence)?)?$`],
  ['GET', `^${VISUAL_SOURCE}/(?:visual-answers|visual-original)$`],
  ['POST', `^${VISUAL_SOURCE}/visual-answers$`],
  ['PATCH', `^/api/artifacts/${ID}/sections/${ID}$`],
  // Restoring a revision is reachable from the artifact editor, so it needs its
  // own entry; without it the restore button was rejected before leaving the app.
  ['POST', `^/api/artifacts/${ID}/restore$`],
  ['GET', `^/api/notebooks/${ID}/slides$`],
  ['POST', `^/api/notebooks/${ID}/slides$`],
  ['GET', `^/api/slides/${ID}$`],
  ['PATCH', `^/api/slides/${ID}/objects/${ID}$`],
  ['PATCH', `^/api/slides/${ID}/pages/${ID}$`],
  ['DELETE', `^/api/slides/${ID}/pages/${ID}$`],
  // A deleted plan page can be brought back from the slide studio; restore is
  // a distinct user action, so the route needs its own bridge entry.
  ['POST', `^/api/slides/${ID}/pages/${ID}/restore$`],
  ['GET', `^/api/slides/${ID}/pptx$`],
  ['POST', `^/api/slides/${ID}/video$`],
  // Plan-mode decks: create, edit, review and render are all reached from the
  // slide studio, so each needs its own bridge entry.
  ['POST', `^/api/notebooks/${ID}/slide-plans$`],
  ['POST', `^/api/notebooks/${ID}/slide-plans/draft$`],
  ['PATCH', `^/api/slides/${ID}/plan$`],
  ['POST', `^/api/slides/${ID}/plan/review$`],
  ['POST', `^/api/slides/${ID}/generate$`],
  ['GET', `^/api/videos/${ID}$`],
  ['GET', `^/api/videos/${ID}/package$`],
  ['GET', `^/api/videos/${ID}/media$`],
  ['GET', `^/api/videos/${ID}/subtitles$`],
  ['PATCH', `^/api/videos/${ID}/scenes/${ID}$`],
  ['POST', `^/api/notebooks/${ID}/learning-decks$`],
  ['GET', `^/api/learning-decks/${ID}$`],
  ['PATCH', `^/api/learning-decks/${ID}$`],
  ['PATCH', `^/api/learning-decks/${ID}/cards/${ID}$`],
  ['GET', `^/api/learning-cards/${ID}/revisions/${ID}$`],
  ['DELETE', `^/api/notebooks/${ID}/sources/${ID}/insights/${ID}$`],
  ['GET', `^${SOURCE_CHAT}(?:/${ID})?$`],
  ['POST', `^${SOURCE_CHAT}(?:/${ID}/messages)?$`],
  ['PATCH', `^${SOURCE_CHAT}/${ID}$`],
  ['DELETE', `^${SOURCE_CHAT}/${ID}$`],
].map(([method, path]) => [method, new RegExp(path)])

function validateRequest(method, path, body) {
  if (typeof method !== 'string' || typeof path !== 'string') throw new Error('不允许的应用请求。')
  const listQuery = method === 'GET' && path.startsWith('/api/sources?')
  // The anchor lookup carries its phrase as a query, so it gets the same bounded
  // treatment as the source list rather than an open query string.
  const anchorBase = /^\/api\/sources\/[A-Za-z0-9:_-]{1,160}\/anchors$/
  const anchorQuery = method === 'GET' && !listQuery && path.includes('?') && anchorBase.test(path.split('?')[0])
  // R4-T20: the suggestion fetch carries day/offset/session as a bounded query.
  const suggestionBase = new RegExp(`^/api/notebooks/${ID}/suggestions$`)
  const suggestionQuery = method === 'GET' && !listQuery && !anchorQuery && path.includes('?') && suggestionBase.test(path.split('?')[0])
  const events = method === 'GET' && /^\/api\/jobs\/[A-Za-z0-9:_-]{1,160}\/events\?after_seq=([0-9]{1,16})$/.exec(path)
  if (events && (!Number.isSafeInteger(Number(events[1])) || /[\r\n]/.test(path))) throw new Error('任务事件游标无效。')
  const queryRoute = method === 'GET' && !listQuery && path.includes('?')
    ? QUERY_ROUTES.find(route => route.base.test(path.split('?')[0]))
    : undefined
  const route = listQuery ? '/api/sources' : anchorQuery || events || suggestionQuery || queryRoute ? path.split('?')[0] : path
  if (!rules.some(([m, r]) => m === method && r.test(route))) {
    throw new Error('不允许的应用请求。')
  }
  if (!anchorQuery && !suggestionQuery && !queryRoute && (/[\x00-\x20%?#]/.test(route) || route.includes('..'))) throw new Error('请求路径无效。')
  if (listQuery || anchorQuery || suggestionQuery) {
    const query = path.slice(route.length + 1)
    if (query.length > 4096 || /[^A-Za-z0-9%+&=_.~*-]|%(?![a-fA-F0-9]{2})/.test(query)) throw new Error('请求参数无效。')
    const allowed = listQuery ? SOURCE_FILTERS : anchorQuery ? ANCHOR_FILTERS : SUGGESTION_FILTERS
    const seen = new Set()
    for (const [key, value] of new URLSearchParams(query)) {
      if (!allowed.has(key) || seen.has(key)) throw new Error('请求参数无效。')
      seen.add(key)
      if (suggestionQuery && key === 'day' && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) throw new Error('请求参数无效。')
      if (suggestionQuery && key === 'tz_offset_minutes' && !/^-?[0-9]{1,5}$/.test(value)) throw new Error('请求参数无效。')
      if (suggestionQuery && key === 'session_id' && value.length > 160) throw new Error('请求参数无效。')
    }
  }
  if (queryRoute) {
    const query = path.slice(route.length + 1)
    if (query.length > 4096 || /[^A-Za-z0-9%+&=_.~*-]|%(?![a-fA-F0-9]{2})/.test(query)) throw new Error('请求参数无效。')
    const allowed = new Set(Object.keys(queryRoute.values))
    const seen = new Set()
    for (const [key, value] of new URLSearchParams(query)) {
      if (!allowed.has(key) || seen.has(key)) throw new Error('请求参数无效。')
      seen.add(key)
      if (!queryRoute.values[key](value)) throw new Error('请求参数无效。')
    }
  }
  if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) throw new Error('请求内容必须是对象。')
  if (method === 'POST' && path === '/api/source-imports' && (!Array.isArray(body?.items) ||
      !body.items.every(item => item?.kind === 'web' || item?.kind === 'text'))) {
    throw new Error('文件导入必须使用系统选择器。')
  }
  const json = body === undefined ? undefined : JSON.stringify(body)
  const notebookImport = method === 'POST' && (path === '/api/import' || path === '/api/portable-copy/import')
  const limit = notebookImport ? 256 : 32
  if (json && Buffer.byteLength(json, 'utf8') > limit * 1024 * 1024) throw new Error(`请求内容超过 ${limit} MB，请分批导入。`)
  return json
}

function trustedRendererUrl(actual, developmentUrl) {
  if (typeof actual !== 'string') return false
  if (developmentUrl) {
    try { return new URL(actual).origin === new URL(developmentUrl).origin } catch { return false }
  }
  return actual === APP_RENDERER_URL || actual.startsWith(APP_RENDERER_URL + '#')
}

function trustedRenderer(event, window, developmentUrl) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false
  return trustedRendererUrl(event.senderFrame?.url, developmentUrl)
}

const sourceStream = new RegExp(`^${SOURCE_CHAT}/${ID}/messages/stream$`)
const askStream = new RegExp(`^/api/search/ask/${SOURCE_ID}/events$`)
function validateStream(method, path, body) {
  if (typeof path !== 'string' || /[\x00-\x20%?#]/.test(path)) throw new Error('不允许的流式请求。')
  if (method === 'GET' && askStream.test(path) && body === undefined) return undefined
  if (method !== 'POST' || !(path === '/api/chat/stream' || sourceStream.test(path)) ||
      !body || typeof body !== 'object' || Array.isArray(body)) throw new Error('不允许的流式请求。')
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json, 'utf8') > 256 * 1024) throw new Error('流式请求内容超过 256 KB。')
  return json
}

module.exports = { validateRequest, validateStream, trustedRenderer, trustedRendererUrl }
