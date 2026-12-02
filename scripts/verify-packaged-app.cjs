const { getRawHeader } = require('@electron/asar')
const { join } = require('node:path')

const appRoots = new Set([
  'LICENSE', 'app_icon.ico', 'app_icon.png', 'node_modules', 'out', 'package.json', 'resources'
])

module.exports = function verifyPackagedApp({ appOutDir }) {
  const archive = join(appOutDir, 'resources', 'app.asar')
  const { files } = getRawHeader(archive).header
  const unexpected = Object.keys(files).filter((name) => !appRoots.has(name))
  if (unexpected.length > 0) {
    throw new Error(`Unexpected top-level entries in app.asar: ${unexpected.join(', ')}`)
  }
}
