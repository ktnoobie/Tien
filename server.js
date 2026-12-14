// Backend tự động xác nhận chuyển khoản qua SePay Webhook + VietQR (không cần cài thư viện ngoài)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const SEPAY_API_KEY = process.env.SEPAY_API_KEY || 'THAY_BANG_API_KEY_SEPAY_CUA_BAN';
const BANK_ID = process.env.BANK_ID || 'MB'; // Vd: MB, VCB, ACB, TPB, BIDV...
const ACCOUNT_NO = process.env.ACCOUNT_NO || '0123456789'; // Số tài khoản nhận tiền
const ACCOUNT_NAME = process.env.ACCOUNT_NAME || 'NGUYEN VAN A'; // Tên chủ TK (không dấu)
const MIN_AMOUNT = Number(process.env.MIN_AMOUNT || 10000); // Số tiền tối thiểu (VNĐ)
const SECRET_SALT = process.env.SECRET_SALT || 'gemini-pro-hoa-von-2026';

const DB_FILE = path.join(__dirname, 'orders.json');

function loadOrders() {
  try {
    if (fs.existsSync(DB_FILE)) {
      return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('Lỗi đọc orders.json:', err.message);
  }
  return {};
}

function saveOrders(orders) {
  fs.writeFileSync(DB_FILE, JSON.stringify(orders, null, 2), 'utf8');
}

const orders = loadOrders();

function generateOrderCode() {
  return 'QP' + crypto.randomBytes(3).toString('hex').toUpperCase(); // VD: QP8A3F21
}

function generateUnlockCode(orderCode) {
  const hash = crypto
    .createHmac('sha256', SECRET_SALT)
    .update(orderCode)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `VIP-${hash}`;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  const url = new URL(req.url, `http://${req.headers.host}`);

  // 1. Tạo phiên donate mới kèm link ảnh VietQR động
  if (req.method === 'POST' && url.pathname === '/api/create-order') {
    const orderCode = generateOrderCode();
    orders[orderCode] = {
      orderCode,
      amount: MIN_AMOUNT,
      paid: false,
      unlockCode: null,
      createdAt: new Date().toISOString(),
      paidAt: null
    };
    saveOrders(orders);

    const qrUrl =
      `https://img.vietqr.io/image/${encodeURIComponent(BANK_ID)}-${encodeURIComponent(ACCOUNT_NO)}-compact2.png` +
      `?amount=${MIN_AMOUNT}&addInfo=${encodeURIComponent(orderCode)}&accountName=${encodeURIComponent(ACCOUNT_NAME)}`;

    return sendJson(res, 200, {
      orderCode,
      amount: MIN_AMOUNT,
      qrUrl
    });
  }

  // 2. Frontend kiểm tra xem đơn đã được thanh toán chưa
  if (req.method === 'GET' && url.pathname === '/api/check-order') {
    const code = (url.searchParams.get('code') || '').trim().toUpperCase();
    const order = orders[code];
    if (!order) {
      return sendJson(res, 404, { error: 'Không tìm thấy mã đơn' });
    }
    return sendJson(res, 200, {
      orderCode: order.orderCode,
      paid: order.paid,
      unlockCode: order.paid ? order.unlockCode : null
    });
  }

  // 3. Xác thực mã mở khóa (khi người dùng đổi máy hoặc nhập lại mã đã cấp)
  if (req.method === 'POST' && url.pathname === '/api/verify-code') {
    try {
      const { code } = await readBody(req);
      const clean = (code || '').trim().toUpperCase();
      const matched = Object.values(orders).find(o => o.paid && o.unlockCode === clean);
      return sendJson(res, 200, { valid: Boolean(matched) });
    } catch {
      return sendJson(res, 400, { valid: false });
    }
  }

  // 4. Webhook nhận thông báo giao dịch từ SePay
  if (req.method === 'POST' && url.pathname === '/api/sepay-webhook') {
    const auth = req.headers['authorization'] || '';
    if (auth !== `Apikey ${SEPAY_API_KEY}`) {
      return sendJson(res, 401, { success: false, message: 'Unauthorized' });
    }

    try {
      const data = await readBody(req);
      // Chỉ xử lý giao dịch tiền VÀO
      if (data.transferType !== 'in') {
        return sendJson(res, 200, { success: true, ignored: 'not incoming transfer' });
      }

      const rawText = `${data.code || ''} ${data.content || ''}`.toUpperCase();
      const match = rawText.match(/QP[A-F0-9]{6}/);
      if (!match) {
        return sendJson(res, 200, { success: true, ignored: 'no order code found' });
      }

      const orderCode = match[0];
      const order = orders[orderCode];
      if (!order) {
        return sendJson(res, 200, { success: true, ignored: 'unknown order code' });
      }

      const amount = Number(data.transferAmount || 0);
      if (amount < order.amount) {
        return sendJson(res, 200, { success: true, ignored: 'amount too low' });
      }

      order.paid = true;
      order.paidAt = new Date().toISOString();
      order.unlockCode = generateUnlockCode(orderCode);
      saveOrders(orders);

      return sendJson(res, 200, { success: true, orderCode, unlockCode: order.unlockCode });
    } catch (err) {
      return sendJson(res, 400, { success: false, message: err.message });
    }
  }

  sendJson(res, 200, { ok: true, service: 'Quoc Phong Donate Webhook' });
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
