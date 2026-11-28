import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))

test('local configuration, keys, case data and media are ignored by Git', () => {
  const privatePaths = [
    '.env',
    '.env.local',
    'live/.env',
    'private.key',
    'credentials/provider.pem',
    'var/cases.sqlite',
    'var/media/guest-photo.jpg',
    'live/var/recording.webm',
  ]
  const paths = [...privatePaths, '.env.example', 'src/core/contracts/security.ts']
  const ignored = execFileSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], {
    cwd: root,
    input: paths.join('\0') + '\0',
    encoding: 'utf8',
  })
  expect(ignored.split('\0').filter(Boolean).sort()).toEqual(privatePaths.sort())
})

test('the Git index contains no local environment files, private keys or runtime data', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  const privatePath = /(?:^|\/)(?:var\/|\.env(?:$|\.(?!example$)[^/]+$))|\.(?:key|pem|db|sqlite(?:-wal|-shm)?)$/i
  expect(tracked.split('\0').filter(path => privatePath.test(path))).toEqual([])
})
