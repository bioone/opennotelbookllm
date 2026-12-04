#!/usr/bin/env node
// Limited 1.16.0 REST → native bundle conversion. No external npm dependencies.
import { parseArgs } from 'node:util'
import { access, link, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { CoreProcess } from '../apps/desktop/electron/core-process.cjs'

const MIB = 1024 * 1024
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SNAPSHOT = 'ef2ef536f0a22af363c03429333af699f0e643ca'
const HELP = `原版 Open Notebook 1.16.0 → Rust 桌面版备份\n  node scripts/import-upstream.mjs [--url http://127.0.0.1:5055] --list\n  node scripts/import-upstream.mjs [--url URL] --notebook 'notebook:ID' --out notebook.json [--core PATH]\n使用 OPEN_NOTEBOOK_PASSWORD 环境变量认证；不覆盖已有文件。只转换来源的已提取文本和笔记。`

function sourceClient(value) {
  const base = new URL(value)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw Error('服务 URL 必须为不含凭据、查询或片段的 http(s) 地址。')
  const local = ['localhost','127.0.0.1','[::1]'].includes(base.hostname)
  if (!local && base.protocol !== 'https:') throw Error('远程服务必须使用 HTTPS；本机可用 http://127.0.0.1:5055。')
  base.pathname = `${base.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}/api/`
  const password = process.env.OPEN_NOTEBOOK_PASSWORD
  const headers = password ? {Authorization: `Bearer ${password}`} : {}
  return async (route, query = {}, limit = 32 * MIB) => {
    const url = new URL(route, base)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    const response = await fetch(url, {method:'GET', headers, redirect:'error', signal:AbortSignal.timeout(60000)})
    if (!response.ok) { await response.body?.cancel(); throw Error(`上游 GET ${url.pathname}：HTTP ${response.status}${[401,403].includes(response.status) ? '，请检查 OPEN_NOTEBOOK_PASSWORD' : ''}`) }
    if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw Error('上游响应超过迁移大小上限。') }
    let size = 0; const parts = []
    for await (const part of response.body) { size += part.byteLength; if (size > limit) throw Error('上游响应超过迁移大小上限。'); parts.push(part) }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { throw Error(`上游 GET ${url.pathname} 未返回有效 JSON。`) }
  }
}
function expectArray(value, name, max) {
  if (!Array.isArray(value) || value.length > max) throw Error(`${name} 列表无效或超过 ${max} 项。`)
  return value
}
function scalar(value, fallback = '') { return typeof value === 'string' ? value : fallback }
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
  const {values} = parseArgs({args:argv, options:{list:{type:'boolean'},notebook:{type:'string'},out:{type:'string'},url:{type:'string',default:'http://127.0.0.1:5055'},core:{type:'string'},help:{type:'boolean'}}})
  if (values.help) { console.log(HELP); return }
  if (values.list ? (values.notebook || values.out || values.core) : (!values.notebook || !values.out)) throw Error(HELP)
  const get = sourceClient(values.url)
  const notebooks = unique(expectArray(await get('notebooks'), '笔记本', 100000), 'notebook')
  if (values.list) { console.log(JSON.stringify(notebooks.map(({id,name,archived,source_count,note_count})=>({id,name,archived,source_count,note_count})),null,2)); return }
  const upstream = notebooks.find(item => item.id === values.notebook)
  if (!upstream) throw Error('未找到此笔记本；请通过 --list 复制完整 notebook:ID。')
  const target = path.resolve(values.out); await newDestination(target)
  const exe = await binary(values.core || process.env.ON_CORE_BIN)
  const sources = await listSources(get, upstream.id)
  const notes = unique(expectArray(await get('notes', {notebook_id:upstream.id}), '笔记', 9999), 'note')
  checkCount(sources.length, upstream.source_count, '来源'); checkCount(notes.length, upstream.note_count, '笔记')
  const work = await mkdtemp(path.join(tmpdir(), 'open-notebook-migrate-'))
  const core = new CoreProcess(exe, work)
  try {
    await core.start()
    const book = await core.request('POST','/api/notebooks',{name:upstream.name,description:upstream.description})
    const report = {schema:'open-notebook-rs/upstream-import@1', upstream_version:'1.16.0 contract', upstream_commit:SNAPSHOT, notebook:{id:upstream.id,name:upstream.name,created:upstream.created,updated:upstream.updated,archived:upstream.archived}, sources:[], notes:[], warnings:[], excluded:['聊天及历史引用','insights','向量索引','模型及凭据','后台任务','媒体和原始附件','跨笔记本关系']}
    const merged = new Set()
    for (const entry of sources) {
      const detail = await get(`sources/${encodeURIComponent(entry.id)}`)
      if (detail?.id !== entry.id || !Array.isArray(detail.notebooks) || !detail.notebooks.includes(upstream.id)) throw Error(`来源 ${entry.id} 未返回预期笔记本关联；未生成备份。`)
      if (typeof detail.full_text !== 'string' || !detail.full_text.trim()) throw Error(`来源 ${entry.id} 没有可用的 full_text。请先在上游完成处理，或在副本中移除该项后重试。未生成部分备份。`)
      const name = scalar(detail.title).trim() ? detail.title : entry.id
      const sourceUrl = typeof detail.asset?.url === 'string' ? detail.asset.url : null
      const filename = scalar(detail.asset?.file_path).replaceAll('\\','/').split('/').at(-1)
      const kind = sourceUrl ? 'web' : /\.(?:md|markdown|mdown|mkd)$/i.test(filename || name) ? 'markdown' : 'text'
      const item = await core.request('POST','/api/sources',{notebook_id:book.id,title:name,content:detail.full_text,kind,url:sourceUrl})
      if (merged.has(item.id)) report.warnings.push(`${entry.id}：原生核心按相同内容和类型去重；原显示名、URL、上游 ID 仍保存在迁移记录。`)
      merged.add(item.id)
      report.sources.push({id:detail.id,title:detail.title,asset_url:sourceUrl,file_name:filename||null,created:detail.created,updated:detail.updated,topics:detail.topics||[],native_title:item.title,native_content_hash:item.content_hash,native_kind:kind})
    }
    for (const note of notes) {
      if (note.content !== null && typeof note.content !== 'string') throw Error(`笔记 ${note.id} 缺少有效 content，未生成备份。`)
      const title = scalar(note.title).trim() ? note.title : note.id
      const kind = note.note_type === 'ai' ? 'answer' : 'manual'
      if (!['ai','human'].includes(note.note_type) || note.content === null || note.title !== title) report.warnings.push(`${note.id}：空标题使用上游 ID，空正文转换为空字符串，未识别笔记类型映射为 manual（按实际字段适用）。`)
      await core.request('POST','/api/notes',{notebook_id:book.id,title,kind,content:note.content??''})
      report.notes.push({id:note.id,title:note.title,note_type:note.note_type,native_title:title,created:note.created,updated:note.updated})
    }
    if (typeof upstream.archived !== 'boolean') throw Error('上游笔记本缺少 archived 布尔字段。')
    await core.request('PATCH',`/api/notebooks/${book.id}`,{archived:upstream.archived})
    // The extra note persists provenance even after the native importer regenerates IDs.
    await core.request('POST','/api/notes',{notebook_id:book.id,title:'Open Notebook · 迁移记录',kind:'manual',content:JSON.stringify(report,null,2)})
    const bundle = await core.request('GET',`/api/notebooks/${book.id}/export`)
    checkCount(bundle.sources.length,merged.size,'原生来源');checkCount(bundle.notes.length,notes.length+1,'原生笔记')
    const payload = JSON.stringify(bundle)
    if (Buffer.byteLength(payload,'utf8') > 240 * MIB) throw Error('生成的备份超过原生桌面导出的 240 MiB 上限；请将上游笔记本拆分后分别迁移。未生成无法导入的文件。')
    await saveExclusive(target, payload)
    console.log(JSON.stringify({output:target,upstream_sources:sources.length,native_sources:merged.size,upstream_notes:notes.length,provenance_notes:1,warnings:report.warnings,excluded:report.excluded},null,2))
  } finally { await core.stop(); await rm(work,{recursive:true,force:true}) }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(error=>{console.error(`转换失败：${error.message}`);process.exitCode=1})
