// Liar's Table on Cloudflare Workers.
// The Worker serves the page and hands WebSocket connections to one Durable Object ("Hub"),
// which runs every room: it deals, checks every move and fires the revolver.
// Rooms and sessions are saved to the Durable Object's storage, so games survive the object
// going to sleep between messages and redeploys.

import { DurableObject } from 'cloudflare:workers';
import Engine from './engine.js';

const ROOM_IDLE_MS = 30 * 60 * 1000;
const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_MS = 10 * 60 * 1000;
const MAX_PLAYERS = 4;
const CODE_ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ANIMALS = ['🦊', '🐻', '🐼', '🐸', '🐯', '🦁', '🐨', '🐷', '🐵', '🐰', '🐮', '🐔'];

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws') {
      if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('Expected a WebSocket upgrade', { status: 426 });
      return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
    }
    if (url.pathname === '/healthz') return new Response('ok');
    if (url.pathname === '/' || url.pathname === '/index.html' || /^\/r\/[A-Za-z0-9]{5}$/.test(url.pathname)) {
      const page = await env.ASSETS.fetch(new Request(new URL('/', url)));
      const headers = new Headers(page.headers);
      headers.set('cache-control', 'no-cache');
      return new Response(page.body, { status: page.status, headers });
    }
    return new Response('Not found', { status: 404 });
  },
};

const rand = n => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
const randId = bytes => { const a = new Uint8Array(bytes); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); };
const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16);

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rooms = new Map();     // code -> { code, g, s, touched }
    this.sessions = new Map();  // token -> { token, pid, code, seen }
    this.byPid = new Map();
    this.dirtyRooms = new Set(); this.goneRooms = new Set(); this.dirtySess = new Set();
    this.hits = new WeakMap();
    this.voiceHits = new WeakMap(); // ws -> times of recent live-voice frames (rate limit; not saved)
    this.stickerAt = new Map(); // pid -> time of last sticker (rate limit; not saved)
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => {
      for (const [k, v] of await ctx.storage.list()) {
        if (k.startsWith('room:')) this.rooms.set(v.code, v);
        else if (k.startsWith('sess:')) { this.sessions.set(v.token, v); this.byPid.set(v.pid, v); }
      }
    });
  }

  async fetch() {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ token: null, pid: null, code: null });
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---------- helpers ---------- */
  att(ws) { return ws.deserializeAttachment() || {}; }
  setAtt(ws, patch) { ws.serializeAttachment({ ...this.att(ws), ...patch }); }
  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch {} }
  socketsIn(code) { return this.ctx.getWebSockets().filter(ws => this.att(ws).code === code); }
  online(room) { return [...new Set(this.socketsIn(room.code).map(ws => this.att(ws).pid).filter(Boolean))]; }
  inRoom(room, pid) { return room.g.players.some(p => p.id === pid); }
  touch(room) { room.touched = Date.now(); this.dirtyRooms.add(room.code); }

  broadcast(room) {
    this.touch(room);
    const game = { ...room.g, online: this.online(room) };
    for (const ws of this.socketsIn(room.code)) {
      const pid = this.att(ws).pid;
      this.send(ws, { t: 'state', game, hand: room.s.hands[pid] || [] });
    }
  }
  deleteRoom(code) { this.rooms.delete(code); this.dirtyRooms.delete(code); this.goneRooms.add(code); }
  setSessCode(sess, code) { sess.code = code; this.dirtySess.add(sess.token); }

  pickHost(room, leaving) {
    const g = room.g;
    if (g.host !== leaving) return;
    const cand = g.players.filter(p => p.id !== leaving && this.byPid.get(p.id) && this.byPid.get(p.id).code === room.code);
    const next = cand.find(p => p.alive) || cand[0];
    if (next) { g.host = next.id; g.log = [...(g.log || []), `${next.name} is now the host.`].slice(-60); }
  }

  removeFromRoom(room, pid, why, notice) {
    const g = room.g;
    if (g.status === 'playing') Engine.forfeit(g, room.s, pid, why);
    else if (g.status === 'lobby') g.players = g.players.filter(p => p.id !== pid);
    const sess = this.byPid.get(pid);
    if (sess && sess.code === room.code) this.setSessCode(sess, null);
    for (const ws of this.socketsIn(room.code)) if (this.att(ws).pid === pid) { this.setAtt(ws, { code: null }); this.send(ws, { t: 'left', msg: notice || '' }); }
    this.pickHost(room, pid);
    if (!g.players.some(p => this.byPid.get(p.id) && this.byPid.get(p.id).code === room.code)) return this.deleteRoom(room.code);
    this.broadcast(room);
  }

  pruneLobby(room) {
    room.g.players = room.g.players.filter(p => { const s = this.byPid.get(p.id); return s && s.code === room.code; });
    for (const p of room.g.players) p.lives = room.g.lives;
  }

  async save() {
    const puts = {};
    for (const code of this.dirtyRooms) { const r = this.rooms.get(code); if (r) puts['room:' + code] = r; }
    for (const t of this.dirtySess) { const s = this.sessions.get(t); if (s) puts['sess:' + t] = s; }
    const dels = [...this.goneRooms].map(c => 'room:' + c);
    this.dirtyRooms.clear(); this.dirtySess.clear(); this.goneRooms.clear();
    const keys = Object.keys(puts);
    for (let i = 0; i < keys.length; i += 100) await this.ctx.storage.put(Object.fromEntries(keys.slice(i, i + 100).map(k => [k, puts[k]])));
    if (dels.length) await this.ctx.storage.delete(dels);
    if (this.rooms.size && !(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
  }

  /* ---------- socket events ---------- */
  async webSocketMessage(ws, data) {
    const now = Date.now();
    if (typeof data !== 'string') return this.voice(ws, data, now);
    const h = (this.hits.get(ws) || []).filter(t => now - t < 10000);
    if (h.length >= 50) return this.send(ws, { t: 'error', msg: 'Too many actions. Slow down a little.' });
    h.push(now); this.hits.set(ws, h);
    let m;
    try { m = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    try { this.onMsg(ws, m); } catch (e) { console.error(e); this.send(ws, { t: 'error', msg: 'Something went wrong on the server.' }); }
    await this.save();
  }
  // Live voice: binary frames of 16 kHz 16-bit PCM, relayed to everyone else in the room as
  // [pid length][pid][pcm]. Never stored. ponytail: relayed through the server, not peer-to-peer; WebRTC if latency matters.
  voice(ws, data, now) {
    const { pid, code } = this.att(ws);
    if (!pid || !code || data.byteLength > 8000 || data.byteLength % 2) return;
    const h = (this.voiceHits.get(ws) || []).filter(t => now - t < 1000);
    if (h.length >= 30) return;
    h.push(now); this.voiceHits.set(ws, h);
    const id = new TextEncoder().encode(pid), out = new Uint8Array(1 + id.length + data.byteLength);
    out[0] = id.length; out.set(id, 1); out.set(new Uint8Array(data), 1 + id.length);
    for (const s2 of this.socketsIn(code)) if (this.att(s2).pid !== pid) try { s2.send(out); } catch {}
  }
  async webSocketClose(ws) { await this.dropSocket(ws); }
  async webSocketError(ws) { await this.dropSocket(ws); }
  async dropSocket(ws) {
    const code = this.att(ws).code;
    this.setAtt(ws, { code: null });
    try { ws.close(1000, 'bye'); } catch {}
    const room = code && this.rooms.get(code);
    if (room) { this.broadcast(room); await this.save(); }
  }

  async alarm() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      if (!this.online(room).length && now - room.touched > ROOM_IDLE_MS) {
        for (const p of room.g.players) { const s = this.byPid.get(p.id); if (s && s.code === room.code) this.setSessCode(s, null); }
        this.deleteRoom(room.code);
      }
    }
    const goneSess = [];
    for (const s of [...this.sessions.values()]) {
      if (now - s.seen > SESSION_IDLE_MS && !(s.code && this.rooms.has(s.code))) { this.sessions.delete(s.token); this.byPid.delete(s.pid); goneSess.push('sess:' + s.token); }
    }
    if (goneSess.length) await this.ctx.storage.delete(goneSess);
    await this.save();
    if (this.rooms.size || this.sessions.size) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
  }

  /* ---------- game messages ---------- */
  onMsg(ws, m) {
    const err = msg => this.send(ws, { t: 'error', msg });
    if (m.t === 'ping') return this.send(ws, { t: 'pong' });

    if (m.t === 'hello') {
      let sess = typeof m.token === 'string' ? this.sessions.get(m.token) : null;
      if (!sess) {
        sess = { token: randId(18), pid: randId(6), code: null, seen: Date.now() };
        this.sessions.set(sess.token, sess); this.byPid.set(sess.pid, sess);
      }
      sess.seen = Date.now(); this.dirtySess.add(sess.token);
      const room = sess.code && this.rooms.get(sess.code);
      const ok = !!(room && this.inRoom(room, sess.pid));
      if (!ok) sess.code = null;
      this.setAtt(ws, { token: sess.token, pid: sess.pid, code: ok ? room.code : null });
      this.send(ws, { t: 'welcome', token: sess.token, pid: sess.pid, inRoom: ok, ver: this.env.VERSION && this.env.VERSION.id });
      if (ok) this.broadcast(room);
      return;
    }

    const sess = this.sessions.get(this.att(ws).token);
    if (!sess) return err('Still connecting. Try again in a moment.');
    sess.seen = Date.now(); this.dirtySess.add(sess.token);

    if (m.t === 'create' || m.t === 'join') {
      const name = cleanName(m.name);
      if (!name) return err('Enter your name first.');
      let room;
      if (m.t === 'create') {
        let code;
        do { code = Array.from({ length: 5 }, () => CODE_ALPH[rand(CODE_ALPH.length)]).join(''); } while (this.rooms.has(code));
        room = { code, g: Engine.fresh(code, sess.pid, null), s: Engine.freshSecret(code), touched: Date.now() };
        this.rooms.set(code, room);
      } else {
        const code = String(m.code || '').toUpperCase().slice(0, 5);
        room = this.rooms.get(code);
        if (!room) return err(`No room found with code ${code}. Check the code, or ask the host for a new link.`);
      }
      const g = room.g;
      if (!this.inRoom(room, sess.pid)) {
        if (g.status !== 'lobby') return err('That game has already started. You can join when it goes back to the lobby.');
        if (g.players.length >= MAX_PLAYERS) return err(`That room is full (${MAX_PLAYERS} players).`);
        const old = sess.code && this.rooms.get(sess.code);
        if (old && old !== room) this.removeFromRoom(old, sess.pid, 'left the match');
        const free = ANIMALS.filter(a => !g.players.some(p => p.a === a));
        g.players.splice(rand(g.players.length + 1), 0, { id: sess.pid, name, a: free[rand(free.length)], lives: g.lives, alive: true, pulls: 0, cards: 0 }); // random seat, unused animal
      } else if (g.status === 'lobby') {
        g.players.find(p => p.id === sess.pid).name = name;
      }
      this.setSessCode(sess, room.code);
      this.setAtt(ws, { code: room.code });
      return this.broadcast(room);
    }

    const room = sess.code && this.rooms.get(sess.code);
    if (!room || !this.inRoom(room, sess.pid)) { this.setSessCode(sess, null); this.setAtt(ws, { code: null }); return this.send(ws, { t: 'left', msg: 'You are no longer in that room.' }); }
    if (this.att(ws).code !== room.code) this.setAtt(ws, { code: room.code });
    const g = room.g, s = room.s, isHost = g.host === sess.pid;
    const hostOnly = () => { if (!isHost) { err('Only the host can do that.'); return false; } return true; };

    switch (m.t) {
      case 'sticker': {
        // Shown to everyone in the room (sender included), never stored. 6 = STICKERS.length in public/index.html.
        if (!(Number.isInteger(m.i) && m.i >= 0 && m.i < 6)) return;
        const now = Date.now();
        if (now - (this.stickerAt.get(sess.pid) || 0) < 1500) return;
        this.stickerAt.set(sess.pid, now);
        for (const s2 of this.socketsIn(room.code)) this.send(s2, { t: 'sticker', from: sess.pid, i: m.i });
        return;
      }
      case 'leave':
        return this.removeFromRoom(room, sess.pid, 'left the match');
      case 'settings': {
        if (!hostOnly()) return;
        if (g.status !== 'lobby') return err('Settings can only change in the lobby.');
        const e = Engine.settings(g, m); if (e) return err(e);
        break;
      }
      case 'avatar': {
        if (g.status !== 'lobby') return err('You can change your animal in the lobby.');
        if (!ANIMALS.includes(m.a)) return err('Pick one of the animals shown.');
        if (g.players.some(p => p.a === m.a && p.id !== sess.pid)) return err('Someone else already has that animal.');
        g.players.find(p => p.id === sess.pid).a = m.a;
        break;
      }
      case 'order': {
        if (!hostOnly()) return;
        if (g.status !== 'lobby') return err('The order can only change in the lobby.');
        const e = Engine.reorder(g, m.ids); if (e) return err(e);
        break;
      }
      case 'start': {
        if (!hostOnly()) return;
        const e = Engine.start(g, s); if (e) return err(e);
        break;
      }
      case 'kick': {
        if (!hostOnly()) return;
        const target = String(m.target || '');
        if (target === sess.pid) return err('You cannot remove yourself. Use Leave room instead.');
        if (!this.inRoom(room, target)) return err('That player is not in this room.');
        if (g.status === 'over') return err('The match is over. Go back to the lobby first.');
        return this.removeFromRoom(room, target, 'was removed by the host', 'The host removed you from the room.');
      }
      case 'end':
        if (!hostOnly()) return;
        if (g.status === 'lobby') return err('No match is running.');
        Engine.end(g, s); this.pruneLobby(room);
        break;
      case 'reset':
        if (!hostOnly()) return;
        if (g.status !== 'over') return err('The match is still running.');
        Engine.toLobby(g, s); this.pruneLobby(room);
        break;
      case 'play':
      case 'call': {
        const r = Engine.act(g, s, sess.pid, m.t === 'play' ? { kind: 'play', ids: m.ids } : { kind: 'call' });
        if (r.err) return err(r.err);
        break;
      }
      default:
        return err('Unknown action.');
    }
    this.broadcast(room);
  }
}
