import {test} from 'node:test'
import assert from 'node:assert/strict'
import {analyzeSite, pickEntry, type ZipEntry} from './siteZip.ts'

const entry = (name: string): ZipEntry => ({name, size: 10, compressed: 10, method: 0, offset: 0, dir: name.endsWith('/')})
const texts: Record<string, string> = {
  'my-app/dist/index.html': '<div id="root"></div><script type="module" src="/assets/index-AbC123xy.js"></script>',
  'my-app/index.html': '<div id="root"></div><script type="module" src="/src/main.jsx"></script>',
}
const read = async (e: ZipEntry) => texts[e.name] ?? '<h1>hi</h1>'

test('a zipped Vite project picks its dist folder, as a single-page app', async () => {
  const a = await analyzeSite(
    ['my-app/', 'my-app/package.json', 'my-app/index.html', 'my-app/src/main.jsx', 'my-app/dist/index.html', 'my-app/dist/assets/index-AbC123xy.js'].map(entry),
    read,
  )
  assert.equal(a.root, 'my-app/dist')
  assert.equal(a.entry, 'index.html')
  assert.equal(a.spa, true)
  assert.equal(a.kind, 'A built Vite app')
})

test('a plain site one folder deep, with clean pages', async () => {
  const a = await analyzeSite(['site/index.html', 'site/about.html', 'site/css/style.css', '__MACOSX/site/._index.html'].map(entry), read)
  assert.equal(a.root, 'site')
  assert.equal(a.entry, 'index.html')
  assert.equal(a.spa, false)
  assert.equal(a.askEntry, false)
})

test('several pages and no index: asks for the start file', async () => {
  const a = await analyzeSite(['welcome.html', 'contact.html'].map(entry), read)
  assert.equal(a.root, '')
  assert.equal(a.askEntry, true)
  assert.deepEqual(a.folders[0]!.htmlFiles, ['contact.html', 'welcome.html'])
})

test('only source: says to build it', async () => {
  const a = await analyzeSite(['app/package.json', 'app/src/App.jsx'].map(entry), read)
  assert.equal(a.root, null)
  assert.match(a.warnings[0]!, /needs building/)
})

test('pickEntry prefers index.html, then the only page', () => {
  assert.deepEqual(pickEntry(['a.html', 'index.html']), {entry: 'index.html', ask: false})
  assert.deepEqual(pickEntry(['home.htm2', 'game.html'].filter((f) => f.endsWith('.html'))), {entry: 'game.html', ask: false})
})
