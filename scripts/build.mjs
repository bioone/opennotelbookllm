import { run } from './run.mjs'
await run('cargo', ['build', '--release', '-p', 'open-notebook-core'])
await run('npm', ['run', 'build:web'])
