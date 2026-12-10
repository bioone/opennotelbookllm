// Resolve the T15-E merge against T11-E: keep both migrations in age order,
// both fixture removals, and both suites' wiring.
import { readFileSync, writeFileSync } from 'node:fs'

// 1. store.rs chain.
{
  const file = 'crates/notebook-core/src/store.rs'
  let t = readFileSync(file, 'utf8')
  t = t.replace(/<<<<<<< HEAD\r?\n        2\.\.=46 => \{\}\r?\n=======\r?\n        2\.\.=47 => \{\}\r?\n>>>>>>> [^\r\n]*\r?\n/, '        2..=47 => {}\n')
  t = t.replace(
    /<<<<<<< HEAD\r?\n    if version < 46 \{\r?\n        crate::research_reports::migrate\(&tx\)\?;\r?\n=======\r?\n    if version < 47 \{\r?\n        crate::video::migrate_explainer\(&tx\)\?;\r?\n>>>>>>> [^\r\n]*\r?\n/,
    '    if version < 46 {\n        crate::research_reports::migrate(&tx)?;\n    }\n    if version < 47 {\n        crate::video::migrate_explainer(&tx)?;\n    }\n',
  )
  writeFileSync(file, t)
}

// 2. fixtures.mjs: keep both definitions.
{
  const file = 'tests/fixtures.mjs'
  let t = readFileSync(file, 'utf8')
  t = t.replace(
    /<<<<<<< HEAD\r?\nexport const removeV46ResearchReports = `\r?\n  DROP TABLE IF EXISTS research_reports;\r?\n=======\r?\nexport const removeV47Explainer = `\r?\n  DROP TABLE IF EXISTS explainer_scenes;\r?\n  DROP TABLE IF EXISTS explainer_videos;\r?\n>>>>>>> [^\r\n]*\r?\n`\r?\n/,
    'export const removeV47Explainer = `\n  DROP TABLE IF EXISTS explainer_scenes;\n  DROP TABLE IF EXISTS explainer_videos;\n`\n\nexport const removeV46ResearchReports = `\n  DROP TABLE IF EXISTS research_reports;\n`\n',
  )
  writeFileSync(file, t)
}

// 3. Rewind chains: union the import and the drop sequence.
const chainOld = '${removeV47Explainer} ${removeV45MediaNote}'
const chainNew = '${removeV47Explainer} ${removeV46ResearchReports} ${removeV45MediaNote}'
const importOld = 'removeV47Explainer, removeV45MediaNote,'
const importNew = 'removeV47Explainer, removeV46ResearchReports, removeV45MediaNote,'
for (const file of ['tests/jobs.test.mjs', 'tests/library-index.test.mjs', 'tests/source-library.test.mjs']) {
  let t = readFileSync(file, 'utf8')
  t = t.replace(/<<<<<<< HEAD\r?\n([^\r\n]*)\r?\n=======\r?\n([^\r\n]*)\r?\n>>>>>>> [^\r\n]*\r?\n/g, (whole, ours, theirs) => {
    if (ours.includes('removeV46ResearchReports') && theirs.includes('removeV47Explainer')) {
      if (ours.includes('import {')) {
        return theirs.replace(importOld, importNew) + '\n'
      }
      return theirs.replace(chainOld, chainNew) + '\n'
    }
    throw new Error(`unexpected conflict in ${file}: ${whole.slice(0, 80)}`)
  })
  writeFileSync(file, t)
}

// 4. package.json: integration from HEAD (carries research-reports), ui from
// theirs (carries ui-explainer-video) plus HEAD's ui-deep-research.
{
  const file = 'package.json'
  let t = readFileSync(file, 'utf8')
  const start = t.indexOf('<<<<<<< HEAD\n') >= 0 ? t.indexOf('<<<<<<< HEAD\n') : t.indexOf('<<<<<<< HEAD\r\n')
  const mid = t.indexOf('\n=======', start) + 1
  const endMarkerStart = t.indexOf('>>>>>>>', mid)
  const end = t.indexOf('\n', endMarkerStart) + 1
  const oursLines = t.slice(start, mid).split(/\r?\n/).filter(line => line.startsWith('    "'))
  const theirsLines = t.slice(mid, endMarkerStart).split(/\r?\n/).filter(line => line.startsWith('    "'))
  const integration = oursLines.find(line => line.includes('"test:integration"'))
  let ui = oursLines.find(line => line.includes('"test:ui"'))
  if (!ui.includes('ui-deep-research.mjs')) throw new Error('head ui line lost ui-deep-research')
  ui = ui.replace('tests/ui-cinematic-videos.mjs', 'tests/ui-explainer-video.mjs && node tests/ui-cinematic-videos.mjs')
  t = t.slice(0, start) + integration + '\n' + ui + '\n' + t.slice(end)
  writeFileSync(file, t)
}

console.log('merge resolved; remaining markers:')
for (const file of ['crates/notebook-core/src/store.rs', 'tests/fixtures.mjs', 'tests/jobs.test.mjs', 'tests/library-index.test.mjs', 'tests/source-library.test.mjs', 'package.json']) {
  const t = readFileSync(file, 'utf8')
  if (/^<{7}|^={7}|^>{7}/m.test(t)) console.log('MARKERS LEFT:', file)
}
console.log('done')
