const path = require('node:path')
const root = path.resolve(__dirname, '..')
const coreFilename = `open-notebook-core${process.platform === 'win32' ? '.exe' : ''}`
// ON_CORE_BIN names the sidecar this config copies into resources/core. It is unset
// in a plain `npm run dist`, which then packages target/release exactly as before;
// a build that sets CARGO_TARGET_DIR can point it at the core it just compiled
// instead of a stale or missing file under the default target directory.
// ON_ARTIFACT_NAME renames the installer only when asked, so a candidate build can
// carry its commit in the file name without overwriting an older installer.
const coreSource = process.env.ON_CORE_BIN
  ? path.resolve(process.env.ON_CORE_BIN)
  : path.join(root, 'target/release', coreFilename)
module.exports = {
  appId: 'org.opennotebook.rust.desktop',
  productName: 'Open Notebook Rust',
  ...(process.env.ON_ARTIFACT_NAME ? { artifactName: process.env.ON_ARTIFACT_NAME } : {}),
  directories: { app: path.join(root, 'apps/desktop'), output: path.join(root,'release') },
  files: ['dist/**/*', 'electron/**/*', 'package.json'],
  asarUnpack: ['**/*.node', '**/pdfjs-dist/**', '**/tesseract.js/**', '**/tesseract.js-core/**', '**/@tesseract.js-data/**'],
  extraResources: [
    { from: coreSource, to:`core/${coreFilename}` },
    { from: path.join(root, 'licenses', 'office_oxide-MIT.txt'), to: 'licenses/office_oxide-MIT.txt' },
    { from: path.join(root, 'node_modules', 'tesseract.js', 'LICENSE.md'), to: 'licenses/tesseract-Apache-2.0.txt' },
    // R2-T23: every distributed component's notice and source offer travel with
    // the package, exactly as licenses/DISTRIBUTED_COMPONENTS.json declares.
    { from: path.join(root, 'licenses', 'tesseract-data-MIT.txt'), to: 'licenses/tesseract-data-MIT.txt' },
    { from: path.join(root, 'licenses', 'symphonia-MPL-2.0.txt'), to: 'licenses/symphonia-MPL-2.0.txt' },
    { from: path.join(root, 'licenses', 'react-MIT.txt'), to: 'licenses/react-MIT.txt' },
    { from: path.join(root, 'licenses', 'react-dom-MIT.txt'), to: 'licenses/react-dom-MIT.txt' },
    { from: path.join(root, 'licenses', 'CORRESPONDING_SOURCE.md'), to: 'licenses/CORRESPONDING_SOURCE.md' },
    { from: path.join(root, 'licenses', 'DISTRIBUTED_COMPONENTS.json'), to: 'licenses/DISTRIBUTED_COMPONENTS.json' },
  ],
  // Icons are build-time inputs, so they are addressed by absolute path rather
  // than through electron-builder's buildResources lookup. brand/tools/make-icons.mjs
  // writes the two containers from brand/assets; do not hand-edit either file.
  win: { target:'nsis', icon: path.join(root, 'brand/assets/icon.ico') },
  nsis: { oneClick:false,allowToChangeInstallationDirectory:true },
  mac: { target:'dmg',category:'public.app-category.productivity', icon: path.join(root, 'brand/assets/icon.icns') },
  linux: { target:'AppImage',category:'Office', icon: path.join(root, 'brand/assets/appicon-512.png') },
  publish: null,
}
