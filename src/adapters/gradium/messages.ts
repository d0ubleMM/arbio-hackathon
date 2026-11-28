import { z } from 'zod'

/**
 * Closed schemas for what Gradium sends back. Provider output is untrusted: a message that does not
 * validate is dropped, unknown fields are stripped, and nothing else from the wire is ever used.
 * Shapes: https://docs.gradium.ai/api-reference/endpoint/stt-websocket and .../tts-websocket
 * (the REST streams use the same messages).
 */

const ready = z.object({
  type: z.literal('ready'),
  request_id: z.string().max(200).optional(),
  sample_rate: z.number().optional(),
  delay_in_frames: z.number().optional(),
  /** "pinned; zone=eu" and the like, see the data residency guide. */
  residency: z.string().max(100).optional(),
})

const error = z.object({
  type: z.literal('error'),
  message: z.string().max(2000).optional(),
  code: z.number().optional(),
})

const endOfStream = z.object({ type: z.literal('end_of_stream') })

const speechToTextMessage = z.discriminatedUnion('type', [
  ready,
  error,
  endOfStream,
  /** One recognised word or segment with its start time in seconds. Text is appended, never revised. */
  z.object({ type: z.literal('text'), text: z.string().max(10_000), start_s: z.number().optional() }),
  /** Closes the previous text with its end time. */
  z.object({ type: z.literal('end_text'), stop_s: z.number().optional() }),
  /** Every 80 ms: how likely the speaker stays silent for the next horizon_s seconds. */
  z.object({
    type: z.literal('step'),
    vad: z.array(z.object({ horizon_s: z.number(), inactivity_prob: z.number() })).max(16),
  }),
  z.object({ type: z.literal('flushed'), flush_id: z.number().optional() }),
])

const textToSpeechMessage = z.discriminatedUnion('type', [
  ready,
  error,
  endOfStream,
  /** Base64 audio in the requested output format; 4 MB of base64 is far above one 80 ms chunk. */
  z.object({ type: z.literal('audio'), audio: z.string().max(4_000_000) }),
  /** Which part of the text has been spoken, with times; not used. */
  z.object({ type: z.literal('text') }),
])

export type SpeechToTextMessage = z.infer<typeof speechToTextMessage>
export type TextToSpeechMessage = z.infer<typeof textToSpeechMessage>

export function parseSpeechToTextMessage(value: unknown): SpeechToTextMessage | undefined {
  const parsed = speechToTextMessage.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function parseTextToSpeechMessage(value: unknown): TextToSpeechMessage | undefined {
  const parsed = textToSpeechMessage.safeParse(value)
  return parsed.success ? parsed.data : undefined
}
