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
