import { readFile } from 'node:fs/promises'

const files = [
  ['index.html', 'text/html; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['store.js', 'text/javascript; charset=utf-8'],
  ['view.js', 'text/javascript; charset=utf-8'],
  ['styles.css', 'text/css; charset=utf-8'],
] as const

// The five shipped UI files are loaded before accepting requests. HTTP paths only select a response.
const assets = new Map(await Promise.all(files.map(async ([name, type]) => {
  const bytes = await readFile(new URL('../client/' + name, import.meta.url))
  return ['/client/' + name, { bytes, type }] as const
})))

export function replayAsset(pathname: string) {
  return assets.get(pathname === '/' ? '/client/index.html' : pathname)
}
