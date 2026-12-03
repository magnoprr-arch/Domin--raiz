const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = {};
const pixOrders = {};
const VALID_VIP_CODES = ['DOMO2026', 'VIPDOMINO', 'MESTRE01', 'REI100', 'VIPRAIZ'];

// WEBHOOK AUTOMÁTICO DO MERCADO PAGO (LIBERA FICHAS NA HORA)
app.post('/webhook/mercadopago', async (req, res) => {
  res.sendStatus(200);
  try {
    const paymentId = req.body?.data?.id || req.query?.['data.id'] || req.query?.id;
    const token = process.env.MP_ACCESS_TOKEN;
    if (!paymentId || !token) return;

    const resp = await fetch(`https://mercadopago.com{paymentId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const payment = await resp.json();
    const order = pixOrders[String(paymentId)];

    if (payment.status === 'approved' && order && !order.paid) {
      order.paid = true;
      io.to(order.socketId).emit('pixApproved', { chips: order.chips, amount: order.amount });
    }
  } catch (err) {
    console.error('Erro Webhook Pix:', err.message);
  }
});

function generateRoomCode() {
  return Math.random().toString(36).substring(2, 6).toUpperCase();
}

function createDeck() {
  const deck = [];
  for (let i = 0; i <= 6; i++) {
    for (let j = i; j <= 6; j++) {
      deck.push({ a: i, b: j });
    }
  }
  return deck.sort(() => Math.random() - 0.5);
}

function willCloseGame(board, leftEnd, rightEnd, tile, side) {
  if (board.length === 0) return false;
  let newLeft = leftEnd;
  let newRight = rightEnd;
  if (side === 'left') {
    newLeft = (tile.a === leftEnd) ? tile.b : tile.a;
  } else {
    newRight = (tile.a === rightEnd) ? tile.b : tile.a;
  }
  if (newLeft !== newRight) return false;
  const targetNum = newLeft;
  let count = 1;
  for (const t of board) {
    if (t.a === targetNum || t.b === targetNum) count++;
  }
  return count >= 7;
}
function getValidMoves(room, seatIndex) {
  const hand = room.hands[seatIndex];
  let allMoves = [];
  hand.forEach((tile, idx) => {
    if (room.board.length === 0) {
      allMoves.push({ idx, tile, side: 'left', closes: false });
    } else {
      const fitLeft = tile.a === room.leftEnd || tile.b === room.leftEnd;
      const fitRight = tile.a === room.rightEnd || tile.b === room.rightEnd;
      if (fitLeft) {
        allMoves.push({ idx, tile, side: 'left', closes: willCloseGame(room.board, room.leftEnd, room.rightEnd, tile, 'left') });
      }
      if (fitRight && (room.leftEnd !== room.rightEnd || !fitLeft)) {
        allMoves.push({ idx, tile, side: 'right', closes: willCloseGame(room.board, room.leftEnd, room.rightEnd, tile, 'right') });
      }
    }
  });
  return allMoves;
}

function chooseBotMove(room, seatIndex) {
  const moves = getValidMoves(room, seatIndex);
  if (moves.length === 0) return null;
  const hand = room.hands[seatIndex];
  const suitCount = new Array(7).fill(0);
  hand.forEach(t => {
    suitCount[t.a]++;
    if (t.a !== t.b) suitCount[t.b]++;
  });

  const nextSeat = (seatIndex + 1) % 4;
  const nextPassed = (room.passedSuits && room.passedSuits[nextSeat]) ? room.passedSuits[nextSeat] : [];
  let bestMove = moves[0];
  let bestScore = -999;

  moves.forEach(m => {
    let score = (m.tile.a + m.tile.b) * 2;
    if (m.tile.a === m.tile.b) score += 12;
    if (m.closes) score -= 50;

    let exposed = m.tile.a;
    if (room.board.length > 0) {
      const targetEnd = m.side === 'left' ? room.leftEnd : room.rightEnd;
      exposed = (m.tile.a === targetEnd) ? m.tile.b : m.tile.a;
    }
    score += suitCount[exposed] * 5;
    if (nextPassed.includes(exposed)) score += 20;

    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
    }
  });
  return bestMove;
}

function clearTurnTimer(room) {
  if (room && room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
}

function clearLobbyTimer(room) {
  if (room && room.lobbyTimer) {
    clearTimeout(room.lobbyTimer);
    room.lobbyTimer = null;
  }
}

function fillBotsAndStart(roomCode) {
  const room = rooms[roomCode];
  if (!room || room.started) return;
  clearLobbyTimer(room);
  room.waitDeadline = 0;
  const botAvatars = ['🤠', '🧐', '🤖', '🦊'];
  for (let i = 0; i < 4; i++) {
    if (room.players[i] === null) {
      room.players[i] = { name: 'Bot ' + (i + 1), insta: '', avatar: botAvatars[i], isVip: false, socketId: null, isBot: true };
    }
  }
  startRound(roomCode);
}
function scheduleTurnTimer(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.started) return;
  clearTurnTimer(room);

  const seat = room.currentTurn;
  room.turnDeadline = Date.now() + 60000;

  room.turnTimer = setTimeout(() => {
    const r = rooms[roomCode];
    if (!r || !r.started || r.currentTurn !== seat) return;
    const moves = getValidMoves(r, seat);
    if (moves.length === 0) {
      processPass(roomCode, seat);
    } else {
      const randomMove = moves[Math.floor(Math.random() * moves.length)];
      const p = r.players[seat];
      if (p && p.socketId) {
        io.to(p.socketId).emit('emojiBlast', { from: 'Mesa', emoji: 'Tempo esgotado! Jogada automática.' });
      }
      processMove(roomCode, seat, randomMove.idx, randomMove.side);
    }
  }, 60200);
}

function broadcastRoomState(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  room.players.forEach((p, seatIndex) => {
    if (p && p.socketId) {
      io.to(p.socketId).emit('gameState', {
        roomCode,
        players: room.players.map((pl, idx) => ({
          name: pl ? pl.name : 'Aguardando...',
          insta: pl ? pl.insta : '',
          avatar: pl ? pl.avatar : '😎',
          isVip: pl ? pl.isVip : false,
          chips: room.chips[idx],
          wins: room.wins[idx],
          tileCount: room.hands[idx] ? room.hands[idx].length : 0,
          isBot: pl ? pl.isBot : false,
          isEmpty: !pl
        })),
        mySeat: seatIndex,
        myHand: room.hands[seatIndex] || [],
        board: room.board,
        centerIndex: room.centerIndex,
        currentTurn: room.currentTurn,
        turnDeadline: room.turnDeadline || 0,
        waitDeadline: room.waitDeadline || 0,
        status: room.status,
        started: room.started,
        roundEnded: room.roundEnded,
        roundSummary: room.roundSummary,
        config: room.config
      });
    }
  });
}

function startRound(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  clearTurnTimer(room);
  const deck = createDeck();
  room.board = [];
  room.centerIndex = 0;
  room.leftEnd = null;
  room.rightEnd = null;
  room.consecutivePasses = 0;
  room.passedSuits = [[], [], [], []];
  room.started = true;
  room.roundEnded = false;
  room.roundSummary = '';
  for (let i = 0; i < 4; i++) {
    if (room.chips[i] <= 0) room.chips[i] = 100;
    room.hands[i] = deck.slice(i * 7, (i + 1) * 7);
  }
  let starter = room.lastWinner !== null ? room.lastWinner : 0;
  if (room.lastWinner === null) {
    for (let i = 0; i < 4; i++) {
      if (room.hands[i].some(t => t.a === 6 && t.b === 6)) {
        starter = i;
        break;
      }
    }
  }
  room.currentTurn = starter;
  const p = room.players[starter];
  room.status = p.isBot ? (p.name + ' pensando...') : ('Sua vez de sair!');
  scheduleTurnTimer(roomCode);
  broadcastRoomState(roomCode);
  checkBotTurn(roomCode);
}

function checkBotTurn(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.started) return;
  const currentPlayer = room.players[room.currentTurn];
  if (!currentPlayer || !currentPlayer.isBot) return;

  setTimeout(() => {
    const r = rooms[roomCode];
    if (!r || !r.started || r.currentTurn !== room.currentTurn) return;
    const move = chooseBotMove(r, r.currentTurn);
    if (move) {
      processMove(roomCode, r.currentTurn, move.idx, move.side);
    } else {
      processPass(roomCode, r.currentTurn);
    }
  }, 1500);
}

