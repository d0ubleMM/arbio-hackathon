/**
 * The WebSocket endpoint that Vonage's Audio Connector connects to (media room, optional).
 * The room adapter checks the signed headers before the upgrade; unknown or forged requests get 401.
 */
import type { Server, IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { refuseUpgrade, requestPath } from './ws.ts'

export interface RoomAudioEndpoint {
  verifyAudioUpgrade(headers: IncomingMessage['headers']): boolean
  acceptAudioSocket(headers: IncomingMessage['headers'], socket: import('ws').WebSocket): void
}

export function attachRoomAudioWebSocket(server: Server, room: RoomAudioEndpoint, opts: { path: string; maxPayloadBytes?: number }): WebSocketServer {
  // 20 ms frames are 640 bytes at 16 kHz; control messages are small JSON.
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayloadBytes ?? 64 * 1024, perMessageDeflate: false })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      if (requestPath(req.url) !== opts.path) return // someone else's upgrade
      if (!room.verifyAudioUpgrade(req.headers)) return refuseUpgrade(socket, '401 Unauthorized')
      wss.handleUpgrade(req, socket, head, (ws) => room.acceptAudioSocket(req.headers, ws))
    } catch {
      refuseUpgrade(socket, '400 Bad Request')
    }
  })
  return wss
}
