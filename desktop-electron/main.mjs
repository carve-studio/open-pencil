// OpenPencil in a Chromium shell: the production web build, served to one window from inside
// the bundle. The editor runs as it does in a browser; the Tauri backend is not part of this shell.
import { join, normalize } from 'node:path'
import { pathToFileURL } from 'node:url'

import { app, BrowserWindow, net, protocol, session, shell } from 'electron'

const WEB_ROOT = join(import.meta.dirname, 'web')
const ORIGIN = 'app://openpencil'

// A standard, secure scheme, so the page gets what an https page gets: fetch, streaming
// WebAssembly compilation, storage, and compiled-code caching across launches.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      codeCache: true,
      corsEnabled: true
    }
  }
])

// Chromium switches to try without rebuilding, as `--name` or `--name=value`, separated by spaces.
for (const flag of (process.env.OPENPENCIL_CHROMIUM_FLAGS ?? '').split(' ')) {
  if (!flag) continue
  const [name, value] = flag.replace(/^--/, '').split(/=(.*)/s)
  app.commandLine.appendSwitch(name, value)
}

function serveWebBuild(request) {
  const { pathname } = new URL(request.url)
  const path = normalize(decodeURIComponent(pathname))
  // The service worker is the web build's offline copy; inside a bundle there is nothing to keep.
  if (/^\/(sw|registerSW|workbox-[^/]*)\.js$/.test(path)) return new Response('', { status: 404 })
  const file = path === '/' || !/\.[a-z0-9]+$/i.test(path) ? '/index.html' : path
  return net.fetch(pathToFileURL(join(WEB_ROOT, file)).toString())
}

function openMainWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'OpenPencil',
    show: false,
    backgroundColor: '#1e1e1e',
    webPreferences: { backgroundThrottling: false, spellcheck: false }
  })
  window.once('ready-to-show', () => window.show())
  // Links the editor opens leave for the system browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ORIGIN)) event.preventDefault()
  })
  void window.loadURL(`${ORIGIN}/${process.env.OPENPENCIL_QUERY ?? ''}`)
}

app.on('window-all-closed', () => app.quit())

// Electron holds `ready` back until this module has loaded, so it is listened for, not awaited.
app.once('ready', () => {
  protocol.handle('app', serveWebBuild)
  // The editor reads the system's fonts and writes to the clipboard, as its own page only.
  const granted = new Set([
    'local-fonts',
    'clipboard-read',
    'clipboard-sanitized-write',
    'fileSystem',
    'fullscreen'
  ])
  const ours = (url) => typeof url === 'string' && url.startsWith(ORIGIN)
  session.defaultSession.setPermissionRequestHandler((contents, permission, respond) =>
    respond(ours(contents.getURL()) && granted.has(permission))
  )
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, origin) => ours(origin) && granted.has(permission)
  )
  openMainWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openMainWindow()
  })
})
