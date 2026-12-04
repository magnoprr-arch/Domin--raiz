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
const SEAT_ORDER = [0, 2, 3, 1];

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
// ================= PARTE C =================
io.on('connection', (socket) => {
  socket.on('createPixOrder', async (data) => {
    try {
      if (!MP_ACCESS_TOKEN) {
        return socket.emit('pixCreated', { error: 'MP_ACCESS_TOKEN não configurado no Render.' });
      }

      const amount = Number(data?.amount || 5);
      const chips = Number(data?.chips || 500);
      const grantVip = !!data?.grantVip || chips >= 3000;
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
        pendingPayments.set(paymentId, { socketId: socket.id, chips, amount, grantVip });

        socket.emit('pixCreated', {
          paymentId,
          qr_code_base64: txData.qr_code_base64 || '',
          copiaECola: txData.qr_code,
          amount,
          chips,
          grantVip
        });

        startPaymentPolling(paymentId, socket.id, chips, grantVip);
      } else {
        socket.emit('pixCreated', { error: 'Mercado Pago não retornou o QR Code Pix.' });
      }
    } catch (err) {
      console.error('Erro Pix MP:', err.message);
      socket.emit('pixCreated', { error: err.message || 'Erro de conexão com Mercado Pago' });
    }
  });

  // Criar Sala OU Entrar Automaticamente na Fila Pública (Ordem 1-3-4-2)
  socket.on('createRoom', (data) => {
    const gameMode = data?.gameMode || data?.mode || 'pass_pay';
    const passCost = Number(data?.passCost || 10);

    const newPlayer = {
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

    // Procura sala pública aberta com vaga (< 4 humanos) no mesmo modo e passe
    let openRoom = null;
    for (const r of rooms.values()) {
      if (!r.started && !r.roundEnded && getHumanPlayersCount(r) < 4 &&
          r.config.gameMode === gameMode && r.config.passCost === passCost) {
        openRoom = r;
        break;
      }
    }

    if (openRoom) {
      seatNextPlayer(openRoom, newPlayer);
      socket.join(openRoom.code);
      socket.data.roomCode = openRoom.code;

      if (getHumanPlayersCount(openRoom) === 4) {
        startRound(openRoom);
      } else {
        openRoom.status = `${newPlayer.name} entrou na mesa! (${getHumanPlayersCount(openRoom)}/4 jogadores)`;
        broadcastState(openRoom);
      }
      return;
    }

    // Cria nova sala se não houver nenhuma aberta
    const code = generateRoomCode();
    const room = {
      code,
      started: false,
      roundEnded: false,
      currentTurn: 0,
      players: [null, null, null, null],
      board: [],
      centerIdx: 0,
      consecutivePasses: 0,
      config: { gameMode, passCost },
      waitDeadline: Date.now() + 80000,
      turnDeadline: null,
      status: 'Aguardando jogadores online...',
      roundSummary: '',
      waitTimer: null,
      turnTimer: null,
      botTimer: null
    };

    seatNextPlayer(room, newPlayer);

    // Quando o tempo acabar: se tiver 1 humano entra bot; se tiver 2+ humanos jogam só os humanos!
    room.waitTimer = setTimeout(() => {
      if (rooms.has(code) && !room.started) startOrFillRoom(room);
    }, 80000);

    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    broadcastState(room);
  });

  // Entrar em Sala por Código (também segue ordem 1-3-4-2)
  socket.on('joinRoom', (data) => {
    const code = (data?.roomCode || '').toUpperCase().trim();
    const room = rooms.get(code);

    if (!room || room.started || getHumanPlayersCount(room) >= 4) {
      return;
    }

    const newPlayer = {
      id: socket.id,
      name: (data?.playerName || 'Jogador').slice(0, 14),
      insta: (data?.insta || '').slice(0, 25),
      avatar: data?.avatar || '🤠',
      isVip: !!data?.isVip,
      chips: Number(data?.chips ?? 500),
      wins: Number(data?.wins ?? 0),
      isBot: false,
      hand: []
    };

    seatNextPlayer(room, newPlayer);
    socket.join(code);
    socket.data.roomCode = code;

    if (getHumanPlayersCount(room) === 4) {
      startRound(room);
    } else {
      room.status = `${newPlayer.name} entrou na sala!`;
      broadcastState(room);
    }
  });

  // Iniciar Agora / Próxima Rodada (Bots só entram se houver 1 humano)
  socket.on('startGame', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    if (!room.started && !room.roundEnded) {
      startOrFillRoom(room);
    } else if (room.roundEnded) {
      startRound(room);
    }
  });

  socket.on('playTile', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.started || room.roundEnded) return;

    const seatIdx = room.players.findIndex(p => p && p.id === socket.id);
    if (seatIdx !== -1) {
      playTileMove(room, seatIdx, Number(data?.tileIndex), data?.side || 'left');
    }
  });

  socket.on('passTurn', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room || !room.started || room.roundEnded) return;

    const seatIdx = room.players.findIndex(p => p && p.id === socket.id);
    if (seatIdx !== -1) {
      passTurnMove(room, seatIdx);
    }
  });

  socket.on('quickEmoji', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const sender = room.players.find(p => p && p.id === socket.id);
    io.to(code).emit('emojiBlast', {
      from: sender?.name || 'Jogador',
      emoji: data?.msg || ''
    });
  });

  socket.on('customResenha', (data) => {
    const code = data?.roomCode || socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    const sender = room.players.find(p => p && p.id === socket.id);
    io.to(code).emit('emojiBlast', {
      from: sender?.name || 'Jogador',
      emoji: (data?.msg || '').slice(0, 45)
    });
  });

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;

    const idx = room.players.findIndex(p => p && p.id === socket.id);
    if (idx === -1) return;

    const remainingHumans = room.players.filter((p, i) => i !== idx && p && !p.isBot).length;
    if (remainingHumans === 0) {
      clearTimers(room);
      rooms.delete(code);
      return;
    }

    if (!room.started && !room.roundEnded) {
      room.players[idx] = null;
      broadcastState(room);
    } else {
      const oldName = room.players[idx].name;
      room.players[idx] = null;
      room.status = `${oldName} saiu da mesa.`;
      if (room.started && !room.roundEnded && room.currentTurn === idx) {
        room.currentTurn = getNextOccupiedSeat(room, idx);
        scheduleTurn(room);
      }
      broadcastState(room);
    }
  });
});

app.get('/health', (req, res) => res.status(200).send('OK'));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Dominó Raiz Online rodando na porta ${PORT}`);
});
        

