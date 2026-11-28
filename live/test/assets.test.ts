import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLiveAssets } from '../src/assets.ts'

test('assets: the page, its modules, MediaPipe; nothing outside, no other file types', async () => {
  const a = createLiveAssets({ handModelUrl: null })
  assert.match((await a.get(''))!.type, /text\/html/)
  assert.match((await a.get('app.js'))!.type, /javascript/)
  assert.match((await a.get('styles.css'))!.type, /css/)
  assert.ok((await a.get('vendor/mediapipe/vision_bundle.mjs'))!.body.byteLength > 1000)
  assert.equal((await a.get('vendor/mediapipe/wasm/vision_wasm_internal.wasm'))!.type, 'application/wasm')
  for (const bad of ['../package.json', '%2e%2e/package.json', '..%2fsrc%2fconfig.ts', 'vendor/mediapipe/../../../package.json', 'vendor/mediapipe/package.json', 'gesture.d.ts', 'nope.js', '%E0%A4%A'])
    assert.equal(await a.get(bad), null, bad)
})

test('assets: the Vonage join helper only with a Vonage room', async () => {
  assert.equal(await createLiveAssets({ handModelUrl: null }).get('vendor/vonage-joiner.js'), null)
  const j = await createLiveAssets({ vonageJoiner: true, handModelUrl: null }).get('vendor/vonage-joiner.js')
  assert.match(new TextDecoder().decode(j!.body), /createVonageJoiner/)
})

test('assets: the hand model is fetched once, cached on disk, then read from there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'live-assets-'))
  const file = join(dir, 'models', 'hand_landmarker.task')
  let calls = 0
  const fetchImpl = (async () => {
    calls++
    return new Response(new Uint8Array([1, 2, 3, 4]))
  }) as typeof fetch
  const a = createLiveAssets({ handModelFile: file, handModelUrl: 'https://example.invalid/model.task', handModelSha256: createHash('sha256').update(Buffer.from([1, 2, 3, 4])).digest('hex'), fetchImpl })
  const [x, y] = await Promise.all([a.get('models/hand_landmarker.task'), a.get('models/hand_landmarker.task')])
  assert.deepEqual([...x!.body], [1, 2, 3, 4])
  assert.deepEqual([...y!.body], [1, 2, 3, 4])
  assert.deepEqual([...(await readFile(file))], [1, 2, 3, 4])
  await a.get('models/hand_landmarker.task')
  assert.equal(calls, 1)
  await writeFile(file, Buffer.from([1, 2, 9]))
  assert.equal(await createLiveAssets({ handModelFile: file, handModelUrl: null }).get('models/hand_landmarker.task'), null)
  assert.deepEqual([...(await a.get('models/hand_landmarker.task'))!.body], [1, 2, 3, 4])
  assert.equal(calls, 2)
  assert.equal(await createLiveAssets({ handModelFile: file, handModelSha256: '0'.repeat(64), fetchImpl }).get('models/hand_landmarker.task'), null)
  assert.equal(await createLiveAssets({ handModelFile: join(dir, 'missing.task'), handModelUrl: null }).get('models/hand_landmarker.task'), null)
})

test('assets: the page tells the consent text what is recorded and for how long', async () => {
  const plain = new TextDecoder().decode((await createLiveAssets({ handModelUrl: null }).get(''))!.body)
  assert.match(plain, /<html lang="de" data-record-room="0" data-retention-days="0">/)
  const room = new TextDecoder().decode((await createLiveAssets({ handModelUrl: null, recordRoom: true, retentionDays: 14 }).get('index.html'))!.body)
  assert.match(room, /data-record-room="1" data-retention-days="14"/)
})

test('assets: only the dev harness page carries the dev marker (address token and /dev/session)', async () => {
  const main = new TextDecoder().decode((await createLiveAssets({ handModelUrl: null }).get(''))!.body)
  assert.ok(!main.includes('data-dev'))
  const dev = new TextDecoder().decode((await createLiveAssets({ handModelUrl: null, dev: true }).get(''))!.body)
  assert.match(dev, /data-dev="1"/)
})
