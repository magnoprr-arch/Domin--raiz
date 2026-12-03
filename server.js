// ================= SERVER.JS - PARTE 1/2 =================
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const pendingPayments = new Map();

function mpRequest(method, endpoint, bodyData = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyData ? JSON.stringify(bodyData) : null;
    const headers = {
      'Authorization': `Bearer ${MP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
      ...extraHeaders
    };
    if (payload) headers['Content-Length'] = Buffer.byteLength(payload);

    const options = {
      hostname: '://mercadopago.com',
      port: 443,
      path: endpoint,
      method,
      headers
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = data ? JSON.parse(data) : {};
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(`MP API ${res.statusCode}: ${JSON.stringify(parsed)}`));
          }
        } catch (err) {
          reject(new Error('Resposta inválida do Mercado Pago'));
        }
      });
    });

    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

// Webhook Mercado Pago
app.post('/webhook/mercadopago', async (req, res) => {
  res.sendStatus(200);
  try {
    const topic = req.body?.type || req.query?.topic || req.query?.type;
    const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;

    if (topic === 'payment' && paymentId) {
      const payment = await mpRequest('GET', `/v1/payments/${paymentId}`);
      if (payment && payment.status === 'approved') {
        const order = pendingPayments.get(String(paymentId));
        if (order) {
          io.to(order.socketId).emit('pixApproved', {
            paymentId: String(paymentId),
            fichas: order.fichas
          });
          pendingPayments.delete(String(paymentId));
        }
      }
    }
  } catch (err) {
    console.error('Erro webhook MP:', err.message);
  }
});

// Motor do Dominó
const rooms = new Map();
const BOT_NAMES = ['Zé do Bar', 'Mestre Bimba', 'Dona Benta', 'Chico Bento', 'Tião Carreiro'];
const BOT_AVATARS = ['🤠', '🧐', '🦊', '🦁', '👑'];

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return rooms.has(code) ? generateRoomCode() : code;
}

function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) deck.push([i, j]);
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function canPlayPiece(piece, leftEnd, rightEnd, boardEmpty) {
  if (boardEmpty) return true;
  return piece[0] === leftEnd || piece[1] === leftEnd ||
         piece[0] === rightEnd || piece[1] === rightEnd;
}

function getPlayableSides(piece, leftEnd, rightEnd, boardEmpty) {
  if (boardEmpty) return ['left'];
  const sides = [];
  if (piece[0] === leftEnd || piece[1] === leftEnd) sides.push('left');
  if (piece[0] === rightEnd || piece[1] === rightEnd) sides.push('right');
  return sides;
}

function countHandPoints(hand) {
  return hand.reduce((total, [a, b]) => total + a + b, 0);
}

function findStartingPlayer(players) {
  for (let d = 6; d >= 0; d--) {
    const idx = players.findIndex(p => p.hand.some(([a, b]) => a === d && b === d));
    if (idx !== -1) return idx;
  }
  return 0;
}

function broadcastRoomState(room) {
  if (!room) return;
  room.players.forEach((player, idx) => {
    if (player.isBot) return;
    const sanitizedPlayers = room.players.map((p, pIdx) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      isBot: p.isBot,
      handCount: p.hand.length,
      hand: pIdx === idx ? p.hand : []
    }));

    io.to(player.id).emit('roomState', {
      code: room.code,
      status: room.status,
      mode: room.mode,
      passValue: room.passValue,
      board: room.board,
      leftEnd: room.leftEnd,
      rightEnd: room.rightEnd,
      turnIndex: room.turnIndex,
      myIndex: idx,
      players: sanitizedPlayers,
      lastAction: room.lastAction || ''
    });
  });
}

function clearRoomTimers(room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botLobbyTimer) clearTimeout(room.botLobbyTimer);
  if (room.botMoveTimer) clearTimeout(room.botMoveTimer);
}

function fillRoomWithBots(room) {
  if (!room || room.status !== 'waiting') return;
  let botIdx = 0;
  while (room.players.length < 4) {
    room.players.push({
      id: `bot_${room.code}_${room.players.length}_${Date.now()}`,
      name: BOT_NAMES[botIdx % BOT_NAMES.length],
      avatar: BOT_AVATARS[botIdx % BOT_AVATARS.length],
      isBot: true,
      hand: []
    });
    botIdx++;
  }
  startMatch(room);
}

function startMatch(room) {
  clearRoomTimers(room);
  room.status = 'playing';
  room.board = [];
  room.leftEnd = null;
  room.rightEnd = null;
  room.consecutivePasses = 0;

  const deck = createDeck();
  room.players.forEach((p, idx) => {
    p.hand = deck.slice(idx * 7, (idx + 1) * 7);
  });

  room.turnIndex = findStartingPlayer(room.players);
  room.lastAction = `${room.players[room.turnIndex].name} começa a rodada!`;

  broadcastRoomState(room);
  scheduleNextTurn(room);
}
