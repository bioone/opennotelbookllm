const path = require('node:path')
const root = path.resolve(__dirname, '..')
module.exports = {
  appId: 'org.opennotebook.rust.desktop',
  productName: 'Open Notebook Rust',
  directories: { app: path.join(root, 'apps/desktop'), output: path.join(root,'release') },
  files: ['dist/**/*', 'electron/**/*', 'package.json'],
  asarUnpack: ['**/*.node', '**/pdfjs-dist/**'],
  extraResources: [
    { from: path.join(root,'target/release',`open-notebook-core${process.platform === 'win32'?'.exe':''}`), to:`core/open-notebook-core${process.platform === 'win32'?'.exe':''}` },
    { from: path.join(root, 'licenses', 'office_oxide-MIT.txt'), to: 'licenses/office_oxide-MIT.txt' },
  ],
  win: { target:'nsis' },
  nsis: { oneClick:false,allowToChangeInstallationDirectory:true },
  mac: { target:'dmg',category:'public.app-category.productivity' },
  linux: { target:'AppImage',category:'Office' },
  publish: null,
}
