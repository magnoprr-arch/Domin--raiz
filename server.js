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
