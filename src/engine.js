// Game rules. Pure state changes; the server is the only caller.
const Engine = (() => {
  const RANKS = ['A', 'K', 'Q'];
  const rnd = n => { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; };
  const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const ALPH = 'abcdefghjkmnpqrstuvwxyz23456789';
  const rid = () => Array.from({ length: 8 }, () => ALPH[rnd(ALPH.length)]).join('');
  const makeDeck = () => { const d = []; for (const r of RANKS) for (let i = 0; i < 6; i++) d.push(r); d.push('J', 'J', 'D'); return d; };
  // D = Devil: counts as the target. If an honest play holding it is called, every living player except whoever played it pulls the trigger.
  const ok = (r, t) => r === t || r === 'J' || r === 'D';
  const P = (g, id) => g.players.find(p => p.id === id);
  const nm = (g, id) => (P(g, id) || {}).name || 'Someone';
  const log = (g, t) => { g.log = [...(g.log || []), t].slice(-60); };
  const alive = g => g.players.filter(p => p.alive);
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  const livesTxt = n => n + (n === 1 ? ' life' : ' lives');
  const ch = g => g.chambers || 6;
  const loadGun = g => shuffle([...Array(ch(g)).keys()]).slice(0, Math.max(1, Math.min(ch(g) - 1, g.bullets || 1)));
  const loaded = (s, id, k) => { const b = s.bullet[id]; return Array.isArray(b) ? b.includes(k) : b === k; };

  function fresh(code, host, hostPub) {
    return { code, host, hostPub, status: 'lobby', lives: 2, chambers: 6, bullets: 1, players: [], round: 0, target: null, turn: null,
      last: null, pile: 0, reveal: null, winner: null, ack: {}, rej: {}, kick: {}, log: [], v: 0 };
  }
  function freshSecret(code) { return { code, hands: {}, bullet: {}, last: [] }; }

  // Next alive player after `from` who still holds cards; if nobody else has cards,
  // the next alive player gets the turn and must call liar.
  function nextTurn(g, from) {
    const ps = g.players, n = ps.length, i0 = ps.findIndex(p => p.id === from);
    let fb = null;
    for (let k = 1; k <= n; k++) {
      const p = ps[(i0 + k) % n];
      if (!p.alive || p.id === from) continue;
      if (p.cards > 0) return p.id;
      if (!fb) fb = p.id;
    }
    return fb;
  }

  function deal(g, s, starter) {
    const d = shuffle(makeDeck());
    s.hands = {}; s.last = [];
    for (const p of g.players) {
      if (!p.alive) { p.cards = 0; continue; }
      s.hands[p.id] = d.splice(0, 5).map(r => ({ id: rid(), r }));
      p.cards = 5;
    }
    g.round++; g.target = RANKS[rnd(3)]; g.last = null; g.pile = 0;
    const sp = P(g, starter);
    g.turn = sp && sp.alive ? starter : nextTurn(g, starter);
    log(g, `Round ${g.round}: target is ${g.target}. ${nm(g, g.turn)} starts.`);
  }

  function start(g, s) {
    if (g.status === 'playing') return 'The game has already started';
    if (g.players.length < 2) return 'You need at least 2 players to start';
    s.bullet = {};
    for (const p of g.players) { p.lives = g.lives; p.alive = true; p.pulls = 0; p.cards = 0; s.bullet[p.id] = loadGun(g); }
    g.status = 'playing'; g.round = 0; g.winner = null; g.reveal = null; g.log = [];
    log(g, `Game started: ${g.players.length} players, ${livesTxt(g.lives)} each, ${plural(g.bullets || 1, 'bullet')} in ${ch(g)} chambers.`);
    deal(g, s, g.players[rnd(g.players.length)].id);
    return null;
  }

  function act(g, s, pid, a) {
    if (g.status !== 'playing') return { err: 'The game is not running' };
    const me = P(g, pid);
    if (!me || !me.alive) return { err: 'You are not playing in this game' };
    if (g.turn !== pid) return { err: 'It is not your turn' };
    const hand = s.hands[pid] || [];
    if (a.kind === 'play') {
      const ids = Array.isArray(a.ids) ? a.ids.map(String) : [];
      if (ids.length < 1 || ids.length > 3) return { err: 'Play between 1 and 3 cards' };
      if (new Set(ids).size !== ids.length) return { err: 'You picked the same card twice' };
      const cards = ids.map(id => hand.find(c => c.id === id));
      if (cards.some(c => !c)) return { err: 'Those cards are not in your hand (the round may have changed)' };
      s.hands[pid] = hand.filter(c => !ids.includes(c.id));
      s.last = cards; me.cards = s.hands[pid].length;
      g.last = { by: pid, n: ids.length }; g.pile += ids.length; g.reveal = null;
      log(g, `${me.name} plays ${plural(ids.length, 'card')}, claiming ${g.target}.`);
      g.turn = nextTurn(g, pid);
      if (g.turn && P(g, g.turn).cards === 0) log(g, `${nm(g, g.turn)} has no cards and must call.`);
      return { hands: [pid] };
    }
    if (a.kind === 'call') {
      if (!g.last) return { err: 'There is nothing to challenge yet' };
      if (g.last.by === pid) return { err: 'You cannot challenge your own play' };
      const liar = P(g, g.last.by);
      const ranks = s.last.map(c => c.r);
      const truthful = ranks.every(r => ok(r, g.target));
      const devil = truthful && ranks.includes('D'); // a Devil mixed into a lie is just a lie
      log(g, `${me.name} calls liar on ${liar.name}. Cards: ${ranks.join(' ')}. ${devil ? `The Devil card! Everyone but ${liar.name} pulls the trigger.` : truthful ? 'All true!' : 'It was a lie!'}`);
      const shoot = p => {
        const hit = loaded(s, p.id, p.pulls), pull = ++p.pulls;
        if (hit) {
          p.lives--; p.pulls = 0; s.bullet[p.id] = loadGun(g);
          if (p.lives <= 0) p.alive = false;
          log(g, `${p.name} pulls the trigger… BANG. ${p.alive ? livesTxt(p.lives) + ' left; revolver reloaded.' : 'Eliminated.'}`);
        } else {
          log(g, `${p.name} pulls the trigger… click. Empty chamber (${p.pulls}/${ch(g)} pulled).`);
        }
        return { loser: p.id, hit, out: !p.alive, lives: p.lives, pull };
      };
      const shots = devil ? alive(g).filter(p => p.id !== liar.id).map(shoot) : [shoot(truthful ? me : liar)];
      g.reveal = { id: rid(), by: liar.id, caller: pid, cards: ranks, target: g.target, truthful, devil, shots, chambers: ch(g), ...shots[0] };
      const al = alive(g);
      if (al.length <= 1) {
        g.status = 'over'; g.winner = al[0] ? al[0].id : null; g.turn = null; g.last = null;
        s.hands = {}; s.last = [];
        for (const p of g.players) p.cards = 0;
        log(g, `${nm(g, g.winner)} wins the game!`);
        return { hands: g.players.map(p => p.id) };
      }
      deal(g, s, devil ? pid : shots[0].loser);
      return { hands: g.players.map(p => p.id) };
    }
    return { err: 'Unknown action' };
  }

  function toLobby(g, s) {
    Object.assign(g, { status: 'lobby', round: 0, target: null, turn: null, last: null, pile: 0, reveal: null, winner: null, log: [] });
    shuffle(g.players); // fresh seating each match; the host can still reorder in the lobby
    for (const p of g.players) { p.lives = g.lives; p.alive = true; p.pulls = 0; p.cards = 0; }
    s.hands = {}; s.last = []; s.bullet = {};
  }

  // A player leaves or is removed mid-match: they are out, and play carries on.
  function forfeit(g, s, pid, why) {
    const p = P(g, pid);
    if (!p || !p.alive || g.status !== 'playing') return;
    p.alive = false; p.lives = 0; p.cards = 0; delete s.hands[pid];
    log(g, `${p.name} ${why || 'left the match'}.`);
    const al = alive(g);
    if (al.length <= 1) {
      g.status = 'over'; g.winner = al[0] ? al[0].id : null; g.turn = null; g.last = null;
      s.hands = {}; s.last = [];
      for (const q of g.players) q.cards = 0;
      log(g, `${nm(g, g.winner)} wins the game!`);
      return;
    }
    if (g.last && g.last.by === pid) { g.last = null; s.last = []; }
    if (g.turn === pid) g.turn = nextTurn(g, pid);
    // Make sure whoever holds the turn has a legal move (cards to play, or someone else's play to call).
    const canMove = id => { const p = P(g, id); return !!p && p.alive && (p.cards > 0 || (!!g.last && g.last.by !== id)); };
    if (!canMove(g.turn)) {
      const ps = g.players, i0 = Math.max(0, ps.findIndex(p => p.id === g.turn));
      const next = ps.map((_, k) => ps[(i0 + 1 + k) % ps.length]).find(p => canMove(p.id));
      if (next) g.turn = next.id;
      else deal(g, s, g.turn && P(g, g.turn).alive ? g.turn : al[0].id);
    }
  }
  function end(g, s) { toLobby(g, s); log(g, 'The host ended the match.'); }
  function settings(g, a) {
    const L = Number(a.lives), C = Number(a.chambers), B = Number(a.bullets);
    if (![1, 2, 3, 4, 5].includes(L)) return 'Lives must be between 1 and 5';
    if (!(Number.isInteger(C) && C >= 2 && C <= 8)) return 'Chambers must be between 2 and 8';
    if (!(Number.isInteger(B) && B >= 1 && B <= 3)) return 'Bullets must be between 1 and 3';
    if (B >= C) return 'Leave at least one empty chamber';
    g.lives = L; g.chambers = C; g.bullets = B;
    for (const p of g.players) p.lives = L;
    return null;
  }
  // Host sets the seating (turn) order in the lobby. `ids` must be a permutation of the players.
  function reorder(g, ids) {
    if (!Array.isArray(ids) || ids.length !== g.players.length || new Set(ids).size !== ids.length || !ids.every(id => P(g, id)))
      return 'The player list changed. Try again.';
    g.players = ids.map(id => P(g, id));
    return null;
  }
  return { fresh, freshSecret, start, act, toLobby, end, settings, reorder, forfeit, nextTurn, RANKS, rid };
})();

export default Engine;
