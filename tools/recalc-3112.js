'use strict';
/* Расчётный итог 31.12.2026 для демо-базы.
   node tools/recalc-3112.js                      — только показать расчёт
   node tools/recalc-3112.js --apply              — записать (сначала делает копию)
   node tools/recalc-3112.js --restore файл.json  — вернуть из копии
   --count N  — ожидаемое число кошельков (по умолчанию 198) */
const fs = require('fs');
const { Pool } = require('pg');

const DATE = '31.12.2026';
const TARGET = 730569322;                      /* в центах */
const HEAD = 'Итог торгового дня';
const TABLES = ['users', 'users_nordis'];

const args = process.argv.slice(2);
const opt = n => { const i = args.indexOf(n); return i < 0 ? null : (args[i + 1] || ''); };
const APPLY = args.includes('--apply');
const COUNT = Number(opt('--count') || 198);

const cents = v => Math.round(Number(v || 0) * 100);
const money = v => (Number(String(v == null ? '' : v).replace(/\s/g, '').replace('−', '-')
  .replace(/[^0-9.,+-]/g, '').replace(',', '.')) || 0);
const sum = c => (c < 0 ? '−' : '+') + '$' + (Math.abs(c) / 100).toFixed(2);
const show = c => (c / 100).toFixed(2);
const sameDay = t => Array.isArray(t) && String(t[0] || '').trim().startsWith(DATE);
const isTx = t => sameDay(t) && String(t[1] || '').includes(HEAD);
const isHist = t => sameDay(t) && String(t[1] || '').includes('Результат дня');

/* доли пропорционально балансам, остаток по центу — чтобы сумма сошлась точно */
function split(balances, delta) {
  const total = balances.reduce((a, b) => a + b, 0);
  if (total <= 0) throw new Error('Сумма балансов равна нулю');
  const exact = balances.map(b => delta * b / total);
  const out = exact.map(Math.floor);
  let left = delta - out.reduce((a, b) => a + b, 0);
  exact.map((v, i) => [v - out[i], i]).sort((a, b) => b[0] - a[0])
    .forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
  return out;
}

/* одна строка за 31.12 вместо прежних (или новая, если её не было) */
function change(u, delta) {
  const tx = Array.isArray(u.tx) ? u.tx : [];
  const hist = Array.isArray(u.hist) ? u.hist : [];
  const oldTx = tx.filter(isTx), oldHist = hist.filter(isHist);
  const old = oldTx.length
    ? oldTx.reduce((s, t) => s + cents(money(t[2])), 0)
    : oldHist.reduce((s, t) => s + cents(money(t[3])), 0);
  const day = old + delta;
  const title = oldTx.length ? oldTx[0][1] : HEAD + ' · XAU/USD';
  const put = (rows, hit, row) => {
    const at = rows.findIndex(hit);
    const rest = rows.filter(t => !hit(t));
    rest.splice(at < 0 ? 0 : at, 0, row);
    return rest.slice(0, 200);
  };
  let dyn = u.dyn;
  if (dyn && dyn.on) {
    const add = v => (v === undefined ? v : +((cents(v) + delta) / 100).toFixed(2));
    dyn = Object.assign({}, dyn, { from: add(dyn.from), to: add(dyn.to) });
    if (dyn.fix) dyn.fix = Object.assign({}, dyn.fix, { lastVal: add(dyn.fix.lastVal) });
  }
  return {
    had: oldTx.length + oldHist.length > 0, day,
    balance: cents(u.balance) + delta,
    tx: put(tx, isTx, [DATE, title, sum(day), 'ok', day >= 0 ? 'Прибыль' : 'Убыток']),
    hist: put(hist, isHist, [DATE, 'Результат дня', 'XAU/USD', sum(day), 'ok']),
    dyn
  };
}

const save = (c, table, id, r) => c.query(
  'UPDATE ' + table + ' SET balance = $2, tx = $3::jsonb, hist = $4::jsonb, dyn = $5::jsonb WHERE id = $1',
  [id, r.balance, JSON.stringify(r.tx || []), JSON.stringify(r.hist || []),
    r.dyn == null ? null : JSON.stringify(r.dyn)]);

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Задайте DATABASE_URL');
  const ssl = /sslmode=require|twc1\.net|twc\d/.test(url) || process.env.PGSSL === '1';
  const pool = new Pool({ connectionString: url, ssl: ssl ? { rejectUnauthorized: false } : false });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const restore = opt('--restore');
    if (restore) {
      for (const r of JSON.parse(fs.readFileSync(restore, 'utf8'))) await save(c, r.table, r.id, r);
      await c.query('COMMIT');
      return console.log('Восстановлено из ' + restore);
    }
    const rows = [];
    for (const table of TABLES) {
      const q = await c.query('SELECT id, acct, balance, tx, hist, dyn FROM ' + table
        + " WHERE dyn->>'on' = 'true' ORDER BY id FOR UPDATE");
      q.rows.forEach(u => rows.push(Object.assign({ table }, u)));
    }
    if (rows.length !== COUNT) {
      throw new Error('Кошельков со сценарием: ' + rows.length + ', ожидалось ' + COUNT
        + '. Проверьте список и при необходимости укажите --count ' + rows.length);
    }
    const now = rows.reduce((s, u) => s + cents(u.balance), 0);
    const parts = split(rows.map(u => cents(u.balance)), TARGET - now);
    const next = rows.map((u, i) => change(u, parts[i]));
    rows.forEach((u, i) => console.log(u.table, u.acct, 'было', show(cents(u.balance)),
      'станет', show(next[i].balance), 'разница', sum(parts[i]),
      'итог 31.12', sum(next[i].day), next[i].had ? '(замена)' : '(новая запись)'));
    console.log('\nСейчас: $' + show(now) + ' · станет: $'
      + show(next.reduce((s, r) => s + r.balance, 0)) + ' · разница ' + sum(TARGET - now));
    if (!APPLY) {
      await c.query('ROLLBACK');
      return console.log('Это только расчёт, база не изменена. Для записи добавьте --apply');
    }
    const file = 'backup-3112-' + Date.now() + '.json';
    fs.writeFileSync(file, JSON.stringify(rows), { flag: 'wx' });
    for (let i = 0; i < rows.length; i++) {
      await save(c, rows[i].table, rows[i].id,
        Object.assign({}, next[i], { balance: show(next[i].balance) }));
    }
    await c.query('COMMIT');
    console.log('Записано. Копия прежних данных: ' + file);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
