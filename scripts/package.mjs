import { run } from './run.mjs'
await run('node', ['scripts/build.mjs'])
await run('npx', ['electron-builder', '--config', 'scripts/builder-config.cjs', '--publish', 'never'])
