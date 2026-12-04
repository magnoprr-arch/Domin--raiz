// ================= PARTE A =================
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
const MP_HOST = 'api.' + 'mercadopago.com';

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
      hostname: MP_HOST,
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
            chips: order.chips,
            grantVip: !!order.grantVip
          });
          pendingPayments.delete(String(paymentId));
        }
      }
    }
  } catch (err) {
    console.error('Erro webhook MP:', err.message);
  }
});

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

    const payload = {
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
    };

    io.to(player.id).emit('gameState', payload);
    io.to(player.id).emit('state', payload);
  });
}

function clearTimers(room) {
  if (room.waitTimer) clearTimeout(room.waitTimer);
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botTimer) clearTimeout(room.botTimer);
}
// ================= PARTE B =================
// Ordem de entrada: 1º -> 0 (baixo), 2º -> 2 (cima/frente), 3º -> 3 (esq), 4º -> 1 (dir)
const SEAT_ORDER =;

function seatNextPlayer(room, playerObj) {
  for (const seatIdx of SEAT_ORDER) {
    if (!room.players[seatIdx]) {
      room.players[seatIdx] = playerObj;
      return seatIdx;
    }
  }
  return -1;
}

function getActivePlayersCount(room) {
  return room.players.filter(p => p !== null).length;
}

function getHumanPlayersCount(room) {
  return room.players.filter(p => p !== null && !p.isBot).length;
}

function getNextOccupiedSeat(room, currentSeat) {
  for (let step = 1; step <= 4; step++) {
    const candidate = (currentSeat + step) % 4;
    if (room.players[candidate] !== null) return candidate;
  }
  return currentSeat;
}

function broadcastState(room) {
  if (!room) return;
  room.players.forEach((player, seatIdx) => {
    if (!player || player.isBot) return;

    const publicPlayers = room.players.map(p => {
      if (!p) return null;
      return {
        id: p.id,
        name: p.name,
        insta: p.insta || '',
        avatar: p.avatar || '😎',
        isVip: !!p.isVip,
        chips: p.chips,
        wins: p.wins,
        tileCount: p.hand.length
      };
    });

    const payload = {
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
    };

    io.to(player.id).emit('gameState', payload);
    io.to(player.id).emit('state', payload);
  });
}

// Bots SÓ entram se houver apenas 1 pessoa na sala! Se houver 2, 3 ou 4 humanos, jogam só os humanos.
function startOrFillRoom(room) {
  if (!room || room.started) return;
  const humans = getHumanPlayersCount(room);

  if (humans === 1) {
    let botIdx = 0;
    for (const seatIdx of SEAT_ORDER) {
      if (!room.players[seatIdx]) {
        const profile = BOT_PROFILES[botIdx % BOT_PROFILES.length];
        room.players[seatIdx] = {
          id: `bot_${room.code}_${seatIdx}_${Date.now()}`,
          name: `${profile.name} (Treino)`,
          insta: profile.insta,
          avatar: profile.avatar,
          isVip: profile.isVip,
          chips: 500,
          wins: 0,
          isBot: true,
          hand: []
        };
        botIdx++;
      }
    }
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
  let dealOffset = 0;
  room.players.forEach((p) => {
    if (p) {
      p.hand = deck.slice(dealOffset * 7, (dealOffset + 1) * 7);
      dealOffset++;
    }
  });

  let starter = room.players.findIndex(p => p !== null);
  for (let d = 6; d >= 0; d--) {
    const idx = room.players.findIndex(p => p && p.hand.some(t => t.a === d && t.b === d));
    if (idx !== -1) { starter = idx; break; }
  }

  room.currentTurn = starter;
  room.status = `${room.players[starter].name} começa a rodada!`;

  scheduleTurn(room);
  broadcastState(room);
}

function scheduleTurn(room) {
  if (!room || !room.started || room.roundEnded) return;
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botTimer) clearTimeout(room.botTimer);

  const currentPlayer = room.players[room.currentTurn];
  if (!currentPlayer) return;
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

  room.currentTurn = getNextOccupiedSeat(room, seatIdx);
  scheduleTurn(room);
  broadcastState(room);
}

function passTurnMove(room, seatIdx) {
  const player = room.players[seatIdx];
  if (!player || room.currentTurn !== seatIdx) return;
  if (player.hand.some(t => canPlayTile(t, room.board))) return;

  room.consecutivePasses += 1;
  const nextSeat = getNextOccupiedSeat(room, seatIdx);
  const receiver = room.players[nextSeat];
  const activeCount = getActivePlayersCount(room);

  // Passe Paga: SÓ desconta fichas reais quando ambos são HUMANOS!
  if (room.config.gameMode === 'pass_pay' && room.config.passCost > 0) {
    if (!player.isBot && !receiver.isBot) {
      const paid = Math.min(player.chips, room.config.passCost);
      player.chips -= paid;
      receiver.chips += paid;
      room.status = `${player.name} passou e pagou ${paid} fichas para ${receiver.name}!`;
    } else {
      room.status = `${player.name} passou a vez (treino sem desconto de fichas)!`;
    }
  } else {
    room.status = `${player.name} passou a vez!`;
  }

  if (room.consecutivePasses >= activeCount) {
    let winnerSeat = seatIdx;
    let minPts = Infinity;
    room.players.forEach((p, idx) => {
      if (p) {
        const pts = countHandPoints(p.hand);
        if (pts < minPts) {
          minPts = pts;
          winnerSeat = idx;
        }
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

  if (winner.isBot) {
    room.roundSummary = reason === 'batida'
      ? `🤖 ${winner.name} bateu! (Modo treino: suas fichas estão protegidas)`
      : `🔒 Jogo TRANCADO! ${winner.name} venceu no treino (nenhuma ficha descontada).`;
  } else {
    const potReward = room.config.passCost * 2;
    room.players.forEach((p, idx) => {
      if (p && !p.isBot && idx !== winnerSeat && p.chips > 0) {
        const loss = Math.min(p.chips, Math.floor(potReward / 2));
        p.chips -= loss;
        winner.chips += loss;
      }
    });

    room.roundSummary = reason === 'batida'
      ? `🏆 ${winner.name} BATEU e levou as fichas da mesa!`
      : `🔒 Jogo TRANCADO! ${winner.name} venceu com ${countHandPoints(winner.hand)} pontos!`;
  }

  room.status = room.roundSummary;
  broadcastState(room);
}

function startPaymentPolling(paymentId, socketId, chips, grantVip) {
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
        io.to(socketId).emit('pixApproved', { paymentId, chips, grantVip: !!grantVip });
      }
    } catch (_) {}
  }, 5000);
}

