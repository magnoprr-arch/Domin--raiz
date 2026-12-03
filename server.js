// ================= PARTE 1/4: SETUP, HTTPS MERCADO PAGO & WEBHOOK =================
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN || '';
const pendingPayments = new Map(); // paymentId -> { socketId, fichas, userId }

// Função nativa HTTPS para requisições ao Mercado Pago (zero dependências externas)
function mpRequest(method, endpoint, bodyData = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyData ? JSON.stringify(bodyData) : null;
    const headers = {
      'Authorization': `Bearer ${MP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
      ...extraHeaders
    };
    if (payload) {
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const options = {
      hostname: '://mercadopago.com',
      port: 443,
      path: endpoint,
      method: method,
      headers: headers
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
          reject(new Error('Erro ao interpretar resposta do Mercado Pago'));
        }
      });
    });

    req.on('error', (err) => reject(err));
    if (payload) req.write(payload);
    req.end();
  });
}

// Webhook oficial do Mercado Pago para liberar fichas automaticamente
app.post('/webhook/mercadopago', async (req, res) => {
  res.sendStatus(200); // Responde rápido para o MP não reenviar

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
    console.error('Erro no webhook Mercado Pago:', err.message);
  }
});
// ================= PARTE 2/4: MOTOR DO DOMINÓ & REGRAS DE JOGO =================
const rooms = new Map();
const BOT_NAMES = ['Zé do Bar', 'Mestre Bimba', 'Dona Benta', 'Chico Bento', 'Tião Carreiro'];
const BOT_AVATARS = ['🤠', '🧐', '🦊', '🦁', '👑'];

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) {
      deck.push([i, j]);
    }
  }
  // Embaralhamento Fisher-Yates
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

// Determina quem inicia (maior bucha, começando pela 6-6)
function findStartingPlayer(players) {
  for (let doubleVal = 6; doubleVal >= 0; doubleVal--) {
    const idx = players.findIndex(p =>
      p.hand.some(([a, b]) => a === doubleVal && b === doubleVal)
    );
    if (idx !== -1) return idx;
  }
  return 0;
}

// Envia o estado atual da mesa ocultando as peças dos oponentes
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
// ================= PARTE 3/4: TURNOS, PASSE PAGA, BOTS & FIM DE RODADA =================
function clearRoomTimers(room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botLobbyTimer) clearTimeout(room.botLobbyTimer);
  if (room.botMoveTimer) clearTimeout(room.botMoveTimer);
}

function fillRoomWithBots(room) {
  if (!room || room.status !== 'waiting') return;
  let botIdx = 0;
  while (room.players.length < 4) {
    const name = BOT_NAMES[botIdx % BOT_NAMES.length];
    const avatar = BOT_AVATARS[botIdx % BOT_AVATARS.length];
    room.players.push({
      id: `bot_${room.code}_${room.players.length}_${Date.now()}`,
      name,
      avatar,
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
  const starter = room.players[room.turnIndex];
  room.lastAction = `${starter.name} começa a rodada!`;

  broadcastRoomState(room);
  scheduleNextTurn(room);
}

function scheduleNextTurn(room) {
  if (!room || room.status !== 'playing') return;
  if (room.turnTimer) clearTimeout(room.turnTimer);
  if (room.botMoveTimer) clearTimeout(room.botMoveTimer);

  const currentPlayer = room.players[room.turnIndex];

  // Temporizador de 60s para jogador humano
  room.turnTimer = setTimeout(() => {
    if (room.status === 'playing' && room.players[room.turnIndex]?.id === currentPlayer.id) {
      handleAutoPlayOrPass(room, room.turnIndex);
    }
  }, 60000);

  // Se for bot, joga após 1.8 segundos
  if (currentPlayer.isBot) {
    room.botMoveTimer = setTimeout(() => {
      if (room.status === 'playing' && room.players[room.turnIndex]?.id === currentPlayer.id) {
        handleAutoPlayOrPass(room, room.turnIndex);
      }
    }, 1800);
  }
}

function handleAutoPlayOrPass(room, playerIndex) {
  const player = room.players[playerIndex];
  if (!player) return;

  const boardEmpty = room.board.length === 0;
  // Prioriza buchas ou peças com mais pontos
  const playableIdx = player.hand.findIndex(p => canPlayPiece(p, room.leftEnd, room.rightEnd, boardEmpty));

  if (playableIdx !== -1) {
    const piece = player.hand[playableIdx];
    const sides = getPlayableSides(piece, room.leftEnd, room.rightEnd, boardEmpty);
    executePlay(room, playerIndex, playableIdx, sides[0]);
  } else {
    executePass(room, playerIndex);
  }
}

function executePlay(room, playerIndex, pieceIndex, side) {
  const player = room.players[playerIndex];
  if (!player || room.turnIndex !== playerIndex) return false;

  const piece = player.hand[pieceIndex];
  if (!piece) return false;

  const boardEmpty = room.board.length === 0;
  if (!canPlayPiece(piece, room.leftEnd, room.rightEnd, boardEmpty)) return false;

  let orientedPiece = [...piece];
  if (boardEmpty) {
    room.board.push(orientedPiece);
    room.leftEnd = orientedPiece[0];
    room.rightEnd = orientedPiece[1];
  } else if (side === 'left') {
    if (piece[1] === room.leftEnd) {
      orientedPiece = [piece[0], piece[1]];
    } else if (piece[0] === room.leftEnd) {
      orientedPiece = [piece[1], piece[0]];
    } else {
      return false;
    }
    room.board.unshift(orientedPiece);
    room.leftEnd = orientedPiece[0];
  } else if (side === 'right') {
    if (piece[0] === room.rightEnd) {
      orientedPiece = [piece[0], piece[1]];
    } else if (piece[1] === room.rightEnd) {
      orientedPiece = [piece[1], piece[0]];
    } else {
      return false;
    }
    room.board.push(orientedPiece);
    room.rightEnd = orientedPiece[1];
  } else {
    return false;
  }

  player.hand.splice(pieceIndex, 1);
  room.consecutivePasses = 0;
  room.lastAction = `${player.name} jogou [${orientedPiece[0]}|${orientedPiece[1]}]`;

  // Verifica se bateu
  if (player.hand.length === 0) {
    endRound(room, playerIndex, 'batida');
    return true;
  }

  room.turnIndex = (room.turnIndex + 1) % 4;
  broadcastRoomState(room);
  scheduleNextTurn(room);
  return true;
}

function executePass(room, playerIndex) {
  const player = room.players[playerIndex];
  if (!player || room.turnIndex !== playerIndex) return false;

  const boardEmpty = room.board.length === 0;
  const hasMove = player.hand.some(p => canPlayPiece(p, room.leftEnd, room.rightEnd, boardEmpty));
  if (hasMove) return false; // Não pode passar se tiver peça válida

  room.consecutivePasses += 1;
  const nextIndex = (playerIndex + 1) % 4;
  const receiver = room.players[nextIndex];

  // Regra do Passe Paga: transfere fichas para o jogador seguinte (ou último que jogou)
  if (room.mode === 'passe_paga' && room.passValue > 0) {
    room.lastAction = `${player.name} passou e pagou ${room.passValue} fichas para ${receiver.name}!`;
    io.to(room.code).emit('passPaid', {
      payerId: player.id,
      payerName: player.name,
      receiverId: receiver.id,
      receiverName: receiver.name,
      amount: room.passValue
    });
  } else {
    room.lastAction = `${player.name} passou a vez!`;
  }

  // Verifica se o jogo trancou (4 passes seguidos)
  if (room.consecutivePasses >= 4) {
    let winnerIdx = 0;
    let lowestPoints = Infinity;
    room.players.forEach((p, idx) => {
      const pts = countHandPoints(p.hand);
      if (pts < lowestPoints) {
        lowestPoints = pts;
        winnerIdx = idx;
      }
    });
    endRound(room, winnerIdx, 'trancado');
    return true;
  }

  room.turnIndex = nextIndex;
  broadcastRoomState(room);
  scheduleNextTurn(room);
  return true;
}

function endRound(room, winnerIndex, reason) {
  clearRoomTimers(room);
  room.status = 'ended';
  const winner = room.players[winnerIndex];
  const summary = room.players.map(p => ({
    id: p.id,
    name: p.name,
    avatar: p.avatar,
    points: countHandPoints(p.hand),
    hand: p.hand
  }));

  room.lastAction = reason === 'batida'
    ? `🏆 ${winner.name} BATEU e venceu a rodada!`
    : `🔒 Jogo TRANCADO! ${winner.name} venceu com menos pontos!`;

  broadcastRoomState(room);
  io.to(room.code).emit('roundEnded', {
    winnerId: winner.id,
    winnerName: winner.name,
    reason,
    summary
  });
}

