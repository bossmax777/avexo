'use strict';
/**
 * BullWaves — сервер учебного макета.
 * Отдаёт статику из public/ и API для демо-кошельков и настроек сайта.
 * Данные живут в PostgreSQL, пароли хранятся в виде scrypt-хеша.
 */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const { q, init } = require('./db');
const X = require('./extra');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SESSION_DAYS = 30;

app.set('trust proxy', 1);
/* сжатие ответов: JSON пульта и скрипты едут по сети в 5-8 раз меньше.
   Модуля может не быть в старой сборке — тогда просто работаем без сжатия. */
/* brotli в Node держит на каждый ответ по 16-32 МБ буферов: при 500 кошельках
   и нескольких открытых вкладках это съедало всю память и приложение падало.
   Поэтому brotli отключаем и сжимаем gzip — он занимает сотни килобайт. */
app.use(function (req, res, next) {
  const ae = req.headers['accept-encoding'];
  if (ae) {
    const clean = String(ae).split(',')
      .map(function (v) { return v.trim(); })
      .filter(function (v) { return v && !/^br\b/i.test(v); })
      .join(', ');
    req.headers['accept-encoding'] = clean || 'gzip';
  }
  next();
});
try {
  const compression = require('compression');
  app.use(compression({ threshold: 1024, level: 6, memLevel: 7 }));
} catch (e) { console.warn('[avexo] сжатие недоступно:', e.message); }
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

/* ---------- пароли ---------- */
function hashPass(pass, salt = crypto.randomBytes(16).toString('hex')) {
  const dk = crypto.scryptSync(String(pass), salt, 32).toString('hex');
  return `scrypt$${salt}$${dk}`;
}
function checkPass(pass, stored) {
  try {
    const [alg, salt, dk] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const calc = crypto.scryptSync(String(pass), salt, 32).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(dk, 'hex'));
  } catch { return false; }
}

/* ---------- представление пользователя ---------- */
const toUser = r => r && ({
  card: r.card || {},
  id: Number(r.id),
  email: r.email,
  name: r.name,
  phone: r.phone,
  country: r.country,
  acct: r.acct,
  cur: r.cur,
  balance: Number(r.balance),
  dyn: r.dyn || {},
  positions: r.positions || [],
  tx: r.tx || [],
  hist: r.hist || [],
  apikey: r.apikey || '',
  blocked: !!r.blocked,
  botkey: r.botkey || '',
  botkeyAt: r.botkey_at || null,
  payoutAddr: r.payout_addr || '',
  payoutMin: Number(r.payout_min) || 0,
  botkeyUntil: r.botkey_until || null,
  created: r.created_at
});
const newAcct = () => String(4030000 + Math.floor(Math.random() * 9000) + Math.floor(Math.random() * 99));
const bad = (res, code, msg) => res.status(code).json({ error: msg });

/* ---------- сессии ---------- */
async function sessionUser(req) {
  const token = req.cookies && req.cookies.avexo_session;
  if (!token) return null;
  const r = await q(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() AND NOT u.blocked`, [token]);
  return toUser(r.rows[0]);
}
async function openSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000);
  await q('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)', [token, userId, exp]);
  res.cookie('avexo_session', token, {
    httpOnly: true, sameSite: 'lax', secure: true, expires: exp, path: '/'
  });
}
function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) return bad(res, 503, 'ADMIN_KEY не задан в переменных окружения приложения');
  const key = req.get('x-admin-key') || '';
  if (key !== ADMIN_KEY) return bad(res, 401, 'Неверный ключ администратора');
  next();
}

/* ---------- служебное ---------- */
app.get('/api/health', async (_req, res) => {
  try {
    const r = await q('SELECT count(*)::int AS users FROM users');
    res.json({ ok: true, db: 'up', users: r.rows[0].users, time: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ ok: false, db: 'down', error: e.message });
  }
});

/* ---------- регистрация и вход ---------- */
/* ---------- журнал входов ---------- */
/* Пишем в access_log каждый вход, регистрацию и попытку записать баланс со
   страницы кабинета. IP берём из заголовка прокси (Timeweb проксирует запросы,
   поэтому прямой адрес сокета всегда внутренний), браузер — из User-Agent.
   Запись делаем «мимо» ответа: если журнал почему-то не пишется, клиент этого
   не замечает и работа сайта не страдает. */
const LOG_SITE = 'bw';
function reqIp(req) {
  const fwd = String(req.get('x-forwarded-for') || '').split(',')[0].trim();
  const ip = fwd || String(req.get('x-real-ip') || '')
    || (req.socket && req.socket.remoteAddress) || '';
  return String(ip).replace(/^::ffff:/, '').slice(0, 60);
}
function logAccess(req, kind, info) {
  const d = info || {};
  q('INSERT INTO access_log (site, kind, acct, email, ip, ua, note)'
    + ' VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [LOG_SITE, String(kind || '').slice(0, 40),
     String(d.acct || '').slice(0, 40), String(d.email || '').slice(0, 160),
     reqIp(req), String(req.get('user-agent') || '').slice(0, 300),
     String(d.note || '').slice(0, 300)]).catch(() => {});
}

/* Регистрация с сайта выключена: кабинеты заводит администратор.
   Форма на странице осталась, но сервер её не обслуживает — так сайт перестал
   собирать случайные кабинеты с одноразовых почтовых ящиков. Чтобы снова
   открыть приём, поставьте OPEN_REGISTER = true. */
const OPEN_REGISTER = false;
app.post('/api/register', async (req, res) => {
  const { name = '', email = '', pass = '', cur = 'USD' } = req.body || {};
  const mail = String(email).trim().toLowerCase();
  if (!OPEN_REGISTER) {
    logAccess(req, 'register_closed', { email: mail, note: 'регистрация с сайта выключена' });
    return bad(res, 403, 'Регистрация на сайте закрыта. Кабинет открывает менеджер — напишите в поддержку.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return bad(res, 400, 'Введите корректный email');
  if (String(pass).length < 6) return bad(res, 400, 'Пароль не короче 6 символов');
  try {
    const r = await q(
      `INSERT INTO users (email, pass_hash, name, acct, cur)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [mail, hashPass(pass), String(name).trim() || mail.split('@')[0], newAcct(), cur === 'EUR' ? 'EUR' : 'USD']);
    const user = toUser(r.rows[0]);
    await openSession(res, user.id);
    logAccess(req, 'register', { acct: user.acct, email: user.email });
    X.onRegister(user, req);
    res.json({ user });
  } catch (e) {
    if (e.code === '23505') return bad(res, 409, 'Такой email уже зарегистрирован');
    console.error('[register]', e.message);
    bad(res, 500, 'Не удалось создать кошелёк');
  }
});

app.post('/api/login', async (req, res) => {
  const mail = String((req.body || {}).email || '').trim().toLowerCase();
  const pass = String((req.body || {}).pass || '');
  try {
    const r = await q('SELECT * FROM users WHERE email = $1', [mail]);
    if (!r.rows[0]) {
      logAccess(req, 'login_fail', { email: mail, note: 'нет такого кабинета' });
      return bad(res, 404, 'Аккаунт с таким email не найден');
    }
    if (!checkPass(pass, r.rows[0].pass_hash)) {
      logAccess(req, 'login_fail', { acct: r.rows[0].acct, email: mail, note: 'неверный пароль' });
      return bad(res, 401, 'Неверный пароль');
    }
    if (r.rows[0].blocked) {
      logAccess(req, 'login_fail', { acct: r.rows[0].acct, email: mail, note: 'кабинет заблокирован' });
      return bad(res, 403, 'Пользователь заблокирован');
    }
    const user = toUser(r.rows[0]);
    await openSession(res, user.id);
    logAccess(req, 'login', { acct: user.acct, email: user.email });
    res.json({ user });
  } catch (e) {
    console.error('[login]', e.message);
    bad(res, 500, 'Ошибка входа');
  }
});

app.post('/api/logout', async (req, res) => {
  const token = req.cookies && req.cookies.avexo_session;
  if (token) await q('DELETE FROM sessions WHERE token = $1', [token]).catch(() => {});
  res.clearCookie('avexo_session', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', async (req, res) => {
  try {
    const user = await sessionUser(req);
    res.json({ user: user || null });
  } catch (e) { bad(res, 500, e.message); }
});

/* профиль */
app.patch('/api/me', async (req, res) => {
  try {
    const me = await sessionUser(req);
    if (!me) return bad(res, 401, 'Нужен вход');
    const { name, email, phone, country, pass } = req.body || {};
    const mail = email ? String(email).trim().toLowerCase() : me.email;
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return bad(res, 400, 'Введите корректный email');
    if (pass && String(pass).length < 6) return bad(res, 400, 'Пароль не короче 6 символов');
    const r = await q(
      `UPDATE users SET
         name = COALESCE($2, name), email = $3,
         phone = COALESCE($4, phone), country = COALESCE($5, country),
         pass_hash = COALESCE($6, pass_hash)
       WHERE id = $1 RETURNING *`,
      [me.id, name ?? null, mail, phone ?? null, country ?? null, pass ? hashPass(pass) : null]);
    res.json({ user: toUser(r.rows[0]) });
  } catch (e) {
    if (e.code === '23505') return bad(res, 409, 'Этот email уже занят');
    bad(res, 500, e.message);
  }
});

/* состояние кошелька: баланс, позиции, история */
/* Кабинет сохраняет здесь только свои открытые позиции демо-терминала.
   Баланс, историю операций и историю заявок с клиента НЕ принимаем: раньше
   страница присылала их вместе с позициями, и любой, кто вошёл в свой кабинет,
   мог одним запросом выставить себе любой баланс. Деньги меняются только из
   админки (начисление, массовые разноски, сценарии) — там есть админ-ключ.
   Поля balance/tx/hist в теле запроса остаются допустимыми, но игнорируются,
   поэтому старый код страницы работает без изменений. */
app.put('/api/me/state', async (req, res) => {
  try {
    const me = await sessionUser(req);
    if (!me) return bad(res, 401, 'Нужен вход');
    const body = req.body || {};
    const { positions } = body;
    /* страница кабинета по-прежнему присылает balance/tx/hist — это нормально.
       Но если кто-то шлёт только баланс, без позиций, это уже не сохранение
       состояния терминала, а попытка выставить себе деньги: пишем в журнал. */
    if (body.balance !== undefined && positions === undefined) {
      logAccess(req, 'balance_try', { acct: me.acct, email: me.email,
        note: 'прислали balance=' + String(body.balance).slice(0, 40) + ' без позиций' });
    }
    const r = await q(
      `UPDATE users SET positions = COALESCE($2, positions) WHERE id = $1 RETURNING *`,
      [me.id, positions ? JSON.stringify(positions.slice(0, 200)) : null]);
    res.json({ user: toUser(r.rows[0]) });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- ключ REST API ---------- */
const newKey = acct => 'avx_' + acct + '_' + crypto.randomBytes(12).toString('hex');

app.get('/api/me/apikey', async (req, res) => {
  try {
    const me = await sessionUser(req);
    if (!me) return bad(res, 401, 'Нужен вход');
    res.json({ key: me.apikey || '' });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/me/apikey', async (req, res) => {
  try {
    const me = await sessionUser(req);
    if (!me) return bad(res, 401, 'Нужен вход');
    const key = newKey(me.acct);
    await q('UPDATE users SET apikey = $2 WHERE id = $1', [me.id, key]);
    res.json({ key });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- торговый бот (отдельная страница /bot) ---------- */
/* Учебная симуляция: бот не отправляет ордера на биржу, он рассчитывает
   прогноз по выбранным параметрам и включает сценарий роста демо-кошелька. */
const BOT_PAIRS = {
  'XAU/USD': { name: 'Золото', vol: 1.00, kind: 'gold' },
  'BTC/USD': { name: 'Bitcoin', vol: 2.10, kind: 'crypto' },
  'ETH/USD': { name: 'Ethereum', vol: 2.60, kind: 'crypto' },
  'SOL/USD': { name: 'Solana', vol: 3.20, kind: 'crypto' },
  'XRP/USD': { name: 'XRP', vol: 2.90, kind: 'crypto' },
  'AAPL':    { name: 'Apple', vol: 0.95, kind: 'stock' },
  'TSLA':    { name: 'Tesla', vol: 1.70, kind: 'stock' },
  'NVDA':    { name: 'NVIDIA', vol: 1.55, kind: 'stock' },
  'MSFT':    { name: 'Microsoft', vol: 0.90, kind: 'stock' }
};
/* пара с золотом открыта только кошелькам с активным ключом бота */
function pairKind(pair) { const p = BOT_PAIRS[pair]; return (p && p.kind) || 'fx'; }
/* крипта торгуется круглосуточно, остальные инструменты — только в часы биржи */
function pairAllDay(pair) { return pairKind(pair) === 'crypto'; }
function isGoldPair(pair) { return pairKind(pair) === 'gold'; }
/* активен ли ключ бота: код выдан и срок ещё не вышел (бессрочный — тоже активен) */
function botKeyLive(u) {
  if (!u || !String(u.botkey || '').trim()) return false;
  const until = u.botkey_until ? new Date(u.botkey_until).getTime() : 0;
  return !until || until > Date.now();
}
const BOT_RISK = {
  calm:    { name: 'Консервативный', day: 0.009, noise: 0.22, dd: 3 },
  balance: { name: 'Сбалансированный', day: 0.021, noise: 0.34, dd: 7 },
  turbo:   { name: 'Агрессивный', day: 0.042, noise: 0.52, dd: 14 }
};
/* прогноз: сложный процент от доли депозита в работе, с поправкой на волатильность пары */
const BOT_TRADES = { calm: 9, balance: 18, turbo: 34 };   /* сделок в сутки */
/* сборы площадки: комиссия за лот, своп за лот в сутки, сервисный процент с прибыли */
const FEES = { lot: 3.5, swap: 4.2, plat: 1.5 };
function botForecast({ balance, pair, hours, risk, share, fees }) {
  const p = BOT_PAIRS[pair] || BOT_PAIRS['XAU/USD'];
  const r = BOT_RISK[risk] || BOT_RISK.balance;
  const f = Object.assign({}, FEES, fees || {});
  const days = Math.max(hours, 1) / 24;
  const work = balance * Math.max(0.1, Math.min(1, share));
  const rate = r.day * (0.72 + p.vol * 0.38);
  const gross = work * (Math.pow(1 + rate, days) - 1);
  const perDay = BOT_TRADES[risk] || BOT_TRADES.balance;
  const trades = Math.max(4, Math.round(perDay * days));
  const avgLot = 0.3;
  const commission = trades * avgLot * f.lot;
  const swap = avgLot * f.swap * days * Math.max(1, Math.round(perDay / 6));
  const service = Math.max(0, gross) * f.plat / 100;
  const fee = commission + swap + service;
  const gain = gross - fee;
  return {
    pairName: p.name,
    riskName: r.name,
    noise: r.noise,
    work: +work.toFixed(2),
    gross: +gross.toFixed(2),
    commission: +commission.toFixed(2),
    swap: +swap.toFixed(2),
    service: +service.toFixed(2),
    fee: +fee.toFixed(2),
    trades,
    gain: +gain.toFixed(2),
    low: +(gain * 0.62).toFixed(2),
    high: +(gain * 1.31).toFixed(2),
    target: +(balance + gain).toFixed(2),
    pct: balance > 0 ? +(gain / balance * 100).toFixed(2) : 0,
    dd: r.dd,
    days: +days.toFixed(2)
  };
}
/* сборы берём из настроек сайта, если админ их задал */
async function siteFees() {
  try {
    const r = await q('SELECT data FROM site_config WHERE id = 1');
    const f = (r.rows[0] && r.rows[0].data && r.rows[0].data.fees) || {};
    const n = (v, d) => (isFinite(Number(v)) && String(v).trim() !== '') ? Number(v) : d;
    return { lot: n(f.lot, FEES.lot), swap: n(f.swap, FEES.swap), plat: n(f.plat, FEES.plat) };
  } catch (e) { return Object.assign({}, FEES); }
}

async function botUser(req, res) {
  const me = await sessionUser(req);
  if (!me) { bad(res, 401, 'Нужен вход'); return null; }
  return me;
}

/* проверка ключа, выпущенного в личном кабинете */
app.post('/api/bot/connect', async (req, res) => {
  try {
    const me = await botUser(req, res); if (!me) return;
    const key = String((req.body || {}).key || '').trim();
    if (!me.apikey) return bad(res, 409, 'Для этого кошелька ключ ещё не выпущен. Нажмите «Выпустить ключ для этого кошелька» ниже или создайте его в кабинете: Профиль → Ключ REST API → Сгенерировать');
    if (/^avx-/i.test(key)) return bad(res, 403, 'Это идентификатор интеграции из карточки (avx-…). Для бота нужен ключ REST API вида avx_' + me.acct + '_… из блока «Ключ REST API»');
    if (key.toLowerCase() !== String(me.apikey).toLowerCase())
      return bad(res, 403, 'Ключ не подходит к кошельку #' + me.acct + '. Выпустите новый ключ кнопкой ниже или скопируйте актуальный из кабинета');
    res.json({ ok: true, user: { name: me.name, acct: me.acct, cur: me.cur, balance: me.balance }, dyn: me.dyn || {} });
  } catch (e) { bad(res, 500, e.message); }
});

app.get('/api/bot/state', async (req, res) => {
  try {
    const me = await botUser(req, res); if (!me) return;
    res.json({
      user: { name: me.name, acct: me.acct, cur: me.cur, balance: me.balance, hasKey: !!me.apikey },
      dyn: me.dyn || {},
      pairs: BOT_PAIRS, risks: BOT_RISK
    });
  } catch (e) { bad(res, 500, e.message); }
});

/* расчёт прогноза без запуска */
app.post('/api/bot/forecast', async (req, res) => {
  try {
    const me = await botUser(req, res); if (!me) return;
    const b = req.body || {};
    const fees = await siteFees();
    res.json({ forecast: botForecast({
      balance: me.balance,
      pair: b.pair, hours: Number(b.hours) || 24,
      risk: b.risk, share: Number(b.share) || 0.6, fees
    }), fees });
  } catch (e) { bad(res, 500, e.message); }
});

/* запуск: включает сценарий роста кошелька — тот же, что настраивается в админке */
app.post('/api/bot/start', async (req, res) => {
  try {
    const me = await botUser(req, res); if (!me) return;
    const b = req.body || {};
    const key = String(b.key || '').trim();
    if (!me.apikey || key.toLowerCase() !== String(me.apikey).toLowerCase())
      return bad(res, 403, 'Нужен действующий ключ API этого кошелька');
    const pair = BOT_PAIRS[b.pair] ? b.pair : 'XAU/USD';
    const risk = BOT_RISK[b.risk] ? b.risk : 'balance';
    const hours = Math.max(1, Math.min(2160, Math.round(Number(b.hours) || 24)));
    const share = Math.max(0.1, Math.min(1, Number(b.share) || 0.6));
    if (me.balance <= 0) return bad(res, 400, 'На кошельке нет средств — бот не может начать работу');
    const fees = await siteFees();
    const f = botForecast({ balance: me.balance, pair, hours, risk, share, fees });
    const now = new Date();
    const dyn = {
      ...(me.dyn || {}),
      on: true,
      from: +me.balance.toFixed(2),
      to: f.target,
      hours,
      noise: f.noise,
      pair, risk, share,
      startedAt: now.toISOString(),
      endsAt: new Date(now.getTime() + hours * 3600000).toISOString(),
      bot: { on: true, pair, risk, share, startedAt: now.toISOString(), forecast: f.gain }
    };
    await q('UPDATE users SET dyn = $2::jsonb WHERE id = $1', [me.id, JSON.stringify(dyn)]);
    res.json({ ok: true, dyn, forecast: f });
  } catch (e) { bad(res, 500, e.message); }
});

/* остановка: фиксируем достигнутый результат как новый баланс и гасим сценарий */
app.post('/api/bot/stop', async (req, res) => {
  try {
    const me = await botUser(req, res); if (!me) return;
    const d = me.dyn || {};
    const st = new Date(d.startedAt || 0).getTime(), en = new Date(d.endsAt || 0).getTime();
    let value = me.balance;
    if (d.on && isFinite(st) && isFinite(en) && en > st) {
      const pr = Math.max(0, Math.min(1, (Date.now() - st) / (en - st)));
      const from = Number(d.from) || me.balance, to = Number(d.to) || from;
      value = from + (to - from) * pr;
    }
    const dyn = { ...d, on: false, bot: { ...(d.bot || {}), on: false, stoppedAt: new Date().toISOString() } };
    await q('UPDATE users SET dyn = $2::jsonb, balance = $3 WHERE id = $1',
      [me.id, JSON.stringify(dyn), +value.toFixed(2)]);
    res.json({ ok: true, balance: +value.toFixed(2), dyn });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- настройки сайта ---------- */
app.get('/api/config', async (_req, res) => {
  try {
    const r = await q('SELECT data, updated_at FROM site_config WHERE id = 1');
    res.json({
      config: (r.rows[0] && r.rows[0].data) || {},
      v: r.rows[0] ? new Date(r.rows[0].updated_at).getTime() : 0
    });
  } catch (e) { res.json({ config: {}, v: 0, error: e.message }); }
});
/* лёгкая проверка «не изменились ли настройки» — сайт опрашивает её раз в несколько секунд */
app.get('/api/config/v', async (_req, res) => {
  try {
    const r = await q('SELECT updated_at FROM site_config WHERE id = 1');
    res.json({ v: r.rows[0] ? new Date(r.rows[0].updated_at).getTime() : 0 });
  } catch (e) { res.json({ v: 0 }); }
});
app.put('/api/config', requireAdmin, async (req, res) => {
  try {
    await q(`UPDATE site_config SET data = $1::jsonb, updated_at = now() WHERE id = 1`,
      [JSON.stringify(req.body || {})]);
    res.json({ ok: true });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- админка ---------- */
app.get('/api/admin/ping', requireAdmin, (_req, res) => res.json({ ok: true }));

/* журнал входов для админки: последние записи, можно отфильтровать по виду
   события (вход, регистрация, попытка записать баланс) и по строке — она ищется
   сразу по счёту, почте, IP и браузеру. */
app.get('/api/admin/access-log', requireAdmin, async (req, res) => {
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
  const kind = String(req.query.kind || '').trim();
  const find = String(req.query.find || '').trim().toLowerCase();
  const args = [];
  let where = '';
  if (kind) { args.push(kind); where += (where ? ' AND ' : ' WHERE ') + 'kind = $' + args.length; }
  if (find) {
    args.push('%' + find + '%');
    where += (where ? ' AND ' : ' WHERE ')
      + '(lower(acct) LIKE $' + args.length + ' OR lower(email) LIKE $' + args.length
      + ' OR lower(ip) LIKE $' + args.length + ' OR lower(ua) LIKE $' + args.length + ')';
  }
  args.push(limit);
  try {
    const r = await q('SELECT id, at, site, kind, acct, email, ip, ua, note FROM access_log'
      + where + ' ORDER BY id DESC LIMIT $' + args.length, args);
    const c = await q('SELECT kind, count(*)::int AS n FROM access_log GROUP BY kind ORDER BY n DESC');
    res.json({ ok: true, rows: r.rows, kinds: c.rows });
  } catch (e) { bad(res, 500, e.message); }
});


app.get('/api/admin/users', requireAdmin, async (_req, res) => {
  try {
    return await heavy(async () => {
    /* Список кошельков — самый тяжёлый запрос админки: вместе с операциями и
       историей это около мегабайта. Раньше весь ответ собирался в памяти
       целиком, и на пятистах кошельках контейнер уходил в перезапуск. Теперь
       отдаём потоком: читаем порциями по 25 и сразу пишем в ответ, так что
       в памяти одновременно лежит только текущая порция. Для клиента ответ
       не меняется — тот же JSON. */
    const ids = (await q('SELECT id FROM users ORDER BY created_at')).rows.map(x => Number(x.id));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.write('{"users":[');
    let first = true;
    for (let p0 = 0; p0 < ids.length; p0 += 25) {
      const part = ids.slice(p0, p0 + 25);
      const r = await q('SELECT * FROM users WHERE id = ANY($1::int[])', [part]);
      const by = {};
      r.rows.forEach(row => { by[Number(row.id)] = row; });
      for (const id of part) {
        if (!by[id]) continue;
        const chunk = (first ? '' : ',') + JSON.stringify(toUser(by[id]));
        first = false;
        /* если клиент не успевает принимать — ждём, не копим в памяти */
        if (!res.write(chunk)) await new Promise(ok => res.once('drain', ok));
      }
    }
    res.end(']}');
    });
  } catch (e) { if (!res.headersSent) bad(res, 500, e.message); else res.end(); }
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const { name = '', email = '', pass = 'demo123', cur = 'USD' } = req.body || {};
  const mail = String(email).trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return bad(res, 400, 'Некорректный email');
  try {
    const r = await q(
      `INSERT INTO users (email, pass_hash, name, acct, cur) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [mail, hashPass(pass), String(name).trim() || mail.split('@')[0], newAcct(), cur]);
    res.json({ user: toUser(r.rows[0]) });
  } catch (e) {
    if (e.code === '23505') return bad(res, 409, 'Такой email уже есть');
    bad(res, 500, e.message);
  }
});

/* начисление, списание, сценарий, номер счёта */
app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { delta, balance: balSet, dyn, note, acct, card, date, pass, email: mailSet,
          tx: txSet, hist: histSet, payoutAddr, payoutMin } = req.body || {};
  try {
    const cur = await q('SELECT * FROM users WHERE id = $1', [id]);
    if (!cur.rows[0]) return bad(res, 404, 'Кошелёк не найден');
    const u = toUser(cur.rows[0]);

    if (delta !== undefined) {
      const amt = Number(delta);
      if (!Number.isFinite(amt) || amt === 0) return bad(res, 400, 'Некорректная сумма');
      if (amt < 0 && Math.abs(amt) > u.balance) return bad(res, 400, 'На кошельке меньше этой суммы');
      const when = (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date))
        ? date.split('-').reverse().join('.')
        : new Date().toLocaleDateString('ru-RU');
      const sum = (amt > 0 ? '+' : '−') + '$' + Math.abs(amt).toFixed(2);
      const ref = 'AVX-' + String(Date.now()).slice(-6) + '-' +
        Math.random().toString(36).slice(2, 5).toUpperCase();
      const defMeth = amt > 0 ? ('Криптовалюта · заявка ' + ref) : ('Вывод на реквизиты клиента · заявка ' + ref);
      const tx = [[when, note || defMeth, sum, 'ok', amt > 0 ? 'Исполнено' : 'Списано'], ...u.tx];
      const hist = [[when, amt > 0 ? 'Пополнение' : 'Вывод', ref, sum, 'ok'], ...u.hist];
      await q('UPDATE users SET balance = balance + $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
        [id, amt, JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200))]);
      X.onAdminDelta(id, amt, ref);
    }
    if (mailSet !== undefined) {
      const m = String(mailSet).trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m)) return bad(res, 400, 'Некорректный email');
      try {
        await q('UPDATE users SET email = $2 WHERE id = $1', [id, m]);
      } catch (e) {
        if (e.code === '23505') return bad(res, 409, 'Такой email уже есть у другого кошелька');
        throw e;
      }
    }
    if (balSet !== undefined) {
      const v = Number(balSet);
      if (!Number.isFinite(v) || v < 0) return bad(res, 400, 'Некорректный баланс');
      await q('UPDATE users SET balance = $2 WHERE id = $1', [id, v.toFixed(2)]);
    }
    if (pass !== undefined) {
      const pw = String(pass);
      if (pw.length < 4) return bad(res, 400, 'Пароль слишком короткий');
      await q('UPDATE users SET pass_hash = $2 WHERE id = $1', [id, hashPass(pw)]);
    }
    if (dyn !== undefined) {
      await q('UPDATE users SET dyn = $2::jsonb WHERE id = $1', [id, JSON.stringify(dyn || {})]);
    }
    if (txSet !== undefined || histSet !== undefined) {
      await q('UPDATE users SET tx = COALESCE($2,tx), hist = COALESCE($3,hist) WHERE id = $1',
        [id,
         txSet ? JSON.stringify(txSet.slice(0, 200)) : null,
         histSet ? JSON.stringify(histSet.slice(0, 200)) : null]);
    }
    if (card !== undefined) {
      await q('UPDATE users SET card = $2::jsonb WHERE id = $1', [id, JSON.stringify(card || {})]);
    }
    if (acct !== undefined) {
      const num = String(acct).trim();
      if (!/^\d{5,12}$/.test(num)) return bad(res, 400, 'Номер счёта — от 5 до 12 цифр');
      await q('UPDATE users SET acct = $2 WHERE id = $1', [id, num]);
    }
    /* кошелёк для вывода: заявка с другого адреса на стенде отклоняется */
    if (payoutAddr !== undefined) {
      const a = String(payoutAddr).trim().replace(/[^A-Za-z0-9]/g, '').slice(0, 80);
      if (a && a.length < 8) return bad(res, 400, 'Адрес кошелька слишком короткий');
      await q('UPDATE users SET payout_addr = $2 WHERE id = $1', [id, a]);
    }
    /* сумма, с которой вывод открыт: ниже неё кнопка вывода отвечает отказом */
    if (payoutMin !== undefined) {
      const v = Number(payoutMin);
      if (!Number.isFinite(v) || v < 0) return bad(res, 400, 'Порог вывода — число от нуля');
      await q('UPDATE users SET payout_min = $2 WHERE id = $1', [id, v.toFixed(2)]);
    }
    const r = await q('SELECT * FROM users WHERE id = $1', [id]);
    res.json({ user: toUser(r.rows[0]) });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- остановка всех сценариев разом ---------- */
/* Кнопка в админке: сценарий выключается у всех кошельков площадки, а баланс
   фиксируется на том значении, до которого сессия успела дойти к этой минуте —
   ровно как при остановке одного кошелька на странице единого бота. */
app.post('/api/admin/stop-all', requireAdmin, async (req, res) => {
  const dry = !!(req.body || {}).dry;      /* только посмотреть, кого это затронет */
  try {
    const r = await q("SELECT * FROM users WHERE dyn->>'on' = 'true' ORDER BY id");
    const items = [];
    for (const row of r.rows) {
      const u = toUser(row);
      const d = u.dyn || {};
      const st = new Date(d.startedAt || 0).getTime(), en = new Date(d.endsAt || 0).getTime();
      const was = Number(u.balance) || 0;
      let value = was;
      if (isFinite(st) && isFinite(en) && en > st) {
        const pr = Math.max(0, Math.min(1, (Date.now() - st) / (en - st)));
        const from = Number(d.from) || was, to = Number(d.to) || from;
        value = from + (to - from) * pr;
      }
      value = Math.max(0, +value.toFixed(2));
      items.push({ id: u.id, acct: u.acct, name: u.name || '', was, balance: value,
                   delta: +(value - was).toFixed(2) });
      if (dry) continue;
      const dyn = Object.assign({}, d, {
        on: false,
        bot: Object.assign({}, d.bot || {}, { on: false, stoppedAt: new Date().toISOString() })
      });
      await q('UPDATE users SET dyn = $2::jsonb, balance = $3 WHERE id = $1',
        [u.id, JSON.stringify(dyn), value.toFixed(2)]);
    }
    res.json({ ok: true, dry, stopped: items.length,
      total: +items.reduce((s, x) => s + x.balance, 0).toFixed(2),
      delta: +items.reduce((s, x) => s + x.delta, 0).toFixed(2), items });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- снять сценарии без записи результата ----------
   Обычная остановка фиксирует достигнутую кривую как баланс кошелька. Здесь
   наоборот: сессия снимается, а баланс возвращается к депозиту на момент
   запуска — вместе со всем, что внесено руками (итог дня, пополнение, вывод
   сдвигают эту точку вместе с балансом). В историю операций и сделок ничего
   не пишется. Нужно, когда итог дня проставлен руками и кривая сценария
   больше ничего добавлять не должна. */
app.post('/api/admin/drop-all', requireAdmin, async (req, res) => {
  const dry = !!(req.body || {}).dry;
  try {
    const r = await q("SELECT * FROM users WHERE dyn->>'on' = 'true' ORDER BY id");
    const items = [];
    for (const row of r.rows) {
      const u = toUser(row);
      const d = u.dyn || {};
      const was = Number(u.balance) || 0;
      const back = Number(d.from);
      const value = Math.max(0, +(isFinite(back) && back > 0 ? back : was).toFixed(2));
      items.push({ id: u.id, acct: u.acct, name: u.name || '', was, balance: value,
                   delta: +(value - was).toFixed(2) });
      if (dry) continue;
      const dyn = Object.assign({}, d, {
        on: false,
        bot: Object.assign({}, d.bot || {}, { on: false, canceledAt: new Date().toISOString() })
      });
      await q('UPDATE users SET dyn = $2::jsonb, balance = $3 WHERE id = $1',
        [u.id, JSON.stringify(dyn), value.toFixed(2)]);
    }
    res.json({ ok: true, dry, dropped: items.length,
      total: +items.reduce((s, x) => s + x.balance, 0).toFixed(2),
      delta: +items.reduce((s, x) => s + x.delta, 0).toFixed(2), items });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- выпуск ключа REST API кошельку из админки ----------
   Обычно ключ клиент выпускает сам в кабинете, и пульт подключает кошелёк по
   нему. Когда кабинет заводят из админки, ключа ещё нет — эта ручка его
   выдаёт, не трогая пароль клиента. Если ключ уже есть, возвращаем его же,
   чтобы подключения в пульте не слетали. */
app.post('/api/admin/apikey', requireAdmin, async (req, res) => {
  const acct = String((req.body || {}).acct || '').replace(/\D/g, '');
  if (!acct) return bad(res, 400, 'Укажите номер кошелька');
  try {
    const r = await q('SELECT id, acct, name, apikey FROM users WHERE acct = $1 LIMIT 1', [acct]);
    const u = r.rows[0];
    if (!u) return bad(res, 404, 'Кошелёк не найден');
    if (u.apikey) return res.json({ ok: true, acct: u.acct, key: u.apikey, made: false });
    const key = newKey(u.acct);
    await q('UPDATE users SET apikey = $2 WHERE id = $1', [u.id, key]);
    res.json({ ok: true, acct: u.acct, key, made: true });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- выдать кошельку новый номер счёта ----------
   Номер генерируется случайно, и изредка два кабинета получают одинаковый —
   тогда поиск по номеру находит только первый. Эта ручка выдаёт свободный
   номер одному кабинету и заодно перевыпускает ключ REST API, потому что он
   собран из номера счёта. */
app.post('/api/admin/reacct', requireAdmin, async (req, res) => {
  const id = Number((req.body || {}).id);
  if (!id) return bad(res, 400, 'Укажите id кабинета');
  try {
    const cur = await q('SELECT id, acct, name FROM users WHERE id = $1', [id]);
    const u = cur.rows[0];
    if (!u) return bad(res, 404, 'Кабинет не найден');
    let acct = '';
    for (let i = 0; i < 40 && !acct; i++) {
      const cand = newAcct();
      const busy = await q('SELECT 1 FROM users WHERE acct = $1 LIMIT 1', [cand]);
      if (!busy.rows[0]) acct = cand;
    }
    if (!acct) return bad(res, 500, 'Не нашёл свободный номер, попробуйте ещё раз');
    const key = newKey(acct);
    await q('UPDATE users SET acct = $2, apikey = $3 WHERE id = $1', [id, acct, key]);
    try { await q('UPDATE kyc SET acct = $2 WHERE user_id = $1', [id, acct]); } catch (e) {}
    res.json({ ok: true, id: id, was: u.acct, acct: acct, name: u.name || '' });
  } catch (e) { bad(res, 500, e.message); }
});

/* блокировка кабинета: вход запрещён, открытые сессии закрываются */
app.post('/api/admin/users/:id/block', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const blocked = !!(req.body || {}).blocked;
  try {
    const r = await q('UPDATE users SET blocked = $2 WHERE id = $1 RETURNING id', [id || 0, blocked]);
    if (!r.rows[0]) return bad(res, 404, 'Кошелёк не найден');
    if (blocked) await q('DELETE FROM sessions WHERE user_id = $1', [id]);
    res.json({ ok: true, blocked });
  } catch (e) { bad(res, 500, e.message); }
});

/* были ли торги после указанного момента: итоги дня и сделки из операций и истории */
function tradedSince(u, since) {
  const rows = [].concat(Array.isArray(u.tx) ? u.tx : [], Array.isArray(u.hist) ? u.hist : []);
  return rows.some(t => {
    if (!Array.isArray(t)) return false;
    const trade = /Результат дня|Итог торгового дня|BUY|SELL|Сделка/i.test(String(t[1] || ''))
      || /^[A-Z]{3,5}(\/[A-Z]{3})?$/.test(String(t[2] || ''));
    const d = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(String(t[0] || '').trim());
    return trade && !!d && Date.UTC(+d[3], +d[2] - 1, +d[1] + 1) > since;
  });
}
/* массовая блокировка неактивных на обеих площадках.
   Неактивный: за срок не было ни сделок, ни итогов дня, действующего сценария нет,
   кабинет старше срока.
   dry — только посчитать; undo — разблокировать заблокированных этой кнопкой. */
app.post('/api/admin/block-inactive', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const days = Math.max(1, Math.min(365, Math.round(Number(b.days) || 7)));
  const sites = [['bw', 'users', 'sessions'], ['nx', 'users_nordis', 'sessions_nordis']];
  try {
    const out = {};
    for (const [site, users, sessions] of sites) {
      if (b.undo) {
        const r = await q('UPDATE ' + users + ' SET blocked = false, blocked_auto = false WHERE blocked_auto RETURNING id');
        out[site] = r.rows.length;
        continue;
      }
      const r = await q('SELECT id, tx, hist FROM ' + users
        + ' WHERE NOT blocked AND created_at < now() - make_interval(days => $1)'
        + " AND NOT (COALESCE(dyn->>'on', 'false') = 'true'"
        + " AND COALESCE(NULLIF(dyn->>'endsAt', '')::timestamptz > now(), false))", [days]);
      const ids = r.rows.filter(u => !tradedSince(u, Date.now() - days * 86400000)).map(x => x.id);
      out[site] = ids.length;
      if (!b.dry && ids.length) {
        await q('UPDATE ' + users + ' SET blocked = true, blocked_auto = true WHERE id = ANY($1)', [ids]);
        await q('DELETE FROM ' + sessions + ' WHERE user_id = ANY($1)', [ids]);
      }
    }
    res.json({ ok: true, days, bw: out.bw, nx: out.nx });
  } catch (e) { bad(res, 500, e.message); }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    await q('DELETE FROM users WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- массовый итог торгового дня по всем кошелькам ---------- */
/* Учебная функция админки: одной кнопкой записать всем клиентам результат за
   выбранную дату. Процент считается от баланса предыдущего дня — то есть от
   того, что на кошельке сейчас, до записи за эту дату. Каждый запуск
   сохраняется пачкой в таблице mass_days, поэтому его можно отменить целиком:
   балансы вернутся, а строки из истории операций уберутся. */
const MASS_TITLE = 'Итог торгового дня · XAU/USD';
const MASS_SITE = 'bw';
const massRu = iso => String(iso).slice(0, 10).split('-').reverse().join('.');
const massSum = v => (v < 0 ? '−' : '+') + '$' + Math.abs(v).toFixed(2);
/* из истории убираем ровно одну строку — ту, что добавил этот запуск */
function massDrop(rows, hit) {
  const out = (rows || []).slice();
  for (let i = 0; i < out.length; i++) if (hit(out[i])) { out.splice(i, 1); break; }
  return out;
}

app.get('/api/admin/mass-day', requireAdmin, async (_req, res) => {
  try {
    const r = await q(
      `SELECT id, to_char(day, 'YYYY-MM-DD') AS day, pct, dir, undone, created_at, items,
              jsonb_array_length(items) AS wallets
         FROM mass_days WHERE site = $1 ORDER BY id DESC LIMIT 20`, [MASS_SITE]);
    res.json({ batches: r.rows.map(b => ({
      id: Number(b.id), day: b.day, pct: Number(b.pct), dir: b.dir,
      undone: !!b.undone, wallets: Number(b.wallets), at: b.created_at,
      /* сумма пачки: по выводам процент ничего не говорит, нужна именно сумма */
      total: +(b.items || []).reduce((s2, x) => s2 + (Number(x && x.amount) || 0), 0).toFixed(2)
    })) });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/admin/mass-day', requireAdmin, async (req, res) => {
  const { date, pct, dir } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  const p = Number(pct);
  if (!Number.isFinite(p) || p <= 0 || p > 50) return bad(res, 400, 'Процент — число больше нуля и не больше 50');
  const down = String(dir || 'up').toLowerCase() === 'down';
  const when = massRu(date);
  try {
    const r = await q('SELECT * FROM users ORDER BY id');
    const items = [];
    let skipped = 0;
    for (const row of r.rows) {
      const u = toUser(row);
      /* повторный запуск за ту же дату ничего не задваивает */
      if ((u.tx || []).some(t => t && t[0] === when
        && String(t[1] || '').indexOf('Итог торгового дня') === 0)) { skipped++; continue; }
      const before = Number(u.balance) || 0;
      let amt = +(before * p / 100).toFixed(2);
      if (down) amt = -Math.min(amt, before);     /* в минус, но не ниже нуля */
      if (!amt) { skipped++; continue; }
      const sum = massSum(amt);
      const tx = [[when, MASS_TITLE, sum, 'ok', amt >= 0 ? 'Прибыль' : 'Убыток'], ...(u.tx || [])];
      const hist = [[when, 'Результат дня', 'XAU/USD', sum, 'ok'], ...(u.hist || [])];
      const dynDay = massShift(u, amt);
      if (dynDay) {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200)),
           JSON.stringify(dynDay)]);
      } else {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200))]);
      }
      items.push({ id: u.id, acct: u.acct, name: u.name || '', amount: amt, before });
    }
    /* если записывать было нечего — пустой запуск в список не добавляем */
    if (!items.length) return res.json({ ok: true, batch: 0, applied: 0, skipped, total: 0, items: [] });
    const b = await q(
      'INSERT INTO mass_days (site, day, pct, dir, items) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id',
      [MASS_SITE, date, p, down ? 'down' : 'up', JSON.stringify(items)]);
    res.json({
      ok: true, batch: Number(b.rows[0].id), applied: items.length, skipped,
      total: +items.reduce((s, x) => s + x.amount, 0).toFixed(2),
      items: items.map(x => ({ acct: x.acct, name: x.name, amount: x.amount }))
    });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- фиксация итога дня сразу всем кошелькам обеих площадок ---------- */
/* Кнопка на пульте: по каждому кошельку с запущенным сценарием берём значение,
   до которого кривая дошла к этой минуте, записываем его как итог торгового дня
   в кабинет клиента и фиксируем баланс. Запуск сохраняется пачкой в mass_days
   по каждой площадке, поэтому в админке его можно отменить целиком. */
/* Выставить итоговые балансы списком: по номеру кошелька меняем только поле
   баланса на обеих площадках. История операций и сделок не трогается — она
   остаётся ровно такой, какой была, меняется лишь конечная цифра. */
app.post('/api/admin/set-balances', requireAdmin, async (req, res) => {
  try {
    const rows = Array.isArray((req.body || {}).rows) ? req.body.rows.slice(0, 500) : [];
    if (!rows.length) return bad(res, 400, 'Список пуст: нужны пары «номер кошелька — баланс»');
    const dry = !!(req.body || {}).dry;
    /* площадку можно ограничить: номера счетов на разных сайтах могут совпасть */
    const only = String((req.body || {}).site || '').toLowerCase();
    const sites = HUB_SITES[only] ? [only] : Object.keys(HUB_SITES);
    const out = [];
    for (const r of rows) {
      const acct = String((r && r.acct) || '').replace(/\D/g, '');
      const val = Number(String((r && r.balance) !== undefined ? r.balance : '')
        .toString().replace(/\s|\u00a0/g, '').replace(',', '.'));
      if (!acct || !isFinite(val) || val < 0) {
        out.push({ acct: acct || String((r && r.acct) || ''), ok: false, error: 'Не разобрал строку' });
        continue;
      }
      let done = false;
      for (const site of sites) {
        const t = HUB_SITES[site].users;
        const cur = await q('SELECT id, balance, name FROM ' + t + ' WHERE acct = $1 LIMIT 1', [acct]);
        const u = cur.rows[0];
        if (!u) continue;
        const was = Number(u.balance) || 0;
        if (!dry) await q('UPDATE ' + t + ' SET balance = $2 WHERE id = $1', [u.id, val.toFixed(2)]);
        out.push({ acct, site, siteName: HUB_SITES[site].label, name: u.name || '',
                   was: +was.toFixed(2), now: +val.toFixed(2), diff: +(val - was).toFixed(2), ok: true });
        done = true;
      }
      if (!done) out.push({ acct, ok: false, error: 'Кошелёк не найден' + (HUB_SITES[only] ? ' на этой площадке' : ' ни на одной площадке') });
    }
    res.json({ ok: true, dry, applied: out.filter(x => x.ok).length, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/admin/fix-day-all', requireAdmin, async (req, res) => {
  const dry = !!(req.body || {}).dry;
  const iso = new Date().toISOString().slice(0, 10);
  const when = massRu(iso);
  try {
    const result = [];
    for (const site of Object.keys(HUB_SITES)) {
      const table = HUB_SITES[site].users;
      let rows = [];
      try { rows = (await q('SELECT * FROM ' + table + ' ORDER BY id')).rows; }
      catch (e) { result.push({ site, error: e.message, items: [] }); continue; }
      const items = [];
      for (const row of rows) {
        const u = toUser(row);
        const d = u.dyn || {};
        if (!d.on) continue;
        /* повторная фиксация за ту же дату ничего не задваивает */
        if ((u.tx || []).some(t => t && t[0] === when && String(t[1] || '').indexOf('Итог торгового дня') === 0)) continue;
        const st = new Date(d.startedAt || 0).getTime(), en = new Date(d.endsAt || 0).getTime();
        const was = Number(u.balance) || 0;
        let value = was;
        if (isFinite(st) && isFinite(en) && en > st) {
          const pr = Math.max(0, Math.min(1, (Date.now() - st) / (en - st)));
          const from = Number(d.from) || was, to = Number(d.to) || from;
          value = from + (to - from) * pr;
        }
        value = Math.max(0, +value.toFixed(2));
        const amt = +(value - was).toFixed(2);
        if (Math.abs(amt) < 0.01) continue;
        const pair = d.pair || 'XAU/USD';
        items.push({ id: u.id, acct: u.acct, name: u.name || '', amount: amt, before: was, pair });
        if (dry) continue;
        const sum = massSum(amt);
        const tx = [[when, 'Итог торгового дня · ' + pair, sum, 'ok', amt >= 0 ? 'Прибыль' : 'Убыток'],
                    ...(u.tx || [])];
        const hist = [[when, 'Результат дня', pair, sum, 'ok'], ...(u.hist || [])];
        const dyn = Object.assign({}, d, {
          on: false,
          fix: { last: when, lastVal: value },
          bot: Object.assign({}, d.bot || {}, { on: false, stoppedAt: new Date().toISOString() })
        });
        await q('UPDATE ' + table + ' SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb'
          + ' WHERE id = $1',
          [u.id, value.toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200)),
           JSON.stringify(dyn)]);
      }
      if (!dry && items.length) {
        await q('INSERT INTO mass_days (site, day, pct, dir, items) VALUES ($1,$2,$3,$4,$5::jsonb)',
          [site, iso, 0, items.reduce((s2, x) => s2 + x.amount, 0) >= 0 ? 'up' : 'down',
           JSON.stringify(items)]);
      }
      result.push({ site, siteName: HUB_SITES[site].label, count: items.length,
                    total: +items.reduce((s2, x) => s2 + x.amount, 0).toFixed(2),
                    items: items.map(x => ({ acct: x.acct, name: x.name, amount: x.amount, pair: x.pair })) });
    }
    res.json({ ok: true, dry, date: when,
      applied: result.reduce((s2, x) => s2 + (x.count || 0), 0),
      total: +result.reduce((s2, x) => s2 + (x.total || 0), 0).toFixed(2), sites: result });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- сводная таблица за день по обеим площадкам ----------
   Раздел админки «Сводка за день» собирает отчёт сразу по двум сайтам: итог
   торгового дня, пополнения и выводы по каждому клиенту и общий баланс.
   Кабинеты сопоставляются по почте — у одного клиента обычно по кабинету
   на каждой площадке. Отдаём и JSON (для таблицы на странице), и готовый
   .xlsx с тремя вкладками: «Сводка», «BullWaves», вторая площадка. */
const XLSX = require('./xlsx');
const DAY_HEAD = 'Итог торгового дня';
/* Кошельки, которые когда-либо торговали золотом или акциями, — это счета
   прежнего состава (они работали до того, как завели последнюю партию
   кабинетов). Для них в отчёте показываем отдельную колонку с рекомендацией
   ИИ по риск-профилю: коэффициент дохода у них держат ниже. У кабинетов,
   которые торговали только криптой, колонка пустая. */
const RISK_INSTR = ['XAU/USD', 'AAPL', 'TSLA', 'NVDA', 'MSFT'];
const RISK_NOTE = 'Рекомендация ИИ: удерживать доходность в пределах риск-профиля счёта';
function txSum(v) {
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.,]/g, '').replace(',', '.'));
  if (!isFinite(n)) return 0;
  return /^\s*[-−]/.test(String(v)) ? -n : n;
}
/* Тяжёлые ручки админки (список кошельков, отчёт за день, выгрузка Excel)
   по отдельности помещаются в память, но если запустить их одновременно —
   контейнер упирается в потолок и приложение перестаёт отвечать. Поэтому
   пропускаем их по очереди: следующая ждёт, пока закончится предыдущая. */
let heavyQueue = Promise.resolve();
function heavy(fn) {
  const run = heavyQueue.then(fn, fn);
  heavyQueue = run.then(() => {}, () => {});
  return run;
}

async function dayReport(date) {
  const when = massRu(date);
  const out = {};
  for (const site of Object.keys(HUB_SITES)) {
    const rows = [];
    try {
      /* тянем только нужные поля и порциями: полная выборка с hist/positions
         съедала всю память контейнера и роняла приложение */
      const RCOLS = 'id, name, email, acct, cur, balance, tx';
      const tbl = HUB_SITES[site].users;
      const ids = (await q('SELECT id FROM ' + tbl + ' ORDER BY id')).rows.map(x => Number(x.id));
      for (let p0 = 0; p0 < ids.length; p0 += 25) {
      const part = ids.slice(p0, p0 + 25);
      const r = await q('SELECT ' + RCOLS + ' FROM ' + tbl + ' WHERE id = ANY($1::int[]) ORDER BY id', [part]);
      for (const row of r.rows) {
        const u = toUser(row);
        let day = 0, inc = 0, outv = 0, has = false, note = '';
        const pairs = [];
        /* признак прежнего состава: в истории счёта есть день по золоту или акциям */
        let legacy = false;
        for (const t of (u.tx || [])) {
          if (t && String(t[1] || '').indexOf(DAY_HEAD) === 0) {
            const ip = String(t[1] || '').split('\u00b7')[1];
            if (ip && RISK_INSTR.indexOf(ip.trim()) >= 0) legacy = true;
          }
          if (!t || String(t[0]) !== when) continue;
          const v = txSum(t[2]);
          if (String(t[1] || '').indexOf(DAY_HEAD) === 0) {
            day += v; has = true; note = String(t[4] || '');
            /* инструмент дня записан в заголовке строки: «Итог торгового дня · XAU/USD» */
            const mp = String(t[1] || '').split('·')[1];
            if (mp && pairs.indexOf(mp.trim()) < 0) pairs.push(mp.trim());
          }
          /* пополнения и выводы в доход не идут — это движение денег, не торговля */
          else if (v < 0) outv += v;
          else inc += v;
        }
        rows.push({ name: u.name || u.email || '—', mail: String(u.email || '').toLowerCase(),
          acct: String(u.acct || ''), day: +day.toFixed(2), inc: +inc.toFixed(2),
          out: +outv.toFixed(2), has, note, pair: pairs.join(', '),
          legacy, ai: legacy ? RISK_NOTE : '',
          balance: +(Number(u.balance) || 0).toFixed(2), cur: u.cur || 'USD' });
      }
      }
    } catch (e) { /* площадки может не быть в этой базе */ }
    rows.sort((a, b) => b.day - a.day);
    out[site] = { label: HUB_SITES[site].label, rows };
  }
  /* сводим кабинеты по почте: один клиент — одна строка */
  const by = {};
  const order = [];
  for (const site of Object.keys(out)) {
    for (const r of out[site].rows) {
      const k = r.mail || (site + ':' + r.acct);
      if (!by[k]) { by[k] = { name: r.name, mail: r.mail, acct: {}, bal: {}, day: {}, out: {}, inc: {}, pair: {}, legacy: false }; order.push(k); }
      const m = by[k];
      m.acct[site] = r.acct; m.bal[site] = r.balance; m.day[site] = r.day;
      m.out[site] = r.out; m.inc[site] = r.inc; m.pair[site] = r.pair;
      if (r.legacy) m.legacy = true;
    }
  }
  const sites = Object.keys(HUB_SITES);
  const merged = order.map(k => {
    const m = by[k];
    const sum = f => sites.reduce((s2, st) => s2 + (Number(m[f][st]) || 0), 0);
    const prs = [];
    sites.forEach(st => String(m.pair[st] || '').split(',').forEach(x => {
      const v = x.trim(); if (v && prs.indexOf(v) < 0) prs.push(v);
    }));
    return { name: m.name, mail: m.mail,
      acct: sites.map(st => m.acct[st] || ''), bal: sites.map(st => Number(m.bal[st]) || 0),
      day: sites.map(st => Number(m.day[st]) || 0), total: +sum('bal').toFixed(2),
      pair: prs.join(', '),
      dayAll: +sum('day').toFixed(2), outAll: +sum('out').toFixed(2), incAll: +sum('inc').toFixed(2),
      legacy: !!m.legacy, ai: m.legacy ? RISK_NOTE : '' };
  }).sort((a, b) => b.total - a.total);
  return { date, when, sites, labels: sites.map(st => HUB_SITES[st].label), bySite: out, merged };
}

app.post('/api/admin/day-report', requireAdmin, async (req, res) => {
  const date = String((req.body || {}).date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  try { res.json(Object.assign({ ok: true }, await heavy(() => dayReport(date)))); }
  catch (e) { bad(res, 500, e.message); }
});

app.post('/api/admin/day-report.xlsx', requireAdmin, async (req, res) => {
  const date = String((req.body || {}).date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  try {
    const d = await heavy(() => dayReport(date));
    const H = v => ({ v, h: true });
    const M = v => ({ v, m: true });
    const T = v => ({ v, t: true });
    const sheets = [];
    /* вкладка «Сводка»: общие цифры и строка на клиента */
    const totBal = d.sites.map(st => d.bySite[st].rows.reduce((s2, r) => s2 + r.balance, 0));
    const totDay = d.sites.map(st => d.bySite[st].rows.reduce((s2, r) => s2 + r.day, 0));
    const totOut = d.sites.map(st => d.bySite[st].rows.reduce((s2, r) => s2 + r.out, 0));
    const totInc = d.sites.map(st => d.bySite[st].rows.reduce((s2, r) => s2 + r.inc, 0));
    const add2 = a => a.reduce((s2, x) => s2 + x, 0);
    const sum = [
      [{ v: 'Общая сводка за ' + d.when + ' — обе площадки', title: true }],
      []
    ];
    d.labels.forEach((lb, i) => sum.push([{ v: 'Капитал ' + lb, b: true }, M(+totBal[i].toFixed(2))]));
    sum.push([{ v: 'Капитал всего', b: true }, M(+add2(totBal).toFixed(2))]);
    sum.push([{ v: 'Заработано за день', b: true }, M(+add2(totDay).toFixed(2))]);
    sum.push([{ v: 'Пополнения за день', b: true }, M(+add2(totInc).toFixed(2))]);
    sum.push([{ v: 'Выведено за день', b: true }, M(+add2(totOut).toFixed(2))]);
    sum.push([]);
    sum.push([{ v: 'По клиентам', b: true }]);
    const headRow = [H('Клиент'), H('Почта')]
      .concat(d.labels.map(l => H('Счёт ' + l)))
      .concat(d.labels.map(l => H('Баланс ' + l)))
      .concat([H('Общий баланс')])
      .concat(d.labels.map(l => H('Итог дня ' + l)))
      .concat([H('Итог дня всего'), H('Пары'), H('Пополнения'), H('Выводы за день')]);
    sum.push(headRow);
    const headAt = sum.length;
    d.merged.forEach(m => {
      sum.push([m.name, m.mail]
        .concat(m.acct.map(a => a || '—'))
        .concat(m.bal.map(M))
        .concat([M(m.total)])
        .concat(m.day.map(M))
        .concat([M(m.dayAll), m.pair || '—', M(m.incAll), M(m.outAll)]));
    });
    const tail = [T('ИТОГО'), T('')]
      .concat(d.labels.map(() => T('')))
      .concat(totBal.map(v => T(+v.toFixed(2))))
      .concat([T(+add2(totBal).toFixed(2))])
      .concat(totDay.map(v => T(+v.toFixed(2))))
      .concat([T(+add2(totDay).toFixed(2)), T(''), T(+add2(totInc).toFixed(2)), T(+add2(totOut).toFixed(2))]);
    sum.push(tail);
    sheets.push({ name: 'Сводка', freeze: headAt,
      cols: [26, 30].concat(d.labels.map(() => 15)).concat(d.labels.map(() => 18))
        .concat([16]).concat(d.labels.map(() => 17)).concat([16, 16, 15, 16]),
      rows: sum });
    /* вкладки площадок */
    d.sites.forEach((st, i) => {
      const lb = d.labels[i];
      const rows = [
        [{ v: 'Итог торгового дня ' + d.when + ' — ' + lb, title: true }],
        [],
        [H('Клиент'), H('Почта'), H('Счёт'), H('Пара'), H('Итог дня'), H('Пополнения'), H('Выводы'),
         H('Баланс на конец дня'), H('Статус')]
      ];
      d.bySite[st].rows.forEach(r => {
        rows.push([r.name, r.mail, r.acct, r.pair || '—', M(r.day), M(r.inc), M(r.out),
          M(r.balance),
          r.has ? (r.note || (r.day >= 0 ? 'Прибыль' : 'Убыток')) : 'нет записи за этот день']);
      });
      rows.push([T('ИТОГО'), T(''), T(''), T(''), T(+totDay[i].toFixed(2)), T(+totInc[i].toFixed(2)),
        T(+totOut[i].toFixed(2)), T(+totBal[i].toFixed(2)), T('')]);
      sheets.push({ name: lb.slice(0, 28), freeze: 3,
        cols: [26, 30, 14, 16, 16, 14, 14, 19, 18], rows });
    });
    const buf = XLSX.buildXlsx(sheets);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="svodka-' + date + '.xlsx"');
    res.send(buf);
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- выводы за выбранную дату по выбранным кошелькам ---------- */
/* Вторая половина итога дня: доход проставляется всем сразу, а вывод — точечно,
   по номерам кошельков. Строка уходит в историю операций клиента ровно так же,
   как обычный вывод, баланс уменьшается, а пачка сохраняется в mass_days
   с направлением out — значит, её можно отменить целиком, как и любой запуск.
   Отчёт за день берёт эти строки из той же истории, поэтому вывод в нём виден
   отдельной колонкой, а на пульте сумма пересчитывается сама. */
/* Кошелёк мог быть в работе, когда ему записали итог дня, вывод или пополнение.
   Сценарий помнит депозит на старте, поэтому сдвигаем его границы на ту же
   разницу: иначе на пульте «Доход за торговые сутки» и «Результат сессий»
   считались бы от старой цифры и расходились с админкой. */
function massShift(u, delta) {
  const d = u && u.dyn;
  if (!d || !d.on || !delta) return null;
  const out = Object.assign({}, d);
  if (out.from !== undefined) out.from = +(Number(out.from) + delta).toFixed(2);
  if (out.to !== undefined) out.to = +(Number(out.to) + delta).toFixed(2);
  return out;
}
/* ---------- итог дня списком: своя сумма каждому кошельку ----------
   Разноска одним процентом годится, когда день одинаковый у всех. Когда часть
   кошельков работала по золоту, часть по крипте, а часть по акциям, суммы
   разные — их вносим списком «номер кошелька сумма» с выбором пары. Строка
   уходит в кабинет как «Итог торгового дня · ПАРА», поэтому отчёт за день
   видит и сумму, и инструмент, а отменяется пачка целиком. */
const MASS_PAIRS = ['XAU/USD', 'BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD',
                    'AAPL', 'TSLA', 'NVDA', 'MSFT'];
app.post('/api/admin/mass-rows', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  const pair = MASS_PAIRS.indexOf(String(b.pair || '')) >= 0 ? String(b.pair) : 'XAU/USD';
  const list = (Array.isArray(b.items) ? b.items : []).slice(0, 500);
  if (!list.length) return bad(res, 400, 'Не выбран ни один кошелёк');
  const dry = !!b.dry;
  const when = massRu(date);
  try {
    const items = [], skip = [];
    for (const it of list) {
      const acct = String((it && it.acct) || '').replace(/\D/g, '');
      const amt = Math.round((Number(String((it && it.amount) !== undefined ? it.amount : '')
        .toString().replace(/\s|\u00a0/g, '').replace(',', '.')) || 0) * 100) / 100;
      if (!acct || !isFinite(amt) || amt === 0) {
        skip.push({ acct: acct || String((it && it.acct) || ''), error: 'не разобрал строку' }); continue;
      }
      const r = await q('SELECT * FROM users WHERE acct = $1 LIMIT 1', [acct]);
      if (!r.rows[0]) { skip.push({ acct, error: 'кошелька нет на этой площадке' }); continue; }
      const u = toUser(r.rows[0]);
      const before = Number(u.balance) || 0;
      if (amt < 0 && Math.abs(amt) > before) { skip.push({ acct, error: 'на кошельке меньше этой суммы' }); continue; }
      /* повторная запись за ту же дату ничего не задваивает */
      if ((u.tx || []).some(t => t && t[0] === when
        && String(t[1] || '').indexOf('Итог торгового дня') === 0)) {
        skip.push({ acct, error: 'итог за эту дату уже стоял' }); continue;
      }
      /* пара может прийти своя на каждую строку: тогда один список закрывает
         сразу золото, крипту и акции, а селект остаётся значением по умолчанию */
      const pr = MASS_PAIRS.indexOf(String((it && it.pair) || '')) >= 0 ? String(it.pair) : pair;
      if (dry) { items.push({ id: u.id, acct, name: u.name || '', amount: amt, before, pair: pr }); continue; }
      const sum = massSum(amt);
      const tx = [[when, 'Итог торгового дня · ' + pr, sum, 'ok', amt >= 0 ? 'Прибыль' : 'Убыток'],
        ...(u.tx || [])];
      const hist = [[when, 'Результат дня', pr, sum, 'ok'], ...(u.hist || [])];
      const dynRow = massShift(u, amt);
      if (dynRow) {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200)),
           JSON.stringify(dynRow)]);
      } else {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200))]);
      }
      items.push({ id: u.id, acct, name: u.name || '', amount: amt, before, pair: pr });
    }
    const total = +items.reduce((s2, x) => s2 + x.amount, 0).toFixed(2);
    if (dry) return res.json({ ok: true, dry: true, pair, applied: items.length, total, items, skipped: skip });
    if (!items.length) return res.json({ ok: true, batch: 0, applied: 0, total: 0, items: [], skipped: skip });
    const bt = await q(
      'INSERT INTO mass_days (site, day, pct, dir, items) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id',
      [MASS_SITE, date, 0, 'rows', JSON.stringify(items)]);
    res.json({ ok: true, batch: Number(bt.rows[0].id), applied: items.length, total, pair,
      items: items.map(x => ({ acct: x.acct, name: x.name, amount: x.amount })), skipped: skip });
  } catch (e) { bad(res, 500, e.message); }
});

const MASS_IN_TITLE = 'Пополнение · USDT';
app.post('/api/admin/mass-in', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  const list = (Array.isArray(b.items) ? b.items : []).slice(0, 500);
  if (!list.length) return bad(res, 400, 'Не выбран ни один кошелёк');
  const dry = !!b.dry;
  const when = massRu(date);
  try {
    const items = [], skip = [];
    for (const it of list) {
      const acct = String((it && it.acct) || '').replace(/\D/g, '');
      const amt = Math.round((Number(String((it && it.amount) !== undefined ? it.amount : '')
        .toString().replace(/\s|\u00a0/g, '').replace(',', '.')) || 0) * 100) / 100;
      if (!acct || !(amt > 0)) { skip.push({ acct: acct || String((it && it.acct) || ''), error: 'не разобрал строку' }); continue; }
      const r = await q('SELECT * FROM users WHERE acct = $1 LIMIT 1', [acct]);
      if (!r.rows[0]) { skip.push({ acct, error: 'кошелька нет на этой площадке' }); continue; }
      const u = toUser(r.rows[0]);
      const before = Number(u.balance) || 0;
      if (dry) { items.push({ id: u.id, acct, name: u.name || '', amount: amt, before }); continue; }
      const sum = massSum(amt);
      const ref = 'AVX-' + String(Date.now()).slice(-6) + '-' +
        Math.random().toString(36).slice(2, 5).toUpperCase();
      const tx = [[when, MASS_IN_TITLE + ' · заявка ' + ref, sum, 'ok', 'Зачислено'], ...(u.tx || [])];
      const hist = [[when, 'Пополнение', ref, sum, 'ok'], ...(u.hist || [])];
      const dyn = massShift(u, amt);
      if (dyn) {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200)),
           JSON.stringify(dyn)]);
      } else {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
          [u.id, (before + amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200))]);
      }
      items.push({ id: u.id, acct, name: u.name || '', amount: amt, before, ref });
    }
    const total = +items.reduce((s2, x) => s2 + x.amount, 0).toFixed(2);
    if (dry) return res.json({ ok: true, dry: true, applied: items.length, total, items, skipped: skip });
    if (!items.length) return res.json({ ok: true, batch: 0, applied: 0, total: 0, items: [], skipped: skip });
    const bt = await q(
      'INSERT INTO mass_days (site, day, pct, dir, items) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id',
      [MASS_SITE, date, 0, 'in', JSON.stringify(items)]);
    res.json({ ok: true, batch: Number(bt.rows[0].id), applied: items.length, total,
      items: items.map(x => ({ acct: x.acct, name: x.name, amount: x.amount })), skipped: skip });
  } catch (e) { bad(res, 500, e.message); }
});
const MASS_OUT_TITLE = 'Вывод на реквизиты клиента';
app.post('/api/admin/mass-out', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad(res, 400, 'Укажите дату в виде ГГГГ-ММ-ДД');
  const list = (Array.isArray(b.items) ? b.items : []).slice(0, 500);
  if (!list.length) return bad(res, 400, 'Не выбран ни один кошелёк');
  const dry = !!b.dry;
  const when = massRu(date);
  try {
    const items = [], skip = [];
    for (const it of list) {
      const acct = String((it && it.acct) || '').replace(/\D/g, '');
      const amt = Math.round((Number(String((it && it.amount) !== undefined ? it.amount : '')
        .toString().replace(/\s|\u00a0/g, '').replace(',', '.')) || 0) * 100) / 100;
      if (!acct || !(amt > 0)) { skip.push({ acct: acct || String((it && it.acct) || ''), error: 'не разобрал строку' }); continue; }
      const r = await q('SELECT * FROM users WHERE acct = $1 LIMIT 1', [acct]);
      if (!r.rows[0]) { skip.push({ acct, error: 'кошелька нет на этой площадке' }); continue; }
      const u = toUser(r.rows[0]);
      const before = Number(u.balance) || 0;
      if (amt > before) { skip.push({ acct, error: 'на кошельке меньше этой суммы' }); continue; }
      if (dry) { items.push({ id: u.id, acct, name: u.name || '', amount: -amt, before }); continue; }
      const sum = massSum(-amt);
      const ref = 'AVX-' + String(Date.now()).slice(-6) + '-' +
        Math.random().toString(36).slice(2, 5).toUpperCase();
      const tx = [[when, MASS_OUT_TITLE + ' · заявка ' + ref, sum, 'ok', 'Списано'], ...(u.tx || [])];
      const hist = [[when, 'Вывод', ref, sum, 'ok'], ...(u.hist || [])];
      const dynOut = massShift(u, -amt);
      if (dynOut) {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
          [u.id, (before - amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200)),
           JSON.stringify(dynOut)]);
      } else {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
          [u.id, (before - amt).toFixed(2), JSON.stringify(tx.slice(0, 200)), JSON.stringify(hist.slice(0, 200))]);
      }
      items.push({ id: u.id, acct, name: u.name || '', amount: -amt, before, ref });
    }
    const total = +items.reduce((s2, x) => s2 + x.amount, 0).toFixed(2);
    if (dry) return res.json({ ok: true, dry: true, applied: items.length, total, items, skipped: skip });
    if (!items.length) return res.json({ ok: true, batch: 0, applied: 0, total: 0, items: [], skipped: skip });
    const bt = await q(
      'INSERT INTO mass_days (site, day, pct, dir, items) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id',
      [MASS_SITE, date, 0, 'out', JSON.stringify(items)]);
    res.json({ ok: true, batch: Number(bt.rows[0].id), applied: items.length, total,
      items: items.map(x => ({ acct: x.acct, name: x.name, amount: x.amount })), skipped: skip });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/admin/mass-day/undo', requireAdmin, async (req, res) => {
  const id = Number((req.body || {}).batch);
  try {
    const b = await q(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day, items, undone, dir
                         FROM mass_days WHERE id = $1 AND site = $2`, [id || 0, MASS_SITE]);
    const row = b.rows[0];
    if (!row) return bad(res, 404, 'Такого запуска нет');
    if (row.undone) return bad(res, 400, 'Этот запуск уже отменён');
    const when = massRu(row.day);
    let back = 0;
    for (const it of (row.items || [])) {
      const cur = await q('SELECT * FROM users WHERE id = $1', [Number(it.id)]);
      if (!cur.rows[0]) continue;
      const u = toUser(cur.rows[0]);
      const amt = Number(it.amount) || 0;
      const sum = massSum(amt);
      /* фиксация с пульта пишет пару в заголовок, поэтому сверяем по началу строки */
      /* у выводов в истории свои заголовки — иначе отмена не находила строку */
      const kind = String(row.dir || '');
      const txHead = kind === 'out' ? MASS_OUT_TITLE
        : (kind === 'in' ? MASS_IN_TITLE : 'Итог торгового дня');
      const histHead = kind === 'out' ? 'Вывод' : (kind === 'in' ? 'Пополнение' : 'Результат дня');
      const tx = massDrop(u.tx, t => t && t[0] === when
        && String(t[1] || '').indexOf(txHead) === 0 && String(t[2]) === sum);
      const hist = massDrop(u.hist, t => t && t[0] === when
        && String(t[1]) === histHead && String(t[3]) === sum);
      const bal = Math.max(0, (Number(u.balance) || 0) - amt);
      const dynBack = massShift(u, -amt);
      if (dynBack) {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
          [u.id, bal.toFixed(2), JSON.stringify(tx), JSON.stringify(hist), JSON.stringify(dynBack)]);
      } else {
        await q('UPDATE users SET balance = $2, tx = $3::jsonb, hist = $4::jsonb WHERE id = $1',
          [u.id, bal.toFixed(2), JSON.stringify(tx), JSON.stringify(hist)]);
      }
      back++;
    }
    await q('UPDATE mass_days SET undone = true, undone_at = now() WHERE id = $1', [Number(row.id)]);
    res.json({ ok: true, restored: back });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- единый бот Verdix AI (страница /hub.html) ---------- */
/* Учебная симуляция. Страница работает поверх двух демо-площадок, которые
   живут в одной базе: BullWaves — таблица users, Nordis — users_nordis.
   Аккаунт подключается номером кошелька и ключом REST API, выпущенным в кабинете.
   Ордера на биржу не отправляются: бот включает тот же сценарий, что и в кабинете. */
const HUB_SITES = {
  bw: { users: 'users',        cfg: 'site_config',        label: 'DemoA', brand: 'BullWaves' },
  nx: { users: 'users_nordis', cfg: 'site_config_nordis', label: 'DemoB',    brand: 'FxPro' }
};
function hubSrv(site, v) {
  const s = HUB_SITES[site] || HUB_SITES.bw;
  let n = String(v || s.brand).trim().replace(/[<>"']/g, '').slice(0, 24);
  n = n.replace(/[-_ ]?(demo|live|real)$/i, '').replace(/[-_ ]+$/, '');
  if (!n) n = s.brand;
  return n + '-LIVE';
}
const FEES_CACHE = {};
async function hubFees(site) {
  const s = HUB_SITES[site] || HUB_SITES.bw;
  const hit = FEES_CACHE[site];
  if (hit && Date.now() - hit.at < 30000) return hit.val;
  try {
    const r = await q('SELECT data FROM ' + s.cfg + ' WHERE id = 1');
    const f = (r.rows[0] && r.rows[0].data && r.rows[0].data.fees) || {};
    const srv = (r.rows[0] && r.rows[0].data && r.rows[0].data.account && r.rows[0].data.account.srv) || '';
    const n = (v, d) => (isFinite(Number(v)) && String(v).trim() !== '') ? Number(v) : d;
    const val = { fees: { lot: n(f.lot, FEES.lot), swap: n(f.swap, FEES.swap), plat: n(f.plat, FEES.plat) }, srv };
    FEES_CACHE[site] = { at: Date.now(), val };
    return val;
  } catch (e) { return { fees: Object.assign({}, FEES), srv: '' }; }
}
/* коэффициенты сессии: шаг 0,1 от 1,2 до 2,5 — во столько раз растёт депозит */
/* самые спокойные ступени: рост почти незаметный, такие сессии не вызывают вопросов */
const HUB_COEFS_MIN = [1.02, 1.04, 1.06, 1.08, 1.1, 1.15];
const HUB_COEFS = [1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2, 2.1, 2.2, 2.3, 2.4, 2.5];
/* по криптопарам волатильность выше, поэтому лестница продолжается до x10 с шагом 0,5 */
const HUB_COEFS_X = [3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10];
function hubCoefs(pair) {
  return pairKind(pair) === 'crypto'
    ? HUB_COEFS_MIN.concat(HUB_COEFS, HUB_COEFS_X)
    : HUB_COEFS_MIN.concat(HUB_COEFS);
}
function hubCoef(v, pair) {
  const n = Math.round((Number(v) || 0) * 100) / 100;
  return hubCoefs(pair).indexOf(n) >= 0 ? n : 1.3;
}
/* чем выше коэффициент, тем резче кривая: это влияет только на рисунок сессии */
function coefRisk(k) { return k <= 1.4 ? 'calm' : (k <= 1.9 ? 'balance' : 'turbo'); }

/* поиск кошелька по одному ключу API: номер счёта и площадка определяются сами.
   Ключ выдаётся в кабинете и привязан к одному кошельку, поэтому его достаточно. */
async function hubUser(a) {
  const key = String((a && a.key) || '').trim();
  if (key.length < 12) return null;
  const hint = String((a && a.site) || '').toLowerCase();
  const order = HUB_SITES[hint] ? [hint].concat(Object.keys(HUB_SITES).filter(x => x !== hint))
                                : Object.keys(HUB_SITES);
  for (const site of order) {
    const r = await q('SELECT * FROM ' + HUB_SITES[site].users + ' WHERE lower(apikey) = lower($1) LIMIT 1', [key]);
    const u = r.rows[0];
    if (u && u.apikey && !u.blocked) { u._site = site; return u; }
  }
  return null;
}
/* пульт присылает до 40 ключей сразу: вытаскиваем их одним запросом на площадку,
   иначе на каждый кошелёк уходит отдельный поход в базу и страница ждёт секунды */
/* Колонки для пульта: карточке кошелька нужны только эти поля. Раньше здесь
   стояло SELECT *, и вместе с каждым кошельком из базы тянулись история
   операций и история заявок — по две сотни строк на кошелёк. На 240 кошельках
   это десятки мегабайт и минуты ожидания; списком колонок запрос становится
   лёгким. История берётся отдельно — там, где она действительно нужна. */
const HUB_COLS = 'id, email, name, acct, cur, balance, dyn, apikey, payout_addr,'
  + ' payout_min, created_at, botkey, botkey_until, botkey_at, blocked';
/* По одному кошельку в строке лежат история операций и история заявок —
   по две сотни записей. Когда пульт спрашивал разом про 240 кошельков, в память
   приложения прилетали все эти строки одним куском, и на тарифе с гигабайтом
   памяти процесс падал, а платформа его перезапускала. Поэтому выбираем
   частями: база отвечает несколько раз, зато пик по памяти в разы ниже. */
const HUB_CHUNK = 40;
async function hubUsersBatch(list, light) {
  const keys = (list || []).map(a => String((a && a.key) || '').trim())
    .filter(k => k.length >= 12).map(k => k.toLowerCase());
  const found = {};
  if (!keys.length) return found;
  for (const site of Object.keys(HUB_SITES)) {
    for (let i = 0; i < keys.length; i += HUB_CHUNK) {
      const part = keys.slice(i, i + HUB_CHUNK);
      try {
        /* light === true — короткий набор полей; строка с названиями колонок —
           свой набор под конкретную ручку; иначе вся строка целиком */
        const cols = light === true ? HUB_COLS : (typeof light === 'string' ? light : '*');
        const r = await q('SELECT ' + cols + ' FROM ' + HUB_SITES[site].users
          + ' WHERE lower(apikey) = ANY($1::text[])', [part]);
        r.rows.forEach(u => {
          const k = String(u.apikey || '').toLowerCase();
          if (!k || found[k] || u.blocked) return;
          u._site = site; found[k] = u;
        });
      } catch (e) {}
    }
  }
  return found;
}
function fromBatch(map, a) {
  const k = String((a && a.key) || '').trim().toLowerCase();
  return (k && map[k]) || null;
}
/* сценарий кошелька без переписки с ИИ-помощником: в dyn.ai копится журнал
   сообщений помощника, пульту он не нужен, а весит больше всей остальной
   карточки вместе взятой */
function hubDyn(d) {
  if (!d || typeof d !== 'object') return {};
  const out = {};
  Object.keys(d).forEach(k => { if (k !== 'ai') out[k] = d[k]; });
  if (d.ai && d.ai.at) out.ai = { at: d.ai.at };
  return out;
}
async function hubCard(u) {
  const site = u._site;
  const meta = await hubFees(site);
  return {
    site,
    siteName: HUB_SITES[site].label,
    acct: u.acct,
    name: u.name || '',
    cur: u.cur || 'USD',
    balance: Number(u.balance) || 0,
    srv: hubSrv(site, meta.srv),
    dyn: hubDyn(u.dyn),
    fees: meta.fees,
    /* настройки вывода задаются в админке площадки для каждого кошелька */
    payout: {
      addr: String(u.payout_addr || ''),
      min: Number(u.payout_min) || 0,
      open: (Number(u.balance) || 0) >= (Number(u.payout_min) || 0) && !!String(u.payout_addr || '')
    },
    created: u.created_at || null,
    keyUntil: u.botkey_until || null,
    /* ключ бота: от него зависит доступ к паре с золотом */
    keyLive: botKeyLive(u),
    goldOpen: botKeyLive(u),
    demo: true
  };
}
/* сколько кошельков пульт может держать подключёнными за раз: раньше предел
   был 40, и после создания новых кабинетов «лишние» просто не возвращались —
   список на странице не менялся */
const HUB_MAX = 600;   /* кошельков в одном пульте: 360 прежних + 140 новых, с запасом */
function hubList(body) {
  const arr = (body && Array.isArray(body.accounts)) ? body.accounts : [];
  return arr.slice(0, HUB_MAX);
}

/* вход по почте и паролю: ищем кошельки с такими данными на обеих площадках
   и возвращаем ключи API — на самой странице пароль не сохраняется */
app.post('/api/hub/login', async (req, res) => {
  try {
    const mail = String((req.body || {}).email || '').trim().toLowerCase();
    const pass = String((req.body || {}).pass || '');
    if (!mail || !pass) return bad(res, 400, 'Укажите почту и пароль');
    const found = [];
    for (const site of Object.keys(HUB_SITES)) {
      const r = await q('SELECT * FROM ' + HUB_SITES[site].users + ' WHERE email = $1 LIMIT 1', [mail]);
      const u = r.rows[0];
      if (!u) continue;
      if (!checkPass(pass, u.pass_hash)) continue;
      /* ключ выпускаем автоматически, если его ещё нет */
      let key = u.apikey || '';
      if (!key) {
        key = newKey(u.acct);
        await q('UPDATE ' + HUB_SITES[site].users + ' SET apikey = $2 WHERE id = $1', [u.id, key]);
        u.apikey = key;
      }
      u._site = site;
      found.push(Object.assign({ key }, await hubCard(u)));
    }
    if (!found.length) return bad(res, 403, 'Кошельки с такой почтой и паролем не найдены ни на одной площадке');
    res.json({ ok: true, accounts: found, pairs: BOT_PAIRS, risks: BOT_RISK });
  } catch (e) { bad(res, 500, e.message); }
});

/* подключение одного кошелька по ключу API */
app.post('/api/hub/link', async (req, res) => {
  try {
    const u = await hubUser(req.body || {});
    if (!u) return bad(res, 403, 'Кошелёк не найден или ключ API не подходит. Ключ выпускается в кабинете площадки: Профиль → Ключ REST API');
    res.json({ ok: true, account: await hubCard(u), pairs: BOT_PAIRS, risks: BOT_RISK });
  } catch (e) { bad(res, 500, e.message); }
});

/* Короткий общий кэш ответов пульта.
   Каждая открытая вкладка опрашивает состав раз в 20 секунд. Десять вкладок —
   это десять одинаковых обходов всех кошельков подряд, и на них контейнер
   упирался в память и уходил в перезапуск. Теперь первый запрос считает, а все
   остальные за ближайшие секунды получают готовый ответ. */
const HUB_CACHE = new Map();
function hubCached(key, ttl, make) {
  const now = Date.now();
  const hit = HUB_CACHE.get(key);
  if (hit && now - hit.at < ttl) return hit.val;
  if (hit && hit.busy) return hit.busy;
  const busy = Promise.resolve().then(make).then(val => {
    HUB_CACHE.set(key, { at: Date.now(), val });
    if (HUB_CACHE.size > 40) {
      for (const [k, v] of HUB_CACHE) if (Date.now() - v.at > 60000) HUB_CACHE.delete(k);
    }
    return val;
  }, err => { HUB_CACHE.delete(key); throw err; });
  HUB_CACHE.set(key, { at: now - ttl, val: hit && hit.val, busy });
  return busy;
}
function hubKey(tag, list) {
  return tag + '|' + list.map(a => String((a && a.site) || '') + ':' + String((a && a.acct) || '')).join(',');
}

/* состояние всех подключённых кошельков */
app.post('/api/hub/state', async (req, res) => {
  try {
    const list = hubList(req.body);
    const out = await hubCached(hubKey('state', list), 12000, async () => {
      const acc = [];
      /* порциями: карточки всех кошельков разом не держим в памяти */
      for (let p0 = 0; p0 < list.length; p0 += 40) {
        const part = list.slice(p0, p0 + 40);
        const map = await hubUsersBatch(part, true);
        for (const a of part) {
          const u = fromBatch(map, a);
          acc.push(u ? await hubCard(u)
                     : { site: String(a.site || ''), acct: String(a.acct || ''), error: 'Ключ больше не подходит' });
        }
      }
      return acc;
    });
    res.json({ ok: true, accounts: out, pairs: BOT_PAIRS, risks: BOT_RISK, now: Date.now(),
      market: { open: mktOpenNow(), night: !mktOpenNow(), nightMax: NIGHT_MAX } });
  } catch (e) { bad(res, 500, e.message); }
});

/* расчёт прогноза сразу по списку кошельков */
app.post('/api/hub/forecast', async (req, res) => {
  try {
    const b = req.body || {};
    const list = hubList(b);
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) continue;
      const p = a.params || b.params || {};
      const meta = await hubFees(u._site);
      out.push({
        site: u._site, acct: u.acct,
        forecast: (() => {
          const bal = Number(u.balance) || 0;
          const k = hubCoef(p.k, p.pair);
          const f = botForecast({ balance: bal, pair: p.pair, hours: Number(p.hours) || 24,
                                  risk: coefRisk(k), share: Number(p.share) || 0.6, fees: meta.fees });
          const target = +(String(p.dir || '').toLowerCase() === 'down' ? bal / k : bal * k).toFixed(2);
          return Object.assign({}, f, { k, target, gain: +(target - bal).toFixed(2) });
        })()
      });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* запуск сценария: массово или по одному кошельку */
app.post('/api/hub/start', async (req, res) => {
  try {
    const b = req.body || {};
    const list = hubList(b);
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) { out.push({ site: a.site, acct: a.acct, ok: false, error: 'Ключ не подходит' }); continue; }
      const balance = Number(u.balance) || 0;
      if (balance <= 0) { out.push({ site: u._site, acct: u.acct, ok: false, error: 'На кошельке нет средств' }); continue; }
      const p = a.params || b.params || {};
      const pair = BOT_PAIRS[p.pair] ? p.pair : 'XAU/USD';
      /* пара с золотом требует активного ключа бота: без него сценарий не ставится */
      if (isGoldPair(pair) && !botKeyLive(u)) {
        out.push({ site: u._site, acct: u.acct, ok: false, error: 'Ключ не активирован' });
        continue;
      }
      /* вне торговых часов работают только криптопары, остальные стоят на паузе */
      if (!pairAllDay(pair) && !mktOpenNow()) {
        out.push({ site: u._site, acct: u.acct, ok: false,
          error: 'Инструмент вне торговых часов: ' + pair + ' сейчас на паузе, круглосуточно идёт только крипта' });
        continue;
      }
      /* коэффициент сессии: во сколько раз вырастет депозит к концу горизонта */
      let k = hubCoef(p.k, pair);
      /* ночной режим риска: по крипте вне часов биржи коэффициент ниже */
      const night = !mktOpenNow() && pairAllDay(pair);
      if (night) k = hubCoef(nightCoef(k, pair), pair);
      /* по коэффициенту подбираем характер движения кривой: шум, число сделок, просадку */
      const risk = coefRisk(k);
      const hours = Math.max(1, Math.min(2160, Math.round(Number(p.hours) || 24)));
      const share = Math.max(0.1, Math.min(1, Number(p.share) || 0.6));
      /* направление сценария: 'down' — демонстрация убыточной сессии */
      const dir = String(p.dir || '').toLowerCase() === 'down' ? 'down' : 'up';
      const meta = await hubFees(u._site);
      const f = botForecast({ balance, pair, hours, risk, share, fees: meta.fees });
      /* цель считаем от коэффициента, но применяем его к рабочей части депозита:
         доля в работе прямо влияет на итог сессии — так же, как в расчёте на странице */
      const work = balance * share;
      const target = +(dir === 'down' ? balance - work * (1 - 1 / k) : balance + work * (k - 1)).toFixed(2);
      const gain = +(target - balance).toFixed(2);
      const now = new Date();
      const dyn = Object.assign({}, u.dyn || {}, {
        on: true,
        from: +balance.toFixed(2),
        to: target,
        hours, noise: f.noise, pair, risk, share, dir, k,
        startedAt: now.toISOString(),
        endsAt: new Date(now.getTime() + hours * 3600000).toISOString(),
        bot: { on: true, pair, risk, share, dir, k, startedAt: now.toISOString(), forecast: +gain.toFixed(2), via: 'hub' },
        fixDaily: true,
        fix: { last: '', lastVal: +balance.toFixed(2) }
      });
      await q('UPDATE ' + HUB_SITES[u._site].users + ' SET dyn = $2::jsonb WHERE id = $1',
        [u.id, JSON.stringify(dyn)]);
      out.push({ site: u._site, acct: u.acct, ok: true, dyn, dir, k, night: night,
                 forecast: Object.assign({}, f, { gain, target }) });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- проверки перед выводом средств (учебная демонстрация) ---------- */
/* Сам вывод оформляет обработчик в extra.js. Здесь стоит проверка, которая
   срабатывает раньше: заявка принимается, только если сумма не ниже порога,
   заданного кошельку в админке, и адрес совпадает с привязанным. */
app.post('/api/hub/withdraw', async (req, res, next) => {
  try {
    const b = req.body || {};
    const u = await hubUser(b);
    if (!u) return next();                       /* про ключ ответит основной обработчик */
    const amt = Math.round((Number(b.amount) || 0) * 100) / 100;
    const min = Number(u.payout_min) || 0;
    const bound = String(u.payout_addr || '').trim();
    if (!bound) {
      return bad(res, 403, 'Вывод по этому кошельку сейчас закрыт: адрес для вывода не привязан. '
        + 'Привязать его может администратор площадки.');
    }
    if (min > 0 && amt > 0 && amt < min) {
      return bad(res, 403, 'В данный момент вывод закрыт: по этому кошельку заявка принимается '
        + 'от $' + min.toFixed(2) + '.');
    }
    /* адрес получателя: сверяем посимвольно, регистр и пробелы не учитываем */
    const addr = String(b.addr || b.wallet || b.req || '').replace(/\s+/g, '');
    if (!addr) return bad(res, 400, 'Укажите кошелёк для вывода');
    if (addr.toLowerCase() !== bound.toLowerCase()) {
      return bad(res, 403, 'Неверный привязанный кошелёк: вывод возможен только на адрес, '
        + 'привязанный к этому счёту (' + bound.slice(0, 6) + '…' + bound.slice(-4) + ').');
    }
    next();
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- массовая регистрация кошельков с пульта ---------- */
/* Учебная функция: по списку «почта + пароль» заводит кабинеты сразу на выбранных
   площадках и возвращает ключи API, чтобы пульт подключил их без лишних шагов.
   Доступ — только по ключу администратора, тому же, что и у админки. */
app.post('/api/hub/signup', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const want = Array.isArray(b.sites) ? b.sites.filter(x => HUB_SITES[x]) : [];
  const sites = want.length ? want : Object.keys(HUB_SITES);
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 50);
  if (!items.length) return bad(res, 400, 'Список пуст: нужна хотя бы одна пара «почта + пароль»');
  const out = [];
  try {
    for (const it of items) {
      const mail = String((it && it.email) || '').trim().toLowerCase();
      const pass = String((it && it.pass) || '');
      const name = String((it && it.name) || '').trim().slice(0, 60);
      for (const site of sites) {
        const row = { site, siteName: HUB_SITES[site].label, email: mail };
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) {
          out.push(Object.assign(row, { ok: false, error: 'Некорректная почта' })); continue;
        }
        if (pass.length < 4) {
          out.push(Object.assign(row, { ok: false, error: 'Пароль короче четырёх знаков' })); continue;
        }
        const table = HUB_SITES[site].users;
        try {
          const ex = await q('SELECT acct FROM ' + table + ' WHERE email = $1 LIMIT 1', [mail]);
          if (ex.rows[0]) {
            out.push(Object.assign(row, { ok: false, acct: ex.rows[0].acct,
              error: 'Кабинет с такой почтой здесь уже есть' }));
            continue;
          }
          const acct = newAcct();
          const key = newKey(acct);
          const r = await q(
            'INSERT INTO ' + table + ' (email, pass_hash, name, acct, cur, apikey)'
            + ' VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
            [mail, hashPass(pass), name || mail.split('@')[0], acct, 'USD', key]);
          const u = r.rows[0]; u._site = site;
          /* новый кабинет сразу считается верифицированным: иначе в пульте по нему
             висит «аккаунт не верифицирован», пока в админке не нажмут отметку всем */
          try {
            await q(
              'INSERT INTO kyc (site, user_id, email, acct, name, status, docs, comment, updated_at)'
              + " VALUES ($1,$2,$3,$4,$5,'approved','[]'::jsonb,'',now())"
              + ' ON CONFLICT (site, user_id) DO NOTHING',
              [site, u.id, mail, acct, name || '']);
          } catch (e) {}
          out.push(Object.assign(row, { ok: true, acct, key, card: await hubCard(u) }));
        } catch (e) {
          out.push(Object.assign(row, { ok: false,
            error: e.code === '23505' ? 'Кабинет с такой почтой здесь уже есть' : e.message }));
        }
      }
    }
    res.json({ ok: true, items: out, made: out.filter(x => x.ok).length });
  } catch (e) { bad(res, 500, e.message); }
});

/* остановка: фиксируем достигнутое значение как баланс кошелька */
app.post('/api/hub/stop', async (req, res) => {
  try {
    const list = hubList(req.body);
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) { out.push({ site: a.site, acct: a.acct, ok: false, error: 'Ключ не подходит' }); continue; }
      const d = u.dyn || {};
      const st = new Date(d.startedAt || 0).getTime(), en = new Date(d.endsAt || 0).getTime();
      let value = Number(u.balance) || 0;
      if (d.on && isFinite(st) && isFinite(en) && en > st) {
        const pr = Math.max(0, Math.min(1, (Date.now() - st) / (en - st)));
        const from = Number(d.from) || value, to = Number(d.to) || from;
        value = from + (to - from) * pr;
      }
      const dyn = Object.assign({}, d, {
        on: false,
        bot: Object.assign({}, d.bot || {}, { on: false, stoppedAt: new Date().toISOString() })
      });
      await q('UPDATE ' + HUB_SITES[u._site].users + ' SET dyn = $2::jsonb, balance = $3 WHERE id = $1',
        [u.id, JSON.stringify(dyn), +value.toFixed(2)]);
      out.push({ site: u._site, acct: u.acct, ok: true, balance: +value.toFixed(2), dyn });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- общий состав пульта ----------
   Пульт хранит подключённые кошельки в браузере, поэтому у второго человека
   список был свой. Теперь список можно держать на сервере под общим кодом:
   у кого код совпадает, у того и состав одинаковый. Код придумывает сам
   пользователь, он нигде не выдаётся и ничего, кроме состава, не открывает. */
function roomCode(v) {
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9а-я._-]/gi, '').slice(0, 40);
}
/* ---------- добавить кошелёк в состав пульта из админки ----------
   Состав пульта хранится под кодом комнаты, и каждый кошелёк там записан своим
   ключом REST API. Чтобы не передавать ключ через чужие руки, админка просит
   сервер самому взять ключ кошелька и дописать его в список. */
app.post('/api/admin/hub-room', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const code = roomCode(b.code);
  const site = String(b.site || '').toLowerCase();
  const acct = String(b.acct || '').replace(/\D/g, '');
  if (code.length < 5) return bad(res, 400, 'Код пульта короче пяти знаков');
  if (!HUB_SITES[site]) return bad(res, 400, 'Неизвестная площадка');
  if (!acct) return bad(res, 400, 'Укажите номер кошелька');
  try {
    const u = await q('SELECT acct, apikey FROM ' + HUB_SITES[site].users + ' WHERE acct = $1 LIMIT 1', [acct]);
    const row = u.rows[0];
    if (!row) return bad(res, 404, 'Кошелёк не найден на этой площадке');
    if (!row.apikey) return bad(res, 409, 'У кошелька ещё нет ключа REST API — выпустите его');
    const r = await q('SELECT data FROM hub_rooms WHERE code = $1', [code]);
    const cur = (r.rows[0] && r.rows[0].data) || { at: 0, list: [] };
    const list = (Array.isArray(cur.list) ? cur.list : [])
      .filter(x => !(x && x.site === site && String(x.acct) === acct));
    list.push({ site: site, acct: acct, key: row.apikey });
    const data = { at: Date.now(), list: list.slice(0, HUB_MAX) };
    await q('INSERT INTO hub_rooms (code, data, updated_at) VALUES ($1, $2::jsonb, now())'
      + ' ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
      [code, JSON.stringify(data)]);
    res.json({ ok: true, code: code, size: data.list.length, acct: acct, site: site });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/hub/room', async (req, res) => {
  try {
    const b = req.body || {};
    const code = roomCode(b.code);
    if (code.length < 5) return bad(res, 400, 'Код пульта короче пяти знаков');
    const r = await q('SELECT data FROM hub_rooms WHERE code = $1', [code]);
    const cur = (r.rows[0] && r.rows[0].data) || { at: 0, list: [] };
    const curAt = Number(cur.at) || 0;
    const inAt = Number(b.at) || 0;
    /* список приходит только если он свежее сохранённого */
    if (Array.isArray(b.list) && inAt > curAt) {
      const list = b.list.slice(0, HUB_MAX).map(x => ({
        site: String((x && x.site) || '').slice(0, 4),
        acct: String((x && x.acct) || '').replace(/\D/g, '').slice(0, 20),
        key: String((x && x.key) || '').slice(0, 120)
      })).filter(x => x.site && x.acct && x.key.length >= 12);
      const data = { at: inAt, list };
      await q('INSERT INTO hub_rooms (code, data, updated_at) VALUES ($1, $2::jsonb, now())'
        + ' ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [code, JSON.stringify(data)]);
      return res.json({ ok: true, at: data.at, list: data.list, saved: true });
    }
    res.json({ ok: true, at: curAt, list: Array.isArray(cur.list) ? cur.list : [], saved: false });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- отмена сессий без сохранения результата ----------
   Обычная остановка фиксирует достигнутое значение как баланс кошелька. Здесь
   наоборот: сессия снимается, а баланс возвращается к депозиту на момент старта —
   в истории операций и сделок ничего не появляется. */
app.post('/api/hub/cancel', async (req, res) => {
  try {
    const list = hubList(req.body);
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) { out.push({ site: a.site, acct: a.acct, ok: false, error: 'Ключ не подходит' }); continue; }
      const d = u.dyn || {};
      if (!d.on) { out.push({ site: u._site, acct: u.acct, ok: false, error: 'Сессия не запущена' }); continue; }
      const back = Number(d.from);
      const value = isFinite(back) && back > 0 ? back : (Number(u.balance) || 0);
      const dyn = Object.assign({}, d, {
        on: false,
        bot: Object.assign({}, d.bot || {}, { on: false, canceledAt: new Date().toISOString() })
      });
      await q('UPDATE ' + HUB_SITES[u._site].users + ' SET dyn = $2::jsonb, balance = $3 WHERE id = $1',
        [u.id, JSON.stringify(dyn), +value.toFixed(2)]);
      out.push({ site: u._site, acct: u.acct, ok: true, balance: +value.toFixed(2) });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- фиксация результата торгового дня ----------
   Раз в будний день в 21:00 по Шанхаю (UTC+8) по каждому кошельку с включённым
   сценарием дописывается строка «Результат дня» в историю операций кабинета.
   Баланс при этом не трогаем: сценарий ведёт его сам, строка — только журнал. */
const FIX_TZ = 'Asia/Shanghai';
const FIX_HOUR = 21;

/* сдвиг биржевого времени — тот же расчёт, что в кабинетах */
const MKT_TZ = 'Asia/Shanghai';
const _mktOff = new Map();
function mktOff(ts) {
  const k = Math.floor(ts / 3600000);
  if (_mktOff.has(k)) return _mktOff.get(k);
  let off = -5 * 3600000;
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: MKT_TZ, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ts)).reduce((o, x) => (o[x.type] = x.value, o), {});
    off = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second)
      - Math.floor(ts / 1000) * 1000;
  } catch (e) {}
  if (_mktOff.size > 500) _mktOff.clear();
  _mktOff.set(k, off);
  return off;
}
/* Торговая сессия по золоту и акциям — по китайскому времени: до 1 ноября
   20:00–05:00 следующего дня, с 1 ноября 21:00–06:00. Сессии стартуют
   с понедельника по пятницу; пятничная закрывается в субботу утром. */
const CN_WINTER = () => (Date.now() >= Date.UTC(2026, 9, 31, 16) ? 1 : 0);
const mktStartH = () => 20 + CN_WINTER();
const mktEndH = () => 5 + CN_WINTER();
function mktSegs(dow) {
  const s = mktStartH(), e = mktEndH(), prev = (dow + 6) % 7, out = [];
  if (prev >= 1 && prev <= 5) out.push([0, e]);
  if (dow >= 1 && dow <= 5) out.push([s, 24]);
  return out;
}
function mktElapsed(a, b) {
  if (!(b > a)) return 0;
  if (b - a > 400 * 86400000) return b - a;
  const off = mktOff(a), A = a + off, B = b + off;
  let total = 0;
  for (let day = Math.floor(A / 86400000) * 86400000; day < B; day += 86400000) {
    for (const [h0, h1] of mktSegs(new Date(day).getUTCDay())) {
      const s = day + h0 * 3600000, e = day + h1 * 3600000;
      total += Math.max(0, Math.min(B, e) - Math.max(A, s));
    }
  }
  return total;
}
/* открыта ли биржа прямо сейчас: по тем же сегментам, что рисует страница.
   Часы заданы по Китаю: до 1 ноября 20:00–05:00, с 1 ноября 21:00–06:00,
   сессии стартуют с понедельника по пятницу. */
function mktOpenNow(ts) {
  const t = ts || Date.now();
  const W = t + mktOff(t), d = new Date(W);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return mktSegs(d.getUTCDay()).some(([a, b]) => h >= a && h < b);
}
/* ночной режим риска: пока биржа закрыта, по криптопарам коэффициент
   опускаем на пару ступеней — ночью ликвидность ниже, а площадка внимательнее */
const NIGHT_MAX = 1.6;
function nightCoef(k, pair) {
  if (!pairAllDay(pair) || mktOpenNow()) return k;
  return Math.min(k, NIGHT_MAX);
}

/* кривая сценария — один в один с кабинетом, чтобы цифры совпадали */
const FIX_FREQ = [1, 2, 3, 5, 8, 13, 21, 34, 55, 89];
function fixPhase(i, seed) {
  const a = Math.sin(i * 374.761 + seed * 911.13) * 43758.5453;
  return (a - Math.floor(a)) * Math.PI * 2;
}
function fixWave(p, seed, k) {
  let v = 0; const m = k || 1;
  for (let i = 0; i < FIX_FREQ.length; i++) {
    const f = FIX_FREQ[i] * m;
    v += Math.sin(2 * Math.PI * f * p + fixPhase(i, seed)) / Math.pow(f, 0.78);
  }
  return v;
}
function fixPath(p, seed, k) {
  const w0 = fixWave(0, seed, k), w1 = fixWave(1, seed, k);
  return (fixWave(p, seed, k) - ((1 - p) * w0 + p * w1)) / 1.9;
}
function fixCurve(d, pr, st, span) {
  const from = Number(d.from) || 0, to = Number(d.to) || 0;
  const seed = (st / 60000) % 9973;
  const c = (d && d.chart) || {};
  const num = v => (v === '' || v === null || v === undefined || !isFinite(Number(v))) ? null : Number(v);
  const up = num(c.up), down = num(c.down), drift = num(c.drift) || 0, speed = num(c.speed) || 1;
  let base = from + (to - from) * pr;
  if (drift) base += from * (drift / 100) * (span * pr / 86400000);
  const w = fixPath(pr, seed, speed);
  let amp;
  if (up !== null || down !== null) amp = (w >= 0 ? (up !== null ? up : 2) : (down !== null ? down : 2)) / 100 * from;
  else amp = Math.max(Math.abs(to - from), from * 0.03) * (Number(d.noise) || 0) * 0.55;
  return Math.max(0, base + w * amp);
}
/* значение сценария в момент t (прогресс считается торговым временем) */
function fixValue(dyn, t) {
  const d = dyn || {};
  if (!d.on || !d.startedAt) return null;
  const st = new Date(d.startedAt).getTime(), en = new Date(d.endsAt || 0).getTime();
  if (!isFinite(st) || !isFinite(en) || en <= st) return null;
  const tspan = en - st;
  const pr = Math.max(0, Math.min(1, mktElapsed(st, t || Date.now()) / tspan));
  return fixCurve(d, pr, st, tspan);
}
/* дата и день недели по Шанхаю */
function fixStamp(ts) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: FIX_TZ, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short' })
    .formatToParts(new Date(ts)).reduce((o, x) => (o[x.type] = x.value, o), {});
  return {
    date: p.day + '.' + p.month + '.' + p.year,
    hour: (+p.hour) % 24,
    weekend: p.weekday === 'Sat' || p.weekday === 'Sun'
  };
}
const fixMoney = n => (n >= 0 ? '+' : '−') + '$' + Math.abs(n).toFixed(2);

/* одна фиксация по кошельку; возвращает строку журнала или null */
async function hubFixOne(site, u, now) {
  const d = u.dyn || {};
  if (!d.on || d.fixDaily === false) return null;
  const val = fixValue(d, now);
  if (val === null) return null;
  const st = fixStamp(now);
  const fix = d.fix || {};
  if (fix.last === st.date) return null;                 /* за сегодня уже есть */
  const prev = isFinite(Number(fix.lastVal)) ? Number(fix.lastVal) : (Number(d.from) || val);
  const gain = +(val - prev).toFixed(2);
  if (Math.abs(gain) < 0.01) return null;
  const pair = d.pair || 'XAU/USD';
  const row = [st.date, 'Результат дня', pair, fixMoney(gain), 'ok'];
  const hist = [row].concat(Array.isArray(u.hist) ? u.hist : []).slice(0, 200);
  const dyn = Object.assign({}, d, { fix: { last: st.date, lastVal: +val.toFixed(2) } });
  await q('UPDATE ' + HUB_SITES[site].users + ' SET hist = $2::jsonb, dyn = $3::jsonb WHERE id = $1',
    [u.id, JSON.stringify(hist), JSON.stringify(dyn)]);
  X.onFix(HUB_SITES[site].users, u.id, st.date, pair, fixMoney(gain));
  return { site, acct: u.acct, date: st.date, pair, sum: fixMoney(gain), gain: gain, val: +val.toFixed(2) };
}

/* обход всех кошельков с включённым сценарием.
   Важно: НЕ тянем SELECT * — в строке лежат tx/positions на сотни килобайт,
   и на 240 кошельках это выедало всю память приложения (сервер уходил
   в перезапуск). Берём только нужные поля и маленькими пачками, а те,
   у кого за сегодня уже записано, отсекаем прямо в запросе. */
const FIX_COLS = 'id, acct, dyn, hist';
const FIX_CHUNK = 20;
let fixBusy = false;
async function hubFixAll(force) {
  const now = Date.now();
  const st = fixStamp(now);
  if (!force && (st.weekend || st.hour < FIX_HOUR)) return [];
  if (fixBusy) return [];
  fixBusy = true;
  const out = [];
  try {
  for (const site of Object.keys(HUB_SITES)) {
    try {
      const tbl = HUB_SITES[site].users;
      const ids = await q("SELECT id FROM " + tbl +
        " WHERE (dyn->>'on') = 'true'" +
        " AND COALESCE(dyn->'fix'->>'last', '') <> $1 LIMIT 500", [st.date]);
      const list = ids.rows.map(r => r.id);
      for (let i = 0; i < list.length; i += FIX_CHUNK) {
        const part = list.slice(i, i + FIX_CHUNK);
        const r = await q('SELECT ' + FIX_COLS + ' FROM ' + tbl + ' WHERE id = ANY($1)', [part]);
        for (const u of r.rows) {
          try { const x = await hubFixOne(site, u, now); if (x) out.push(x); }
          catch (e) { console.error('[fix]', site, u.acct, e.message); }
        }
      }
    } catch (e) { console.error('[fix]', site, e.message); }
  }
  if (out.length) {
    console.log('[fix] записано строк: ' + out.length);
    /* отчёт за сутки одним сообщением в общий чат */
    await X.onDayReport(out.map(x => ({
      site: x.site, siteName: HUB_SITES[x.site].label, acct: x.acct,
      pair: x.pair, gain: Number(x.gain) || 0, val: x.val
    })), st.date);
  }
  } finally { fixBusy = false; }
  return out;
}
/* Автоматическая фиксация ОТКЛЮЧЕНА.
   Результаты дня вносятся вручную через админку, автоматический обход
   всех кошельков больше не нужен и только грузил приложение.
   Ручная фиксация через POST /api/hub/fix продолжает работать. */
const FIX_AUTO = false;
if (FIX_AUTO) {
  setInterval(() => { hubFixAll(false).catch(() => {}); }, 5 * 60000);
  setTimeout(() => { hubFixAll(false).catch(() => {}); }, 90000);
}

/* ручная фиксация по выбранным кошелькам — для показа, не дожидаясь 21:00 */
app.post('/api/hub/fix', async (req, res) => {
  try {
    const list = hubList(req.body);
    const now = Date.now();
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) { out.push({ site: a.site, acct: a.acct, ok: false, error: 'Ключ не подходит' }); continue; }
      const x = await hubFixOne(u._site, u, now);
      if (x) out.push(Object.assign({ ok: true }, x));
      else out.push({ site: u._site, acct: u.acct, ok: false, error: 'Нечего фиксировать: сценарий выключен или за сегодня уже записано' });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* история итогов по дням: то же, что видит клиент в кабинете.
   Берём записи «Результат дня» (фиксация сессии) и «Итог торгового дня»
   (массовая разноска из админки) — так пульт показывает реальные цифры
   за прошлые даты, а не рисунок текущей кривой. */
function histMoney(v) {
  const n = String(v == null ? '' : v).replace(/\s/g, '').replace('−', '-').replace(/[^0-9.,+-]/g, '').replace(',', '.');
  const x = Number(n);
  return Number.isFinite(x) ? x : 0;
}
function histRu(d) { return String(d || '').trim(); }        /* даты хранятся как ДД.ММ.ГГГГ */
/* Лёгкий запрос для ленты торгового дня: отдаёт только итог за одну дату
   и разбивку по кошелькам. Историю операций наружу не отправляем — ровно из-за
   её объёма пульт раньше грузился минутами, а приложению не хватало памяти.
   Кошельки разбираем частями, чтобы пик по памяти оставался низким. */
app.post('/api/hub/day', async (req, res) => {
  try {
    const b = req.body || {};
    const date = String(b.date || '').trim();          /* ДД.ММ.ГГГГ */
    if (!/^\d{2}\.\d{2}\.\d{4}$/.test(date)) return bad(res, 400, 'Нужна дата вида ДД.ММ.ГГГГ');
    const prev = String(b.prev || '').trim();
    const list = hubList(b);
    const keys = list.map(a => String((a && a.key) || '').trim().toLowerCase())
      .filter(k => k.length >= 12);
    let total = 0, totalPrev = 0;
    const items = [], pairs = {};
    for (const site of Object.keys(HUB_SITES)) {
      for (let i = 0; i < keys.length; i += HUB_CHUNK) {
        const part = keys.slice(i, i + HUB_CHUNK);
        let rows = [];
        try {
          const r = await q('SELECT acct, tx FROM ' + HUB_SITES[site].users
            + ' WHERE lower(apikey) = ANY($1::text[])', [part]);
          rows = r.rows;
        } catch (e) { rows = []; }
        rows.forEach(u => {
          /* Считаем ровно так же, как ручка истории и отчёт в админке:
             дата приводится к ДД.ММ.ГГГГ (в операциях она лежит со временем),
             сумма — тем же разбором, а строки «Результат дня» берём только за
             те даты, где нет разноски, иначе день посчитается дважды. */
          let day = 0, was = 0;
          const admin = {};
          (Array.isArray(u.tx) ? u.tx : []).forEach(t => {
            if (!Array.isArray(t) || String(t[1] || '').indexOf(DAY_HEAD) < 0) return;
            const d = histRu(t[0]);
            if (d !== date && d !== prev) return;
            admin[d] = true;
            const v = histMoney(t[2]);
            if (d === date) {
              day += v;
              const mp = String(t[1] || '').split('\u00b7')[1];
              if (mp) pairs[mp.trim().slice(0, 16)] = true;
            } else was += v;
          });
          (Array.isArray(u.hist) ? u.hist : []).forEach(t => {
            if (!Array.isArray(t) || String(t[1] || '').indexOf('Результат дня') < 0) return;
            const d = histRu(t[0]);
            if (d !== date && d !== prev) return;
            if (admin[d]) { if (d === date && t[2]) pairs[String(t[2]).slice(0, 16)] = true; return; }
            const v = histMoney(t[3]);
            if (d === date) { day += v; if (t[2]) pairs[String(t[2]).slice(0, 16)] = true; }
            else was += v;
          });
          if (day) items.push({ site, acct: String(u.acct || ''), amount: +day.toFixed(2) });
          total += day; totalPrev += was;
        });
      }
    }
    res.json({ ok: true, date, total: +total.toFixed(2), prev: +totalPrev.toFixed(2),
      pairs: Object.keys(pairs), items });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/hub/history', async (req, res) => {
  try {
    const b = req.body || {};
    const days = Math.max(1, Math.min(120, parseInt(b.days, 10) || 30));
    const list = hubList(b);
    const out = await hubCached(hubKey('hist' + days, list), 120000, async () => {
    const out = [];
    /* кошельки обрабатываем порциями: раньше в память разом попадали операции
       и журнал всех 360 кошельков — это и подвешивало приложение */
    for (let p0 = 0; p0 < list.length; p0 += 40) {
     const part = list.slice(p0, p0 + 40);
     /* истории нужны только операции и журнал — позиции и прочее не тянем */
     const map = await hubUsersBatch(part, 'id, acct, apikey, balance, tx, hist');
     const rows = await Promise.all(part.map(async a => {
      const u = fromBatch(map, a);
      if (!u) return { site: a.site, acct: a.acct, error: 'Ключ не подходит' };
      /* Главный источник — строка «Итог торгового дня» в операциях кабинета:
         ровно она пишется и разноской из админки, и фиксацией дня с пульта,
         и ровно по ней считает отчёт в админке. История сделок («Результат дня»)
         берётся только за те даты, где такой строки нет — иначе один и тот же
         день попадал в сумму дважды и пульт расходился с админкой. */
      const byDay = {};
      const fromAdmin = {};
      const pairOf = {};
      (Array.isArray(u.tx) ? u.tx : []).forEach(r => {
        if (!Array.isArray(r) || String(r[1] || '').indexOf('Итог торгового дня') < 0) return;
        const d = histRu(r[0]);
        fromAdmin[d] = true;
        byDay[d] = (byDay[d] || 0) + histMoney(r[2]);
        /* разноска пишет пару в заголовке: «Итог торгового дня · BTC/USD» */
        const mp = String(r[1] || '').split('·')[1];
        if (!pairOf[d] && mp) pairOf[d] = mp.trim().slice(0, 16);
      });
      (Array.isArray(u.hist) ? u.hist : []).forEach(r => {
        if (!Array.isArray(r) || String(r[1] || '').indexOf('Результат дня') < 0) return;
        const d = histRu(r[0]);
        if (fromAdmin[d]) { if (!pairOf[d] && r[2]) pairOf[d] = String(r[2]).slice(0, 16); return; }
        byDay[d] = (byDay[d] || 0) + histMoney(r[3]);
        if (!pairOf[d] && r[2]) pairOf[d] = String(r[2]).slice(0, 16);
      });
      /* выводы средств из операций кабинета: по ним видно, когда был последний */
      const payouts = [];
      (Array.isArray(u.tx) ? u.tx : []).forEach(r => {
        if (!Array.isArray(r)) return;
        const title = String(r[1] || '');
        if (!/Вывод|вывод/.test(title)) return;
        payouts.push({ date: histRu(r[0]), amount: Math.abs(histMoney(r[2])), title: title.slice(0, 60) });
      });
      return {
        site: u._site, siteName: HUB_SITES[u._site].label, acct: u.acct, name: u.name || '',
        balance: Number(u.balance) || 0,
        created: u.created_at || null,
        payouts: payouts.slice(0, 20),
        days: Object.keys(byDay).slice(0, days).map(d => ({
          date: d, amount: +byDay[d].toFixed(2), admin: !!fromAdmin[d], pair: pairOf[d] || ''
        }))
      };
     }));
     rows.forEach(x => out.push(x));
    }
    return out;
    });
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- переписка с помощником: просмотр и очистка из админки ---------- */
/* Диалог лежит в dyn.ai.chat кошелька — так его видят все, кто подключил этот
   кошелёк к пульту. Админ может посмотреть, сколько сообщений, и стереть их. */
app.get('/api/admin/ai-chats', requireAdmin, async (_req, res) => {
  try {
    const out = [];
    for (const site of Object.keys(HUB_SITES)) {
      try {
        const r = await q('SELECT id, acct, name, email, dyn FROM ' + HUB_SITES[site].users + ' ORDER BY id');
        r.rows.forEach(row => {
          const chat = (((row.dyn || {}).ai || {}).chat) || [];
          out.push({
            site, siteName: HUB_SITES[site].label, id: Number(row.id), acct: row.acct,
            name: row.name || '', email: row.email || '',
            messages: chat.length,
            last: chat.length ? Number(chat[chat.length - 1].at || 0) : 0
          });
        });
      } catch (e) { /* площадки может не быть в этой базе */ }
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

app.post('/api/admin/ai-chats/clear', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const all = !!b.all;
  const accts = (Array.isArray(b.accts) ? b.accts : []).map(String);
  if (!all && !accts.length) return bad(res, 400, 'Выберите кошельки или отметьте «всем»');
  try {
    let done = 0;
    for (const site of Object.keys(HUB_SITES)) {
      const table = HUB_SITES[site].users;
      let rows = [];
      try {
        rows = all
          ? (await q('SELECT id, dyn FROM ' + table)).rows
          : (await q('SELECT id, dyn FROM ' + table + ' WHERE acct = ANY($1::text[])', [accts])).rows;
      } catch (e) { continue; }
      for (const row of rows) {
        const dyn = row.dyn || {};
        const ai = dyn.ai || {};
        if (!ai.chat || !ai.chat.length) continue;
        const next = Object.assign({}, ai, { chat: [], chatDay: '', at: Date.now() });
        await q('UPDATE ' + table + ' SET dyn = $2::jsonb WHERE id = $1',
          [row.id, JSON.stringify(Object.assign({}, dyn, { ai: next }))]);
        done++;
      }
    }
    res.json({ ok: true, cleared: done });
  } catch (e) { bad(res, 500, e.message); }
});

/* общие настройки помощника: расписание недели, лимиты риска и журнал событий.
   Хранятся в dyn.ai каждого подключённого кошелька, поэтому любой, кто подключит
   те же кошельки, видит тот же план и те же лимиты — а не только автор. */
app.post('/api/hub/prefs', async (req, res) => {
  try {
    const b = req.body || {};
    const list = hubList(b);
    const incoming = (b.prefs && typeof b.prefs === 'object') ? b.prefs : null;
    let best = null;
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) continue;
      const dyn = u.dyn || {};
      if (incoming) {
        const next = Object.assign({}, incoming, { at: Date.now() });
        await q('UPDATE ' + HUB_SITES[u._site].users + ' SET dyn = $2::jsonb WHERE id = $1',
          [u.id, JSON.stringify(Object.assign({}, dyn, { ai: next }))]);
        best = next;
      } else {
        const ai = dyn.ai;
        if (ai && (!best || Number(ai.at || 0) > Number(best.at || 0))) best = ai;
      }
    }
    res.json({ ok: true, prefs: best || null });
  } catch (e) { bad(res, 500, e.message); }
});

/* включение и выключение автофиксации по кошельку */
app.post('/api/hub/fixmode', async (req, res) => {
  try {
    const b = req.body || {};
    const want = b.on !== false;
    const list = hubList(b);
    const out = [];
    for (const a of list) {
      const u = await hubUser(a);
      if (!u) continue;
      const dyn = Object.assign({}, u.dyn || {}, { fixDaily: want });
      await q('UPDATE ' + HUB_SITES[u._site].users + ' SET dyn = $2::jsonb WHERE id = $1',
        [u.id, JSON.stringify(dyn)]);
      out.push({ site: u._site, acct: u.acct, ok: true, fixDaily: want });
    }
    res.json({ ok: true, items: out });
  } catch (e) { bad(res, 500, e.message); }
});

/* ---------- дополнения: письма, уведомления, поддержка, вывод и отчёты ---------- */
X.install(app, {
  q, bad, crypto, pub: path.join(__dirname, 'public'),
  users: 'users', sessions: 'sessions', tag: 'bw', brand: 'BullWaves',
  sessionUser, openSession, hashPass, toUser, requireAdmin,
  hub: true, sites: HUB_SITES, hubUser, hubUsersBatch, fromBatch, hubList, fixValue, fixStamp
});

/* ---------- статика ---------- */
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h' }));

/* Иконки вкладки в папке не было, и запрос за ней проваливался в общий
   обработчик: браузер на каждой загрузке скачивал вместо значка всю главную
   страницу — четверть мегабайта. Отдаём лёгкий значок и кэшируем на неделю. */
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
  + '<rect width="64" height="64" rx="14" fill="#0B0E14"/>'
  + '<path d="M10 40c7 0 7-16 14-16s7 16 14 16 7-16 14-16" fill="none"'
  + ' stroke="#7C5CFF" stroke-width="6" stroke-linecap="round"/></svg>';
app.get('/favicon.ico', (_req, res) => {
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=604800').send(FAVICON);
});

app.get('*', (req, res) => {
  /* запрос за файлом, которого нет, больше не возвращает страницу целиком */
  if (/\.[a-z0-9]{2,5}$/i.test(String(req.path || ''))) {
    return res.status(404).type('text/plain').send('Файл не найден');
  }
  X.sendPage(res, 'index.html');
});

/* ---------- старт ---------- */
(async () => {
  const ok = await init();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[avexo] слушает порт ${PORT}, база ${ok ? 'подключена' : 'недоступна'}`);
    if (!ADMIN_KEY) console.warn('[avexo] ADMIN_KEY не задан — админка работать не будет');
  });
  setInterval(() => q('DELETE FROM sessions WHERE expires_at < now()').catch(() => {}), 3600000);
})();
