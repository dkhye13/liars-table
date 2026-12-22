// Plays thousands of random games (with random settings and random players quitting)
// and checks the rules never break. Run: npm test
import Engine from '../src/engine.js';
const assert = (c, m) => { if (!c) throw new Error(m); };
{ // lobby reorder
  const g = Engine.fresh('X', 'a', null);
  for (const id of ['a', 'b', 'c']) g.players.push({ id, name: id });
  assert(!Engine.reorder(g, ['c', 'a', 'b']) && g.players.map(p => p.id).join() === 'c,a,b', 'reorder');
  for (const bad of [['a', 'b'], ['a', 'a', 'b'], ['a', 'b', 'x'], 'abc', null]) assert(Engine.reorder(g, bad), 'reject ' + JSON.stringify(bad));
  assert(g.players.map(p => p.id).join() === 'c,a,b', 'rejected reorder leaves order alone');
  Engine.toLobby(g, Engine.freshSecret('X'));
  assert(g.players.map(p => p.id).sort().join() === 'a,b,c', 'lobby shuffle keeps every player');
}
{ // a called Devil makes every living player except its player pull the trigger
  const g = Engine.fresh('X', 'a', null), s = Engine.freshSecret('X');
  for (const id of ['a', 'b', 'c']) g.players.push({ id, name: id });
  Engine.start(g, s);
  const pid = g.turn;
  s.hands[pid][0] = { id: 'dv', r: 'D' }; s.hands[pid][1] = { id: 'ok', r: g.target };
  Engine.act(g, s, pid, { kind: 'play', ids: ['dv', 'ok'] });
  Engine.act(g, s, g.turn, { kind: 'call' });
  assert(g.reveal.devil && g.reveal.truthful && g.reveal.shots.map(x => x.loser).sort().join() === g.players.map(p => p.id).filter(id => id !== pid).sort().join(), 'devil: everyone else shoots');
  // Devil mixed into a lie: only its player shoots
  const p2 = g.turn, w2 = Engine.RANKS.find(r => r !== g.target);
  s.hands[p2][0] = { id: 'dv2', r: 'D' }; s.hands[p2][1] = { id: 'bad', r: w2 };
  Engine.act(g, s, p2, { kind: 'play', ids: ['dv2', 'bad'] });
  Engine.act(g, s, g.turn, { kind: 'call' });
  assert(!g.reveal.devil && !g.reveal.truthful && g.reveal.shots.length === 1 && g.reveal.loser === p2, 'devil in a lie: only its player shoots');
}
let games = 0, calls = 0, quits = 0;
for (let t = 0; t < 3000; t++) {
  const n = 2 + (t % 3), g = Engine.fresh('X', 'p0', null), s = Engine.freshSecret('X');
  const C = 2 + (t % 7), B = Math.min(1 + (t % 3), C - 1);
  assert(!Engine.settings(g, { lives: 1 + (t % 5), chambers: C, bullets: B }), 'settings');
  for (let i = 0; i < n; i++) g.players.push({ id: 'p' + i, name: 'P' + i, lives: g.lives, alive: true, pulls: 0, cards: 0 });
  assert(!Engine.start(g, s), 'start');
  let steps = 0;
  while (g.status === 'playing') {
    assert(++steps < 5000, 'stuck');
    const pid = g.turn, me = g.players.find(p => p.id === pid);
    assert(me && me.alive, 'turn belongs to a live player');
    for (const p of g.players) if (p.alive) assert((s.hands[p.id] || []).length === p.cards, 'card count');
    const other = g.players.find(p => p.id !== pid);
    assert(Engine.act(g, s, other.id, { kind: 'call' }).err, 'out-of-turn move rejected');
    if (Math.random() < (t % 2 ? 0.01 : 0.1) && n > 2) { const q = g.players.filter(p => p.alive)[0]; Engine.forfeit(g, s, q.id); quits++; continue; }
    const hand = s.hands[pid], canCall = g.last && g.last.by !== pid;
    let r;
    if (hand.length && (!canCall || Math.random() < 0.6)) r = Engine.act(g, s, pid, { kind: 'play', ids: hand.slice(0, 1 + Math.floor(Math.random() * Math.min(3, hand.length))).map(c => c.id) });
    else { assert(canCall, `no legal move for ${pid}`); r = Engine.act(g, s, pid, { kind: 'call' }); calls++; }
    assert(!r.err, r.err);
  }
  assert(g.players.filter(p => p.alive).length === 1 && g.winner, 'one winner');
  games++;
}
console.log(`ok: ${games} games, ${calls} challenges, ${quits} mid-game quits, no rule violations`);
