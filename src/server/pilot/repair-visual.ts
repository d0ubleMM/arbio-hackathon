import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { asId, type AdapterDeps, type FactSpec, type GeminiConfig, type MediaId, type PerceptionModel } from '@core/contracts'
import type { CrewEvidencePhase } from '../../core/contracts/crew-evidence'
import { createGeminiPerception } from '../../adapters/gemini'
import { stripJpegMetadata } from '../../adapters/gemini/metadata'
import type { FrameScreen } from './realtime-privacy'

export interface RepairVisualContext {
  status: 'observed' | 'unclear' | 'unavailable'
  observations: { atSeconds: number; label: string }[]
}

interface RepairVisualInput {
  bytes: Uint8Array
  mime: string
  durationSeconds: number
  language?: string
  workPhase?: CrewEvidencePhase
  signal: AbortSignal
  mayAnalyzeFrame?: () => boolean | Promise<boolean>
}

export type RepairVisualReader = (input: RepairVisualInput) => Promise<RepairVisualContext>

const labels = {
  router_ports: ['Anschlüsse eines Routers sichtbar', 'Router ports visible'],
  radiator_thermostat: ['Thermostat am Heizkörper sichtbar', 'Radiator thermostat visible'],
  under_sink_valve: ['Ventil unter dem Waschbecken sichtbar', 'Under-sink valve visible'],
  boiler_controls: ['Bedienelemente am Warmwasserbereiter sichtbar', 'Water heater controls visible'],
  lock_cylinder: ['Schließzylinder sichtbar', 'Lock cylinder visible'],
  tool_on_fitting: ['Werkzeug an einer Verschraubung', 'Tool on a fitting'],
  wrench_on_valve: ['Schraubenschlüssel am Ventil', 'Wrench on a valve'],
  screwdriver_on_cover: ['Schraubendreher am Gehäuse', 'Screwdriver on the housing'],
  hand_pressing_switch: ['Hand betätigt einen Schalter', 'Hand pressing a switch'],
  hose_disconnected: ['Schlauch vom Anschluss getrennt', 'Hose disconnected from fitting'],
  hose_connected: ['Schlauch am Anschluss', 'Hose attached to fitting'],
  housing_open: ['Gerätegehäuse geöffnet', 'Equipment housing open'],
  housing_closed: ['Gerätegehäuse geschlossen', 'Equipment housing closed'],
  removed_filter: ['Ausgebauter Filter sichtbar', 'Removed filter visible'],
  clogged_filter: ['Filter sichtbar zugesetzt', 'Filter visibly clogged'],
  damaged_seal: ['Dichtung sichtbar beschädigt', 'Seal visibly damaged'],
  detached_part: ['Demontiertes Bauteil sichtbar', 'Detached component visible'],
  battery_compartment_open: ['Batteriefach geöffnet', 'Battery compartment open'],
  water_at_fitting: ['Wasser an der Verschraubung sichtbar', 'Water visible at the fitting'],
  running_tap: ['Wasser fließt aus dem Hahn', 'Water flowing from the tap'],
  red_status_light: ['Rote Geräteleuchte sichtbar', 'Red status light visible'],
  green_status_light: ['Grüne Geräteleuchte sichtbar', 'Green status light visible'],
  error_indicator: ['Störungsanzeige am Gerät sichtbar', 'Equipment fault indicator visible'],
} as const

const visitLabels = {
  ...labels,
  sink_and_tap: ['Becken mit Wasserhahn sichtbar', 'Sink and tap visible'],
  stain_on_surface: ['Fleck auf der Oberfläche sichtbar', 'Stain visible on the surface'],
  crumbs_on_surface: ['Krümel auf der Oberfläche sichtbar', 'Crumbs visible on the surface'],
  hair_on_surface: ['Haare auf der Oberfläche sichtbar', 'Hair visible on the surface'],
  wiping_surface: ['Oberfläche wird abgewischt', 'Surface being wiped'],
  sweeping_floor: ['Boden wird gefegt', 'Floor being swept'],
} as const

const run = promisify(execFile)
const maxJpeg = 400_000
const unavailable = (): RepairVisualContext => ({ status: 'unavailable', observations: [] })

interface Sample {
  atSeconds: number
  bytes: Uint8Array
}

/** Sample actual decoded frames. The JPEG filename carries its presentation timestamp in milliseconds. */
async function sampleFrames(input: RepairVisualInput): Promise<Sample[]> {
  const { bytes, mime, durationSeconds, signal } = input
  const count = Math.min(6, Math.max(3, Math.ceil(durationSeconds / 30)))
  const thresholds = Array.from({ length: count - 1 }, (_, index) =>
    (0.9 * durationSeconds * (index + 1) / (count - 1)).toFixed(3))
  const crossing = thresholds.map(t => `lt(prev_selected_t,${t})*gte(t,${t})`)
  const select = ['isnan(prev_selected_t)', ...crossing].join('+')
  const dir = await mkdtemp(join(tmpdir(), 'arbio-repair-stills-'))
  try {
    const path = join(dir, 'source')
    await writeFile(path, bytes, { mode: 0o600, signal })
    const mp4 = mime === 'video/mp4'
    const filter = `select='${select}',scale=w='min(768,iw)':h='min(768,ih)':force_original_aspect_ratio=decrease,sidedata=mode=delete`
    await run('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', mp4 ? 'mov' : 'matroska',
      '-max_pixels', String(4096 * 2304), '-threads', '2', ...(mp4 ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
      '-i', path, '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-filter_threads', '1', '-vf', filter, '-frames:v', String(count), '-fps_mode', 'passthrough',
      '-enc_time_base', '1:1000', '-frame_pts', '1', '-threads:v', '1', '-q:v', '5', '-c:v', 'mjpeg', '-f', 'image2',
      join(dir, 'frame-%d.jpg'),
    ], { signal, timeout: 20_000, maxBuffer: 16_384, killSignal: 'SIGKILL', env: { PATH: process.env.PATH, LC_ALL: 'C' } })

    const frames: Sample[] = []
    for (const name of await readdir(dir)) {
      const match = /^frame-(\d+)\.jpg$/.exec(name)
      if (!match) continue
      const atSeconds = Number(match[1]) / 1000
      if (atSeconds > durationSeconds + 0.001) continue
      const jpeg = await readFile(join(dir, name), { signal })
      if (jpeg.length > maxJpeg) continue
      const clean = stripJpegMetadata(jpeg, { keepOrientation: false })
      if (clean) frames.push({ atSeconds, bytes: clean })
    }
    return frames.sort((a, b) => a.atSeconds - b.atSeconds)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function createRepairVisualReader(model: Pick<PerceptionModel, 'analyzeMedia'>, screenFrame: FrameScreen): RepairVisualReader {
  return async input => {
    const { signal, mayAnalyzeFrame } = input
    try {
      signal.throwIfAborted()
      if (!mayAnalyzeFrame) return unavailable()
      const allowed: Sample[] = []
      for (const frame of await sampleFrames(input)) {
        signal.throwIfAborted()
        if (await screenFrame(frame.bytes, signal)) allowed.push(frame)
      }
      if (!allowed.length || !await mayAnalyzeFrame()) return unavailable()
      signal.throwIfAborted()
      const submitted = allowed.map((frame, i) => ({
        mediaId: asId<MediaId>('repair-frame-' + (i + 1)), mime: 'image/jpeg', bytes: frame.bytes,
      }))
      const visibleLabels: Readonly<Record<string, readonly [string, string]>> = input.workPhase ? visitLabels : labels
      const priority = input.workPhase
        ? 'Prefer a visible action or visible dirt over naming the fixture. Never infer the condition of an area outside the frame.'
        : 'Prefer a visible action over a general state.'
      const specs: FactSpec[] = allowed.map((_, i) => ({
        key: 'repair.frame_' + (i + 1), type: 'enum', source: 'media', requiredFor: [], options: Object.keys(visibleLabels),
        description: `Use only CRAFTSMAN ${i + 1}. Select the clearest directly visible work detail in this image. ${priority} Use unknown if none fits. Do not infer prior work, repair success, identity or readings from labels or other frames.`,
      }))
      const result = await model.analyzeMedia({ purpose: 'work_proof', workPhase: input.workPhase, submitted, reference: [], specs, language: input.language ?? 'en' })
      signal.throwIfAborted()
      if (!await mayAnalyzeFrame()) return unavailable()
      const observations: RepairVisualContext['observations'] = []
      if (!result.suspectedManipulation && result.verdict !== 'suspicious') {
        // An overall repair can be unclear while a specific component or action is still plainly visible.
        const minConfidence = result.verdict === 'unclear' ? 0.9 : 0.8
        const languageIndex = input.language?.toLowerCase().startsWith('de') ? 0 : 1
        for (const [i, spec] of specs.entries()) {
          const matches = result.facts.filter(f => f.key === spec.key)
          if (matches.length !== 1) continue
          const { value, confidence } = matches[0]
          if (typeof value !== 'string' || !Object.hasOwn(visibleLabels, value) || !Number.isFinite(confidence) || confidence < minConfidence || confidence > 1) continue
          observations.push({ atSeconds: allowed[i].atSeconds, label: visibleLabels[value][languageIndex] })
        }
      }
      return { status: observations.length ? 'observed' : 'unclear', observations }
    } catch {
      signal.throwIfAborted()
      return unavailable()
    }
  }
}

/** Bind the assignment check and caller cancellation to each actual provider request, including a retry. */
export function createGeminiRepairVisualReader(config: GeminiConfig, deps: AdapterDeps, screenFrame: FrameScreen): RepairVisualReader {
  const send = deps.fetch ?? fetch
  return async input => {
    const model = createGeminiPerception(config, {
      ...deps,
      fetch: async (url, init) => {
        const signals = [input.signal]
        if (init?.signal) signals.push(init.signal)
        if (url instanceof Request) signals.push(url.signal)
        const signal = AbortSignal.any(signals)
        signal.throwIfAborted()
        if (!await input.mayAnalyzeFrame?.()) throw new Error('Repair assignment unavailable')
        signal.throwIfAborted()
        return send(url, { ...init, signal })
      },
    })
    return createRepairVisualReader(model, screenFrame)(input)
  }
}
