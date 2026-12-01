const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const NODE_ENV = process.env.NODE_ENV || 'development';
const ROUTER_KEY_PEPPER = process.env.ROUTER_KEY_PEPPER || '';
const OPENNDS_FAS_KEY = process.env.OPENNDS_FAS_KEY || '';
const FAS_UPLOAD_RATE = Number(process.env.OPENNDS_UPLOAD_RATE_KBPS || 7000);
const FAS_DOWNLOAD_RATE = Number(process.env.OPENNDS_DOWNLOAD_RATE_KBPS || 7000);
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
let telegramOffset = 0;
let telegramPollRunning = false;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY');
  process.exit(1);
}
if (!ADMIN_USERNAME || !ADMIN_PASSWORD || !SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error('Set ADMIN_USERNAME, ADMIN_PASSWORD and SESSION_SECRET (at least 32 characters).');
  process.exit(1);
}
if (ADMIN_PASSWORD.length < 12) {
  console.error('ADMIN_PASSWORD must be at least 12 characters.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const fallbackPackages = [
  { id: '1h', name: '১ ঘণ্টা', minutes: 60, price: 5 },
  { id: '3h', name: '৩ ঘণ্টা', minutes: 180, price: 11 },
  { id: '1d', name: '১ দিন', minutes: 1440, price: 21 },
  { id: '15d', name: '১৫ দিন', minutes: 21600, price: 61 },
  { id: '28d', name: '২৮ দিন', minutes: 40320, price: 101 },
  { id: '45d', name: '৪৫ দিন', minutes: 64800, price: 151 }
];

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...extraHeaders
  });
  res.end(status === 204 ? '' : JSON.stringify(body));
}
function html(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
  });
  res.end(body);
}
function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (Buffer.byteLength(raw) > maxBytes) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch {
        // Heartbeat payloads contain only model/firmware/uptime; retain a short preview
        // so malformed legacy connector requests can be diagnosed without logging secrets.
        if (new URL(req.url, 'http://localhost').pathname === '/api/router/v1/heartbeat') {
          req._hgHeartbeatPreview = raw.slice(0, 180).replace(/[\r\n\t]/g, ' ');
        }
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function cookieValue(req, name) {
  const header = req.headers.cookie || '';
  const item = header.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : '';
}
function makeSessionCookie(token, maxAge) {
  const secure = NODE_ENV === 'production' ? '; Secure' : '';
  return `hg_admin=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}
function getSession(req) {
  const token = cookieValue(req, 'hg_admin');
  if (!token) return null;
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}
function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  try { return new URL(origin).host === host; } catch { return false; }
}
function requireAdmin(req, res) {
  if (!requireSameOrigin(req)) {
    json(res, 403, { success: false, message: 'Invalid request origin' });
    return false;
  }
  if (!getSession(req)) {
    json(res, 401, { success: false, message: 'অনুগ্রহ করে Admin Login করুন' });
    return false;
  }
  return true;
}
function createId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}
function createVoucherCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}
function formatCustomer(r) {
  return r ? {
    customerId: r.customer_id, deviceId: r.device_id, name: r.name,
    phone: r.mobile, deviceModel: r.device_model || '', createdAt: r.created_at
  } : null;
}
function formatPayment(r) {
  return r ? {
    paymentId: r.payment_id, deviceId: r.device_id,
    package: { id: r.package_id, name: r.package_name, minutes: r.minutes, price: r.price },
    transactionId: r.transaction_id, customerRegistered: !!r.customer_registered,
    status: r.status, createdAt: r.created_at,
    approvedAt: r.approved_at || null, rejectedAt: r.rejected_at || null
  } : null;
}
function formatVoucher(r) {
  return r ? {
    voucherCode: r.voucher_code, paymentId: r.payment_id, deviceId: r.device_id,
    package: { id: r.package_id, name: r.package_name, minutes: r.minutes, price: Number(r.price || 0) },
    status: r.status, createdAt: r.created_at,
    activatedAt: r.activated_at || null, expiresAt: r.expires_at || null
  } : null;
}
async function telegram(method, payload = {}) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000)
    });
    let data;
    try { data = await response.json(); }
    catch (error) {
      console.error(`Telegram API ${method}: non-JSON response; HTTP ${response.status}; ${error.message}`);
      return null;
    }
    if (!response.ok || !data.ok) {
      console.error(`Telegram API ${method}: HTTP ${response.status}; code=${data.error_code || 'unknown'}; description=${String(data.description || 'unknown').slice(0, 240)}`);
      return null;
    }
    return data.result;
  } catch (error) {
    const cause = error.cause || {};
    console.error(`Telegram API ${method}: ${error.message}; cause=${cause.code || cause.name || 'unknown'}; syscall=${cause.syscall || 'n/a'}; host=${cause.hostname || 'n/a'}`);
    return null;
  }
}
async function sendTelegramMessage(message, replyMarkup = null) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return null;
  const payload = { chat_id: TELEGRAM_CHAT_ID, text: message, parse_mode: 'HTML' };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegram('sendMessage', payload);
}
async function dbOne(table, query) {
  const result = await query;
  if (result.error) throw result.error;
  return result.data;
}
async function createVoucherForPayment(payment) {
  const existing = await dbOne('vouchers',
    supabase.from('vouchers').select('*').eq('payment_id', payment.payment_id).maybeSingle());
  if (existing) return existing;

  for (let attempt = 0; attempt < 8; attempt++) {
    const row = {
      voucher_code: createVoucherCode(),
      payment_id: payment.payment_id,
      device_id: payment.device_id,
      package_id: payment.package_id,
      package_name: payment.package_name,
      minutes: payment.minutes,
      price: Number(payment.price || 0),
      status: 'ACTIVE'
    };
    const { data, error } = await supabase.from('vouchers').insert(row).select().single();
    if (!error) return data;
    if (error.code !== '23505') throw error;
  }
  throw new Error('Unique voucher code generation failed');
}
async function processPaymentDecision(paymentId, action) {
  if (!['APPROVE', 'REJECT'].includes(action)) throw new Error('Invalid action');
  const payment = await dbOne('payments',
    supabase.from('payments').select('*').eq('payment_id', paymentId).maybeSingle());
  if (!payment) return { status: 404, body: { success: false, message: 'Payment পাওয়া যায়নি' } };

  if (payment.status === 'APPROVED') {
    const voucher = await dbOne('vouchers',
      supabase.from('vouchers').select('*').eq('payment_id', paymentId).maybeSingle());
    return { status: 200, body: { success: true, message: 'Payment আগেই approve হয়েছে', payment: formatPayment(payment), voucher: formatVoucher(voucher) } };
  }
  if (payment.status === 'REJECTED') {
    if (action === 'REJECT') return { status: 200, body: { success: true, message: 'Payment আগেই reject হয়েছে', payment: formatPayment(payment) } };
    return { status: 409, body: { success: false, message: 'Rejected payment সরাসরি approve করা যাবে না' } };
  }

  if (action === 'APPROVE') {
    const customer = await dbOne('customers',
      supabase.from('customers').select('id').eq('device_id', payment.device_id).maybeSingle());
    if (!customer) return { status: 400, body: { success: false, message: 'Customer registration সম্পন্ন হয়নি' } };

    const voucher = await createVoucherForPayment(payment);
    const { data: updated, error } = await supabase.from('payments')
      .update({ status: 'APPROVED', approved_at: new Date().toISOString(), rejected_at: null, customer_registered: true })
      .eq('payment_id', paymentId).eq('status', 'PENDING').select().maybeSingle();
    if (error) throw error;
    const finalPayment = updated || await dbOne('payments',
      supabase.from('payments').select('*').eq('payment_id', paymentId).single());
    return { status: 200, body: { success: true, message: 'Payment approve হয়েছে এবং voucher তৈরি হয়েছে', payment: formatPayment(finalPayment), voucher: formatVoucher(voucher) } };
  }

  const { data: updated, error } = await supabase.from('payments')
    .update({ status: 'REJECTED', rejected_at: new Date().toISOString() })
    .eq('payment_id', paymentId).eq('status', 'PENDING').select().maybeSingle();
  if (error) throw error;
  const finalPayment = updated || await dbOne('payments',
    supabase.from('payments').select('*').eq('payment_id', paymentId).single());
  return { status: 200, body: { success: true, message: 'Payment reject করা হয়েছে', payment: formatPayment(finalPayment) } };
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
async function adminAllData() {
  const [payRes, custRes, vouchRes, pkgRes] = await Promise.all([
    supabase.from('payments').select('*').order('created_at', { ascending: false }).limit(500),
    supabase.from('customers').select('*').order('created_at', { ascending: false }).limit(500),
    supabase.from('vouchers').select('*').order('created_at', { ascending: false }).limit(1000),
    supabase.from('packages').select('*').order('price', { ascending: true })
  ]);
  for (const r of [payRes, custRes, vouchRes, pkgRes]) if (r.error) throw r.error;
  const payments = payRes.data || [], customers = custRes.data || [];
  const vouchers = vouchRes.data || [], packages = pkgRes.data || [];
  const now = new Date();
  const approved = payments.filter(p => p.status === 'APPROVED');
  // Paid vouchers earn on payment approval. Manual vouchers earn only once on first activation.
  const manualActivated = vouchers.filter(v => String(v.payment_id || '').startsWith('MANUAL-') && v.activated_at && ['USED','EXPIRED'].includes(String(v.status || '').toUpperCase()));
  const incomeRows = [
    ...approved.map(p => ({ kind: 'PAYMENT', paymentId: p.payment_id, deviceId: p.device_id, package: {name:p.package_name, price:Number(p.price||0)}, status:'APPROVED', createdAt:p.approved_at || p.created_at, approvedAt:p.approved_at || p.created_at })),
    ...manualActivated.map(v => ({ kind:'MANUAL_VOUCHER', paymentId:v.payment_id, voucherCode:v.voucher_code, deviceId:v.device_id, package:{name:v.package_name,price:Number(v.price||0)}, status:'ACTIVATED', createdAt:v.activated_at, approvedAt:v.activated_at, activatedAt:v.activated_at }))
  ];
  const inMonth = incomeRows.filter(x => { const d=new Date(x.createdAt); return d.getMonth()===now.getMonth() && d.getFullYear()===now.getFullYear(); });
  const today = incomeRows.filter(x => new Date(x.createdAt).toDateString()===now.toDateString());
  const activeDeviceIds = new Set(vouchers.filter(v => ['USED','ACTIVE'].includes(String(v.status||'').toUpperCase()) && v.activated_at && (!v.expires_at || new Date(v.expires_at)>now) && v.device_id).map(v=>String(v.device_id).toLowerCase()));
  const activeCustomers = customers.filter(c => activeDeviceIds.has(String(c.device_id||'').toLowerCase()));
  return {
    success: true,
    stats: {
      pending: payments.filter(p => p.status === 'PENDING').length,
      approved: approved.length,
      rejected: payments.filter(p => p.status === 'REJECTED').length,
      totalCustomers: activeCustomers.length, activeCustomers: activeCustomers.length,
      totalVouchers: vouchers.length,
      unusedVouchers: vouchers.filter(v => v.status === 'ACTIVE' && !v.activated_at).length,
      usedVouchers: vouchers.filter(v => v.status === 'USED').length,
      expiredVouchers: vouchers.filter(v => v.status === 'EXPIRED').length,
      monthlyIncome: inMonth.reduce((n, x) => n + Number(x.package.price || 0), 0),
      todayIncome: today.reduce((n, x) => n + Number(x.package.price || 0), 0),
      totalIncome: incomeRows.reduce((n, x) => n + Number(x.package.price || 0), 0)
    },
    payments: payments.map(formatPayment), incomeRows,
    customers: activeCustomers.map(c => ({ ...formatCustomer(c), packages: vouchers.filter(v => v.device_id && String(v.device_id).toLowerCase() === String(c.device_id || '').toLowerCase()).map(formatVoucher) })),
    vouchers: vouchers.map(formatVoucher),
    packages: packages.length ? packages : fallbackPackages.map(p => ({ ...p, is_active: true }))
  };
}

async function pollTelegram() {
  if (!TELEGRAM_BOT_TOKEN || telegramPollRunning) return;
  telegramPollRunning = true;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${telegramOffset + 1}&timeout=15&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D`, { signal: AbortSignal.timeout(20000) });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      console.error(`Telegram polling API: HTTP ${response.status}; code=${data.error_code || 'unknown'}; description=${String(data.description || 'unknown').slice(0, 240)}`);
    }
    if (data.ok && Array.isArray(data.result)) {
      for (const update of data.result) {
        telegramOffset = Math.max(telegramOffset, update.update_id);
        if (update.callback_query) {
          const cb = update.callback_query;
          const [action, paymentId] = String(cb.data || '').split(':');
          if (['APPROVE', 'REJECT'].includes(action) && paymentId && String(cb.from?.id) && cb.message?.chat?.id) {
            const allowedChat = String(cb.message.chat.id) === String(TELEGRAM_CHAT_ID);
            if (!allowedChat) {
              await telegram('answerCallbackQuery', { callback_query_id: cb.id, text: 'অনুমোদিত Admin Chat নয়', show_alert: true });
              continue;
            }
            const result = await processPaymentDecision(paymentId, action);
            const msg = result.body.success
              ? (action === 'APPROVE' ? `অনুমোদিত! Voucher: ${result.body.voucher?.voucherCode || ''}` : 'Payment reject হয়েছে')
              : result.body.message;
            await telegram('answerCallbackQuery', { callback_query_id: cb.id, text: msg, show_alert: true });
          }
        }
        if (update.message?.reply_to_message?.message_id && update.message?.text) {
          const original = await supabase.from('chat_messages').select('device_id')
            .eq('telegram_msg_id', update.message.reply_to_message.message_id).maybeSingle();
          if (original.data?.device_id) {
            await supabase.from('chat_messages').insert({
              device_id: original.data.device_id, sender: 'ADMIN', message: update.message.text.slice(0, 2000)
            });
          }
        }
      }
    }
  } catch (error) {
    const cause = error.cause || {};
    console.error(`Telegram polling: ${error.message}; cause=${cause.code || cause.name || 'unknown'}; syscall=${cause.syscall || 'n/a'}; host=${cause.hostname || 'n/a'}`);
  } finally {
    telegramPollRunning = false;
    setTimeout(pollTelegram, 3000);
  }
}


function routerKeyHash(token) {
  return crypto.createHash('sha256').update(`${ROUTER_KEY_PEPPER}:${token}`).digest('hex');
}
async function authenticateRouter(req) {
  if (!ROUTER_KEY_PEPPER || ROUTER_KEY_PEPPER.length < 32) return null;
  const match = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]{40,100})$/);
  if (!match) return null;
  const keyHash = routerKeyHash(match[1]);
  const result = await supabase.from('routers').select('id,router_id,name,is_active')
    .eq('api_key_hash', keyHash).eq('is_active', true).maybeSingle();
  if (result.error) throw result.error;
  return result.data || null;
}

function parseFasPayload(encoded) {
  let decoded;
  try { decoded = Buffer.from(String(encoded || ''), 'base64').toString('utf8'); } catch { return null; }
  if (!decoded || decoded.length > 12000) return null;
  const out = {};
  for (const item of decoded.split(', ')) {
    const i = item.indexOf('=');
    if (i > 0) out[item.slice(0, i).trim()] = item.slice(i + 1).trim();
  }
  return out;
}
function fasTicket(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', OPENNDS_FAS_KEY).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyFasTicket(ticket) {
  if (!OPENNDS_FAS_KEY || OPENNDS_FAS_KEY.length < 32) return null;
  const parts = String(ticket || '').split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', OPENNDS_FAS_KEY).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!p.exp || p.exp < Date.now() || !p.routerId || !p.gatewayHash || !p.rhid || !p.deviceId) return null;
    return p;
  } catch { return null; }
}
function fasAuthList(rows) {
  return ['*', ...rows.map(r => encodeURIComponent(r.auth_line))].join(' ');
}
async function handleFasAuthmon(url, res) {
  const action = String(url.searchParams.get('auth_get') || '');
  const gatewayHash = String(url.searchParams.get('gatewayhash') || '');
  if (!/^[a-f0-9]{64}$/i.test(gatewayHash)) return res.end('');
  if (action === 'deauthed' || action === 'custom') return res.end('ack');
  if (action === 'clear') {
    const d = await supabase.from('router_fas_auth_queue').delete().eq('gateway_hash', gatewayHash);
    if (d.error) throw d.error;
    return res.end('ack');
  }
  if (action === 'view') {
    const payload = String(url.searchParams.get('payload') || '');
    let ack = '';
    try { ack = Buffer.from(payload, 'base64').toString('utf8'); } catch {}
    if (ack && ack !== 'none') {
      const accepted = ack.split(/\r?\n/).map(x => x.replace(/^\*\s*/, '').trim()).filter(Boolean);
      for (const item of accepted) {
        let line = item;
        try { line = decodeURIComponent(item); } catch {}
        const rhid = line.split(/\s+/)[0];
        if (/^[a-f0-9]{64}$/i.test(rhid)) {
          const d = await supabase.from('router_fas_auth_queue').delete().eq('gateway_hash', gatewayHash).eq('rhid', rhid);
          if (d.error) throw d.error;
        }
      }
      return res.end('ack');
    }
  } else if (action !== 'list') {
    return res.end('');
  }
  const q = await supabase.from('router_fas_auth_queue').select('rhid,auth_line').eq('gateway_hash', gatewayHash).order('created_at', { ascending: true }).limit(100);
  if (q.error) throw q.error;
  const result = fasAuthList(q.data || []);
  if (action === 'list' && q.data?.length) {
    const d = await supabase.from('router_fas_auth_queue').delete().eq('gateway_hash', gatewayHash);
    if (d.error) throw d.error;
  }
  return res.end(result);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && p === '/health') {
      return json(res, 200, { success: true, service: 'helmet-gallery-v2', time: new Date().toISOString() });
    }

    // Remote openNDS FAS (secure level 4 / HTTPS + Authmon).
    if (req.method === 'GET' && p === '/nds/fas-hid-https') {
      if (url.searchParams.has('auth_get')) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return await handleFasAuthmon(url, res);
      }
      if (!OPENNDS_FAS_KEY || OPENNDS_FAS_KEY.length < 32)
        return json(res, 503, { success: false, message: 'OPENNDS_FAS_KEY is not configured' });
      const nds = parseFasPayload(url.searchParams.get('fas'));
      const mac = String(nds?.clientmac || '').trim().toLowerCase();
      const gatewayName = String(nds?.gatewayname || '').trim();
      // Level 4 does not include fas_custom_parameters_list. Recover the
      // router identity from the configured gatewayname suffix instead.
      const routerIdFromGateway = gatewayName.match(/(?:^|\s)(HG-[A-F0-9]{12})(?:$|\s)/i)?.[1] || '';
      const routerId = String(nds?.router_id || routerIdFromGateway).trim().toUpperCase();
      const hid = String(nds?.hid || '').trim();
      if (!nds || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || !/^HG-[A-F0-9]{12}$/.test(routerId) || !gatewayName || !/^[a-f0-9]{64}$/i.test(hid))
        return json(res, 400, { success: false, message: 'Invalid OpenNDS FAS request' });
      const router = await supabase.from('routers').select('router_id,name,is_active').eq('router_id', routerId).eq('is_active', true).maybeSingle();
      if (router.error) throw router.error;
      if (!router.data) return json(res, 403, { success: false, message: 'Router is inactive or unknown' });
      const gatewayHash = crypto.createHash('sha256').update(gatewayName.trim()).digest('hex');
      const mapping = await supabase.from('router_fas_gateways').upsert({
        gateway_hash: gatewayHash, router_id: routerId, updated_at: new Date().toISOString()
      }, { onConflict: 'gateway_hash' });
      if (mapping.error) throw mapping.error;
      const rhid = crypto.createHash('sha256').update(hid + OPENNDS_FAS_KEY).digest('hex');
      const ticket = fasTicket({
        routerId, gatewayHash, rhid, deviceId: mac.toUpperCase(),
        gatewayName, exp: Date.now() + 3 * 60 * 60 * 1000
      });
      const portalFile = await fs.promises.readFile(path.join(__dirname, 'portal.html'), 'utf8');
      const context = { clientMac: mac, routerName: router.data.name || gatewayName, fasTicket: ticket };
      const injection = `<script>window.HG_FAS_CONTEXT=${JSON.stringify(context).replace(/</g, '\\u003c')};</script>\n`;
      const page = portalFile.replace('<script>\nconst urlParams', injection + '<script>\nconst urlParams');
      if (page === portalFile) return json(res, 500, { success: false, message: 'Cloud portal bootstrap point missing' });
      return html(res, 200, page);
    }

    if (req.method === 'POST' && p === '/api/fas/authorize') {
      const body = await readBody(req, 12 * 1024);
      const ticket = verifyFasTicket(body.fasTicket);
      if (!ticket) return json(res, 401, { success: false, message: 'FAS session expired. Reconnect to Wi-Fi.' });
      const code = String(body.voucherCode || '').trim().toUpperCase();
      const deviceId = String(body.deviceId || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{4,32}$/.test(code) || deviceId !== ticket.deviceId)
        return json(res, 400, { success: false, message: 'Voucher or device validation failed' });
      const vres = await supabase.from('vouchers').select('voucher_code,device_id,status,activated_at,expires_at,minutes')
        .eq('voucher_code', code).maybeSingle();
      if (vres.error) throw vres.error;
      const voucher = vres.data;
      if (!voucher || String(voucher.device_id || '').toUpperCase() !== deviceId || voucher.status !== 'USED' || !voucher.activated_at || !voucher.expires_at)
        return json(res, 403, { success: false, message: 'Voucher is not active for this device' });
      const remaining = Math.floor((new Date(voucher.expires_at).getTime() - Date.now()) / 1000);
      if (!Number.isFinite(remaining) || remaining <= 0)
        return json(res, 403, { success: false, message: 'Voucher expired' });
      const sessionMinutes = Math.floor(remaining / 60);
      if (sessionMinutes < 1) return json(res, 403, { success: false, message: 'Voucher has less than one minute remaining' });
      const routerCheck = await supabase.from('routers').select('router_id').eq('router_id', ticket.routerId).eq('is_active', true).maybeSingle();
      if (routerCheck.error) throw routerCheck.error;
      if (!routerCheck.data) return json(res, 403, { success: false, message: 'Router is inactive' });
      const custom = Buffer.from('cloud_fas=1').toString('base64');
      const authLine = `${ticket.rhid} ${sessionMinutes} ${Number.isFinite(FAS_UPLOAD_RATE) ? FAS_UPLOAD_RATE : 7000} ${Number.isFinite(FAS_DOWNLOAD_RATE) ? FAS_DOWNLOAD_RATE : 7000} 0 0 ${custom}`;
      const inserted = await supabase.from('router_fas_auth_queue').upsert({
        gateway_hash: ticket.gatewayHash, router_id: ticket.routerId,
        rhid: ticket.rhid, auth_line: authLine, created_at: new Date().toISOString()
      }, { onConflict: 'gateway_hash,rhid' }).select('rhid').single();
      if (inserted.error) throw inserted.error;
      return json(res, 200, { success: true, message: 'Cloud approval accepted. Internet access is being enabled.', sessionMinutes });
    }
    // Router connector API: per-router bearer key; no Supabase credentials on device.
    if (req.method === 'POST' && p === '/api/router/v1/heartbeat') {
      const router = await authenticateRouter(req);
      if (!router) return json(res, 401, { success: false, message: 'Router authentication failed' });
      const body = await readBody(req, 16 * 1024);
      const firmware = String(body.firmware || '').slice(0, 80);
      const model = String(body.model || '').slice(0, 120);
      const uptime = Number(body.uptime);
      const update = await supabase.from('routers').update({
        last_seen_at: new Date().toISOString(), status: 'ONLINE',
        firmware: firmware || null, model: model || null,
        uptime_seconds: Number.isFinite(uptime) && uptime >= 0 ? Math.floor(uptime) : null,
        last_ip: String(req.socket.remoteAddress || '').slice(0, 64)
      }).eq('id', router.id).select('router_id,name,last_seen_at,status').single();
      if (update.error) throw update.error;
      return json(res, 200, { success: true, router: update.data, serverTime: new Date().toISOString() });
    }

    if (req.method === 'GET' && p === '/api/router/v1/commands') {
      const router=await authenticateRouter(req);
      if(!router) return json(res,401,{success:false,message:'Router authentication failed'});
      const pending=await supabase.from('router_commands').select('id,command_type,payload').eq('router_id',router.router_id).eq('status','PENDING').order('created_at',{ascending:true}).limit(1).maybeSingle();
      if(pending.error) throw pending.error;
      if(!pending.data) return json(res,200,{success:true,command:null});
      const claim=await supabase.from('router_commands').update({status:'RUNNING',updated_at:new Date().toISOString()}).eq('id',pending.data.id).eq('status','PENDING').select('id,command_type,payload').maybeSingle();
      if(claim.error) throw claim.error;
      return json(res,200,{success:true,command:claim.data||null});
    }
    if (req.method === 'POST' && p.startsWith('/api/router/v1/commands/') && p.endsWith('/result')) {
      const router=await authenticateRouter(req);
      if(!router) return json(res,401,{success:false,message:'Router authentication failed'});
      const id=p.split('/')[5]; const body=await readBody(req,8192);
      const status=body.success===true?'SUCCEEDED':'FAILED';
      const result=await supabase.from('router_commands').update({status,result:{message:String(body.message||'').slice(0,300),details:body.details||{}},updated_at:new Date().toISOString()}).eq('id',id).eq('router_id',router.router_id).eq('status','RUNNING').select('id,status').maybeSingle();
      if(result.error) throw result.error;
      if(!result.data) return json(res,404,{success:false,message:'Command পাওয়া যায়নি'});
      return json(res,200,{success:true,command:result.data});
    }
    if (req.method === 'POST' && p === '/api/router/v1/telemetry') {
      const router = await authenticateRouter(req);
      if (!router) return json(res, 401, { success: false, message: 'Router authentication failed' });
      const body = await readBody(req, 64 * 1024);
      const n = (v, max = 1e12) => { const x = Number(v); return Number.isFinite(x) && x >= 0 && x <= max ? x : null; };
      const cleanText = (v, max = 100) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);
      const clients = Array.isArray(body.clients) ? body.clients.slice(0, 256).map(c => ({
        ip: cleanText(c.ip, 45), mac: cleanText(c.mac, 17).toLowerCase(),
        client_type: cleanText(c.client_type, 32), state: cleanText(c.state, 32),
        session_start: cleanText(c.session_start, 64), session_end: cleanText(c.session_end, 64),
        download_kb: n(c.download_kb, 1e12), upload_kb: n(c.upload_kb, 1e12)
      })).filter(c => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(c.mac)) : [];
      const telemetry = {
        cpu_percent: n(body.cpu_percent, 100), memory_percent: n(body.memory_percent, 100),
        memory_used_mb: n(body.memory_used_mb, 1e7), memory_total_mb: n(body.memory_total_mb, 1e7),
        connected_clients: clients.length, uptime_seconds: n(body.uptime_seconds, 1e10),
        rx_kbps: n(body.rx_kbps, 1e9), tx_kbps: n(body.tx_kbps, 1e9),
        wan_status: cleanText(body.wan_status, 160), wireless_summary: cleanText(body.wireless_summary, 320),
        clients, updated_at: new Date().toISOString()
      };
      const update = await supabase.from('routers').update({ telemetry, last_seen_at: telemetry.updated_at, status: 'ONLINE' })
        .eq('id', router.id).select('router_id,last_seen_at,status').single();
      if (update.error) throw update.error;
      return json(res, 200, { success: true, telemetryAt: telemetry.updated_at });
    }

    // Router-side OpenNDS authorization bridge. This reuses the existing vouchers table;
    // it does not create a second voucher system or alter voucher ownership.
    if (req.method === 'POST' && p === '/api/router/v1/voucher/authorize') {
      const router = await authenticateRouter(req);
      if (!router) return json(res, 401, { success: false, message: 'Router authentication failed' });
      const body = await readBody(req, 8 * 1024);
      const code = String(body.voucherCode || '').trim().toUpperCase();
      const deviceId = String(body.deviceId || '').trim().toLowerCase();
      if (!/^[A-Z0-9_-]{4,32}$/.test(code) || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(deviceId)) {
        return json(res, 400, { success: false, message: 'Voucher code or client MAC invalid' });
      }
      const found = await supabase.from('vouchers')
        .select('voucher_code,device_id,status,activated_at,expires_at,minutes')
        .eq('voucher_code', code).maybeSingle();
      if (found.error) throw found.error;
      const v = found.data;
      if (!v) return json(res, 404, { success: false, message: 'Voucher not found' });
      if (String(v.device_id || '').trim().toLowerCase() !== deviceId) {
        return json(res, 403, { success: false, message: 'Voucher belongs to another device' });
      }
      if (v.status !== 'USED' || !v.activated_at || !v.expires_at) {
        return json(res, 403, { success: false, message: 'Voucher is not activated' });
      }
      const remaining = Math.floor((new Date(v.expires_at).getTime() - Date.now()) / 1000);
      if (!Number.isFinite(remaining) || remaining <= 0) {
        return json(res, 403, { success: false, message: 'Voucher expired' });
      }
      return json(res, 200, { success: true, sessionSeconds: remaining, expiresAt: v.expires_at, routerId: router.router_id });
    }

    if (req.method === 'GET' && p === '/logo.png') {
      return fs.readFile(path.join(__dirname, 'logo.png'), (err, data) =>
        err ? json(res, 404, { success: false }) : (res.writeHead(200, { 'Content-Type': 'image/png' }), res.end(data)));
    }
    if (req.method === 'GET' && p === '/bangla-qr.png') {
      return fs.readFile(path.join(__dirname, 'bangla-qr.png'), (err, data) =>
        err ? json(res, 404, { success: false }) : (res.writeHead(200, { 'Content-Type': 'image/png' }), res.end(data)));
    }
    if (req.method === 'GET' && p === '/portal') {
      return fs.readFile(path.join(__dirname, 'portal.html'), 'utf8', (err, data) =>
        err ? json(res, 500, { success: false, message: 'portal.html পাওয়া যায়নি' }) : html(res, 200, data));
    }
    if (req.method === 'GET' && p === '/') {
      return fs.readFile(path.join(__dirname, 'portal.html'), 'utf8', (err, data) =>
        err ? json(res, 500, { success: false, message: 'portal.html পাওয়া যায়নি' }) : html(res, 200, data));
    }
    if (req.method === 'GET' && p === '/admin') {
      return fs.readFile(path.join(__dirname, 'admin.html'), 'utf8', (err, data) =>
        err ? json(res, 500, { success: false, message: 'admin.html পাওয়া যায়নি' }) : html(res, 200, data));
    }

    if (req.method === 'POST' && p === '/api/admin/login') {
      if (!requireSameOrigin(req)) return json(res, 403, { success: false, message: 'Invalid request origin' });
      const ip = req.socket.remoteAddress || 'unknown';
      const attempt = loginAttempts.get(ip) || { count: 0, lockLevel: 0, until: 0 };
      if (attempt.until > Date.now()) {
        const remaining = Math.max(1, Math.ceil((attempt.until - Date.now()) / 60000));
        return json(res, 429, { success: false, message: `লগইন সাময়িক বন্ধ আছে। ${remaining} মিনিট পরে আবার চেষ্টা করুন।` });
      }
      if (attempt.until && attempt.until <= Date.now()) attempt.until = 0;
      const body = await readBody(req, 10 * 1024);
      const valid = safeEqual(body.username || '', ADMIN_USERNAME) && safeEqual(body.password || '', ADMIN_PASSWORD);
      if (!valid) {
        attempt.count += 1;
        if (attempt.count >= 3) {
          const lockMs = attempt.lockLevel === 0 ? 2 * 60 * 1000 : 10 * 60 * 1000;
          attempt.lockLevel = 1;
          attempt.count = 0;
          attempt.until = Date.now() + lockMs;
          loginAttempts.set(ip, attempt);
          return json(res, 429, { success: false, message: lockMs === 2 * 60 * 1000
            ? 'পরপর ৩ বার ভুল হয়েছে। নিরাপত্তার জন্য ২ মিনিট লগইন বন্ধ থাকবে।'
            : 'আবার পরপর ৩ বার ভুল হয়েছে। নিরাপত্তার জন্য ১০ মিনিট লগইন বন্ধ থাকবে।' });
        }
        loginAttempts.set(ip, attempt);
        const left = 3 - attempt.count;
        return json(res, 401, { success: false, message: `Username অথবা Password সঠিক নয়। আরও ${left} বার ভুল হলে ${attempt.lockLevel === 0 ? '২' : '১০'} মিনিটের জন্য লগইন বন্ধ হবে।` });
      }
      loginAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { username: ADMIN_USERNAME, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
      return json(res, 200, { success: true, username: ADMIN_USERNAME }, { 'Set-Cookie': makeSessionCookie(token, SESSION_TTL_MS / 1000) });
    }
    if (req.method === 'POST' && p === '/api/admin/logout') {
      const token = cookieValue(req, 'hg_admin');
      if (token) sessions.delete(token);
      return json(res, 200, { success: true }, { 'Set-Cookie': makeSessionCookie('', 0) });
    }
    if (req.method === 'GET' && p === '/api/admin/session') {
      const session = getSession(req);
      return json(res, 200, { success: true, authenticated: !!session, username: session?.username || null });
    }

    // Public customer portal APIs
    if (req.method === 'GET' && p === '/api/init') {
      const deviceId = String(url.searchParams.get('deviceId') || '').trim();
      const pkgRes = await supabase.from('packages').select('*').eq('is_active', true).order('price', { ascending: true });
      if (pkgRes.error) throw pkgRes.error;
      const packages = pkgRes.data?.length ? pkgRes.data : fallbackPackages;
      let customer = null, latestPayment = null, activeVoucher = null;
      if (deviceId) {
        const custRes = await supabase.from('customers').select('*').eq('device_id', deviceId).maybeSingle();
        if (custRes.error) throw custRes.error;
        customer = formatCustomer(custRes.data);
        const payRes = await supabase.from('payments').select('*').eq('device_id', deviceId).order('created_at', { ascending: false }).limit(1).maybeSingle();
        if (payRes.error) throw payRes.error;
        if (payRes.data) {
          latestPayment = formatPayment(payRes.data);
          if (payRes.data.status === 'APPROVED') {
            const vRes = await supabase.from('vouchers').select('*').eq('payment_id', payRes.data.payment_id).maybeSingle();
            if (vRes.error) throw vRes.error;
            activeVoucher = formatVoucher(vRes.data);
          }
        }
      }
      return json(res, 200, { success: true, packages, customer, latestPayment, activeVoucher });
    }

    if (req.method === 'POST' && p === '/api/payment/request') {
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '').trim();
      const packageId = String(body.packageId || '').trim();
      const transactionId = String(body.transactionId || '').trim().toUpperCase();
      if (!deviceId || !packageId || !transactionId) return json(res, 400, { success: false, message: 'deviceId, package এবং Transaction ID দিন' });
      if (!/^[A-Z0-9-]{5,40}$/.test(transactionId)) return json(res, 400, { success: false, message: 'Transaction ID সঠিক নয়' });
      const pkgRes = await supabase.from('packages').select('*').eq('id', packageId).eq('is_active', true).maybeSingle();
      if (pkgRes.error) throw pkgRes.error;
      const pkg = pkgRes.data || fallbackPackages.find(x => x.id === packageId);
      if (!pkg) return json(res, 400, { success: false, message: 'প্যাকেজটি বর্তমানে চালু নেই' });
      const dup = await supabase.from('payments').select('payment_id').eq('transaction_id', transactionId).maybeSingle();
      if (dup.error) throw dup.error;
      if (dup.data) return json(res, 409, { success: false, message: 'এই Transaction ID আগেই জমা হয়েছে' });
      const customerRes = await supabase.from('customers').select('*').eq('device_id', deviceId).maybeSingle();
      if (customerRes.error) throw customerRes.error;
      let customer = customerRes.data;
      if (!customer) {
        if (!body.name || !body.phone || !body.deviceModel) return json(res, 200, { success: true, requiresRegistration: true, message: 'নতুন গ্রাহকের তথ্য প্রয়োজন' });
        const insert = await supabase.from('customers').insert({
          customer_id: createId('CUS'), device_id: deviceId,
          name: String(body.name).trim().slice(0, 100),
          mobile: String(body.phone).trim().slice(0, 25),
          device_model: String(body.deviceModel).trim().slice(0, 100)
        }).select().single();
        if (insert.error) throw insert.error;
        customer = insert.data;
      }
      const payment = await supabase.from('payments').insert({
        payment_id: createId('PAY'), device_id: deviceId,
        package_id: pkg.id, package_name: pkg.name, minutes: Number(pkg.minutes), price: Number(pkg.price),
        transaction_id: transactionId, customer_registered: true, status: 'PENDING'
      }).select().single();
      if (payment.error) {
        if (payment.error.code === '23505') return json(res, 409, { success: false, message: 'এই Transaction ID আগেই জমা হয়েছে' });
        throw payment.error;
      }
      await sendTelegramMessage(
        `💰 <b>নতুন পেমেন্ট রিকোয়েস্ট</b>\n👤 ${escapeHtml(customer.name)} (${escapeHtml(customer.mobile)})\n📦 ${escapeHtml(pkg.name)} · ৳${pkg.price}\n🧾 <code>${escapeHtml(transactionId)}</code>`,
        { inline_keyboard: [[{ text: 'Approve', callback_data: `APPROVE:${payment.data.payment_id}` }, { text: 'Reject', callback_data: `REJECT:${payment.data.payment_id}` }]] }
      );
      return json(res, 201, { success: true, message: 'পেমেন্ট রিকোয়েস্ট জমা হয়েছে', payment: formatPayment(payment.data) });
    }

    if (req.method === 'GET' && p === '/api/payment/status') {
      const paymentId = String(url.searchParams.get('paymentId') || '').trim();
      if (!paymentId) return json(res, 400, { success: false, message: 'paymentId প্রয়োজন' });
      const pay = await supabase.from('payments').select('*').eq('payment_id', paymentId).maybeSingle();
      if (pay.error) throw pay.error;
      if (!pay.data) return json(res, 404, { success: false, message: 'Payment পাওয়া যায়নি' });
      const v = pay.data.status === 'APPROVED'
        ? await supabase.from('vouchers').select('*').eq('payment_id', paymentId).maybeSingle()
        : { data: null, error: null };
      if (v.error) throw v.error;
      return json(res, 200, { success: true, payment: formatPayment(pay.data), voucher: formatVoucher(v.data) });
    }

    if (req.method === 'POST' && p === '/api/voucher/verify') {
      const body = await readBody(req);
      const code = String(body.voucherCode || '').trim().toUpperCase();
      const deviceId = String(body.deviceId || '').trim();
      if (!code || !deviceId) return json(res, 400, { success: false, message: 'ভাউচার কোড ও deviceId দিন' });
      const found = await supabase.from('vouchers').select('*').eq('voucher_code', code).maybeSingle();
      if (found.error) throw found.error;
      const voucher = found.data;
      if (!voucher) return json(res, 404, { success: false, message: 'ভাউচার পাওয়া যায়নি' });
      if (voucher.device_id && voucher.device_id !== deviceId) return json(res, 403, { success: false, message: 'ভাউচারটি অন্য ডিভাইসে বাঁধা' });
      if (voucher.expires_at && new Date(voucher.expires_at) <= new Date()) {
        await supabase.from('vouchers').update({ status: 'EXPIRED' }).eq('id', voucher.id);
        return json(res, 403, { success: false, message: 'ভাউচারের মেয়াদ শেষ' });
      }
      if (voucher.status === 'EXPIRED') return json(res, 403, { success: false, message: 'ভাউচারের মেয়াদ শেষ' });
      if (voucher.status === 'USED' && voucher.device_id !== deviceId) return json(res, 403, { success: false, message: 'ভাউচারটি ব্যবহৃত হয়েছে' });
      const customer = await supabase.from('customers').select('*').eq('device_id', deviceId).maybeSingle();
      if (customer.error) throw customer.error;
      if (!customer.data) return json(res, 200, { success: true, requiresRegistration: true, message: 'ভাউচার সঠিক। Customer registration প্রয়োজন।' });
      if (!voucher.activated_at) {
        const activatedAt = new Date();
        const expiresAt = new Date(activatedAt.getTime() + Number(voucher.minutes) * 60000);
        const update = await supabase.from('vouchers').update({
          device_id: deviceId, status: 'USED',
          activated_at: activatedAt.toISOString(), expires_at: expiresAt.toISOString()
        }).eq('id', voucher.id).eq('status', 'ACTIVE').is('activated_at', null).select().maybeSingle();
        if (update.error) throw update.error;
        if (!update.data) return json(res, 409, { success: false, message: 'ভাউচারটি একই সময়ে অন্য অনুরোধে সক্রিয় হয়েছে। আবার যাচাই করুন।' });
        await sendTelegramMessage(`🌐 <b>ভাউচার সফলভাবে সক্রিয়</b>\n👤 ${escapeHtml(customer.data.name)} (${escapeHtml(customer.data.mobile)})\n📱 Device: <code>${escapeHtml(deviceId)}</code>\n🎟️ Voucher: <code>${escapeHtml(code)}</code>\n⏱️ ${Number(voucher.minutes)} মিনিট`);
        return json(res, 200, { success: true, requiresRegistration: false, customer: formatCustomer(customer.data), voucher: formatVoucher(update.data) });
      }
      return json(res, 200, { success: true, requiresRegistration: false, customer: formatCustomer(customer.data), voucher: formatVoucher(voucher) });
    }

    if (req.method === 'POST' && p === '/api/voucher/register-activate') {
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '').trim();
      const code = String(body.voucherCode || '').trim().toUpperCase();
      const name = String(body.name || '').trim();
      const phone = String(body.phone || '').trim();
      const deviceModel = String(body.deviceModel || '').trim();
      if (!deviceId || !code || !name || !phone || !deviceModel) return json(res, 400, { success: false, message: 'সব তথ্য পূরণ করুন' });
      const found = await supabase.from('vouchers').select('*').eq('voucher_code', code).maybeSingle();
      if (found.error) throw found.error;
      const voucher = found.data;
      if (!voucher || voucher.status !== 'ACTIVE' || (voucher.device_id && voucher.device_id !== deviceId)) return json(res, 400, { success: false, message: 'ভাউচার সঠিক নয় বা ব্যবহৃত হয়েছে' });
      const existing = await supabase.from('customers').select('*').eq('device_id', deviceId).maybeSingle();
      if (existing.error) throw existing.error;
      let customer = existing.data;
      if (!customer) {
        const inserted = await supabase.from('customers').insert({
          customer_id: createId('CUS'), device_id: deviceId,
          name: name.slice(0, 100), mobile: phone.slice(0, 25), device_model: deviceModel.slice(0, 100)
        }).select().single();
        if (inserted.error) throw inserted.error;
        customer = inserted.data;
      }
      const now = new Date();
      const activated = await supabase.from('vouchers').update({
        device_id: deviceId, status: 'USED', activated_at: now.toISOString(),
        expires_at: new Date(now.getTime() + Number(voucher.minutes) * 60000).toISOString()
      }).eq('id', voucher.id).eq('status', 'ACTIVE').is('activated_at', null).select().maybeSingle();
      if (activated.error) throw activated.error;
      if (!activated.data) return json(res, 409, { success: false, message: 'ভাউচারটি ইতিমধ্যে ব্যবহৃত হয়েছে' });
      await sendTelegramMessage(`🎟️ <b>Voucher activated</b>\n👤 ${escapeHtml(customer.name)} · ${escapeHtml(customer.mobile)}\n<code>${escapeHtml(code)}</code>`);
      return json(res, 200, { success: true, customer: formatCustomer(customer), voucher: formatVoucher(activated.data) });
    }

    if (req.method === 'POST' && p === '/api/chat/send') {
      const body = await readBody(req);
      const deviceId = String(body.deviceId || '').trim();
      const message = String(body.message || '').trim().slice(0, 2000);
      if (!deviceId || !message) return json(res, 400, { success: false, message: 'মেসেজ লিখুন' });
      const saved = await supabase.from('chat_messages').insert({ device_id: deviceId, sender: 'CUSTOMER', message }).select().single();
      if (saved.error) throw saved.error;
      const customer = await supabase.from('customers').select('name,mobile').eq('device_id', deviceId).maybeSingle();
      const label = customer.data ? `${customer.data.name} (${customer.data.mobile})` : deviceId;
      const tg = await sendTelegramMessage(`💬 <b>Portal message</b>\n👤 ${escapeHtml(label)}\n${escapeHtml(message)}\n<i>Reply to this message to respond</i>`);
      if (tg?.message_id) await supabase.from('chat_messages').update({ telegram_msg_id: tg.message_id }).eq('id', saved.data.id);
      return json(res, 201, { success: true });
    }
    if (req.method === 'GET' && p === '/api/chat/messages') {
      const deviceId = String(url.searchParams.get('deviceId') || '').trim();
      const result = await supabase.from('chat_messages').select('*').eq('device_id', deviceId).order('created_at', { ascending: true }).limit(100);
      if (result.error) throw result.error;
      return json(res, 200, { success: true, messages: result.data || [] });
    }

    // Protected admin API
    if (p.startsWith('/api/admin/')) {
      if (!requireAdmin(req, res)) return;
      if (req.method === 'GET' && p === '/api/admin/routers') {
        const result = await supabase.from('routers')
          .select('router_id,name,location,is_active,status,model,firmware,uptime_seconds,last_seen_at,created_at')
          .order('created_at', { ascending: false });
        if (result.error) throw result.error;
        const now = Date.now();
        const routers = (result.data || []).map(r => ({
          ...r,
          status: r.last_seen_at && now - new Date(r.last_seen_at).getTime() < 120000 ? 'ONLINE' : 'OFFLINE'
        }));
        return json(res, 200, { success: true, routers });
      }
      if (req.method === 'POST' && p === '/api/admin/routers') {
        if (!ROUTER_KEY_PEPPER || ROUTER_KEY_PEPPER.length < 32)
          return json(res, 503, { success: false, message: 'Server environment-এ ROUTER_KEY_PEPPER (কমপক্ষে 32 characters) সেট করা হয়নি' });
        const body = await readBody(req, 10 * 1024);
        const name = String(body.name || '').trim().slice(0, 80);
        const location = String(body.location || '').trim().slice(0, 120);
        if (!name) return json(res, 400, { success: false, message: 'Router name দিন' });
        const routerId = `HG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const apiKey = `hg_${crypto.randomBytes(32).toString('base64url')}`;
        const inserted = await supabase.from('routers').insert({
          router_id: routerId, name, location: location || null,
          api_key_hash: routerKeyHash(apiKey), is_active: true, status: 'NEVER_CONNECTED'
        }).select('router_id,name,location,created_at').single();
        if (inserted.error) throw inserted.error;
        return json(res, 201, { success: true, router: inserted.data, apiKey,
          warning: 'API key এই মুহূর্তে একবারই দেখানো হচ্ছে। নিরাপদে সংরক্ষণ করুন।' });
      }
      if (req.method === 'POST' && p === '/api/admin/routers/revoke') {
        const body = await readBody(req, 10 * 1024);
        const routerId = String(body.routerId || '').trim();
        if (!/^HG-[A-F0-9]{12}$/.test(routerId)) return json(res, 400, { success: false, message: 'Router ID সঠিক নয়' });
        const result = await supabase.from('routers').update({ is_active: false, status: 'REVOKED' })
          .eq('router_id', routerId).select('router_id').maybeSingle();
        if (result.error) throw result.error;
        if (!result.data) return json(res, 404, { success: false, message: 'Router পাওয়া যায়নি' });
        return json(res, 200, { success: true, message: 'Router key revoked' });
      }
      if (req.method === 'GET' && p === '/api/admin/all-data') return json(res, 200, await adminAllData());
      if (req.method === 'GET' && p === '/api/admin/messages') {
        const result = await supabase.from('chat_messages').select('*').order('created_at', { ascending: false }).limit(250);
        if (result.error) throw result.error;
        const rows = result.data || [];
        const ids = [...new Set(rows.map(x => x.device_id).filter(Boolean))];
        let customers = [];
        if (ids.length) {
          const c = await supabase.from('customers').select('device_id,name,mobile').in('device_id', ids);
          if (c.error) throw c.error;
          customers = c.data || [];
        }
        const byDevice = new Map(customers.map(c => [c.device_id,c]));
        return json(res, 200, { success: true, messages: rows.map(m => ({ id:m.id, deviceId:m.device_id, sender:m.sender, message:m.message, createdAt:m.created_at, customerName:byDevice.get(m.device_id)?.name || null, customerPhone:byDevice.get(m.device_id)?.mobile || null })) });
      }
      if (req.method === 'POST' && p === '/api/admin/messages/reply') {
        const body = await readBody(req);
        const deviceId = String(body.deviceId || '').trim();
        const message = String(body.message || '').trim().slice(0,2000);
        if (!deviceId || !message) return json(res,400,{success:false,message:'Device ID ও উত্তর লিখুন'});
        const saved = await supabase.from('chat_messages').insert({device_id:deviceId,sender:'ADMIN',message}).select().single();
        if (saved.error) throw saved.error;
        return json(res,201,{success:true,message:'উত্তর পোর্টালে পাঠানো হয়েছে'});
      }

      if (req.method === 'POST' && p === '/api/admin/payment-action') {
        const body = await readBody(req);
        if (!body.paymentId || !['APPROVE', 'REJECT'].includes(body.action)) return json(res, 400, { success: false, message: 'সঠিক তথ্য দিন' });
        const result = await processPaymentDecision(String(body.paymentId), body.action);
        return json(res, result.status, result.body);
      }
      if (req.method === 'POST' && p === '/api/admin/package-add') {
        const body = await readBody(req);
        const id = String(body.id || '').trim(), name = String(body.name || '').trim();
        const minutes = Number(body.minutes), price = Number(body.price);
        if (!/^[a-zA-Z0-9_-]{1,20}$/.test(id) || !name || !Number.isInteger(minutes) || minutes < 1 || !Number.isInteger(price) || price < 0) return json(res, 400, { success: false, message: 'প্যাকেজের তথ্য সঠিক নয়' });
        const result = await supabase.from('packages').insert({ id, name: name.slice(0, 80), minutes, price, is_active: true }).select().single();
        if (result.error) throw result.error;
        return json(res, 201, { success: true, package: result.data });
      }
      if (req.method === 'POST' && p === '/api/admin/package-toggle') {
        const body = await readBody(req);
        if (!body.id || typeof body.is_active !== 'boolean') return json(res, 400, { success: false, message: 'সঠিক তথ্য দিন' });
        const result = await supabase.from('packages').update({ is_active: body.is_active }).eq('id', body.id).select().single();
        if (result.error) throw result.error;
        return json(res, 200, { success: true, package: result.data });
      }
      if (req.method === 'POST' && p === '/api/admin/vouchers/create') {
        const body = await readBody(req);
        const pkgRes = await supabase.from('packages').select('*').eq('id', body.packageId).eq('is_active', true).maybeSingle();
        if (pkgRes.error) throw pkgRes.error;
        const pkg = pkgRes.data || fallbackPackages.find(x => x.id === body.packageId);
        if (!pkg) return json(res, 400, { success: false, message: 'সক্রিয় প্যাকেজ নির্বাচন করুন' });
        const quantity = Number(body.quantity);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) return json(res, 400, { success: false, message: 'একবারে ১-২০টি voucher তৈরি করা যাবে' });
        const rows = Array.from({ length: quantity }, () => ({
          voucher_code: createVoucherCode(), payment_id: createId('MANUAL'),
          device_id: null, package_id: pkg.id, package_name: pkg.name,
          minutes: pkg.minutes, price: Number(pkg.price || 0), status: 'ACTIVE'
        }));
        const result = await supabase.from('vouchers').insert(rows).select();
        if (result.error) throw result.error;
        return json(res, 201, { success: true, vouchers: result.data.map(formatVoucher) });
      }
      if (req.method === 'POST' && p === '/api/admin/router/command') {
        const body = await readBody(req, 8192);
        const routerId = String(body.routerId || '').trim();
        const type = String(body.type || '');
        const allowed = ['wan_reconnect','guest_wifi_apply'];
        if (!routerId || !allowed.includes(type)) return json(res,400,{success:false,message:'Router বা Command সঠিক নয়'});
        const rr = await supabase.from('routers').select('router_id,is_active,last_seen_at').eq('router_id',routerId).maybeSingle();
        if (rr.error) throw rr.error;
        if (!rr.data || !rr.data.is_active || !rr.data.last_seen_at || Date.now()-new Date(rr.data.last_seen_at).getTime()>120000) return json(res,409,{success:false,message:'Router অনলাইন নেই'});
        let payload={};
        if (type==='guest_wifi_apply') {
          const ssid=String(body.ssid||'').trim(), password=String(body.password||'');
          if (ssid.length<1 || ssid.length>32 || /[\u0000-\u001f]/.test(ssid) || password.length<8 || password.length>63) return json(res,400,{success:false,message:'SSID ১-৩২ অক্ষর এবং Wi-Fi Password ৮-৬৩ অক্ষর হতে হবে'});
          payload={ssid,password};
        }
        const cmd=await supabase.from('router_commands').insert({router_id:routerId,command_type:type,payload,status:'PENDING'}).select('id,status,created_at').single();
        if (cmd.error) throw cmd.error;
        return json(res,202,{success:true,command:cmd.data,message:'Command Router-এ পাঠানোর Queue-তে আছে'});
      }
      if (req.method === 'GET' && p === '/api/admin/router/commands') {
        const routerId=String(url.searchParams.get('routerId')||'').trim();
        if(!routerId) return json(res,400,{success:false,message:'Router ID প্রয়োজন'});
        const rows=await supabase.from('router_commands').select('id,command_type,status,result,created_at,updated_at').eq('router_id',routerId).order('created_at',{ascending:false}).limit(20);
        if(rows.error) throw rows.error;
        return json(res,200,{success:true,commands:rows.data||[]});
      }
      if (req.method === 'GET' && p === '/api/admin/router/status') {
        const result = await supabase.from('routers').select('router_id,name,status,last_seen_at,is_active,telemetry');
        if (result.error) throw result.error;
        const active = (result.data || []).filter(r => r.is_active);
        const online = active.filter(r => r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < 120000);
        const routers = active.map(r => {
          const fresh = !!(r.last_seen_at && Date.now() - new Date(r.last_seen_at).getTime() < 120000);
          return {
            ...r, status: fresh ? 'ONLINE' : 'OFFLINE',
            telemetry: r.telemetry && typeof r.telemetry === 'object' ? r.telemetry : {},
            clients: fresh && Array.isArray(r.telemetry?.clients) ? r.telemetry.clients : []
          };
        });
        return json(res, 200, { success: true, connected: online.length > 0, adapter: 'openwrt',
          total: active.length, online: online.length, routers });
      }
      if (req.method === 'GET' && p === '/api/admin/system/status') {
        let database = 'OFFLINE';
        try {
          const probe = await supabase.from('packages').select('id').limit(1);
          if (probe.error) throw probe.error;
          database = 'ONLINE';
        } catch (error) {
          console.error('System status database probe:', error.message);
        }
        let router = 'NOT_CONNECTED';
        try {
          const rr = await supabase.from('routers').select('last_seen_at,is_active');
          if (!rr.error) {
            const active = (rr.data || []).filter(x => x.is_active);
            router = active.some(x => x.last_seen_at && Date.now() - new Date(x.last_seen_at).getTime() < 120000)
              ? 'ONLINE' : (active.length ? 'OFFLINE' : 'NOT_CONNECTED');
          }
        } catch (_) {}
        return json(res, 200, { success: true, server: 'ONLINE', database,
          telegram: TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID ? 'CONFIGURED' : 'NOT_CONFIGURED',
          router, node: process.version });
      }
      if (req.method === 'GET' && p === '/api/admin/insights') {
        const data = await adminAllData();
        return json(res, 200, { success: true, stats: data.stats });
      }
      return json(res, 404, { success: false, message: 'Admin API পাওয়া যায়নি' });
    }

    return json(res, 404, { success: false, message: 'পৃষ্ঠা পাওয়া যায়নি' });
  } catch (error) {
    if (p === '/api/router/v1/heartbeat' && error.message === 'Invalid JSON') {
      console.error(`Heartbeat rejected: invalid JSON; content-type=${req.headers['content-type'] || 'missing'}; content-length=${req.headers['content-length'] || 'unknown'}; preview=${req._hgHeartbeatPreview || '(empty)'}`);
      return json(res, 400, { success: false, message: 'Invalid heartbeat JSON. Update the router connector payload.' });
    }
    console.error(`${req.method} ${p}:`, error.message);
    return json(res, 500, { success: false, message: 'Server error', detail: NODE_ENV === 'development' ? error.message : undefined });
  }
});

server.listen(PORT, () => {
  console.log(`Helmet Gallery V2 listening on ${PORT}`);
  if (TELEGRAM_BOT_TOKEN) pollTelegram();
});
