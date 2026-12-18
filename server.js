// 휠체어RPG 온라인 마을 서버 (의존성 없음, Node 18+)
//   실행: node server.js   (PORT 환경변수 사용, 기본 8080)
// 기능: 마을에 있는 플레이어들의 위치/닉네임/레벨/칭호를 서로에게 보여 준다. 공격·거래 등 상호작용은 없다.
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 60;       // 동시 접속 상한
const WORLD_W = 3700, WORLD_H = 3700;   // 마을 크기 (클라이언트 WW 보다 크거나 같아야 함)
const VIEW_R = 1100;          // 이 거리 안의 플레이어만 보내 준다 (대역폭 절약)
const VIEW_MAX = 30;          // 한 번에 보내는 최대 인원
const TICK_MS = 100;          // 상태 전송 주기
const IDLE_MS = 15000;        // 이 시간 동안 메시지가 없으면 끊음
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ---------- 리더보드: 이 서버에서 레벨이 가장 높은 플레이어 Top5 (닉네임별 최고 레벨 기록, leaderboard.json 에 저장 — 호스팅이 디스크를 지우면 초기화될 수 있음)
const LB_FILE = require('path').join(__dirname, 'leaderboard.json');
let board = new Map();        // 닉네임 -> {n, lv, ti, at}
let boardDirty = false;
try { for (const e of JSON.parse(require('fs').readFileSync(LB_FILE, 'utf8'))) if (e && e.n) board.set(e.n, { n: String(e.n).slice(0, 12), lv: e.lv | 0, ti: String(e.ti || '').slice(0, 12), at: e.at || 0 }); } catch (e) { /* 처음이면 없음 */ }
function lbRecord(p, lv, ti) {
  if (!p.n || !(lv >= 1)) return;
  const b = board.get(p.n);
  if (!b) { board.set(p.n, { n: p.n, lv, ti: ti || '', at: Date.now() }); boardDirty = true; }
  else { if (lv > b.lv) { b.lv = lv; b.at = Date.now(); boardDirty = true; } if (ti !== undefined && ti !== b.ti) { b.ti = ti; boardDirty = true; } }
}
function lbTop() {
  const on = new Set([...players.values()].map(p => p.n));
  return [...board.values()].sort((a, b) => b.lv - a.lv || a.at - b.at).slice(0, 5).map(b => ({ n: b.n, lv: b.lv, ti: b.ti, on: on.has(b.n) ? 1 : 0 }));
}
// 선택: 외부 저장소(Upstash Redis 무료) — 환경변수 UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN 을 넣으면 재배포해도 기록이 남는다
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = 'wcrpg_lb';
async function upCmd(cmd) {
  const res = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(cmd) });
  return (await res.json()).result;
}
if (UP_URL && UP_TOKEN) {
  upCmd(['GET', UP_KEY]).then(v => {
    if (!v) return;
    for (const e of JSON.parse(v)) if (e && e.n) { const b = board.get(e.n); if (!b || e.lv > b.lv) board.set(e.n, { n: String(e.n).slice(0, 12), lv: e.lv | 0, ti: String(e.ti || '').slice(0, 12), at: e.at || 0 }); }
    console.log('외부 저장소에서 리더보드 ' + board.size + '명 불러옴');
  }).catch(e => console.log('외부 저장소 읽기 실패:', e.message));
}
function lbSave() {
  if (!boardDirty) return; boardDirty = false;
  if (board.size > 200) { const keep = [...board.values()].sort((a, b) => b.lv - a.lv || a.at - b.at).slice(0, 100); board = new Map(keep.map(b => [b.n, b])); }
  const data = JSON.stringify([...board.values()]);
  try { require('fs').writeFile(LB_FILE, data, () => {}); } catch (e) { /* 저장 실패는 무시 */ }
  if (UP_URL && UP_TOKEN) upCmd(['SET', UP_KEY, data]).catch(e => console.log('외부 저장소 쓰기 실패:', e.message));
}
setInterval(lbSave, 5000);

// ---------- 채팅 검열 (욕설 → ###) / 도배 방지
// 한글 음절은 같은 글자 반복(시이발), 글자 사이 숫자·기호(시1발, 씨.발)를 끼워 넣어도 잡는다. 띄어쓰기로 쪼갠 경우는 오탐을 줄이려고 잡지 않는다.
const BAD_WORDS = ['시발','씨발','씨팔','시팔','씨빨','시빨','씨바','쓰발','병신','븅신','빙신','새끼','쌔끼','새키','쎄끼','좆','존나','존내','지랄','염병','옘병','엠창','엄창','느금','니미','니애미','니엄마','미친놈','미친년','개년','개놈','씹새','씹창','씹년','씹할','씹탱','걸레년','창녀','화냥',
  'ㅅㅂ','ㅆㅂ','ㅂㅅ','ㅄ','ㅈㄹ','ㅈㄴ','ㅁㅊ','ㄲㅈ','ㅅㄲ','ㅆㅅㄲ',
  'fuck','fuk','fck','shit','sh1t','bitch','asshole','cunt','nigger','nigga','whore','slut','motherfucker'];
const SEP = '[^가-힣ㄱ-ㅎa-zA-Z\\s]*';
const BAD_RE = BAD_WORDS.map(w => new RegExp([...w].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '+').join(SEP), 'gi'));
function censor(t) {
  t = String(t).replace(/(.)\1{4,}/gu, '$1$1$1$1');                // 같은 글자 5번 이상 반복은 4개로 (도배 완화)
  for (let pass = 0; pass < 2; pass++) for (const re of BAD_RE) t = t.replace(re, '###');
  return t.replace(/#{4,}/g, '###');                                 // ### 가 연달아 붙으면 하나로
}
// ---------- 레이드: 시간 제한 없이 항상 열려 있음. 최대 4명 파티, 클리어하면 파티원 전원 10분간 재입장 불가.
const RAID_WAIT = +process.env.RAID_WAIT_MS || 30000, RAID_MAXP = 10, SQ_MAXP = 10;
const RAID_COOL = +process.env.RAID_COOL_MS || 10 * 60e3;      // 클리어 후 재입장 대기 (닉네임 기준)
const raidCd = new Map();                                      // 닉네임 -> 다시 입장 가능한 시각(ms)
const cdLeft = (name, now) => Math.max(0, Math.ceil(((raidCd.get(name) || 0) - now) / 1000));
// ---------- 기이한 상점: 한국 시간 정시마다 상품 3개가 바뀌고(모든 플레이어 동일), 재고(1~3)는 서버 전체가 공유
const SHOP_IDS = ['revive', 'emerald', 'strange', 'woo', 'gamble', 'enh', 'legend', 'temu', 'woo2', 'mystery', 'enh3', 'miser', 'rdreset', 'gunarmor', 'luck20', 'ore', 'potgun', 'cheese', 'cloak'];
const shopCache = new Map();   // 시간(h) -> { it: [[id, 재고]] }
const shopHour = now => Math.floor((now + 9 * 3600e3) / 3600e3);
function shopRng(seed) { let a = (seed * 2654435761 + 0x9e3779b9) >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function shopOf(h) {
  let s = shopCache.get(h);
  if (!s) {
    const rnd = shopRng(h), ids = SHOP_IDS.slice();
    for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
    s = { it: ids.slice(0, 3).map(id => [id, 1 + Math.floor(rnd() * 3)]) };
    shopCache.set(h, s);
    for (const k of shopCache.keys()) if (k < h - 1) shopCache.delete(k);
  }
  return s;
}
function shopView(now) { const h = shopHour(now); return { h, it: shopOf(h).it, left: Math.max(1, Math.ceil((3600e3 - ((now + 9 * 3600e3) % 3600e3)) / 1000)) }; }
const RAID_ROT = 30 * 60 * 1000;   // 30분마다 레이드 보스가 무작위로 바뀐다 (0=흑화 종현이, 1=흑화한 산타[12월만])
function raidInfo(now) {
  now = now || Date.now();
  const slot = Math.floor(now / RAID_ROT), pool = new Date(now + 9 * 3600000).getUTCMonth() === 11 ? [0, 1, 2, 3, 4] : [0, 2, 3, 4];   // 0 종현이 · 1 산타(12월) · 2 최강의 듀오 · 3 퓨전한 트리오 · 4 돌아온 구운 하이텍 고등학교
  let h = (slot * 2654435761) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h = (h ^ (h >>> 13)) >>> 0;
  return { open: true, wid: pool[h % pool.length], sec: Math.ceil(((slot + 1) * RAID_ROT - now) / 1000) };
}
const CHAT_CD = 3000;         // 채팅 후 3초간 다시 못 침
const CHAT_MAX = 40;

const players = new Map();    // id -> {sock, id, n, lv, ti, w, x, y, f, v, last, msgs, buf}
let nextId = 1;

// ---------- 친구: 친구 코드(WC-XXXXXX)는 클라이언트가 보관하는 비밀 토큰의 해시라서 서버가 따로 저장하지 않아도 항상 같은 값이고, 남이 위조할 수 없다.
//   친구 목록 자체는 각자의 세이브에 저장된다. 서버는 ① 코드 → 접속자 연결 ② 오프라인일 때 전달할 우편함(요청/수락/삭제) ③ 초대 중계만 맡는다.
//   초대는 '서로가 상대 코드를 친구 목록에 가지고 있을 때'만 가능(각자 주기적으로 보내는 목록으로 검증).
const FC_AL = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const FC_RE = /^WC-[A-HJ-NP-Z2-9]{6}$/;
const fcOf = tk => { const h = crypto.createHash('sha256').update('wcrpg-friend:' + tk).digest(); let s = 'WC-'; for (let i = 0; i < 6; i++) s += FC_AL[h[i] % 32]; return s; };
const byCode = new Map();     // 코드 -> 접속 중인 player
const known = new Map();      // 코드 -> {n, lv, at}  (한 번이라도 접속한 코드. 존재 확인 + 오프라인 친구 이름 표시용)
const mail = new Map();       // 코드 -> [{k:'req'|'acc'|'del', c, n, lv, at}]
const FR_FILE = path0().join(__dirname, 'friends.json');
function path0() { return require('path'); }
let frDirty = false;
try { const d = JSON.parse(require('fs').readFileSync(FR_FILE, 'utf8')); for (const k in (d.known || {})) known.set(k, d.known[k]); for (const k in (d.mail || {})) mail.set(k, d.mail[k]); } catch (e) { /* 처음이면 없음 */ }
function frSave() {
  if (!frDirty) return; frDirty = false;
  const now = Date.now(), WEEK = 7 * 864e5;
  for (const [k, v] of known) if (now - v.at > 60 * 864e5 && !byCode.has(k)) known.delete(k);
  for (const [k, a] of mail) { const b = a.filter(x => now - x.at < WEEK); if (b.length) mail.set(k, b); else mail.delete(k); }
  const o = { known: Object.fromEntries(known), mail: Object.fromEntries(mail) };
  try { require('fs').writeFile(FR_FILE, JSON.stringify(o), () => {}); } catch (e) { /* 무시 */ }
}
setInterval(frSave, 5000);
function frMail(code, item) {   // 접속 중이면 바로, 아니면 우편함에 (최대 30개, 같은 종류·같은 사람 중복 제거)
  item.at = Date.now();
  const o = byCode.get(code);
  if (o) { sendJson(o, { t: 'fm', l: [item] }); return 1; }
  const a = (mail.get(code) || []).filter(x => !(x.k === item.k && x.c === item.c));
  a.push(item); while (a.length > 30) a.shift();
  mail.set(code, a); frDirty = true; return 0;
}
function frStat(o) { return o.room ? 1 : (queues[10].includes(o) || queues.raid.includes(o) || queues.raid2.includes(o) || queues.pvp.includes(o)) ? 2 : 0; }
const ncStr = v => { v = String(v || ''); return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : /^ng([1-9]|[1-4]\d|50)$/.test(v) ? v : ''; };   // 닉네임 색
const pfOf = m => { m = (m && typeof m === 'object') ? m : {}; const ce = str(m.ce, 20); return { ce: /^c_[a-z0-9]{1,16}$/.test(ce) ? ce : 'c_basic', w: num(m.w, 0, 20, 0) | 0, cc: ccStr(m.cc), dv: m.dv ? 1 : 0, nc: ncStr(m.nc) }; };   // 프로필(이름표 카드·휠체어 외형)
const invites = new Map();    // id -> {id, from, to, mode, info, at}
const INV_MS = 30000;
const INV_MODES = ['inf2', 'raid2', 'pvp'];
function invDrop(inv, why, notifyFrom, notifyTo) {
  invites.delete(inv.id);
  if (notifyFrom && players.has(inv.from.id)) sendJson(inv.from, { t: 'invr', id: inv.id, r: why });
  if (notifyTo && players.has(inv.to.id)) sendJson(inv.to, { t: 'invx', id: inv.id });
}
function invClearOf(p) { for (const inv of [...invites.values()]) if (inv.from === p || inv.to === p) invDrop(inv, 'gone', inv.to === p, inv.from === p); }

// ---- 거래: 서버는 중계/타이밍만 담당 (인벤토리는 클라이언트 세이브에 있음)
const trades = new Map();
const TR_REQ_MS = 30000, TR_CD_MS = 3000, TR_PREP_MS = 6000, TR_IDLE_MS = 10 * 60 * 1000;
function trOther(t, p) { return t.a === p ? t.b : t.a; }
function trSide(t, p) { return t.a === p ? 'a' : 'b'; }
function trClear(t) { clearTimeout(t.tm); trades.delete(t.id); if (t.a.tr === t) t.a.tr = null; if (t.b.tr === t) t.b.tr = null; }
function trEnd(t, r, notifyA, notifyB) { const was = t; trClear(t); if (notifyA !== false) sendJson(was.a, { t: 'tend', id: t.id, r }); if (notifyB !== false) sendJson(was.b, { t: 'tend', id: t.id, r }); }
function trState(t) {
  for (const p of [t.a, t.b]) {
    const me = trSide(t, p), ot = me === 'a' ? 'b' : 'a';
    sendJson(p, { t: 'tst', id: t.id, o: t.off[ot], ac: [t.acc[me] ? 1 : 0, t.acc[ot] ? 1 : 0], cd: t.cdAt ? Math.max(0, t.cdAt - Date.now()) : 0, ph: t.ph });
  }
}
function trCleanMats(v) {
  const o = {}; if (!v || typeof v !== 'object' || Array.isArray(v)) return o;
  let n = 0;
  for (const k of Object.keys(v)) { if (n >= 24) break; const nm = str(k, 24); if (!nm || nm === '__proto__' || nm === '레이드 티켓') continue; const q = Math.floor(num(v[k], 0, 1e7, 0)); if (q > 0) { o[nm] = q; n++; } }
  return o;
}
function trCleanItem(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  let j; try { j = JSON.stringify(x); } catch (e) { return null; }
  if (!j || j.length > 4000) return null;
  const o = JSON.parse(j); if (typeof o.name !== 'string') return null;
  return o;
}
function trStartCd(t) {
  t.cdAt = Date.now() + TR_CD_MS; clearTimeout(t.tm); t.tm = setTimeout(() => trPrep(t), TR_CD_MS); trState(t);
}
function trPrep(t) {
  if (!trades.has(t.id) || !t.acc.a || !t.acc.b) return;
  t.ph = 'prep'; t.cdAt = 0; t.ok = { a: 0, b: 0 };
  clearTimeout(t.tm); t.tm = setTimeout(() => trBack(t, 'timeout'), TR_PREP_MS);
  sendJson(t.a, { t: 'tprep', id: t.id }); sendJson(t.b, { t: 'tprep', id: t.id });
}
function trBack(t, r) { if (!trades.has(t.id)) return; trEnd(t, 'fail'); }
function trClearOf(p) {
  const t = p.tr; if (!t) return;
  if (t.ph === 'req') { trEnd(t, 'gone', t.a !== p, t.b !== p); return; }
  if (t.ph === 'prep') { const o = trOther(t, p); trClear(t); sendJson(o, { t: 'tend', id: t.id, r: 'fail' }); return; }
  const o = trOther(t, p); trClear(t); sendJson(o, { t: 'tend', id: t.id, r: 'gone' });
}

const fs = require('fs'), path = require('path');
// 같은 폴더의 index.html(게임)이 있으면 주소 "/" 에서 함께 제공합니다. 이때 서버 주소는 자동으로 이 서버로 설정됩니다.
const server = http.createServer((req, res) => {
  const u = (req.url || '/').split('?')[0];
  if (u === '/' || u === '/index.html') {
    try {
      let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      const proto = (req.headers['x-forwarded-proto'] || 'http') === 'https' ? 'wss' : 'ws';
      html = html.replace("const DEFAULT_SERVER='';", "const DEFAULT_SERVER='" + proto + "://" + req.headers.host + "';");
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch (e) { /* index.html 없으면 아래 상태 메시지 */ }
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end('휠체어RPG 서버 정상 작동 중 / 접속자 ' + players.size);
});

// ---------- 최소 WebSocket 구현 ----------
function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
function sendJson(p, obj) {
  if (p.sock.destroyed) return;
  try { p.sock.write(frame(0x1, Buffer.from(JSON.stringify(obj)))); } catch (e) {}
}
function drop(p) {
  if (!players.has(p.id)) return;
  players.delete(p.id);
  if (p.fc) { if (byCode.get(p.fc) === p) { byCode.delete(p.fc); for (const q of players.values()) if (q.fc === p.fc) byCode.set(p.fc, q); } const kn = known.get(p.fc); if (kn) { kn.n = p.n; kn.lv = p.lv; if (p.pf) kn.pf = p.pf; kn.at = Date.now(); frDirty = true; } }
  invClearOf(p); trClearOf(p);
  for (const k of [10, 'raid', 'raid2', 'pvp']) { const qi = queues[k].indexOf(p); if (qi >= 0) queues[k].splice(qi, 1); }
  if (p.room) leaveRoom(p);
  try { p.sock.destroy(); } catch (e) {}
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { sock.destroy(); return; }
  if (players.size >= MAX_PLAYERS) { sock.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); sock.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const p = { sock, id: nextId++, n: '손님', lv: 1, ti: '', w: 0, x: 0, y: 0, f: 1, v: false, last: Date.now(), msgs: 0, buf: Buffer.alloc(0), frag: null };
  players.set(p.id, p);
  sendJson(p, { t: 'welcome', id: p.id });
  sock.on('data', d => {
    p.buf = Buffer.concat([p.buf, d]);
    if (p.buf.length > 140000) { drop(p); return; }
    parse(p);
  });
  sock.on('close', () => drop(p));
  sock.on('error', () => drop(p));
});

function parse(p) {
  for (;;) {
    const b = p.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > 65536n) { drop(p); return; } len = Number(big); off = 10; }
    if (!masked) { drop(p); return; }          // 클라이언트 프레임은 반드시 마스크
    if (len > 65536) { drop(p); return; }
    if (b.length < off + 4 + len) return;
    const mask = b.slice(off, off + 4);
    const data = Buffer.from(b.slice(off + 4, off + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    p.buf = b.slice(off + 4 + len);
    if (op === 0x8) { drop(p); return; }                                 // close
    if (op === 0x9) { try { p.sock.write(frame(0xA, data)); } catch (e) {} continue; }   // ping -> pong
    if (op === 0xA) continue;
    if (op === 0x1 || op === 0x0) {
      if (op === 0x1) p.frag = [];
      if (!p.frag) continue;
      p.frag.push(data);
      if (fin) { const text = Buffer.concat(p.frag).toString('utf8'); p.frag = null; onMessage(p, text); }
    }
  }
}

const num = (v, lo, hi, d) => (typeof v === 'number' && isFinite(v)) ? Math.min(hi, Math.max(lo, v)) : d;
const CC_IDS = ['red','orange','yellow','blue','purple','pink','lime','rb','yg','pkb','rainbow','bw','bkb','rkb','cycle'];
for (let i = 1; i <= 70; i++) CC_IDS.push('g' + i);
const ccStr = v => (CC_IDS.indexOf(v) >= 0 ? v : '');
const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').slice(0, n);

function onMessage(p, text) {
  p.last = Date.now();
  if (++p.msgs > 40) return;                    // 초당 40개 초과는 무시 (tick에서 0으로 리셋)
  let m; try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  if (m.t === 'q10' || m.t === 'qp' || m.t === 'qr') for (const iv of [...invites.values()]) if (iv.from === p) invDrop(iv, 'cancel', false, true);   // 큐를 시작하면 보낸 초대는 취소
  if (m.t === 'join') {
    p.n = str(m.n, 12) || '손님'; if (m.lv) lbRecord(p, num(m.lv, 1, 9999, 1) | 0, str(m.ti, 12));
    const tk = str(m.tk, 40);
    if (tk.length >= 16) {
      if (p.fc && byCode.get(p.fc) === p) byCode.delete(p.fc);
      p.fc = fcOf(tk); p.lv = num(m.lv, 1, 9999, 1) | 0 || p.lv; p.pf = pfOf(m.pf);
      const old = byCode.get(p.fc); if (old && old !== p) { sendJson(old, { t: 'fdup' }); }   // 같은 캐릭터를 다른 창에서 열면 새 창이 우선
      byCode.set(p.fc, p); known.set(p.fc, { n: p.n, lv: p.lv, at: Date.now(), pf: p.pf }); frDirty = true;
      sendJson(p, { t: 'fid', c: p.fc });
      const box = mail.get(p.fc); if (box && box.length) { mail.delete(p.fc); frDirty = true; sendJson(p, { t: 'fm', l: box }); }
    }
  }
  else if (m.t === 'fl') {   // 내 친구 코드 목록 → 각 친구의 접속 상태를 돌려준다 (이 목록은 초대 검증에도 쓰인다)
    const L = Array.isArray(m.c) ? m.c.filter(c => typeof c === 'string' && FC_RE.test(c)).slice(0, 60) : [];
    p.fl = new Set(L); if (m.pf) { p.pf = pfOf(m.pf); const kk = p.fc && known.get(p.fc); if (kk) kk.pf = p.pf; }
    sendJson(p, { t: 'fs', l: L.map(c => { const o = byCode.get(c), k = known.get(c); return o ? [c, 1, o.n, o.lv, frStat(o), o.pf || null] : [c, 0, k ? k.n : '', k ? k.lv : 0, 0, k && k.pf || null]; }) });
  }
  else if (m.t === 'ol') {   // 지금 접속 중인 플레이어 목록 (친구 코드가 있는 사람만, 최대 100명)
    if (!p.fc) return; const now = Date.now(); if (now - (p.olAt || 0) < 1500) return; p.olAt = now;
    const L = []; for (const [c, o] of byCode) { if (c === p.fc) continue; L.push([c, o.n, o.lv, frStat(o), o.pf || null]); if (L.length >= 100) break; }
    sendJson(p, { t: 'ols', l: L });
  }
  else if (m.t === 'freq') {   // 친구 요청
    if (!p.fc) return;
    const c = str(m.to, 12).toUpperCase(), now = Date.now();
    if (now - (p.frAt || 0) < 1500) { sendJson(p, { t: 'fres', ok: 0, r: 'fast' }); return; }
    p.frAt = now; if (now - (p.frWin || 0) > 60000) { p.frWin = now; p.frCnt = 0; }
    if (++p.frCnt > 8) { sendJson(p, { t: 'fres', ok: 0, r: 'fast' }); return; }
    if (!FC_RE.test(c)) { sendJson(p, { t: 'fres', ok: 0, r: 'bad' }); return; }
    if (c === p.fc) { sendJson(p, { t: 'fres', ok: 0, r: 'self' }); return; }
    const kn = known.get(c);
    if (!kn && !byCode.has(c)) { sendJson(p, { t: 'fres', ok: 0, r: 'nocode' }); return; }
    frMail(c, { k: 'req', c: p.fc, n: p.n, lv: p.lv });
    sendJson(p, { t: 'fres', ok: 1, c, n: byCode.get(c) ? byCode.get(c).n : kn.n, on: byCode.has(c) ? 1 : 0 });
  }
  else if (m.t === 'fans') {   // 요청 수락 → 요청 보낸 사람에게 '수락됨'을 전달
    if (!p.fc) return; const c = str(m.to, 12).toUpperCase(); if (!FC_RE.test(c) || c === p.fc) return;
    if (m.ok) frMail(c, { k: 'acc', c: p.fc, n: p.n, lv: p.lv });
  }
  else if (m.t === 'fdel') {   // 친구 삭제 → 상대 목록에서도 삭제
    if (!p.fc) return; const c = str(m.to, 12).toUpperCase(); if (!FC_RE.test(c) || c === p.fc) return;
    frMail(c, { k: 'del', c: p.fc, n: p.n, lv: p.lv });
  }
  else if (m.t === 'trq') {   // 거래 요청
    if (!p.fc) return;
    const c = str(m.to, 12).toUpperCase(), o = byCode.get(c);
    if (!o || !FC_RE.test(c)) { sendJson(p, { t: 'trs', ok: 0, r: 'off' }); return; }
    if (!(p.fl && p.fl.has(c) && o.fl && o.fl.has(p.fc))) { sendJson(p, { t: 'trs', ok: 0, r: 'nofr' }); return; }
    if (p.room || o.room) { sendJson(p, { t: 'trs', ok: 0, r: 'busy' }); return; }
    if (p.tr || o.tr) { sendJson(p, { t: 'trs', ok: 0, r: 'trbusy' }); return; }
    const t = { id: 't' + (nextId++), a: p, b: o, ph: 'req', off: { a: { w: [], c: 0, m: {} }, b: { w: [], c: 0, m: {} } }, acc: { a: false, b: false }, cdAt: 0 };
    p.tr = t; o.tr = t; trades.set(t.id, t);
    t.tm = setTimeout(() => { if (trades.has(t.id) && t.ph === 'req') trEnd(t, 'timeout'); }, TR_REQ_MS);
    sendJson(o, { t: 'trin', id: t.id, c: p.fc, n: p.n, lv: p.lv, ms: TR_REQ_MS });
    sendJson(p, { t: 'trs', ok: 1, id: t.id, n: o.n });
  }
  else if (m.t === 'tra' || m.t === 'trd') {   // 수락/거절
    const t = p.tr; if (!t || t.id !== str(m.id, 12) || t.ph !== 'req' || t.b !== p) return;
    if (p.room || t.a.room) { trEnd(t, 'busy'); return; }
    if (m.t === 'trd') { trEnd(t, 'decline'); return; }
    t.ph = 'on'; clearTimeout(t.tm); t.tm = setTimeout(() => { if (trades.has(t.id) && t.ph === 'on') trEnd(t, 'idle'); }, TR_IDLE_MS);
    sendJson(t.a, { t: 'tgo', id: t.id, c: t.b.fc, n: t.b.n, lv: t.b.lv }); sendJson(t.b, { t: 'tgo', id: t.id, c: t.a.fc, n: t.a.n, lv: t.a.lv });
    trState(t);
  }
  else if (m.t === 'trcx') { const t = p.tr; if (t && t.ph === 'req' && t.a === p) trEnd(t, 'cancel'); }
  else if (m.t === 'tof') {   // 내 제안 변경 (수락 중에는 변경 불가)
    const t = p.tr; if (!t || t.ph !== 'on') return;
    const me = trSide(t, p); if (t.acc[me]) { trState(t); return; }
    const ws = []; for (const x of (Array.isArray(m.w) ? m.w.slice(0, 5) : [])) { const o = trCleanItem(x); if (o) ws.push(o); }
    const no = { w: ws, c: Math.floor(num(m.c, 0, 1e9, 0)), m: trCleanMats(m.m) };
    if (JSON.stringify(no) === JSON.stringify(t.off[me])) { trState(t); return; }   // 변화 없음 → 상대 수락 유지
    t.off[me] = no;
    t.acc.a = t.acc.b = false; t.cdAt = 0; clearTimeout(t.tm); t.tm = setTimeout(() => { if (trades.has(t.id) && t.ph === 'on') trEnd(t, 'idle'); }, TR_IDLE_MS);
    trState(t);
  }
  else if (m.t === 'tac') {   // 수락
    const t = p.tr; if (!t || t.ph !== 'on') return;
    const me = trSide(t, p), ot = me === 'a' ? 'b' : 'a';
    if (t.acc[me]) return;
    const emp = o => !o.w.length && !o.c && !Object.keys(o.m).length;
    if (emp(t.off[me]) && emp(t.off[ot])) { sendJson(p, { t: 'trs', ok: 0, r: 'empty' }); return; }
    t.acc[me] = true;
    if (t.acc.a && t.acc.b) trStartCd(t); else trState(t);
  }
  else if (m.t === 'tun') {   // 수락 취소 (3초 카운트다운 중에도 가능)
    const t = p.tr; if (!t || t.ph !== 'on') return;
    const me = trSide(t, p); if (!t.acc[me]) return;
    t.acc[me] = false; t.cdAt = 0; clearTimeout(t.tm); t.tm = setTimeout(() => { if (trades.has(t.id) && t.ph === 'on') trEnd(t, 'idle'); }, TR_IDLE_MS);
    trState(t);
  }
  else if (m.t === 'tex') { const t = p.tr; if (t && t.ph !== 'req' && t.ph !== 'prep') { const o = trOther(t, p); trClear(t); sendJson(o, { t: 'tend', id: t.id, r: 'left' }); sendJson(p, { t: 'tend', id: t.id, r: 'mine' }); } }
  else if (m.t === 'tok' || m.t === 'tno') {   // 2단계 교환: 양쪽이 보증금(에스크로)을 잡았는지
    const t = p.tr; if (!t || t.ph !== 'prep') return;
    if (m.t === 'tno') { trBack(t, 'no'); return; }
    t.ok[trSide(t, p)] = 1;
    if (t.ok.a && t.ok.b) {
      const a = t.a, b = t.b, oa = t.off.a, ob = t.off.b; trClear(t);
      sendJson(a, { t: 'tfin', id: t.id, w: ob.w, c: ob.c, m: ob.m }); sendJson(b, { t: 'tfin', id: t.id, w: oa.w, c: oa.c, m: oa.m });
    }
  }
  else if (m.t === 'finv') {   // 초대 보내기
    if (!p.fc) return;
    const c = str(m.to, 12).toUpperCase(), mode = str(m.mode, 8), o = byCode.get(c);
    if (INV_MODES.indexOf(mode) < 0) return;
    if (!o || !FC_RE.test(c)) { sendJson(p, { t: 'invs', ok: 0, r: 'off' }); return; }
    if (!(p.fl && p.fl.has(c) && o.fl && o.fl.has(p.fc))) { sendJson(p, { t: 'invs', ok: 0, r: 'nofr' }); return; }
    if (p.room || o.room || p.tr || o.tr) { sendJson(p, { t: 'invs', ok: 0, r: 'busy' }); return; }
    for (const iv of [...invites.values()]) if (iv.from === p) invDrop(iv, 'replaced', false, true);   // 보낸 초대는 한 번에 하나
    const inv = { id: 'i' + (nextId++), from: p, to: o, mode, at: Date.now(), info: { n: str(m.n, 12) || p.n, lv: num(m.lv, 1, 9999, 1) | 0, w: num(m.w, 0, 20, 0) | 0, dv: m.dv ? 1 : 0, cc: ccStr(m.cc), dp: num(m.dp, 0, 1e7, 0) | 0 } };
    invites.set(inv.id, inv);
    sendJson(o, { t: 'inv', id: inv.id, c: p.fc, n: p.n, lv: p.lv, mode, ms: INV_MS });
    sendJson(p, { t: 'invs', ok: 1, id: inv.id, n: o.n });
  }
  else if (m.t === 'icancel') { for (const iv of [...invites.values()]) if (iv.from === p) invDrop(iv, 'cancel', false, true); }
  else if (m.t === 'idec') { const iv = invites.get(str(m.id, 12)); if (iv && iv.to === p) invDrop(iv, 'decline', true, false); }
  else if (m.t === 'iacc') {   // 초대 수락 → 두 사람만의 방을 만든다
    const iv = invites.get(str(m.id, 12));
    if (!iv || iv.to !== p) { sendJson(p, { t: 'invr', id: str(m.id, 12), r: 'gone' }); return; }
    const a = iv.from, now = Date.now();
    if (!players.has(a.id) || a.room || p.room) { invDrop(iv, 'gone', true, true); return; }
    if (iv.mode === 'raid2') {
      const ca = cdLeft(a.n, now), cb = cdLeft(p.n, now);
      if (ca > 0 || cb > 0) { invites.delete(iv.id); sendJson(a, { t: 'invr', id: iv.id, r: 'cool', s: Math.max(ca, cb), me: ca > 0 ? 1 : 0 }); sendJson(p, { t: 'invr', id: iv.id, r: 'cool', s: Math.max(ca, cb), me: cb > 0 ? 1 : 0 }); return; }
    }
    invites.delete(iv.id);
    for (const o of [a, p]) { o.v = false; for (const k of [10, 'raid', 'raid2', 'pvp']) { const i = queues[k].indexOf(o); if (i >= 0) queues[k].splice(i, 1); } }
    a.qn = iv.info.n; a.qlv = iv.info.lv; a.qw = iv.info.w; a.qdv = iv.info.dv; a.qcc = iv.info.cc; a.qdp = iv.info.dp;
    p.qn = str(m.n, 12) || p.n; p.qlv = num(m.lv, 1, 9999, 1) | 0; p.qw = num(m.w, 0, 20, 0) | 0; p.qdv = m.dv ? 1 : 0; p.qcc = ccStr(m.cc); p.qdp = num(m.dp, 0, 1e7, 0) | 0;
    const ms = [a, p], pv = iv.mode === 'pvp', rd = iv.mode === 'raid2';
    const room = { id: 'r' + (nextId++), members: ms, size: 2, pvp: pv };
    if (rd) room.raid = true;
    ms.forEach((q, i) => { q.room = room; q.idx = i; q.ended = false; });
    ms.forEach((q, i) => {
      const mates = ms.filter(o => o !== q).map(o => ({ i: o.idx, n: o.qn, lv: o.qlv, w: o.qw, dv: o.qdv, cc: o.qcc || '', dp: o.qdp || 0 }));
      if (rd) sendJson(q, { t: 'match', raid: 1, wid: raidInfo().wid, role: i === 0 ? 'host' : 'guest', idx: i, size: 2, mates, inv: 1 });
      else sendJson(q, { t: 'match', role: i === 0 ? 'host' : 'guest', idx: i, size: 2, pvp: pv ? 1 : 0, mates, n: mates[0].n, lv: mates[0].lv, w: mates[0].w, dv: mates[0].dv, cc: mates[0].cc, inv: 1 });
    });
  }
  else if (m.t === 'pos') {
    p.x = num(m.x, 0, WORLD_W, p.x); p.y = num(m.y, 0, WORLD_H, p.y);
    p.f = m.f ? 1 : 0; p.w = num(m.w, 0, 20, 0) | 0; p.lv = num(m.lv, 1, 9999, 1) | 0;
    p.ti = str(m.ti, 12); p.dv = m.dv ? 1 : 0; p.cc = ccStr(m.cc); p.nc = ncStr(m.nc); p.v = true;
    if (m.n) p.n = str(m.n, 12) || p.n;
    lbRecord(p, p.lv, p.ti);
  }
  else if (m.t === 'away') { p.v = false; if (m.n) p.n = str(m.n, 12) || p.n; if (m.lv) lbRecord(p, num(m.lv, 1, 9999, 1) | 0, str(m.ti, 12)); }
  else if (m.t === 'chat') {
    const now = Date.now(), wait = CHAT_CD - (now - (p.chatAt || 0));
    if (wait > 0) { sendJson(p, { t: 'chatno', w: wait }); return; }
    let txt = str(m.m, 200).replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
    if (!txt) return;
    p.chatAt = now; txt = censor(txt);
    const out = { t: 'chat', id: p.id, n: p.n || '손님', lv: p.lv || 1, m: txt };
    for (const o of players.values()) sendJson(o, out);
  }
  else if (m.t === 'rdreset') { if (p.n) raidCd.delete(p.n); }   // 레이드 쿨타임 초기화 아이템
  else if (m.t === 'sh') { p.shOn = !!m.on; p.shSent = null; }
  else if (m.t === 'sbuy') {   // 기이한 상점 구매: 재고가 남아 있으면 1개 차감하고 성공을 알린다
    const id = str(m.id, 12), s = shopOf(shopHour(Date.now())), e = s.it.find(x => x[0] === id);
    if (!e) sendJson(p, { t: 'sres', id, ok: 0, r: 'gone' });
    else if (e[1] <= 0) sendJson(p, { t: 'sres', id, ok: 0, r: 'sold' });
    else { e[1]--; sendJson(p, { t: 'sres', id, ok: 1 }); p.shSent = null; for (const o of players.values()) o.shSent = null; }
  }
  else if (m.t === 'lb') { p.lbOn = !!m.on; p.lbSent = null; }
  // ---- 무한 모드 2인큐 / 스쿼드(4인): 대기열에서 인원을 짝지어 주고, 방 안에서는 서로의 상태만 중계한다
  else if (m.t === 'q10') {
    p.v = false; if (p.room) leaveRoom(p);
    for (const k of [10, 'raid', 'raid2', 'pvp']) { const i = queues[k].indexOf(p); if (i >= 0) queues[k].splice(i, 1); }
    p.qt = Date.now(); queues[10].push(p);
    p.qn = str(m.n, 12) || p.n; p.qlv = num(m.lv, 1, 9999, 1) | 0; p.qw = num(m.w, 0, 20, 0) | 0; p.qdv = m.dv ? 1 : 0; p.qcc = ccStr(m.cc);
    matchUp();
  }
  else if (m.t === 'qp') {   // 결투(PvP 1:1) 대기열: 정확히 2명이 모이면 시작
    p.v = false; if (p.room) leaveRoom(p);
    for (const k of [10, 'raid', 'raid2', 'pvp']) { const i = queues[k].indexOf(p); if (i >= 0) queues[k].splice(i, 1); }
    p.qn = str(m.n, 12) || p.n; p.qlv = num(m.lv, 1, 9999, 1) | 0; p.qw = num(m.w, 0, 20, 0) | 0; p.qdv = m.dv ? 1 : 0; p.qcc = ccStr(m.cc); p.qdp = num(m.dp, 0, 1e7, 0) | 0;
    queues.pvp.push(p); matchUp();
  }
  else if (m.t === 'qr') {   // 레이드 대기열 (열려 있는 시간에만)
    const info = raidInfo(Date.now());
    if (!info.open) { sendJson(p, { t: 'rdno', r: 'closed' }); return; }
    if (cdLeft(p.n, Date.now()) > 0) { sendJson(p, { t: 'rdno', r: 'cool', s: cdLeft(p.n, Date.now()) }); return; }
    p.v = false; if (p.room) leaveRoom(p);
    for (const k of [10, 'raid', 'raid2', 'pvp']) { const i = queues[k].indexOf(p); if (i >= 0) queues[k].splice(i, 1); }
    p.qn = str(m.n, 12) || p.n; p.qlv = num(m.lv, 1, 9999, 1) | 0; p.qw = num(m.w, 0, 20, 0) | 0; p.qdv = m.dv ? 1 : 0; p.qcc = ccStr(m.cc); p.qt = Date.now();
    (m.sz === 2 ? queues.raid2 : queues.raid).push(p); raidTick(Date.now());
  }
  else if (m.t === 'qcancel') { for (const k of [10, 'raid', 'raid2', 'pvp']) { const i = queues[k].indexOf(p); if (i >= 0) queues[k].splice(i, 1); } }
  else if (m.t === 'rpos' && p.room) {
    const out = { t: 'ppos', i: p.idx, x: num(m.x, 0, 6000, 0), y: num(m.y, 0, 4000, 0), f: m.f ? 1 : 0, hp: num(m.hp, 0, 1e9, 0) | 0, tm: num(m.tm, 0, 1e7, 0), dead: m.dead ? 1 : 0,
      a: num(m.a, 0, 3, 0) | 0, ak: num(m.ak, -7, 7, 0), wk: str(m.wk, 12), wr: num(m.wr, 0, 400, 0) | 0, al: cleanAl(m.al), st: cleanAl(m.st) };
    for (const o of p.room.members) if (o && o !== p) sendJson(o, out);
  }
  else if (m.t === 'rel' && p.room && m.d && typeof m.d === 'object') {   // 같은 전투를 공유하기 위한 단순 중계 (to: 특정 인원 번호, 없으면 나머지 전원)
    if (p.room.raid && p.idx === 0 && m.d.k === 'rwin') { const until = Date.now() + RAID_COOL; for (const o of p.room.members) if (o && o.n) raidCd.set(o.n, until); }   // 클리어 → 모든 파티원 5분 쿨타임
    const out = { t: 'rel', d: m.d, from: p.idx };
    if (typeof m.to === 'number') { const o = p.room.members[m.to | 0]; if (o && o !== p) sendJson(o, out); }
    else for (const o of p.room.members) if (o && o !== p) sendJson(o, out);
  }
  else if (m.t === 'rend' && p.room) {
    p.ended = true;
    for (const o of p.room.members) if (o && o !== p) sendJson(o, { t: 'pend', i: p.idx, tm: num(m.tm, 0, 1e7, 0) });
    if (p.room.members.every(o => !o || o.ended)) leaveRoom(p, true);
  }
}
// 아군(소환물) 목록 정리: 최대 8개, 각 항목은 짧은 원시값 배열
function cleanAl(a) {
  if (!Array.isArray(a)) return [];
  return a.slice(0, 8).map(x => Array.isArray(x) ? x.slice(0, 12).map(v => typeof v === 'number' ? (isFinite(v) ? Math.round(v * 100) / 100 : 0) : str(v, 24)) : []).filter(x => x.length);
}

const queues = { 10: [], raid: [], raid2: [], pvp: [] };
function matchUp() {
  const nowT = Date.now();
  for (const sz of [10, 'pvp']) {
    const q = queues[sz], pv = sz === 'pvp';
    for (let i = q.length - 1; i >= 0; i--) if (!players.has(q[i].id)) q.splice(i, 1);
    // 10인큐: 10명이 모이거나, 첫 대기자가 30초 기다렸고 2명 이상이면 시작
    while (pv ? q.length >= 2 : (q.length >= SQ_MAXP || (q.length >= 2 && nowT - q[0].qt >= RAID_WAIT))) {
      const n = pv ? 2 : Math.min(q.length, SQ_MAXP);
      const ms = q.splice(0, n), room = { id: 'r' + (nextId++), members: ms, size: n, pvp: pv };
      ms.forEach((p, i) => { p.room = room; p.idx = i; p.ended = false; });
      ms.forEach((p, i) => {
        const mates = ms.filter(o => o !== p).map(o => ({ i: o.idx, n: o.qn, lv: o.qlv, w: o.qw, dv: o.qdv, cc: o.qcc || '', dp: o.qdp || 0 }));
        sendJson(p, { t: 'match', role: i === 0 ? 'host' : 'guest', idx: i, size: n, pvp: pv ? 1 : 0, mates, n: mates[0].n, lv: mates[0].lv, w: mates[0].w, dv: mates[0].dv, cc: mates[0].cc });
      });
    }
  }
}
function raidTick(now) {
  for (const [q, maxp, strict] of [[queues.raid, RAID_MAXP, false], [queues.raid2, 2, true]]) {   // raid2: 정확히 2명이 모여야 시작(제한 시간 없음)
  for (let i = q.length - 1; i >= 0; i--) if (!players.has(q[i].id)) q.splice(i, 1);
  if (!q.length) continue;
  const info = raidInfo(now);
  if (!info.open) { for (const p of q.splice(0)) sendJson(p, { t: 'rdno', r: 'closed' }); continue; }
  while (q.length >= maxp || (!strict && q.length && now - q[0].qt >= RAID_WAIT)) {
    const ms = q.splice(0, maxp), room = { id: 'r' + (nextId++), members: ms, size: ms.length, raid: true };
    ms.forEach((p, i) => { p.room = room; p.idx = i; p.ended = false; });
    ms.forEach((p, i) => {
      const mates = ms.filter(o => o !== p).map(o => ({ i: o.idx, n: o.qn, lv: o.qlv, w: o.qw, dv: o.qdv, cc: o.qcc || '' }));
      sendJson(p, { t: 'match', raid: 1, wid: info.wid, role: i === 0 ? 'host' : 'guest', idx: i, size: ms.length, mates });
    });
  }
  }
}
function leaveRoom(p, quiet) {
  const room = p.room; if (!room) return;
  p.room = null; p.ended = false;
  room.members = room.members.map(o => o === p ? null : o);   // 번호(idx)는 유지
  if (!quiet) for (const o of room.members) if (o) sendJson(o, { t: 'pleft', i: p.idx });
  if (quiet) { for (const o of room.members) if (o) { o.room = null; o.ended = false; } room.members = []; }
  else if (room.members.every(o => !o)) room.members = [];
}

setInterval(() => {
  const now = Date.now();
  for (const p of players.values()) { p.msgs = 0; if (now - p.last > IDLE_MS) drop(p); }
  for (const iv of [...invites.values()]) if (now - iv.at > INV_MS + 2000) invDrop(iv, 'timeout', true, true);
  const vis = [...players.values()].filter(p => p.v);
  raidTick(now); matchUp();
  const rinfo = raidInfo(now), rq = queues.raid, rq2 = queues.raid2, rqs = rq.length ? Math.max(0, Math.ceil((RAID_WAIT - (now - rq[0].qt)) / 1000)) : -1;
  const rdOf = p => ({ o: rinfo.open ? 1 : 0, s: rinfo.sec, w: rinfo.wid, q: rq.length, in: rq.indexOf(p) >= 0 || rq2.indexOf(p) >= 0 ? 1 : 0, q2: rq2.length, i2: rq2.indexOf(p) >= 0 ? 1 : 0, qs: rqs, al: 1, cd: cdLeft(p.n, now) });
  {
    const sv = shopView(now), sj = JSON.stringify(sv);
    for (const p of players.values()) if (p.shOn && p.shSent !== sj) { p.shSent = sj; sendJson(p, Object.assign({ t: 'shop' }, sv)); }
  }
  const lbJson = JSON.stringify(lbTop());
  for (const p of players.values()) if (p.lbOn && p.lbSent !== lbJson) { p.lbSent = lbJson; sendJson(p, { t: 'lb', l: JSON.parse(lbJson) }); }
  for (const p of players.values()) {
    if (!p.v) { sendJson(p, { t: 'state', p: [], n: vis.length, rd: rdOf(p) }); continue; }
    const list = vis.filter(o => o !== p && Math.hypot(o.x - p.x, o.y - p.y) < VIEW_R)
      .sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y)).slice(0, VIEW_MAX)
      .map(o => ({ id: o.id, n: o.n, lv: o.lv, ti: o.ti, dv: o.dv ? 1 : 0, cc: o.cc || '', nc: o.nc || '', w: o.w, x: Math.round(o.x), y: Math.round(o.y), f: o.f }));
    sendJson(p, { t: 'state', p: list, n: vis.length, rd: rdOf(p) });
  }
}, TICK_MS);

server.listen(PORT, () => console.log('휠체어RPG 서버 시작: 포트 ' + PORT));
