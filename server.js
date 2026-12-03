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
// ================= SERVER.JS - PARTE 2A =================
function fillWithBotsAndStart(room) {
  if (!room || room.started) return;
  let botIdx = 0;
  while (room.players.length < 4) {
    const profile = BOT_PROFILES[botIdx % BOT_PROFILES.length];
    room.players.push({
      id: `bot_${room.code}_${room.players.length}_${Date.now()}`,
      name: profile.name,
      insta: profile.insta,
      avatar: profile.avatar,
      isVip: profile.isVip,
      chips: 1000,
      wins: Math.floor(Math.random() * 15) + 1,
      isBot: true,
      hand: []
    });
    botIdx++;
  }
  startRound(room);
}

function startRound(room) {
  clearTimers(room);
  room.started = true;
  room.roundEnded = false;
  room.board = [];
  room.centerIdx = 0;
  room.consecutivePasses = 0;
  room.roundSummary = '';

  const deck = createDeck();
  room.players.forEach((p, idx) => {
    p.hand = deck.slice(idx * 7, (idx + 1) * 7);
  });

  room.currentTurn = findStartingSeat(room.players);
  room.status = `${room.players[room.currentTurn].name} começa a rodada!`;

  scheduleTurn(room);
  broadcastState(room);
}

function scheduleTurn(room) {
  if (!room || !room.started || room.roundEnded) return;
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botTimer) clearTimeout(room.botTimer);

  const currentPlayer = room.players[room.currentTurn];
  room.turnDeadline = Date.now() + 60000;

  room.turnTimer = setTimeout(() => {
    if (room.started && !room.roundEnded && room.players[room.currentTurn]?.id === currentPlayer.id) {
      autoPlayOrPass(room, room.currentTurn);
    }
  }, 60000);

  if (currentPlayer.isBot) {
    room.botTimer = setTimeout(() => {
      if (room.started && !room.roundEnded && room.players[room.currentTurn]?.id === currentPlayer.id) {
        autoPlayOrPass(room, room.currentTurn);
      }
    }, 1800);
  }
}

function autoPlayOrPass(room, seatIdx) {
  const player = room.players[seatIdx];
  if (!player) return;

  const playableIdx = player.hand.findIndex(t => canPlayTile(t, room.board));
  if (playableIdx !== -1) {
    const tile = player.hand[playableIdx];
    const leftEnd = room.board.length ? room.board[0].a : null;
    const side = (room.board.length === 0 || tile.a === leftEnd || tile.b === leftEnd) ? 'left' : 'right';
    playTileMove(room, seatIdx, playableIdx, side);
  } else {
    passTurnMove(room, seatIdx);
  }
}

function playTileMove(room, seatIdx, tileIndex, side) {
  const player = room.players[seatIdx];
  if (!player || room.currentTurn !== seatIdx) return;

  const tile = player.hand[tileIndex];
  if (!tile || !canPlayTile(tile, room.board)) return;

  let placed = { a: tile.a, b: tile.b };

  if (room.board.length === 0) {
    room.board.push(placed);
    room.centerIdx = 0;
  } else if (side === 'left') {
    const leftEnd = room.board[0].a;
    if (tile.b === leftEnd) placed = { a: tile.a, b: tile.b };
    else if (tile.a === leftEnd) placed = { a: tile.b, b: tile.a };
    else return;
    room.board.unshift(placed);
    room.centerIdx += 1;
  } else {
    const rightEnd = room.board[room.board.length - 1].b;
    if (tile.a === rightEnd) placed = { a: tile.a, b: tile.b };
    else if (tile.b === rightEnd) placed = { a: tile.b, b: tile.a };
    else return;
    room.board.push(placed);
  }

  player.hand.splice(tileIndex, 1);
  room.consecutivePasses = 0;
  room.status = `${player.name} jogou [${placed.a}|${placed.b}]`;

  if (player.hand.length === 0) {
    finishRound(room, seatIdx, 'batida');
    return;
  }

  room.currentTurn = (room.currentTurn + 1) % 4;
  scheduleTurn(room);
  broadcastState(room);
}

function passTurnMove(room, seatIdx) {
  const player = room.players[seatIdx];
  if (!player || room.currentTurn !== seatIdx) return;
  if (player.hand.some(t => canPlayTile(t, room.board))) return;

  room.consecutivePasses += 1;
  const nextSeat = (seatIdx + 1) % 4;
  const receiver = room.players[nextSeat];

  if (room.config.gameMode === 'pass_pay' && room.config.passCost > 0) {
    const paid = Math.min(player.chips, room.config.passCost);
    player.chips -= paid;
    receiver.chips += paid;
    room.status = `${player.name} passou e pagou ${paid} fichas para ${receiver.name}!`;
  } else {
    room.status = `${player.name} passou a vez!`;
  }

  if (room.consecutivePasses >= 4) {
    let winnerSeat = 0;
    let minPts = Infinity;
    room.players.forEach((p, idx) => {
      const pts = countHandPoints(p.hand);
      if (pts < minPts) {
        minPts = pts;
        winnerSeat = idx;
      }
    });
    finishRound(room, winnerSeat, 'trancado');
    return;
  }

  room.currentTurn = nextSeat;
  scheduleTurn(room);
  broadcastState(room);
}

function finishRound(room, winnerSeat, reason) {
  clearTimers(room);
  room.started = false;
  room.roundEnded = true;

  const winner = room.players[winnerSeat];
  winner.wins = (winner.wins || 0) + 1;

  const potReward = room.config.passCost * 2;
  room.players.forEach((p, idx) => {
    if (idx !== winnerSeat && p.chips > 0) {
      const loss = Math.min(p.chips, Math.floor(potReward / 2));
      p.chips -= loss;
      winner.chips += loss;
    }
  });

  room.roundSummary = reason === 'batida'
    ? `${winner.name} BATEU e levou a mesa!`
    : `Jogo TRANCADO! ${winner.name} venceu com ${countHandPoints(winner.hand)} pontos!`;

  room.status = room.roundSummary;
  broadcastState(room);
}

function startPaymentPolling(paymentId, socketId, chips) {
  let checks = 0;
  const timer = setInterval(async () => {
    checks++;
    if (!pendingPayments.has(paymentId) || checks > 60) {
      clearInterval(timer);
      return;
    }
    try {
      const payment = await mpRequest('GET', `/v1/payments/${paymentId}`);
      if (payment && payment.status === 'approved') {
        clearInterval(timer);
        pendingPayments.delete(paymentId);
        io.to(socketId).emit('pixApproved', { paymentId, chips });
      }
    } catch (_) {}
  }, 5000);
}

