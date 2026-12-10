import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { assertCoreFresh } from './core-freshness.mjs'
import { wav } from './audio-fixtures.mjs'
const require = createRequire(import.meta.url)
const { CoreProcess } = require('../apps/desktop/electron/core-process.cjs')
export const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
export const binary=process.env.ON_CORE_BIN||path.join(root,'target/debug',`open-notebook-core${process.platform==='win32'?'.exe':''}`)

// None of these suites rebuild the core, so a binary left over from the previous
// revision would answer every request with the old behaviour. Checked once per
// process, and only for the default path: ON_CORE_BIN is an explicit choice (the
// E06 comparison deliberately runs an older build) and is never second-guessed.
// The rule itself, and its own tests, live in core-freshness.mjs.
if (!process.env.ON_CORE_BIN) assertCoreFresh(binary, root)

/**
 * The environment for a launched Electron.
 *
 * A shell that presets ELECTRON_RUN_AS_NODE starts Electron as plain Node, and
 * every UI suite dies with "Process failed to launch!". The documented local gate
 * works around it with `env -u ELECTRON_RUN_AS_NODE`, which CI never needs — so
 * the same suite ran two different code paths depending on the machine. Dropping
 * the variable here makes local and CI identical, and the documented command
 * keeps working.
 */
export function electronEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

/** Resize a window for a compact-layout step. A maximized window ignores
 *  `setContentSize`, so the resize quietly does nothing without the
 *  unmaximize; the renderer then sees the viewport a moment later, which is
 *  why the callers still wait for their layout condition. */
export async function resizeWindow(app, page, width, height) {
  const window = await app.browserWindow(page)
  await window.evaluate((win, size) => {
    if (win.isMaximized()) win.unmaximize()
    win.setContentSize(...size)
  }, [width, height])
  return window
}

// Only for isolated tests that construct an older on-disk schema using DDL.
export const removeV10Index = `
  DROP TABLE index_work;
  DROP TRIGGER new_note_index_revision;
  DROP TRIGGER new_insight_index_revision;
  DROP TRIGGER invalidate_note_index;
  DROP TRIGGER invalidate_insight_index;
  DROP TABLE record_embeddings;
  ALTER TABLE notes DROP COLUMN index_revision;
  ALTER TABLE source_insights DROP COLUMN index_revision;
`

// v11 split sources.content_hash into a UNIQUE identity_key plus a public
// body hash. Lowering only the version number would leave the new columns and
// make the next RENAME fail, so a historical fixture must restore the real v10
// column shape: drop the v11 index and the public hash, then rename the unique
// identity column back. The UNIQUE auto index follows the rename.
// v12 added note_origins. Lowering only the version number would leave the
// table behind, so a historical fixture must drop it too.
// v13 added sources.final_url. SQLite cannot drop a column that a later
// migration re-adds by name, so a historical fixture must drop it too.
// v14 added source_versions and sources.version_id.
// v16 added source_page_geometry.
export const removeV16PageGeometry = `
  DROP TABLE IF EXISTS source_page_geometry;
`

// v18 added artifacts, artifact_revisions and artifact_evidence.
export const removeV18Artifacts = `
  DROP TABLE IF EXISTS artifact_evidence;
  DROP TABLE IF EXISTS artifact_revisions;
  DROP TABLE IF EXISTS artifacts;
`

// v40 added epub_chapters and source_chat_turns.epub_chapter.
export const removeV39Chapters = `
  DROP TABLE IF EXISTS epub_chapters;
  ALTER TABLE source_chat_turns DROP COLUMN epub_chapter;
`

// v41 added source_tags. It is a table of its own, so a workspace recorded as
// v40 has no labels at all and the upgrade must not invent any.
export const removeV41SourceTags = `
  DROP TABLE IF EXISTS source_tags;
`

export const removeV25Playback = `
  DROP TABLE IF EXISTS podcast_playback_events;
  DROP TABLE IF EXISTS podcast_playback;
`

export const removeV24Learning = `
  DROP TABLE IF EXISTS learner_state;
  DROP TABLE IF EXISTS learning_card_revisions;
  DROP TABLE IF EXISTS learning_cards;
  DROP TABLE IF EXISTS learning_decks;
`

export const removeV23Videos = `
  DROP TABLE IF EXISTS video_scenes;
  DROP TABLE IF EXISTS video_renders;
`

export const removeV22Slides = `
  DROP TABLE IF EXISTS slide_objects;
  DROP TABLE IF EXISTS slide_pages;
  DROP TABLE IF EXISTS slide_decks;
`

export const removeV21PodcastLines = `
  DROP TABLE IF EXISTS podcast_lines;
`

export const removeV20SourceCells = `
  DROP TABLE IF EXISTS source_cells;
`

export const removeV19Research = `
  DROP TABLE IF EXISTS research_candidates;
  DROP TABLE IF EXISTS research_runs;
`

// v17 added workflow_steps, job_events, notebook_digests and four jobs columns.
export const removeV17JobSteps = `
  DROP TABLE IF EXISTS notebook_digests;
  DROP TABLE IF EXISTS job_events;
  DROP TABLE IF EXISTS workflow_steps;
  DROP INDEX IF EXISTS idx_jobs_idempotency;
  ALTER TABLE jobs DROP COLUMN not_before;
  ALTER TABLE jobs DROP COLUMN idempotency_key;
  ALTER TABLE jobs DROP COLUMN resumable;
  ALTER TABLE jobs DROP COLUMN remote_state;
`

// v15 added sources.media_kind and sources.media_cues.
export const removeV15MediaKind = `
  ALTER TABLE sources DROP COLUMN media_kind;
  ALTER TABLE sources DROP COLUMN media_cues;
`

// v45 added the fallback explanation next to the media kind. A rewind that
// targets an earlier schema drops it too, so the reconstructed shape is the
// shape that version really had.
export const removeV48Connectors = `
  DROP TABLE IF EXISTS connector_audit;
  DROP TABLE IF EXISTS connected_apps;
`

export const removeV47Explainer = `
  DROP TABLE IF EXISTS explainer_scenes;
  DROP TABLE IF EXISTS explainer_videos;
`

export const removeV46ResearchReports = `
  DROP TABLE IF EXISTS research_reports;
`

export const removeV45MediaNote = `
  ALTER TABLE sources DROP COLUMN media_note;
`

export const removeV14SourceVersions = `
  DROP TABLE IF EXISTS source_versions;
  ALTER TABLE sources DROP COLUMN version_id;
`

export const removeV13WebProvenance = `
  ALTER TABLE sources DROP COLUMN final_url;
`

export const removeV12NoteOrigins = `
  DROP TABLE IF EXISTS note_origins;
`

export const removeV11Identity = `
  DROP INDEX IF EXISTS idx_sources_content_hash_v11;
  DROP TABLE IF EXISTS source_identity_backfill;
  ALTER TABLE sources DROP COLUMN content_hash;
  ALTER TABLE sources RENAME COLUMN identity_key TO content_hash;
`

export async function startCore(existingDirectory) {
  const dataDir=existingDirectory||await mkdtemp(path.join(tmpdir(),'on-native-test-'))
  const core=new CoreProcess(binary,dataDir)
  await core.start()
  return {core,dataDir,cleanup:async()=>{await core.stop();if(!existingDirectory)await rm(dataDir,{recursive:true,force:true})}}
}

export async function waitForJob(request, initial) {
  let job = initial
  for (let count = 0; count < 200 && ['queued', 'running'].includes(job.status); count++) {
    await new Promise(resolve => setTimeout(resolve, 50))
    job = await request('GET', `/api/jobs/${job.id}`)
  }
  return job
}

const defaultEmbedding = text => [text.includes('抗体')||text.includes('binding')?1:0.1, text.includes('实验')?1:0.2,0.4]
export async function mockProvider({ reply, beforeEmbed, stream, finishReason, embedding = defaultEmbedding,
  speechAudio = wav(48_000, 24_000, 440), transcribe } = {}) {
  const calls=[]
  const server=createServer(async(req,res)=>{
    try {
      if (transcribe && req.url.endsWith('/audio/transcriptions')) {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const body = Buffer.concat(chunks)
        calls.push({ path: req.url, body })
        const text = await transcribe(body, req.headers['content-type'])
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ text }))
        return
      }
      // A UTF-8 sequence may cross TCP chunk boundaries.
      req.setEncoding('utf8')
      let raw=''
      for await(const chunk of req) raw+=chunk
      const body=JSON.parse(raw)
      calls.push({path:req.url,body})
      const messages=body.messages||[]
      const latest=messages.at(-1)?.content||''
      if(String(latest).includes('FAIL_PROVIDER')){res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{message:'fixture unauthorized'}}));return}
      res.setHeader('content-type','application/json')
      if(req.url.endsWith('/audio/speech')) {
        const audio = typeof speechAudio === 'function' ? await speechAudio(body) : speechAudio
        res.setHeader('content-type', audio.subarray(8, 12).toString('ascii') === 'WAVE' ? 'audio/wav' : 'audio/mpeg')
        res.end(audio)
        return
      }
      if(req.url.endsWith('/embeddings')) {
        if (beforeEmbed) await beforeEmbed(body)
        res.end(JSON.stringify({data:body.input.map((text,index)=>({index,embedding:embedding(text,body)}))}))
      } else {
        if (stream && await stream(body, res)) return
        const content = reply ? await reply(body) : String(latest).includes('BAD_CITATION') ? 'This citation is invalid [999].' : String(latest).includes('NO_CITATION') ? '根据目前所选资料，尚未提及具体的临床试验剂量。' : '资料中的实验结果需要用 BLI 或 SPR 验证，不能仅凭结构预测判定结合。[1]'
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:finishReason}],usage:{prompt_tokens:100,completion_tokens:30}}))
      }
    } catch {res.writeHead(400);res.end('{}')}
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  return {base_url:`http://127.0.0.1:${server.address().port}/v1`,calls,close:()=>new Promise(resolve=>server.close(resolve))}
}
