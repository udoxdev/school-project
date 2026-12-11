// Сервер для самостійного уроку «Таблиці» (5 клас).
// Без сторонніх бібліотек: потрібен лише Node.js 18+.
// Запуск:  node server.js        (порт 3000, PIN учителя 1234)
//          PORT=8080 TEACHER_PIN=5678 node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const PIN = String(process.env.TEACHER_PIN || '1234');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'progress.json');
const PUBLIC = path.join(__dirname, 'public');
const LEVELS = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];

// ---------- зберігання в JSON ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { students: {} };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); if (!db.students) db.students = {}; }
catch (e) { if (e.code !== 'ENOENT') console.error('Не вдалося прочитати progress.json:', e.message); }
// Стан уроку: waiting (ще не почали) → running ⇄ paused → stopped
if (!db.lesson) db.lesson = { state: 'waiting' };

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(db, null, 2), err => {
      if (err) return console.error('Помилка запису:', err.message);
      fs.rename(tmp, DATA_FILE, e => e && console.error('Помилка запису:', e.message));
    });
  }, 300);
}

// ---------- допоміжне ----------
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo; };

function sanitize(body, prev) {
  const s = prev || { firstSeen: Date.now() };
  s.id = clean(body.id, 40);
  s.name = clean(body.name, 60) || s.name || 'Без імені';
  s.cls = clean(body.cls, 12) || s.cls || '';
  s.stars = {}; s.mistakes = {};
  for (const l of LEVELS) {
    if (body.stars && body.stars[l] != null) s.stars[l] = int(body.stars[l], 0, 3);
    if (body.mistakes && body.mistakes[l] != null) s.mistakes[l] = int(body.mistakes[l], 0, 999);
  }
  s.nb = {};
  for (const k of ['topic', 'sum', ...LEVELS]) if (body.nb && body.nb[k]) s.nb[k] = 1;
  s.nbCount = Object.keys(s.nb).length;
  s.reflect = clean(body.reflect, 300);
  s.current = body.current == null ? null : int(body.current, 0, LEVELS.length - 1);
  s.phase = ['read', 'write', 'task', 'map', 'result', 'notebook'].includes(body.phase) ? body.phase : 'map';
  s.done = LEVELS.every(l => s.stars[l]);
  const total = LEVELS.reduce((a, l) => a + (s.stars[l] || 0), 0);
  s.total = total;
  s.base = s.done ? Math.max(1, Math.min(12, Math.round(total * 12 / (LEVELS.length * 3)))) : null;
  regrade(s);
  if (s.done && !s.finishedAt) s.finishedAt = Date.now();
  if (!s.done) s.finishedAt = null;
  s.lastSeen = Date.now();
  return s;
}

// Бали від учителя за поведінку: оцінка завжди лишається в межах 1–12.
function regrade(s) {
  s.adj = s.adj || 0; s.log = s.log || [];
  s.grade = s.base == null ? null : Math.max(1, Math.min(12, s.base + s.adj));
}

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0, chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

const teacherOk = (req, url) => (url.searchParams.get('pin') || req.headers['x-teacher-pin']) === PIN;

// ---------- живі оновлення (Server-Sent Events) ----------
const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
const studentClients = new Set();
function lessonInfo() { return { ...db.lesson, now: Date.now() }; }
function broadcastLesson() {
  const msg = `event: lesson\ndata: ${JSON.stringify(lessonInfo())}\n\n`;
  for (const res of clients) res.write(msg);
  for (const res of studentClients) res.write(msg);
}
setInterval(() => { for (const res of [...clients, ...studentClients]) res.write(': ping\n\n'); }, 25000);
function sse(req, res, set, first) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write(first);
  set.add(res); req.on('close', () => set.delete(res));
}

// ---------- статичні файли ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Не знайдено'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// ---------- маршрути ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && p === '/api/ping') return send(res, 200, { ok: true, lesson: lessonInfo() });
    if (req.method === 'GET' && p === '/api/stream') // учні слухають команди вчителя (пауза тощо)
      return sse(req, res, studentClients, `event: lesson\ndata: ${JSON.stringify(lessonInfo())}\n\n`);

    if (req.method === 'POST' && p === '/api/progress') {
      const body = await readBody(req);
      const id = clean(body.id, 40);
      if (!/^[a-z0-9-]{6,40}$/i.test(id)) return send(res, 400, { error: 'bad id' });
      const prev = db.students[id];
      // Під час паузи, після завершення і до початку результати не змінюються
      if (prev && db.lesson.state !== 'running') {
        prev.lastSeen = Date.now(); broadcast('student', prev);
        return send(res, 200, { ok: true, grade: prev.grade, base: prev.base, adj: prev.adj || 0, frozen: true });
      }
      if (!prev && db.lesson.state !== 'running') { body.stars = {}; body.mistakes = {}; body.nb = {}; }
      const s = sanitize(body, prev);
      db.students[id] = s; saveSoon();
      broadcast('student', s);
      return send(res, 200, { ok: true, grade: s.grade, base: s.base, adj: s.adj });
    }

    if (req.method === 'POST' && p === '/api/focus') { // учень згорнув сторінку / повернувся
      const body = await readBody(req);
      const s = db.students[clean(body.id, 40)];
      if (!s) return send(res, 200, { ok: true });
      const now = Date.now();
      s.away = s.away || 0; s.awayMs = s.awayMs || 0; s.awayLog = s.awayLog || [];
      if (body.ev === 'leave' && !s.awayNow && db.lesson.state === 'running') {
        s.away++; s.awayNow = true; s.awaySince = now;
        s.awayLog.push({ t: now, ms: null }); if (s.awayLog.length > 30) s.awayLog.shift();
        broadcast('alert', { id: s.id, name: s.name, cls: s.cls, ev: 'leave', away: s.away, t: now });
      } else if (body.ev === 'back' && s.awayNow) {
        const ms = Math.max(0, now - s.awaySince);
        s.awayMs += ms; s.awayNow = false; s.awaySince = null;
        const last = s.awayLog[s.awayLog.length - 1]; if (last && last.ms == null) last.ms = ms;
        broadcast('alert', { id: s.id, name: s.name, cls: s.cls, ev: 'back', away: s.away, ms, t: now });
      } else return send(res, 200, { ok: true, away: s.away });
      s.lastSeen = now; saveSoon(); broadcast('student', s);
      return send(res, 200, { ok: true, away: s.away, awayMs: s.awayMs });
    }

    if (req.method === 'POST' && p === '/api/leave') { // учень натиснув «Новий учень»
      const body = await readBody(req);
      const s = db.students[clean(body.id, 40)];
      if (s) { s.phase = 'left'; s.lastSeen = Date.now(); saveSoon(); broadcast('student', s); }
      return send(res, 200, { ok: true });
    }

    // ---- учительські маршрути (потрібен PIN) ----
    if (p.startsWith('/api/teacher/')) {
      if (!teacherOk(req, url)) return send(res, 401, { error: 'Невірний PIN' });
      if (req.method === 'GET' && p === '/api/teacher/students') return send(res, 200, { students: Object.values(db.students), lesson: lessonInfo(), now: Date.now() });
      if (req.method === 'GET' && p === '/api/teacher/stream')
        return sse(req, res, clients, `event: all\ndata: ${JSON.stringify(Object.values(db.students))}\n\nevent: lesson\ndata: ${JSON.stringify(lessonInfo())}\n\n`);
      if (req.method === 'POST' && p === '/api/teacher/lesson') {
        const body = await readBody(req); const L = db.lesson, now = Date.now();
        const a = body.action;
        if (a === 'start' && (L.state === 'waiting' || L.state === 'stopped')) db.lesson = { state: 'running', startedAt: now, pausedMs: 0 };
        else if (a === 'pause' && L.state === 'running') { L.state = 'paused'; L.pausedAt = now; }
        else if (a === 'resume' && L.state === 'paused') { L.pausedMs = (L.pausedMs || 0) + (now - L.pausedAt); L.pausedAt = null; L.state = 'running'; }
        else if (a === 'stop' && (L.state === 'running' || L.state === 'paused')) {
          if (L.state === 'paused') { L.pausedMs = (L.pausedMs || 0) + (now - L.pausedAt); L.pausedAt = null; }
          L.state = 'stopped'; L.stoppedAt = now;
        }
        else return send(res, 409, { error: 'Зараз ця дія недоступна', lesson: lessonInfo() });
        saveSoon(); broadcastLesson();
        return send(res, 200, { ok: true, lesson: lessonInfo() });
      }
      if (req.method === 'POST' && p === '/api/teacher/delete') {
        const body = await readBody(req); const id = clean(body.id, 40);
        delete db.students[id]; saveSoon(); broadcast('remove', { id });
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/teacher/adjust') {
        const body = await readBody(req);
        const s = db.students[clean(body.id, 40)];
        if (!s) return send(res, 404, { error: 'Учня не знайдено' });
        regrade(s);
        if (body.undo) {
          const last = s.log.pop();
          if (!last) return send(res, 409, { error: 'Немає що скасовувати' });
          s.adj -= last.d;
        } else {
          const d = Number(body.delta) > 0 ? 1 : -1;
          // не виходимо за межі 1–12
          if (s.base != null && (d > 0 ? s.grade >= 12 : s.grade <= 1)) return send(res, 409, { error: d > 0 ? 'Вже 12 балів' : 'Менше 1 бала не можна' });
          if (s.base == null && Math.abs(s.adj + d) > 11) return send(res, 409, { error: 'Досягнуто межі' });
          s.adj += d;
          s.log.push({ d, r: d > 0 ? 'polite' : 'noise', t: Date.now() });
          if (s.log.length > 50) s.log.shift();
        }
        regrade(s); saveSoon(); broadcast('student', s);
        return send(res, 200, { ok: true, grade: s.grade, adj: s.adj });
      }
      if (req.method === 'POST' && p === '/api/teacher/reset') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        try { fs.copyFileSync(DATA_FILE, path.join(DATA_DIR, `progress-${stamp}.json`)); } catch (e) {}
        db = { students: {}, lesson: { state: 'waiting' } }; saveSoon(); broadcast('all', []); broadcastLesson();
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, path.join(PUBLIC, 'index.html'));
    if (req.method === 'GET' && (p === '/teacher' || p === '/teacher.html')) return serveFile(res, path.join(PUBLIC, 'teacher.html'));
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Не знайдено');
  } catch (e) {
    send(res, 400, { error: 'bad request' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n✅ Сервер уроку запущено\n');
  for (const ip of ips.length ? ips : ['localhost']) {
    console.log(`   Учні:    http://${ip}:${PORT}`);
    console.log(`   Вчитель: http://${ip}:${PORT}/teacher   (PIN: ${PIN})\n`);
  }
  console.log(`   Дані зберігаються у: ${DATA_FILE}`);
  console.log('   Зупинити сервер: Ctrl + C\n');
});
