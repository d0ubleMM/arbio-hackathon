import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { replayAsset } from '../src/static.ts'

test('serves the packaged replay UI and limits requests to the registered routes', async () => {
  const names = await readdir(new URL('../client/', import.meta.url))
  for (const name of names) assert.ok(replayAsset('/client/' + name)?.bytes.length, name)
  assert.equal(replayAsset('/'), replayAsset('/client/index.html'))
  assert.equal(replayAsset('/client/settings.json'), undefined)
  assert.equal(replayAsset('/client/future-script.js'), undefined)
})
