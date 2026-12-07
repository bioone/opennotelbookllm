#!/usr/bin/env node
// Limited 1.16.0 REST → native bundle conversion. No external npm dependencies.
import { parseArgs } from 'node:util'
import { spawn } from 'node:child_process'
import { access, link, lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { CoreProcess } from '../apps/desktop/electron/core-process.cjs'

const MIB = 1024 * 1024
const MAX_CHAT_SESSIONS = 5_000 // Native backup import limit.
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SNAPSHOT = 'ef2ef536f0a22af363c03429333af699f0e643ca'
const HELP = `原版 Open Notebook 1.16.0 → Rust 桌面版备份\n  node scripts/import-upstream.mjs [--url http://127.0.0.1:5055] --list\n  node scripts/import-upstream.mjs [--url URL] --notebook 'notebook:ID' --out notebook.json [--core PATH]\n  node scripts/import-upstream.mjs [--url URL] --all --out ./backups [--core PATH]\n使用 OPEN_NOTEBOOK_PASSWORD 环境变量认证；不覆盖已有文件。转换已提取文本、笔记、洞见，以及没有引用快照的对话回合。`

function sourceClient(value) {
  const base = new URL(value)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('服务 URL 必须为不含凭据、查询或片段的 http(s) 地址。')
  const local = ['localhost','127.0.0.1','[::1]'].includes(base.hostname)
  if (!local && base.protocol !== 'https:') throw Error('远程服务必须使用 HTTPS；本机可用 http://127.0.0.1:5055。')
  base.pathname = `${base.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}/api/`
  const password = process.env.OPEN_NOTEBOOK_PASSWORD
  const headers = password ? {Authorization: `Bearer ${password}`} : {}
  const json = async (route, query = {}, limit = 32 * MIB) => {
    const url = new URL(route, base)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    const response = await fetch(url, {method:'GET', headers, redirect:'error', signal:AbortSignal.timeout(60000)})
    if (!response.ok) { await response.body?.cancel(); throw Error(`上游 GET ${url.pathname}：HTTP ${response.status}${[401,403].includes(response.status) ? '，请检查 OPEN_NOTEBOOK_PASSWORD' : ''}`) }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw Error('上游响应超过迁移大小上限。') }
    let size = 0; const parts = []
    for await (const part of response.body) { size += part.byteLength; if (size > limit) throw Error('上游响应超过迁移大小上限。'); parts.push(part) }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { throw Error(`上游 GET ${url.pathname} 未返回有效 JSON。`) }
  }
  json.bytes = async (route, limit = 32 * MIB) => {
    const url = new URL(route, base)
    const response = await fetch(url, {method:'GET', headers, redirect:'error', signal:AbortSignal.timeout(60000)})
    if (response.status === 404) { await response.body?.cancel(); return null }
    if (!response.ok) { await response.body?.cancel(); throw Error(`上游 GET ${url.pathname}：HTTP ${response.status}`) }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw Error('原始文件超过迁移大小上限。') }
    let size = 0; const parts = []
    for await (const part of response.body) { size += part.byteLength; if (size > limit) throw Error('原始文件超过迁移大小上限。'); parts.push(part) }
    return Buffer.concat(parts)
  }
  return json
}
function expectArray(value, name, max) {
  if (!Array.isArray(value) || value.length > max) throw Error(`${name} 列表无效或超过 ${max} 项。`)
  return value
}
function scalar(value, fallback = '') { return typeof value === 'string' ? value : fallback }
function clip(value, max) { const chars = Array.from(value); return chars.length > max ? chars.slice(0, max).join('') : value }
async function maybe(get, route, query) {
  try { return await get(route, query) }
  catch (error) { if (String(error.message).includes('HTTP 404')) return null; throw error }
}
function providerKind(name) {
  const value = String(name || '').toLowerCase()
  if (value.includes('anthropic') || value === 'claude') return 'anthropic'
  if (value.includes('ollama')) return 'ollama'
  if (value.includes('gemini') || value.includes('google')) return 'gemini'
  if (value.includes('openai') || value.includes('compatible') || value === 'groq' || value === 'openrouter') return 'openai'
  return null
}
function providerBase(kind, explicit) {
  const fallback = {openai:'https://api.openai.com/v1', anthropic:'https://api.anthropic.com', ollama:'http://127.0.0.1:11434', gemini:'https://generativelanguage.googleapis.com/v1beta'}[kind]
  if (typeof explicit !== 'string' || !explicit.trim()) return fallback
  try {
    const url = new URL(explicit)
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    return explicit.replace(/\/+$/, '')
  } catch { return null }
}
async function importProviders(get, core) {
  const models = await maybe(get, 'models')
  const defaults = await maybe(get, 'models/defaults')
  const credentials = await maybe(get, 'credentials')
  const rows = Array.isArray(models) ? models : []
  const saved = []
  const warnings = []
  const groups = Array.isArray(credentials) && credentials.length
    ? credentials.map(item => ({credential:item, models:rows.filter(model => model.credential === item.id)}))
    : [...new Set(rows.map(model => model.provider))].map(provider => ({credential:{id:'', name:provider, provider, has_api_key:false}, models:rows.filter(model => model.provider === provider)}))
  const preferred = rows.find(model => model.id === defaults?.default_chat_model)?.credential
  for (const group of groups.slice(0, 20)) {
    const kind = providerKind(group.credential.provider)
    if (!kind) { warnings.push(`${group.credential.provider || group.credential.id}：暂不导入此模型供应商。`); continue }
    const chat = (group.models.find(model => model.id === defaults?.default_chat_model) || group.models.find(model => model.type === 'language'))?.name
    const embedding = (group.models.find(model => model.id === defaults?.default_embedding_model) || group.models.find(model => model.type === 'embedding'))?.name || ''
    if (!chat) { warnings.push(`${group.credential.name || kind}：没有对话模型，已跳过。`); continue }
    const base = providerBase(kind, group.credential.base_url || group.credential.endpoint)
    if (!base) { warnings.push(`${group.credential.name || kind}：服务地址无效，已跳过。`); continue }
    const config = {name:clip(scalar(group.credential.name).trim() || kind, 200), kind, base_url:base, chat_model:clip(chat, 200), embedding_model:clip(embedding, 200), is_default:preferred ? group.credential.id === preferred : saved.length === 0}
    try {
      await core.request('POST', '/api/providers', config)
      saved.push({name:config.name, kind, base_url:base, chat_model:config.chat_model, embedding_model:config.embedding_model, has_api_key:Boolean(group.credential.has_api_key)})
    } catch (error) { warnings.push(`${config.name}：${error.message}`) }
  }
  return {providers:saved, warnings}
}
function textFile(filename) {
  return /\.(?:txt|md|markdown|mdown|mkd|html|htm)$/i.test(filename || '')
}
const OFFICE = new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'ods', 'odp', 'epub', 'vtt', 'srt'])
function extensionOf(filename) {
  return (filename || '').split('.').pop()?.toLowerCase() || ''
}
function extractOffice(binary, extension, bytes) {
  return new Promise(resolve => {
    const child = spawn(binary, ['--extract-document', extension], {stdio:['pipe','pipe','ignore'], windowsHide:true})
    const out = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.on('error', () => resolve(null))
    child.on('close', () => {
      try {
        const value = JSON.parse(Buffer.concat(out).toString('utf8'))
        resolve(typeof value.content === 'string' && value.content.trim() ? value.content : null)
      } catch { resolve(null) }
    })
    child.stdin.end(bytes)
  })
}
async function extractPdf(bytes) {
  const dir = await mkdtemp(path.join(tmpdir(), 'on-migrate-pdf-'))
  const file = path.join(dir, 'source.pdf')
  try {
    await writeFile(file, bytes)
    const { extractFile } = await import(pathToFileURL(path.join(ROOT, 'apps/desktop/electron/extract.mjs')).href)
    const result = await extractFile(file)
    return Array.isArray(result.pages) && result.pages.some(page => page.text?.trim()) ? result.pages : null
  } catch { return null }
  finally { await rm(dir, {recursive:true, force:true}) }
}
function decodeText(bytes) {
  if (!bytes || bytes.includes(0)) return null
  try { return new TextDecoder('utf-8', {fatal:true}).decode(bytes).replace(/^\uFEFF/, '') }
  catch { return null }
}
async function importTransformations(get, core) {
  const rows = await maybe(get, 'transformations')
  const saved = []
  const warnings = []
  for (const item of Array.isArray(rows) ? rows.slice(0, 100) : []) {
    const name = clip(scalar(item.name).trim(), 200)
    const prompt = clip(scalar(item.prompt).trim(), 20_000)
    if (!name || !prompt) { warnings.push(`${item.id || '模板'}：缺少名称或提示词，已跳过。`); continue }
    const body = {name, prompt, title:clip(scalar(item.title).trim() || name, 200), description:clip(scalar(item.description), 4_000), apply_default:item.apply_default === true}
    try { await core.request('POST', '/api/transformations', body); saved.push({id:item.id, config:body}) }
    catch (error) { warnings.push(`${name}：${error.message}`) }
  }
  return {saved, warnings}
}
function validId(value, kind) {
  if (typeof value !== 'string' || !value.startsWith(kind + ':') || value.length <= kind.length + 1 || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw Error(`上游 ${kind} ID 无效。`)
  return value
}
function unique(rows, kind) {
  const ids = new Set()
  for (const row of rows) { const id = validId(row?.id, kind); if (ids.has(id)) throw Error(`上游返回重复的 ${kind} ID，可能在迁移期间发生了修改；未写入备份。`); ids.add(id) }
  return rows
}
function checkCount(actual, expected, kind) {
  if (!Number.isSafeInteger(expected) || expected < 0 || actual !== expected) throw Error(`上游 ${kind} 条数不一致：预期 ${expected}，实际 ${actual}；请暂停编辑后重新执行。`)
}
async function listSources(get, notebookId) {
  const rows = []; const limit = 100
  while (true) {
    const page = expectArray(await get('sources', {notebook_id:notebookId, limit:String(limit), offset:String(rows.length), sort_by:'created', sort_order:'asc'}), '资料分页', limit)
    rows.push(...page)
    if (rows.length > 1000) throw Error('单个原生备份最多 1000 份来源。')
    if (page.length < limit) return unique(rows, 'source')
  }
}
async function binary(explicit) {
  if (explicit) { const p = path.resolve(explicit); await access(p); return p }
  const name = `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`
  for (const profile of ['release','debug']) { const p = path.join(ROOT,'target',profile,name); try { await access(p); return p } catch {} }
  throw Error('未找到 Rust 核心；请先运行 npm run build:core，或用 --core 指定本机可执行文件。')
}
async function newDestination(name) {
  try { await lstat(name) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  throw Error('输出文件已经存在；请选择新文件名。')
}
async function saveExclusive(name, bytes) {
  await mkdir(path.dirname(name), {recursive:true})
  const temp = path.join(path.dirname(name), `.${randomUUID()}.tmp`)
  try {
    const file = await open(temp, 'wx', 0o600)
    try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
    // Same-directory hard link publishes a complete file and never replaces another file.
    await link(temp, name)
  } finally { await rm(temp, {force:true}) }
}
export async function main(argv) {
  const {values} = parseArgs({args:argv, options:{list:{type:'boolean'},all:{type:'boolean'},notebook:{type:'string'},out:{type:'string'},url:{type:'string',default:'http://127.0.0.1:5055'},core:{type:'string'},help:{type:'boolean'}}})
  if (values.help) { console.log(HELP); return }
  if (values.all && values.notebook) throw Error('不能同时指定 --all 和 --notebook。')
  if (values.list ? (values.notebook || values.out || values.core || values.all) : (!values.out || (!values.notebook && !values.all))) throw Error(HELP)
  const get = sourceClient(values.url)
  const notebooks = unique(expectArray(await get('notebooks'), '笔记本', 100000), 'notebook')
  if (values.list) { console.log(JSON.stringify(notebooks.map(({id,name,archived,source_count,note_count})=>({id,name,archived,source_count,note_count})),null,2)); return }
  const selected = values.all ? notebooks : notebooks.filter(item => item.id === values.notebook)
  if (!values.all && !selected.length) throw Error('未找到此笔记本；请通过 --list 复制完整 notebook:ID。')
  if (values.all) await mkdir(path.resolve(values.out), {recursive:true})
  const targetFor = item => values.all ? path.join(path.resolve(values.out), `${item.id.replaceAll(':','_')}.json`) : path.resolve(values.out)
  for (const item of selected) await newDestination(targetFor(item))
  const exe = await binary(values.core || process.env.ON_CORE_BIN)
  const work = await mkdtemp(path.join(tmpdir(), 'open-notebook-migrate-'))
  const core = new CoreProcess(exe, work)
  try {
    await core.start()
    const imported = await importProviders(get, core)
    const providerConfigs = imported.providers.length ? await core.request('GET', '/api/providers') : []
    const templates = await importTransformations(get, core)
    const templateAudit = templates.saved.map(({id, config}) => ({id, name:config.name}))
    const templateConfigs = templates.saved.map(({config}) => config)
    imported.warnings.push(...templates.warnings)
    const summaries = []
    for (const upstream of selected) {
    const sources = await listSources(get, upstream.id)
    const notes = unique(expectArray(await get('notes', {notebook_id:upstream.id}), '笔记', 9999), 'note')
    checkCount(sources.length, upstream.source_count, '来源'); checkCount(notes.length, upstream.note_count, '笔记')
    const target = targetFor(upstream)
    const book = await core.request('POST','/api/notebooks',{name:upstream.name,description:upstream.description})
    const report = {schema:'open-notebook-rs/upstream-import@1', upstream_version:'1.16.0 contract', upstream_commit:SNAPSHOT, notebook:{id:upstream.id,name:upstream.name,created:upstream.created,updated:upstream.updated,archived:upstream.archived}, sources:[], notes:[], insights:[], chats:[], providers:imported.providers, transformations:templateAudit, warnings:[...imported.warnings], excluded:['API 密钥','引用快照','向量索引','后台任务','非文本原始附件']}
    const merged = new Set()
    for (const entry of sources) {
      const detail = await get(`sources/${encodeURIComponent(entry.id)}`)
      if (detail?.id !== entry.id || !Array.isArray(detail.notebooks) || !detail.notebooks.includes(upstream.id)) throw Error(`来源 ${entry.id} 未返回预期笔记本关联；未生成备份。`)
      if (typeof detail.full_text !== 'string' || !detail.full_text.trim()) throw Error(`来源 ${entry.id} 没有可用的 full_text。请先在上游完成处理，或在副本中移除该项后重试。未生成部分备份。`)
      const name = scalar(detail.title).trim() ? detail.title : entry.id
      const sourceUrl = typeof detail.asset?.url === 'string' ? detail.asset.url : null
      const filename = scalar(detail.asset?.file_path).replaceAll('\\','/').split('/').at(-1)
      let content = detail.full_text
      let pages = null
      let usedOriginal = false
      const extension = extensionOf(filename)
      if (filename && !sourceUrl) {
        const file = await get.bytes(`sources/${encodeURIComponent(entry.id)}/download`)
        if (file && textFile(filename)) {
          const decoded = decodeText(file)
          if (decoded?.trim()) { content = decoded; usedOriginal = true }
        } else if (file && extension === 'pdf') {
          pages = await extractPdf(file)
          usedOriginal = Boolean(pages)
        } else if (file && OFFICE.has(extension)) {
          const extracted = await extractOffice(exe, extension, file)
          if (extracted) { content = extracted; usedOriginal = true }
        }
      }
      const kind = sourceUrl ? 'web' : pages ? 'pdf' : /\.(?:md|markdown|mdown|mkd)$/i.test(filename || name) ? 'markdown' : 'text'
      const item = await core.request('POST','/api/sources',{notebook_id:book.id,title:name,kind,url:sourceUrl, ...(pages ? {pages} : {content})})
      if (merged.has(item.id)) report.warnings.push(`${entry.id}：原生核心按相同内容和类型去重；原显示名、URL、上游 ID 仍保存在迁移记录。`)
      const fresh = !merged.has(item.id)
      merged.add(item.id)
      if (fresh) {
        const insights = await maybe(get, `sources/${encodeURIComponent(entry.id)}/insights`)
        for (const insight of Array.isArray(insights) ? insights : []) {
          const content = scalar(insight.content).trim()
          if (!content) { report.warnings.push(`${entry.id}：跳过空的洞见。`); continue }
          const title = clip(scalar(insight.insight_type).trim() || '洞见', 200)
          await core.request('POST', `/api/sources/${item.id}/imported-insights`, {title, content:clip(content, 100_000)})
          report.insights.push({id:insight.id,source_id:entry.id,title})
        }
      }
      report.sources.push({id:detail.id,title:detail.title,asset_url:sourceUrl,file_name:filename||null,original_text:usedOriginal,created:detail.created,updated:detail.updated,topics:detail.topics||[],native_title:item.title,native_content_hash:item.content_hash,native_kind:kind})
    }
    for (const note of notes) {
      if (note.content !== null && typeof note.content !== 'string') throw Error(`笔记 ${note.id} 缺少有效 content，未生成备份。`)
      const title = scalar(note.title).trim() ? note.title : note.id
      const kind = note.note_type === 'ai' ? 'answer' : 'manual'
      if (!['ai','human'].includes(note.note_type) || note.content === null || note.title !== title) report.warnings.push(`${note.id}：空标题使用上游 ID，空正文转换为空字符串，未识别笔记类型映射为 manual（按实际字段适用）。`)
      await core.request('POST','/api/notes',{notebook_id:book.id,title,kind,content:note.content??''})
      report.notes.push({id:note.id,title:note.title,note_type:note.note_type,native_title:title,created:note.created,updated:note.updated})
    }
    const chats = await maybe(get, 'chat/sessions', {notebook_id:upstream.id})
    if (chats === null) report.warnings.push('上游未提供会话列表，未迁移笔记本对话。')
    const chatSessions = unique(expectArray(chats ?? [], '笔记本会话', MAX_CHAT_SESSIONS), 'chat_session')
    for (const session of chatSessions) {
      const detail = await get(`chat/sessions/${encodeURIComponent(session.id)}`)
      if (detail?.id !== session.id || !Array.isArray(detail.messages)) throw Error(`${session.id}：未返回预期的会话消息；未生成备份。`)
      const created = await core.request('POST','/api/sessions',{notebook_id:book.id,title:clip(scalar(session.title).trim() || '导入的对话', 500)})
      let pending = ''
      let turns = 0
      for (const message of detail.messages) {
        const text = scalar(message.content).trim()
        if (!text) continue
        if (message.type === 'human') pending = pending ? `${pending}\n\n${text}` : text
        else if (message.type === 'ai' && pending) {
          if (turns >= 10_000) throw Error(`${session.id}：超过原生备份每个会话 10000 轮的上限；未生成备份。`)
          const sourceTitles = (Array.isArray(message.citations) ? message.citations : []).map(item => typeof item === 'string' ? item : item?.title || item?.source_title || '').map(item => String(item).trim()).filter(Boolean).slice(0, 20)
          await core.request('POST', `/api/sessions/${created.id}/imported-turns`, {question:clip(pending, 8_000), answer:clip(text, 100_000), source_titles:sourceTitles})
          pending = ''; turns += 1
        }
      }
      if (pending) report.warnings.push(`${session.id}：最后一条用户消息没有对应回答，未写入对话。`)
      report.chats.push({id:session.id,title:session.title,turns})
    }
    if (typeof upstream.archived !== 'boolean') throw Error('上游笔记本缺少 archived 布尔字段。')
    await core.request('PATCH',`/api/notebooks/${book.id}`,{archived:upstream.archived})
    // The extra note persists provenance even after the native importer regenerates IDs.
    await core.request('POST','/api/notes',{notebook_id:book.id,title:'Open Notebook · 迁移记录',kind:'manual',content:JSON.stringify(report,null,2)})
    const bundle = await core.request('GET',`/api/notebooks/${book.id}/export`)
    // Migration bundles can carry the settings explicitly converted from upstream.
    if (providerConfigs.length) bundle.providers = providerConfigs.map(({has_key, ...config}) => config)
    if (templateConfigs.length) bundle.transformations = templateConfigs
    checkCount(bundle.sources.length,merged.size,'原生来源');checkCount(bundle.notes.length,notes.length+1,'原生笔记')
    checkCount(bundle.sessions.length,chatSessions.length,'原生会话')
    const payload = JSON.stringify(bundle)
    if (Buffer.byteLength(payload,'utf8') > 240 * MIB) throw Error('生成的备份超过原生桌面导出的 240 MiB 上限；请将上游笔记本拆分后分别迁移。未生成无法导入的文件。')
    await saveExclusive(target, payload)
    summaries.push({output:target,upstream_sources:sources.length,native_sources:merged.size,upstream_notes:notes.length,insights:report.insights.length,chats:report.chats.length,providers:imported.providers.length,transformations:templateConfigs.length,provenance_notes:1,warnings:report.warnings,excluded:report.excluded})
    }
    console.log(JSON.stringify(values.all ? summaries : summaries[0],null,2))
  } finally { await core.stop(); await rm(work,{recursive:true,force:true}) }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(error=>{console.error(`转换失败：${error.message}`);process.exitCode=1})
