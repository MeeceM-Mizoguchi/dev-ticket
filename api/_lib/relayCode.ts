// ============================================================
// SQL の中継役（AWS Lambda・Node.js）のプログラム（KAIZEN202612-061）。
// 設定ファイル（CloudFormation）の中に、そのまま書き込む（sqlRelay.ts の relayTemplate）。
// AWS の公式の説明では、Node.js と Python の関数は、プログラムを設定ファイルの中に直接書ける（ZipFile。index という名前のファイルになる）。
//
// ・Node.js の実行環境には PostgreSQL のつなぎ方が入っていないので、標準の機能（net・tls・crypto）だけで書いている
// ・RDS の発行元の証明書は、Lambda の環境変数 NODE_EXTRA_CA_CERTS=/var/runtime/ca-cert.pem で読み込む（Node.js 20 以降）
// ・Dev Ticket の側の流れ（runSqlText・checkSqlUrl・countSqlText）と同じ順に SQL を送る。流れを変えたら、こちらも合わせる
// ・この中では、バッククォートと「ドル記号＋波かっこ」を使わない（テンプレート文字列に入れているため）
// ============================================================
export const RELAY_CODE = String.raw`'use strict';
// Dev Ticket の SQL の中継役（KAIZEN202612-061）。DB と同じ AWS の中で動き、Dev Ticket の依頼で SQL を流す。
// ・依頼の署名と時刻を最初に確かめる。合わない・古い・繰り返しの依頼は断り、DB にはつながない
// ・つなぐのは、設定ファイルに書いた DB のホストとポートだけ
// ・記録（ログ）には、接続文字列・パスワード・SQL の本文を書かない
// ・Node.js の標準の機能だけで PostgreSQL につなぐ（TLS で、証明書を確かめる）
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');

const SECRET = process.env.RELAY_SECRET || '';
const HOST = String(process.env.DB_HOST || '').toLowerCase();
const PORT = Number(process.env.DB_PORT || 5432);
const WINDOW_MS = 60000;
const CONNECT_MS = 10000;
const seen = new Map();

const reply = (status, body) => ({ statusCode: status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const fail = (code, message) => Object.assign(new Error(message), { code: code });

function headerOf(ev, name) {
  const h = ev.headers || {};
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return String(h[k]);
  return '';
}

/** 署名・時刻・繰り返しを確かめる。通らなければ null */
function verify(ev) {
  const t = headerOf(ev, 'x-dt-time'), n = headerOf(ev, 'x-dt-nonce'), s = headerOf(ev, 'x-dt-sign');
  if (SECRET.length < 32 || !/^\d{13}$/.test(t) || !/^[0-9a-f]{32}$/.test(n) || !/^[0-9a-f]{64}$/.test(s)) return null;
  const now = Date.now();
  if (Math.abs(now - Number(t)) > WINDOW_MS) return null;
  const raw = ev.isBase64Encoded ? Buffer.from(ev.body || '', 'base64').toString('utf8') : String(ev.body || '');
  const want = crypto.createHmac('sha256', SECRET).update(t + '.' + n + '.' + raw).digest();
  const got = Buffer.from(s, 'hex');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  for (const [k, until] of seen) if (until < now) seen.delete(k);
  if (seen.has(n)) return null;
  seen.set(n, now + 2 * WINDOW_MS);
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/** 接続文字列を読む。設定ファイルのホストとポートでなければ null */
function targetOf(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return null; }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') return null;
  const dec = s => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const host = u.hostname.toLowerCase(), port = Number(u.port || 5432);
  if (host !== HOST || port !== PORT) return null;
  return { host: host, port: port, user: dec(u.username), password: dec(u.password), database: dec(u.pathname.replace(/^\//, '')) || 'postgres' };
}

// ── PostgreSQL の通信 ──────────────────────────────

const int32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const cstr = s => Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])]);

function pgError(body) {
  const e = {};
  let i = 0;
  while (i < body.length && body[i] !== 0) {
    const k = String.fromCharCode(body[i]);
    const end = body.indexOf(0, i + 1);
    e[k] = body.subarray(i + 1, end).toString('utf8');
    i = end + 1;
  }
  return { severity: e.V || e.S || 'ERROR', code: e.C || '', message: e.M || '', detail: e.D || null, hint: e.H || null, position: e.P || null };
}

class Conn {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.queue = []; this.waiters = []; this.err = null; this.status = 'I';
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    sock.on('error', e => this.close(e));
    sock.on('close', () => this.close(fail('ECONNRESET', 'connection closed')));
  }
  pump() {
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) return;
      const m = { type: String.fromCharCode(this.buf[0]), body: this.buf.subarray(5, len + 1) };
      this.buf = this.buf.subarray(len + 1);
      const w = this.waiters.shift();
      if (w) w.resolve(m); else this.queue.push(m);
    }
  }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.err) return Promise.reject(this.err);
    return new Promise((resolve, reject) => this.waiters.push({ resolve: resolve, reject: reject }));
  }
  close(e) {
    if (this.err) return;
    this.err = e;
    for (const w of this.waiters.splice(0)) w.reject(e);
  }
  send(type, body) {
    const head = type ? Buffer.concat([Buffer.from(type), int32(body.length + 4)]) : int32(body.length + 4);
    this.sock.write(Buffer.concat([head, body]));
  }
  /** 簡易な問い合わせ。行は列名 → 文字列。失敗は DB の失敗（severity つき）で投げる */
  async query(sql) {
    this.send('Q', cstr(sql));
    return this.collect();
  }
  /** 1文だけしか流せない問い合わせ（extended の問い合わせ。KAIZEN202612-089）。文が2つ以上あると DB が断る */
  async queryOne(sql) {
    const int16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
    this.send('P', Buffer.concat([cstr(''), cstr(sql), int16(0)]));
    this.send('B', Buffer.concat([cstr(''), cstr(''), int16(0), int16(0), int16(0)]));
    this.send('D', Buffer.concat([Buffer.from('P'), cstr('')]));
    this.send('E', Buffer.concat([cstr(''), int32(0)]));
    this.send('S', Buffer.alloc(0));
    return this.collect();
  }
  /** 問い合わせの返事を、準備完了（Z）まで読む */
  async collect() {
    let names = [], rows = [], command = '', error = null;
    for (;;) {
      const m = await this.next();
      if (m.type === 'T') {
        names = [];
        let p = 2;
        for (let i = 0; i < m.body.readInt16BE(0); i++) {
          const end = m.body.indexOf(0, p);
          names.push(m.body.subarray(p, end).toString('utf8'));
          p = end + 1 + 18;
        }
      } else if (m.type === 'D') {
        const row = {};
        let p = 2;
        for (let i = 0; i < m.body.readInt16BE(0); i++) {
          const len = m.body.readInt32BE(p); p += 4;
          row[names[i]] = len < 0 ? null : m.body.subarray(p, p + len).toString('utf8');
          if (len > 0) p += len;
        }
        rows.push(row);
      } else if (m.type === 'C') {
        command = m.body.subarray(0, m.body.length - 1).toString('utf8').split(' ')[0];
      } else if (m.type === 'E') {
        error = error || pgError(m.body);
      } else if (m.type === 'G') {
        // COPY FROM STDIN は流さない
        this.send('f', cstr('COPY FROM STDIN is not supported'));
      } else if (m.type === 'Z') {
        this.status = String.fromCharCode(m.body[0]);
        if (error) throw Object.assign(new Error(error.message), error);
        return { rows: rows, command: command };
      }
    }
  }
  end() {
    try { this.send('X', Buffer.alloc(0)); } catch (e) { /* 切れていてもよい */ }
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 500).unref();
  }
}

function scramAttrs(s) {
  const out = {};
  for (const part of s.split(',')) { const i = part.indexOf('='); out[part.slice(0, i)] = part.slice(i + 1); }
  return out;
}
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();

/** TLS でつないでログインする。証明書は確かめる（RDS の発行元は NODE_EXTRA_CA_CERTS で読み込む） */
function connect(t) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const raw = net.connect({ host: t.host, port: t.port });
    const done = (e, c) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (e) { raw.destroy(); reject(e); } else resolve(c);
    };
    const timer = setTimeout(() => done(fail('ETIMEDOUT', 'connect timeout')), CONNECT_MS);
    raw.once('error', e => done(e));
    raw.once('connect', () => raw.write(Buffer.concat([int32(8), int32(80877103)])));
    raw.once('data', b => {
      if (b[0] !== 0x53) return done(fail('NOSSL', 'The server does not support SSL connections'));
      const sock = tls.connect({ socket: raw, host: t.host, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: true });
      sock.once('error', e => done(e));
      sock.once('secureConnect', () => {
        const c = new Conn(sock);
        login(c, t).then(() => done(null, c), e => { c.end(); done(e); });
      });
    });
  });
}

async function login(c, t) {
  c.send(null, Buffer.concat([int32(196608), cstr('user'), cstr(t.user), cstr('database'), cstr(t.database), cstr('application_name'), cstr('dev-ticket-relay'), Buffer.from([0])]));
  let scram = null;
  for (;;) {
    const m = await c.next();
    if (m.type === 'E') throw Object.assign(new Error('login failed'), pgError(m.body));
    if (m.type === 'Z') return;
    if (m.type !== 'R') continue;
    const kind = m.body.readInt32BE(0);
    if (kind === 0) continue;
    if (kind === 3) {
      c.send('p', cstr(t.password));
    } else if (kind === 5) {
      const inner = crypto.createHash('md5').update(t.password + t.user).digest('hex');
      c.send('p', cstr('md5' + crypto.createHash('md5').update(inner).update(m.body.subarray(4, 8)).digest('hex')));
    } else if (kind === 10) {
      if (!m.body.subarray(4).toString('utf8').split('\0').includes('SCRAM-SHA-256')) throw fail('AUTH', 'unsupported SASL mechanism');
      scram = { nonce: crypto.randomBytes(18).toString('base64') };
      scram.bare = 'n=*,r=' + scram.nonce;
      const first = Buffer.from('n,,' + scram.bare, 'utf8');
      c.send('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(first.length), first]));
    } else if (kind === 11) {
      const server = m.body.subarray(4).toString('utf8'), a = scramAttrs(server);
      if (!scram || !a.r || !a.r.startsWith(scram.nonce) || !a.s || !(Number(a.i) > 0)) throw fail('AUTH', 'bad SCRAM message');
      const salted = crypto.pbkdf2Sync(t.password, Buffer.from(a.s, 'base64'), Number(a.i), 32, 'sha256');
      const clientKey = hmac(salted, 'Client Key');
      const stored = crypto.createHash('sha256').update(clientKey).digest();
      const without = 'c=biws,r=' + a.r;
      const auth = scram.bare + ',' + server + ',' + without;
      const sig = hmac(stored, auth);
      const proof = Buffer.from(clientKey.map((b, i) => b ^ sig[i]));
      scram.serverSig = hmac(hmac(salted, 'Server Key'), auth).toString('base64');
      c.send('p', Buffer.from(without + ',p=' + proof.toString('base64'), 'utf8'));
    } else if (kind === 12) {
      if (!scram || scramAttrs(m.body.subarray(4).toString('utf8')).v !== scram.serverSig) throw fail('AUTH', 'bad SCRAM server signature');
    } else {
      throw fail('AUTH', 'unsupported authentication');
    }
  }
}

const connError = e => ({ code: String((e && e.code) || ''), message: String((e && e.message) || '').slice(0, 300) });
const lost = e => !e || !e.severity || /^(57P|08)/.test(String(e.code));
const pgOf = e => ({ severity: e.severity, code: e.code, message: e.message, detail: e.detail, hint: e.hint, position: e.position });

/** SQL のファイル1本を、1つのトランザクションで流す（Dev Ticket の runSqlText と同じ流れ） */
async function run(t, text, maxMs) {
  let c;
  try { c = await connect(t); } catch (e) { return { state: 'connect', err: connError(e) }; }
  let timer, late = false, committing = false;
  try {
    await c.query('set client_connection_check_interval = 2000').catch(() => {});
    await c.query('begin');
    await c.query('set local statement_timeout = ' + maxMs + '; set local lock_timeout = 15000');
    const lock = await c.query("select pg_try_advisory_xact_lock(hashtext('dev-ticket'), hashtext('sql')) as ok");
    if (lock.rows[0].ok !== 't') { await c.query('rollback'); return { state: 'busy' }; }
    const before = (await c.query('select txid_current()::text as id')).rows[0].id;
    timer = setTimeout(() => { late = true; c.sock.destroy(); }, maxMs);
    await c.query(text);
    clearTimeout(timer);
    if ((await c.query('select pg_catalog.txid_current()::pg_catalog.text as id')).rows[0].id !== before) return { state: 'unknown', why: 'txid' };
    committing = true;
    const done = await c.query('commit');
    return done.command === 'COMMIT' ? { state: 'success' } : { state: 'failed', why: 'rollback' };
  } catch (e) {
    if (committing && lost(e)) return { state: 'unknown', why: 'commit' };
    if (late) return { state: 'failed', why: 'late' };
    return lost(e) ? { state: 'failed', why: 'lost' } : { state: 'failed', pg: pgOf(e) };
  } finally {
    clearTimeout(timer);
    c.end();
  }
}

/**
 * 文を1つずつ、トランザクションで包まずに流す（Dev Ticket の runStatements と同じ流れ。KAIZEN202612-086）。
 * 途中の文で失敗したら、そこで止める。done … 先頭から何文目までが DB に残ったか
 */
async function runRaw(t, sqls, maxMs) {
  let c;
  try { c = await connect(t); } catch (e) { return { state: 'connect', err: connError(e) }; }
  const until = Date.now() + maxMs;
  let done = 0, late = false, timer;
  try {
    await c.query('set client_connection_check_interval = 2000').catch(() => {});
    await c.query('set lock_timeout = 15000');
    const lock = await c.query("select pg_try_advisory_lock(hashtext('dev-ticket'), hashtext('sql')) as ok");
    if (lock.rows[0].ok !== 't') return { state: 'busy' };
    timer = setTimeout(() => { late = true; c.sock.destroy(); }, maxMs + 3000);
    for (let i = 0; i < sqls.length; i++) {
      const left = Math.floor(until - Date.now());
      if (left < 500) {
        if (c.status !== 'I') await c.query('rollback').catch(() => {});
        return { state: 'failed', at: i, done: done, pg: { severity: 'ERROR', code: '57014', message: 'canceling statement due to statement timeout' } };
      }
      try {
        await c.query('set statement_timeout = ' + left);
        await c.query(sqls[i]);
      } catch (e) {
        if (late || lost(e)) return { state: 'lost', at: i, done: done };
        if (c.status !== 'I') await c.query('rollback').catch(() => {});
        return { state: 'failed', at: i, done: done, pg: pgOf(e) };
      }
      if (c.status === 'I') done = i + 1;
    }
    if (c.status !== 'I') {
      await c.query('rollback').catch(() => {});
      return { state: 'open', done: done };
    }
    return { state: 'success' };
  } finally {
    clearTimeout(timer);
    c.end();
  }
}

/**
 * 件数を読む（Dev Ticket の countSqlText と同じ流れ。KAIZEN202612-089）。
 * 包んだ SQL は Dev Ticket が送る。読み取り専用のトランザクションで、1文だけしか流せない流し方で流し、必ず取り消す
 */
async function count(t, sql, maxMs) {
  let c;
  try { c = await connect(t); } catch (e) { return { state: 'connect', err: connError(e) }; }
  let timer, late = false;
  try {
    await c.query('set client_connection_check_interval = 2000').catch(() => {});
    await c.query('begin read only');
    await c.query('set local statement_timeout = ' + maxMs);
    timer = setTimeout(() => { late = true; c.sock.destroy(); }, maxMs + 2000);
    const r = await c.queryOne(sql);
    clearTimeout(timer);
    const row = r.rows[0] || {};
    return { state: 'counted', count: row.count === undefined ? null : row.count };
  } catch (e) {
    if (late) return { state: 'failed', why: 'late' };
    return lost(e) ? { state: 'failed', why: 'lost' } : { state: 'failed', pg: pgOf(e) };
  } finally {
    clearTimeout(timer);
    if (!late) await c.query('rollback').catch(() => {});
    c.end();
  }
}

/** つないで、テーブルを変えられるユーザーかを見る。何も書き込まない */
async function check(t) {
  let c;
  try { c = await connect(t); } catch (e) { return { state: 'connect', err: connError(e) }; }
  try {
    await c.query('begin read only');
    await c.query('set local statement_timeout = 15000');
    const row = (await c.query("select pg_is_in_recovery() as replica, case when to_regnamespace('public') is null then has_database_privilege(current_database(), 'CREATE') else has_schema_privilege('public', 'CREATE') end as can_create, (select count(*)::int from pg_class c where c.relnamespace = to_regnamespace('public') and c.relkind in ('r', 'p')) as tables, (select count(*)::int from pg_class c where c.relnamespace = to_regnamespace('public') and c.relkind in ('r', 'p') and not pg_has_role(c.relowner, 'USAGE')) as not_owned")).rows[0];
    await c.query('rollback');
    return { state: 'checked', row: { replica: row.replica === 't', canCreate: row.can_create === 't', tables: Number(row.tables), notOwned: Number(row.not_owned) } };
  } catch (e) {
    return { state: 'broken' };
  } finally {
    c.end();
  }
}

exports.handler = async ev => {
  const method = ev && ev.requestContext && ev.requestContext.http ? ev.requestContext.http.method : '';
  if (method !== 'POST') return reply(405, {});
  const req = verify(ev);
  if (!req) { console.log('rejected'); return reply(401, {}); }
  const t = targetOf(req.url);
  if (!t) { console.log('host'); return reply(403, { state: 'host' }); }
  let out;
  try {
    if (req.op === 'check') out = await check(t);
    else if (req.op === 'run' && typeof req.sql === 'string') out = await run(t, req.sql.replace(/^\uFEFF/, ''), Math.max(1000, Math.min(Number(req.maxMs) || 42000, 50000)));
    else if (req.op === 'raw' && Array.isArray(req.sqls) && req.sqls.every(x => typeof x === 'string')) out = await runRaw(t, req.sqls, Math.max(1000, Math.min(Number(req.maxMs) || 42000, 50000)));
    else if (req.op === 'count' && typeof req.sql === 'string') out = await count(t, req.sql, Math.max(1000, Math.min(Number(req.maxMs) || 10000, 20000)));
    else return reply(400, {});
  } catch (e) {
    console.log('error', req.op);
    return reply(500, {});
  }
  console.log(req.op, out.state);
  return reply(200, out);
};
`;
