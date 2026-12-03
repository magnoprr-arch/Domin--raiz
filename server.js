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

// Requisição HTTPS nativa para Mercado Pago (zero dependências externas)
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
            const msg = parsed?.message || parsed?.cause?.[0]?.description || `HTTP ${res.statusCode}`;
            reject(new Error(msg));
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

// Webhook oficial do Mercado Pago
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
            chips: order.chips
          });
          pendingPayments.delete(String(paymentId));
        }
      }
    }
  } catch (err) {
    console.error('Erro webhook MP:', err.message);
  }
});

// ================= MOTOR DO DOMINÓ RAIZ =================
const rooms = new Map();
const BOT_PROFILES = [
  { name: 'Zé do Bar', insta: 'zedobar.oficial', avatar: '🤠', isVip: false },
  { name: 'Mestre Bimba', insta: 'mestrebimba', avatar: '🧐', isVip: true },
  { name: 'Dona Benta', insta: '', avatar: '🦊', isVip: false },
  { name: 'Tião Carreiro', insta: 'tiaoraiz', avatar: '🦁', isVip: true },
  { name: 'Rei da Mesa', insta: 'reidodominio', avatar: '👑', isVip: true }
];

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return rooms.has(code) ? generateRoomCode() : code;
}

function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) deck.push({ a: i, b: j });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function canPlayTile(tile, board) {
  if (!board || board.length === 0) return true;
  const leftEnd = board[0].a;
  const rightEnd = board[board.length - 1].b;
  return tile.a === leftEnd || tile.b === leftEnd || tile.a === rightEnd || tile.b === rightEnd;
}

function countHandPoints(hand) {
  return hand.reduce((sum, t) => sum + t.a + t.b, 0);
}

function findStartingSeat(players) {
  for (let d = 6; d >= 0; d--) {
    const idx = players.findIndex(p => p.hand.some(t => t.a === d && t.b === d));
    if (idx !== -1) return idx;
  }
  return 0;
}

function broadcastState(room) {
  if (!room) return;
  room.players.forEach((player, seatIdx) => {
    if (player.isBot) return;

    const publicPlayers = room.players.map(p => ({
      id: p.id,
      name: p.name,
      insta: p.insta || '',
      avatar: p.avatar || '😎',
      isVip: !!p.isVip,
      chips: p.chips,
      wins: p.wins,
      tileCount: p.hand.length
    }));

    io.to(player.id).emit('state', {
      roomCode: room.code,
      started: room.started,
      roundEnded: room.roundEnded,
      currentTurn: room.currentTurn,
      mySeat: seatIdx,
      myHand: player.hand,
      board: room.board,
      centerIdx: room.centerIdx,
      players: publicPlayers,
      config: room.config,
      waitDeadline: room.waitDeadline,
      turnDeadline: room.turnDeadline,
      status: room.status,
      roundSummary: room.roundSummary || ''
    });
  });
}

function clearTimers(room) {
  if (room.waitTimer) clearTimeout(room.waitTimer);
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botTimer) clearTimeout(room.botTimer);
}
