// Assembles OpenPencil.app from Electron's own app bundle and the production web build.
// usage: node bundle.mjs [output directory]   (run `bunx vite build` in the repository first)
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  readFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const out = resolve(process.argv[2] ?? join(here, 'out'))
const bundle = join(out, 'OpenPencil.app')
const web = join(repo, 'dist')
if (!existsSync(join(web, 'index.html')))
  throw new Error('dist/ is missing: build the web app first')

rmSync(bundle, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
cpSync(join(here, 'node_modules', 'electron', 'dist', 'Electron.app'), bundle, {
  recursive: true,
  verbatimSymlinks: true
})
renameSync(
  join(bundle, 'Contents', 'MacOS', 'Electron'),
  join(bundle, 'Contents', 'MacOS', 'OpenPencil')
)

const resources = join(bundle, 'Contents', 'Resources')
rmSync(join(resources, 'default_app.asar'), { force: true })
const appDir = join(resources, 'app')
mkdirSync(appDir)
cpSync(join(here, 'main.mjs'), join(appDir, 'main.mjs'))
const { version } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
writeFileSync(
  join(appDir, 'package.json'),
  JSON.stringify({ name: 'OpenPencil', version, main: 'main.mjs' })
)
cpSync(web, join(appDir, 'web'), { recursive: true })
cpSync(join(repo, 'desktop', 'icons', 'icon.icns'), join(resources, 'electron.icns'))

const plist = join(bundle, 'Contents', 'Info.plist')
const set = (key, value) =>
  execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist])
set('CFBundleExecutable', 'OpenPencil')
set('CFBundleName', 'OpenPencil')
set('CFBundleDisplayName', 'OpenPencil')
set('CFBundleIdentifier', 'net.dannote.open-pencil.chromium')
set('CFBundleShortVersionString', version)
set('CFBundleVersion', version)

// Ad-hoc signature: enough to run on the machine that built it, not to distribute.
execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'inherit' })
process.stdout.write(`${bundle}\n`)
