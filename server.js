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
// ================= SERVER.JS - PARTE 2B (FINAL) =================
io.on('connection', (socket) => {
  // 1. Criar Cobrança Pix no Mercado Pago
  socket.on('createPixOrder', async (data) => {
    try {
      if (!MP_ACCESS_TOKEN) {
        return socket.emit('pixCreated', { error: 'MP_ACCESS_TOKEN não configurado no Render.' });
      }

      const amount = Number(data?.amount || 5);
      const chips = Number(data?.chips || 500);
      const playerName = (data?.playerName || 'Jogador').trim();
      const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://onrender.com';
      const idempotencyKey = `pix_${socket.id}_${Date.now()}`;

      const paymentBody = {
        transaction_amount: amount,
        description: `Pacote ${chips} Fichas - Dominó Raiz Online`,
        payment_method_id: 'pix',
        notification_url: `${baseUrl}/webhook/mercadopago`,
        payer: {
          email: 'jogador@dominoraiz.com.br',
          first_name: playerName,
          last_name: 'DominoRaiz'
        }
      };

      const result = await mpRequest('POST', '/v1/payments', paymentBody, {
        'X-Idempotency-Key': idempotencyKey
      });

      const txData = result?.point_of_interaction?.transaction_data;
      if (result?.id && txData?.qr_code) {
        const paymentId = String(result.id);
        pendingPayments.set(paymentId, { socketId: socket.id, chips, amount });

        socket.emit('pixCreated', {
          paymentId,
          qr_code_base64: txData.qr_code_base64 || '',
          copiaECola: txData.qr_code,
          amount,
          chips
        });

        startPaymentPolling(paymentId, socket.id, chips);
      } else {
        socket.emit('pixCreated', { error: 'Mercado Pago não retornou o QR Code Pix.' });
      }
    } catch (err) {
      console.error('Erro Pix MP:', err.message);
      socket.emit('pixCreated', { error: err.message || 'Erro de conexão com Mercado Pago' });
    }
  });

  // 2. Criar Sala
  socket.on('createRoom', (data) => {
    const code = generateRoomCode();
    const player = {
      id: socket.id,
      name: (data?.playerName || 'Jogador').slice(0, 14),
      insta: (data?.insta || '').slice(0, 25),
      avatar: data?.avatar || '😎',
      isVip: !!data?.isVip,
      chips: Number(data?.chips ?? 500),
      wins: Number(data?.wins ?? 0),
      isBot: false,
      hand: []
    };

    const room = {
      code,
      started: false,
      roundEnded: false,
      currentTurn: 0,
      players: [player],
      board: [],
      centerIdx: 0,
      consecutivePasses: 0,
      config: {
        gameMode: data?.gameMode || 'pass_pay',
        passCost: Number(data?.passCost || 10)
      },
      waitDeadline: Date.now() + 80000,
      turnDeadline: null,
      status: 'Aguardando jogadores...',
      roundSummary: '',
      waitTimer: null,
      turnTimer: null,
      botTimer: null
    };

    room.waitTimer = setTimeout(() => {
      if (rooms.has(code) && !room.started) fillWithBotsAndStart(room);
    }, 80000);

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastState(room);
  });

  // 3. Entrar na Sala
  socket.on('joinRoom', (data) => {
    const code = (data?.roomCode || '').toUpperCase().trim();
    const room = rooms.get(code);

    if (!room || room.started || room.players.length >= 4) {
      return;
    }

    room.players.push({
      id: socket.id,
      name: (data?.playerName || 'Jogador').slice(0, 14),
      insta: (data?.insta || '').slice(0, 25),
      avatar: data?.avatar || '🤠',
      isVip: !!data?.isVip,
      chips: Number(data?.chips ?? 500),
      wins: Number(data?.wins ?? 0),
      isBot: false,
      hand: []
    });

    socket.join(code);
    socket.data.roomCode = code;

    if (room.players.length === 4) {
      startRound(room);
    } else {
      broadcastState(room);
    }
  });

  // 4. Iniciar Agora / Próxima Rodada
  socket.on('startGame', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    if (!room.started && !room.roundEnded) {
      fillWithBotsAndStart(room);
    } else if (room.roundEnded) {
      startRound(room);
    }
  });

  // 5. Jogar Peça
  socket.on('playTile', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.started || room.roundEnded) return;

    const seatIdx = room.players.findIndex(p => p.id === socket.id);
    if (seatIdx !== -1) {
      playTileMove(room, seatIdx, Number(data?.tileIndex), data?.side || 'left');
    }
  });

  // 6. Passar a Vez
  socket.on('passTurn', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.started || room.roundEnded) return;

    const seatIdx = room.players.findIndex(p => p.id === socket.id);
    if (seatIdx !== -1) {
      passTurnMove(room, seatIdx);
    }
  });

  // 7. Resenha da Mesa
  socket.on('quickEmoji', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const sender = room.players.find(p => p.id === socket.id);
    io.to(code).emit('emojiBlast', {
      from: sender?.name || 'Jogador',
      emoji: data?.msg || ''
    });
  });

  socket.on('customResenha', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const sender = room.players.find(p => p.id === socket.id);
    io.to(code).emit('emojiBlast', {
      from: sender?.name || 'Jogador',
      emoji: (data?.msg || '').slice(0, 45)
    });
  });

  // 8. Desconexão
  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    const idx = room.players.findIndex(p => p.id === socket.id);
    if (idx === -1) return;

    const hasOtherHumans = room.players.some((p, i) => i !== idx && !p.isBot);
    if (!hasOtherHumans) {
      clearTimers(room);
      rooms.delete(code);
      return;
    }

    if (!room.started && !room.roundEnded) {
      room.players.splice(idx, 1);
      broadcastState(room);
    } else {
      const oldName = room.players[idx].name;
      room.players[idx].isBot = true;
      room.players[idx].name = `${oldName} (Bot)`;
      room.status = `${oldName} saiu e um Bot assumiu!`;
      broadcastState(room);
      if (room.started && !room.roundEnded && room.currentTurn === idx) {
        scheduleTurn(room);
      }
    }
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Dominó Raiz Online rodando na porta ${PORT}`);
});
