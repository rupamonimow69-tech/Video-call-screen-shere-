import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

interface Room {
  code: string;
  broadcasterId: string;
  broadcasterWs: WebSocket;
  viewers: Map<string, WebSocket>;
  createdAt: number;
}

interface ClientMeta {
  id: string;
  roomCode: string | null;
  role: 'broadcaster' | 'viewer' | null;
}

const rooms = new Map<string, Room>();
const clientMeta = new WeakMap<WebSocket, ClientMeta>();

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function safeSend(ws: WebSocket | undefined, payload: Record<string, unknown>): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(payload));
}

function cleanupClient(ws: WebSocket): void {
  const meta = clientMeta.get(ws);
  if (!meta || !meta.roomCode) return;

  const room = rooms.get(meta.roomCode);
  if (!room) {
    meta.roomCode = null;
    meta.role = null;
    return;
  }

  if (meta.role === 'broadcaster' && room.broadcasterId === meta.id) {
    for (const viewerWs of room.viewers.values()) {
      safeSend(viewerWs, { type: 'broadcaster:ended', roomCode: room.code });
    }
    rooms.delete(room.code);
  } else if (meta.role === 'viewer') {
    if (room.viewers.delete(meta.id)) {
      safeSend(room.broadcasterWs, {
        type: 'viewer:left',
        viewerId: meta.id,
        viewerCount: room.viewers.size,
      });
    }
  }

  meta.roomCode = null;
  meta.role = null;
}

async function startServer(): Promise<void> {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'display-capture=(self)');
    next();
  });
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, activeRooms: rooms.size });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      res.status(404).json({ exists: false, viewerCount: 0 });
      return;
    }
    res.json({
      exists: true,
      code: room.code,
      viewerCount: room.viewers.size,
      createdAt: room.createdAt,
    });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/display', (_req, res) => {
      res.sendFile(path.join(distPath, 'display', 'index.html'));
    });
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    const clientId = crypto.randomUUID();
    clientMeta.set(ws, { id: clientId, roomCode: null, role: null });
    safeSend(ws, { type: 'connected', clientId });

    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      const meta = clientMeta.get(ws);
      if (!meta) return;

      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'ping') {
        safeSend(ws, { type: 'pong' });
        return;
      }

      if (type === 'broadcaster:create') {
        cleanupClient(ws);
        const requested =
          typeof msg.roomCode === 'string'
            ? msg.roomCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)
            : '';
        const roomCode =
          requested.length === 6 && !rooms.has(requested) ? requested : generateRoomCode();

        const room: Room = {
          code: roomCode,
          broadcasterId: clientId,
          broadcasterWs: ws,
          viewers: new Map(),
          createdAt: Date.now(),
        };
        rooms.set(roomCode, room);
        meta.roomCode = roomCode;
        meta.role = 'broadcaster';

        safeSend(ws, { type: 'room:created', roomCode, clientId });
        return;
      }

      if (type === 'broadcaster:stop') {
        cleanupClient(ws);
        return;
      }

      if (type === 'viewer:join') {
        cleanupClient(ws);
        const roomCode =
          typeof msg.roomCode === 'string' ? msg.roomCode.trim().toUpperCase() : '';
        const room = rooms.get(roomCode);
        if (!room) {
          safeSend(ws, {
            type: 'room:error',
            code: 'NOT_FOUND',
            message: 'Room not found or sharing has ended.',
          });
          return;
        }

        room.viewers.set(clientId, ws);
        meta.roomCode = roomCode;
        meta.role = 'viewer';

        safeSend(ws, {
          type: 'room:joined',
          roomCode,
          clientId,
          broadcasterId: room.broadcasterId,
        });

        safeSend(room.broadcasterWs, {
          type: 'viewer:joined',
          viewerId: clientId,
          viewerCount: room.viewers.size,
        });
        return;
      }

      if (type === 'webrtc:offer' || type === 'webrtc:answer' || type === 'webrtc:ice') {
        if (!meta.roomCode) return;
        const room = rooms.get(meta.roomCode);
        if (!room) return;

        const targetId = typeof msg.targetId === 'string' ? msg.targetId : '';
        if (!targetId) return;

        const targetWs =
          targetId === room.broadcasterId ? room.broadcasterWs : room.viewers.get(targetId);

        if (!targetWs) return;

        safeSend(targetWs, {
          type,
          senderId: clientId,
          sdp: msg.sdp,
          candidate: msg.candidate,
        });
      }
    });

    ws.on('close', () => {
      cleanupClient(ws);
    });

    ws.on('error', () => {
      cleanupClient(ws);
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CastDesk server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
