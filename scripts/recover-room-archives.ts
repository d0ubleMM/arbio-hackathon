// Local operator entry when Live or its transport is disabled. Only previously journaled starts are recovered.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { recoverVonageArchives } from '../src/adapters/vonage-video/index.ts'

const applicationId = process.env.VONAGE_APPLICATION_ID?.trim()
const keyPath = process.env.VONAGE_PRIVATE_KEY_PATH?.trim()
if (!applicationId || !keyPath || process.argv.length !== 2) {
  console.error('Set VONAGE_APPLICATION_ID and VONAGE_PRIVATE_KEY_PATH for the deployment and run without arguments.')
  process.exitCode = 2
} else {
  try {
    const pending = await recoverVonageArchives({ applicationId, privateKey: readFileSync(keyPath, 'utf8'),
      directory: resolve(process.env.LIVE_ARCHIVE_STATE_DIR?.trim() || resolve(process.env.DATA_DIR?.trim() || './var', 'live-archives')),
      warn: (msg) => console.error(msg) })
    console.log(`Unconfirmed archive stops: ${pending}`)
    if (pending) process.exitCode = 1
  } catch {
    console.error('Could not open or recover this project’s archive journal. Check credentials, storage path and whether another service owns it.')
    process.exitCode = 1
  }
}
