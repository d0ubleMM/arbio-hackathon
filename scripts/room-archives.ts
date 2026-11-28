// Local operator lookup. The private key, provider API, and recording bytes are never accessed.
import { resolve } from 'node:path'
import { archivesForCase } from '../src/adapters/vonage-video/archive-journal.ts'

const caseRef = process.argv[2]
const project = process.env.VONAGE_APPLICATION_ID?.trim()
if (!caseRef || process.argv.length !== 3 || !project) {
  console.error('Provide one case ID and set VONAGE_APPLICATION_ID for this deployment.')
  process.exitCode = 2
} else {
  const directory = resolve(process.env.LIVE_ARCHIVE_STATE_DIR?.trim() || resolve(process.env.DATA_DIR?.trim() || './var', 'live-archives'))
  try {
    console.log(JSON.stringify(archivesForCase(directory, project, caseRef)))
  } catch {
    console.error('Could not read this project’s private archive journal in the configured deployment directory.')
    process.exitCode = 1
  }
}
