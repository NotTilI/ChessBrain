// ChessBrain UI: board, evaluation bar, move review, history and model choice (like play.py).
import { Chess, Pos, Node, Net, MCTS, decided, toPawns, uciOf } from './engine.js?v=3';

const $ = (id) => document.getElementById(id);
const tf = window.tf;

const STRENGTHS = [
  ['50', 'Blitz'], ['100', 'Fast'], ['200', 'Normal'], ['400', 'Strong'],
  ['800', 'Very strong'], ['1600', 'Extreme'], ['3200', 'Master'], ['max', 'Max'],
];
const MAX_SECONDS = 10;       // thinking time per move with "Max"
const MAX_ANALYSIS = 800;     // analysis depth for the move review with "Max"
const MIN_THINK_MS = 350;     // so AI moves don't appear unnaturally instantly
const BEST = ['Best move', '★', '#2fbf71'];
const CLASSES = [
  [0.02, 'Excellent', '!', '#5fb84f'],
  [0.05, 'Good', '✓', '#8fae63'],
  [0.10, 'Inaccuracy', '?!', '#e0a92a'],
  [0.20, 'Mistake', '?', '#e57c2a'],
  [9.99, 'Blunder', '??', '#e04646'],
];
const PIECE_NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

const store = {
  get(k, d) { try { const v = localStorage.getItem('chessbrain.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('chessbrain.' + k, JSON.stringify(v)); } catch { /* egal */ } },
};

// ------------------------------------------------------------------ Zustand

const S = {
  models: [], modelId: null, net: null, mcts: null, backend: '',
  moves: [], sans: [], chess: new Chess(),
  human: 'w', flipped: false,
  tree: null,                 // Suchbaum der aktuellen Stellung (wird weiterverwendet)
  notes: {},                  // Halbzug -> {name, symbol, color, better}
  pending: [],                // Zugbewertungen, die noch gerechnet werden
  evals: [0.5],               // White's winning chance after n plies
  viewPly: null,              // null = current position, otherwise reviewing
  gid: 0,                     // guards against stale search results
  thinking: false, thinkStart: 0, thinkSims: 0, thinkTarget: 0,
  selected: null, drag: null, promo: null,
  arrows: new Map(),          // 'e2e4' -> color   (right-click drag)
  circles: new Map(),         // 'e4' -> color     (right-click)
  rdrag: null,
  review: store.get('review', true),
  strength: store.get('strength', '400'),
  speed: 0,
  animUntil: 0,               // engine pauses until the move animation is done
};

// ------------------------------------------------------------------ Hilfen

const toObj = (u) => ({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
const sqIndex = (name) => (name.charCodeAt(0) - 97) + (+name[1] - 1) * 8;
const sqName = (i) => 'abcdefgh'[i & 7] + (1 + (i >> 3));
const enemy = (c) => (c === 'w' ? 'b' : 'w');

function chessAt(ply) {
  const c = new Chess();
  for (let i = 0; i < ply; i++) c.move(toObj(S.moves[i]));
  return c;
}
function sanOf(moves, uci) { const c = new Chess(); moves.forEach((m) => c.move(toObj(m))); return c.move(toObj(uci)).san; }

const posCache = new Map();
function posFor(moves) {
  const key = moves.join(' ');
  let p = posCache.get(key);
  if (!p) {
    if (posCache.size > 6) posCache.clear();
    p = new Pos(moves);
    posCache.set(key, p);
  }
  return p;
}

function strength() {
  if (S.strength === 'max') return { sims: Infinity, max: true, analysis: MAX_ANALYSIS };
  const n = +S.strength || 400;
  return { sims: n, max: false, analysis: n };
}

function gameOver(c = S.chess) {
  if (c.isCheckmate()) return { winner: enemy(c.turn()), reason: 'Checkmate' };
  if (c.isStalemate()) return { winner: null, reason: 'Stalemate' };
  if (c.isInsufficientMaterial()) return { winner: null, reason: 'Insufficient material' };
  if (c.isThreefoldRepetition()) return { winner: null, reason: 'Threefold repetition' };
  if (c.isDrawByFiftyMoves()) return { winner: null, reason: '50-move rule' };
  return null;
}
const aiToMove = () => S.chess.turn() !== S.human && !gameOver();
const humanToMove = () => S.chess.turn() === S.human && !gameOver();

// ------------------------------------------------------------------ Suche im Hintergrund (eine Schleife)

let wake = null;
const kick = () => { if (wake) { const w = wake; wake = null; w(); } };
const idle = () => new Promise((r) => { wake = r; });
// Yield to the browser via MessageChannel: unlike setTimeout it is not throttled in background tabs.
const channel = new MessageChannel();
const yieldQueue = [];
channel.port1.onmessage = () => yieldQueue.shift()?.();
const yieldMC = () => new Promise((r) => { yieldQueue.push(r); channel.port2.postMessage(0); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Is the page actually being painted? Hidden or covered tabs get (almost) no frames.
let lastFrame = 0;
(function tick(t) { lastFrame = t; requestAnimationFrame(tick); })(performance.now());
const rendering = () => !document.hidden && performance.now() - lastFrame < 200;
/** Wait until the next frame has been painted (fallback in case frames stop). */
const nextFrame = () => new Promise((r) => {
  let done = false;
  const go = () => { if (!done) { done = true; yieldMC().then(r); } };
  requestAnimationFrame(go);
  setTimeout(go, 50);
});

// The network readback blocks the page for a few ms. While the page is painted the search only uses
// part of each frame so dragging and animations stay smooth; in a hidden tab it runs at full speed.
const FRAME_BUDGET_MS = 9;
let frameStart = performance.now();
async function pace() {
  if (!rendering()) { await yieldMC(); frameStart = performance.now(); return; }
  // pause completely while a piece is dragged or a move is being animated
  while ((S.drag || performance.now() < S.animUntil) && rendering()) {
    await (S.drag ? sleep(50) : sleep(Math.max(10, S.animUntil - performance.now())));
    frameStart = 0;
  }
  if (performance.now() - frameStart > FRAME_BUDGET_MS) { await nextFrame(); frameStart = performance.now(); }
}
const chunk = (hidden, visible) => (rendering() ? visible : hidden);

async function engineLoop() {
  for (;;) {
    let worked = false;
    try {
      await pace();
      worked = await step();
    } catch (e) {
      console.error(e);
      setStatus('Search error', String(e.message || e));
      S.thinking = false;
    }
    if (!worked) { await idle(); frameStart = performance.now(); }
  }
}

/** One unit of work: AI move > review of your last move > analysis while you think. */
async function step() {
  if (!S.mcts) return false;
  if (aiToMove()) { await aiTurn(); return true; }
  const job = S.pending.find((p) => p.gid === S.gid && p.wpAfter !== null);
  if (job) { await reviewStep(job); return true; }
  if (humanToMove()) {
    const root = S.tree || (S.tree = new Node());
    if (!root.expanded || root.nTotal < strength().analysis) {
      const gid = S.gid;
      await timedSearch(root, posFor(S.moves), chunk(32, 8));
      if (gid === S.gid && root === S.tree && root.nTotal >= 20) {
        const mine = (root.q() + 1) / 2;
        setEval(S.human === 'w' ? mine : 1 - mine);
      }
      return true;
    }
  }
  return false;
}

async function timedSearch(root, pos, sims) {
  const t0 = performance.now(), n0 = root.nTotal;
  await S.mcts.search(root, pos, sims);
  const dt = performance.now() - t0, n = root.nTotal - n0;
  if (dt > 5 && n > 0) S.speed = S.speed ? S.speed * 0.8 + (n / dt * 1000) * 0.2 : n / dt * 1000;
}

async function aiTurn() {
  const gid = S.gid, ply = S.moves.length;
  const valid = () => gid === S.gid && S.moves.length === ply;
  const { sims, max } = strength();
  const root = S.tree || (S.tree = new Node());
  const pos = posFor(S.moves);
  S.thinking = true;
  S.thinkStart = performance.now();
  renderStatus();
  renderPlayers();
  if (max) {
    const deadline = S.thinkStart + MAX_SECONDS * 1000;
    while (performance.now() < deadline) {
      await timedSearch(root, pos, chunk(64, 16));
      if (!valid()) return;
      await pace();
      if (!valid()) return;
      S.thinkTarget = 1 - (deadline - performance.now()) / (MAX_SECONDS * 1000);
      S.thinkSims = root.nTotal;
      if (decided(root, (S.speed || 100) * (deadline - performance.now()) / 1000)) break;
    }
  } else {
    let remaining = Math.max(sims - (root.expanded ? root.nTotal : 0), 1);
    while (remaining > 0) {
      const n = Math.min(chunk(32, 16), remaining);
      await timedSearch(root, pos, n);
      if (!valid()) return;
      remaining -= n;
      S.thinkSims = root.nTotal;
      S.thinkTarget = Math.min(1, root.nTotal / sims);
      if (decided(root, remaining)) break;
      await pace();
      if (!valid()) return;
    }
  }
  const wait = MIN_THINK_MS - (performance.now() - S.thinkStart);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (!valid()) return;

  const best = root.best();
  const uci = uciOf(best.move);
  const job = S.pending.find((p) => p.gid === gid && p.ply === ply - 1);
  if (job) job.wpAfter = 1 - best.win;                  // your winning chance after your move
  const child = root.children[best.i];
  S.thinking = false;
  S.thinkTarget = 0;
  pushMove(uci, true);
  S.tree = child && child.terminal === null ? child : null;
  const aiWin = (root.q() + 1) / 2;
  setEval(S.human === 'w' ? 1 - aiWin : aiWin);
  render();
}

async function reviewStep(job) {
  const target = strength().analysis;
  if (!job.preRoot.expanded || job.preRoot.nTotal < target) {
    await timedSearch(job.preRoot, posFor(job.preMoves), chunk(32, 8));
    if (job.gid !== S.gid || job.preRoot.nTotal < target) return;
  }
  S.pending = S.pending.filter((p) => p !== job);
  const best = job.preRoot.best();
  const bestUci = uciOf(best.move);
  const isBest = bestUci === job.move;
  const loss = best.win - job.wpAfter;
  let cls = BEST;
  if (!isBest) cls = (CLASSES.find((c) => loss < c[0]) || CLASSES[CLASSES.length - 1]).slice(1);
  const [name, symbol, color] = cls;
  const better = isBest || name === 'Excellent' || name === 'Good' ? null : sanOf(job.preMoves, bestUci);
  S.notes[job.ply] = { name, symbol, color, better };
  render();
}

// ------------------------------------------------------------------ Spielablauf

function pushMove(uci, animate) {
  const res = S.chess.move(toObj(uci));
  S.moves.push(uci);
  S.sans.push(res.san);
  S.viewPly = null;
  S.selected = null;
  S.animate = animate ? uci : null;
  clearAnnotations(false);
}

function humanMove(uci, animate = false) {
  const preRoot = S.tree || new Node();
  const preMoves = S.moves.slice();
  pushMove(uci, animate);
  let root = preRoot.expanded ? preRoot.child(uci) : null;
  if (!root || root.terminal !== null) root = new Node();
  S.tree = root;
  if (S.review) {
    const job = { gid: S.gid, preRoot, preMoves, move: uci, ply: S.moves.length - 1, wpAfter: null };
    const over = gameOver();
    if (over) job.wpAfter = over.winner === null ? 0.5 : over.winner === S.human ? 1 : 0;
    S.pending.push(job);
  }
  const over = gameOver();
  if (over) setEval(over.winner === null ? 0.5 : over.winner === 'w' ? 1 : 0);
  render();
  kick();
}

function resetSearch() {
  S.gid++;
  S.tree = null;
  S.pending = [];
  S.thinking = false;
  S.thinkTarget = 0;
  S.selected = null;
  S.viewPly = null;
  closePromo();
}

function newGame(color) {
  resetSearch();
  S.moves = []; S.sans = []; S.chess = new Chess(); S.notes = {}; S.evals = [0.5];
  S.human = color;
  S.flipped = color === 'b';
  S.animate = null;
  render();
  kick();
}

function undo() {
  if (!S.moves.length) return;
  resetSearch();
  S.moves.pop();
  const turn = S.moves.length % 2 === 0 ? 'w' : 'b';
  if (S.moves.length && turn !== S.human) S.moves.pop();   // also take back the AI's move
  const keep = S.moves.slice();
  S.chess = chessAt(keep.length);
  S.sans = S.sans.slice(0, keep.length);
  S.notes = Object.fromEntries(Object.entries(S.notes).filter(([k]) => +k < keep.length));
  S.evals = S.evals.slice(0, keep.length + 1);
  S.animate = null;
  render();
  kick();
}

function setEval(whiteChance) {
  S.evals[S.moves.length] = Math.min(Math.max(whiteChance, 0), 1);
  renderEval();
}

// ------------------------------------------------------------------ Brett

const boardEl = $('board');
const squaresEl = $('squares'), piecesEl = $('pieces'), marksEl = $('marks'), badgesEl = $('badges');
const highlightsEl = $('highlights'), arrowsEl = $('arrows');

function shownPly() { return S.viewPly === null ? S.moves.length : S.viewPly; }
function shownChess() { return S.viewPly === null ? S.chess : chessAt(S.viewPly); }

function cellOf(sq) {
  const f = sq & 7, r = sq >> 3;
  return S.flipped ? { col: 7 - f, row: r } : { col: f, row: 7 - r };
}
function squareAt(clientX, clientY) {
  const rect = boardEl.getBoundingClientRect();
  const col = Math.floor((clientX - rect.left) / rect.width * 8);
  const row = Math.floor((clientY - rect.top) / rect.height * 8);
  if (col < 0 || col > 7 || row < 0 || row > 7) return null;
  return S.flipped ? row * 8 + (7 - col) : (7 - row) * 8 + col;
}
const place = (el, sq) => { const { col, row } = cellOf(sq); el.style.transform = `translate(${col * 100}%, ${row * 100}%)`; };

let builtFlipped = null, builtPieces = null;
function buildSquares() {
  if (builtFlipped === S.flipped) return;
  builtFlipped = S.flipped;
  squaresEl.innerHTML = '';
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const sq = S.flipped ? row * 8 + (7 - col) : (7 - row) * 8 + col;
      const el = document.createElement('div');
      const light = ((sq & 7) + (sq >> 3)) % 2 === 1;
      el.className = 'sq ' + (light ? 'light' : 'dark');
      el.dataset.sq = sq;
      if (col === 0) el.insertAdjacentHTML('beforeend', `<span class="coord rank">${(sq >> 3) + 1}</span>`);
      if (row === 7) el.insertAdjacentHTML('beforeend', `<span class="coord file">${'abcdefgh'[sq & 7]}</span>`);
      squaresEl.appendChild(el);
    }
  }
}

const ANIM_MS = 220;
function animateMove(uci) {
  const el = piecesEl.querySelector(`[data-sq="${uci.slice(2, 4)}"]`);
  if (!el) return;
  const target = el.style.transform;
  place(el, sqIndex(uci.slice(0, 2)));
  el.getBoundingClientRect();                 // commit the start position
  el.classList.add('anim');
  el.style.transform = target;
  S.animUntil = performance.now() + ANIM_MS + 40;
  // castling: the rook moves too
  const castle = { e1g1: 'h1f1', e1c1: 'a1d1', e8g8: 'h8f8', e8c8: 'a8d8' }[uci];
  const p = S.chess.get(uci.slice(2, 4));
  if (castle && p && p.type === 'k') {
    const rook = piecesEl.querySelector(`[data-sq="${castle.slice(2, 4)}"]`);
    if (rook) { const t = rook.style.transform; place(rook, sqIndex(castle.slice(0, 2))); rook.getBoundingClientRect(); rook.classList.add('anim'); rook.style.transform = t; }
  }
  setTimeout(() => { for (const e of piecesEl.querySelectorAll('.anim')) e.classList.remove('anim'); }, ANIM_MS + 40);
}

function renderBoard() {
  buildSquares();
  const c = shownChess();
  const ply = shownPly();
  const last = ply > 0 ? S.moves[ply - 1] : null;
  const checkSq = c.inCheck() ? c.board().flat().find((p) => p && p.type === 'k' && p.color === c.turn())?.square : null;
  const live = S.viewPly === null;
  for (const el of squaresEl.children) {
    const name = sqName(+el.dataset.sq);
    el.classList.toggle('last', !!last && (last.slice(0, 2) === name || last.slice(2, 4) === name));
    el.classList.toggle('sel', live && S.selected === name);
    el.classList.toggle('check', checkSq === name);
  }
  // Pieces: only rebuilt when the position changes, so re-renders don't cut animations or drags short.
  const key = c.fen().split(' ')[0] + (S.flipped ? 'f' : '');
  if (key !== builtPieces) {
    builtPieces = key;
    piecesEl.innerHTML = '';
    for (const rowArr of c.board()) {
      for (const p of rowArr) {
        if (!p) continue;
        const el = document.createElement('piece');
        el.className = `${PIECE_NAMES[p.type]} ${p.color === 'w' ? 'white' : 'black'}`;
        el.dataset.sq = p.square;
        place(el, sqIndex(p.square));
        piecesEl.appendChild(el);
      }
    }
    if (S.animate && live && last === S.animate) animateMove(last);
  } else if (!S.drag) {
    // a cancelled drag or click leaves the piece where it was
    for (const el of piecesEl.children) { el.classList.remove('drag'); if (!el.classList.contains('anim')) place(el, sqIndex(el.dataset.sq)); }
  }
  S.animate = null;
  // erlaubte Zielfelder
  marksEl.innerHTML = '';
  if (live && S.selected && canMove()) {
    for (const m of S.chess.moves({ square: S.selected, verbose: true })) {
      if (marksEl.querySelector(`[data-sq="${m.to}"]`)) continue;
      const el = document.createElement('div');
      el.className = 'mark' + (m.captured ? ' capture' : '');
      el.dataset.sq = m.to;
      place(el, sqIndex(m.to));
      marksEl.appendChild(el);
    }
  }
  renderBadge(ply);
  renderAnnotations();
}

/** Bewertungssymbol am Zielfeld deines zuletzt bewerteten Zugs. */
let builtBadge = null;   // key of the badge on the board: only rebuilt when it changes (otherwise it pops again)
function renderBadge(ply) {
  let badge = null;
  if (S.review) {
    for (const p of [ply - 1, ply - 2]) {
      if (p < 0 || !S.notes[p]) continue;
      if (p === ply - 2 && S.moves[ply - 1].slice(2, 4) === S.moves[p].slice(2, 4)) break;
      badge = { p, n: S.notes[p], sq: sqIndex(S.moves[p].slice(2, 4)) };
      break;
    }
  }
  const key = badge ? `${S.gid}:${badge.p}:${badge.n.symbol}` : null;
  if (key === builtBadge) {
    if (badge && badgesEl.firstChild) place(badgesEl.firstChild, badge.sq);   // e.g. after flipping the board
    return;
  }
  builtBadge = key;
  badgesEl.innerHTML = '';
  if (!badge) return;
  const el = document.createElement('div');
  el.className = 'badge';
  place(el, badge.sq);
  el.innerHTML = `<span style="background:${badge.n.color}">${badge.n.symbol}</span>`;
  badgesEl.appendChild(el);
}

// ------------------------------------------------------------------ Maus / Touch

const canMove = () => S.mcts && !S.thinking && humanToMove() && S.viewPly === null && !S.promo;

function tryMove(from, to, animate = false) {
  const legal = S.chess.moves({ square: from, verbose: true }).filter((m) => m.to === to);
  S.selected = null;
  if (!legal.length) { renderBoard(); return; }
  if (legal.length > 1 || legal[0].promotion) { openPromo(from, to); return; }
  humanMove(from + to, animate);
}

boardEl.addEventListener('pointerdown', (e) => {
  if (e.button === 2) { startArrow(e); return; }
  if (e.button !== 0 || S.promo) return;
  clearAnnotations(true);
  if (S.viewPly !== null) { S.viewPly = null; render(); return; }
  if (!canMove()) return;
  const sqi = squareAt(e.clientX, e.clientY);
  if (sqi === null) return;
  const name = sqName(sqi);
  const p = S.chess.get(name);
  if (S.selected && (!p || p.color !== S.human)) { tryMove(S.selected, name, true); return; }
  if (!p || p.color !== S.human) return;
  const reselect = S.selected === name;
  S.selected = name;
  renderBoard();
  const el = piecesEl.querySelector(`[data-sq="${name}"]`);
  if (!el) return;
  boardEl.setPointerCapture(e.pointerId);
  S.drag = { el, from: name, reselect, moved: false, x0: e.clientX, y0: e.clientY, hover: null };
  el.classList.add('drag');
  moveDrag(e);
});

function moveDrag(e) {
  const d = S.drag;
  const rect = boardEl.getBoundingClientRect();
  const size = rect.width / 8;
  if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 4) d.moved = true;
  d.el.style.transform = `translate(${e.clientX - rect.left - size / 2}px, ${e.clientY - rect.top - size / 2}px) scale(1.08)`;
  const over = squareAt(e.clientX, e.clientY);
  const hover = over === null ? null : squaresEl.querySelector(`[data-sq="${over}"]`);
  if (hover !== d.hover) { d.hover?.classList.remove('hover'); hover?.classList.add('hover'); d.hover = hover; }
}
boardEl.addEventListener('pointermove', (e) => { if (S.drag) moveDrag(e); else if (S.rdrag) moveArrow(e); });
function endDrag(e, cancel) {
  const d = S.drag;
  if (!d) return;
  S.drag = null;
  d.hover?.classList.remove('hover');
  d.el.classList.remove('drag');
  const to = cancel ? null : squareAt(e.clientX, e.clientY);
  if (to === null || sqName(to) === d.from) {
    if (!d.moved && d.reselect) S.selected = null;    // second click on the same piece: deselect
    renderBoard();
    return;
  }
  tryMove(d.from, sqName(to));
}
boardEl.addEventListener('pointerup', (e) => { if (S.rdrag) endArrow(e); else endDrag(e, false); });
boardEl.addEventListener('pointercancel', (e) => { if (S.rdrag) { S.rdrag = null; renderAnnotations(); } else endDrag(e, true); });
boardEl.addEventListener('contextmenu', (e) => e.preventDefault());

// ------------------------------------------------------------------ Arrows and highlights (right mouse button)

// like chess.com: plain = orange arrow / red square, Shift = green, Ctrl = blue, Alt = yellow
function markColor(e, square) {
  if (e.shiftKey) return 'green';
  if (e.ctrlKey || e.metaKey) return 'blue';
  if (e.altKey) return 'yellow';
  return square ? 'red' : 'orange';
}

function startArrow(e) {
  const sq = squareAt(e.clientX, e.clientY);
  if (sq === null || S.drag) return;
  e.preventDefault();
  try { boardEl.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
  S.rdrag = { from: sqName(sq), to: sqName(sq) };
}
function moveArrow(e) {
  const sq = squareAt(e.clientX, e.clientY);
  const to = sq === null ? S.rdrag.from : sqName(sq);
  if (to === S.rdrag.to) return;
  S.rdrag.to = to;
  S.rdrag.color = markColor(e, false);
  renderAnnotations();
}
function endArrow(e) {
  const { from } = S.rdrag;
  const sq = squareAt(e.clientX, e.clientY);
  const to = sq === null ? null : sqName(sq);
  S.rdrag = null;
  if (to === from) toggle(S.circles, from, markColor(e, true));
  else if (to) toggle(S.arrows, from + to, markColor(e, false));
  renderAnnotations();
}
function toggle(map, key, color) {
  if (map.get(key) === color) map.delete(key); else map.set(key, color);
}
function clearAnnotations(render) {
  if (!S.arrows.size && !S.circles.size) return;
  S.arrows.clear(); S.circles.clear();
  if (render) renderAnnotations();
}

/** Centre of a square in board units (0..8, as in the SVG viewBox). */
function centre(name) { const { col, row } = cellOf(sqIndex(name)); return [col + 0.5, row + 0.5]; }

function arrowPath(from, to) {
  const [x0, y0] = centre(from), [x1, y1] = centre(to);
  const dx = x1 - x0, dy = y1 - y0;
  const knight = (Math.abs(dx) === 1 && Math.abs(dy) === 2) || (Math.abs(dx) === 2 && Math.abs(dy) === 1);
  const pts = [[x0, y0]];
  if (knight) pts.push(Math.abs(dx) > Math.abs(dy) ? [x1, y0] : [x0, y1]);   // L shape: long leg first
  const [px, py] = pts[pts.length - 1];
  const len = Math.hypot(x1 - px, y1 - py), ux = (x1 - px) / len, uy = (y1 - py) / len;
  // start a little away from the centre (not for the corner of an L)
  if (!knight) { pts[0] = [x0 + ux * 0.18, y0 + uy * 0.18]; }
  else { const [cx, cy] = pts[1]; const l0 = Math.hypot(cx - x0, cy - y0); pts[0] = [x0 + (cx - x0) / l0 * 0.18, y0 + (cy - y0) / l0 * 0.18]; }
  const HEAD = 0.42, HALF = 0.3, W = 0.11;
  const bx = x1 - ux * HEAD, by = y1 - uy * HEAD;   // base of the head
  pts.push([bx, by]);
  const line = `<polyline points="${pts.map((p) => p.map((v) => v.toFixed(3)).join(',')).join(' ')}" fill="none" stroke-width="${W * 2}" stroke-linejoin="miter" />`;
  const head = `<polygon points="${[[x1, y1], [bx - uy * HALF, by + ux * HALF], [bx + uy * HALF, by - ux * HALF]].map((p) => p.map((v) => v.toFixed(3)).join(',')).join(' ')}" />`;
  return line + head;
}

function renderAnnotations() {
  highlightsEl.innerHTML = '';
  for (const [sq, color] of S.circles) {
    const el = document.createElement('div');
    el.className = 'hl ' + color;
    place(el, sqIndex(sq));
    highlightsEl.appendChild(el);
  }
  let svg = '';
  const all = [...S.arrows];
  const r = S.rdrag;
  if (r && r.to !== r.from) {
    const key = r.from + r.to;
    if (!S.arrows.has(key)) all.push([key, r.color || 'orange']);
  }
  for (const [key, color] of all) {
    svg += `<g class="arrow ${color}">${arrowPath(key.slice(0, 2), key.slice(2, 4))}</g>`;
  }
  arrowsEl.innerHTML = svg;
}

// Umwandlung
const promoEl = $('promo');
function openPromo(from, to) {
  S.promo = { from, to };
  const { col } = cellOf(sqIndex(to));
  const top = cellOf(sqIndex(to)).row === 0;
  const color = S.human === 'w' ? 'white' : 'black';
  promoEl.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'promo-col';
  box.style.left = `${col * 12.5}%`;
  box.style[top ? 'top' : 'bottom'] = '0';
  for (const t of ['q', 'n', 'r', 'b']) {
    const b = document.createElement('button');
    b.title = { q: 'Queen', n: 'Knight', r: 'Rook', b: 'Bishop' }[t];
    b.innerHTML = `<piece class="${PIECE_NAMES[t]} ${color}"></piece>`;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); closePromo(); humanMove(from + to + t); });
    box.appendChild(b);
  }
  promoEl.appendChild(box);
  promoEl.hidden = false;
}
function closePromo() { S.promo = null; promoEl.hidden = true; promoEl.innerHTML = ''; }
promoEl.addEventListener('pointerdown', (e) => { if (e.target === promoEl) { e.stopPropagation(); closePromo(); renderBoard(); } });

// ------------------------------------------------------------------ Anzeige

function renderEval() {
  const ply = shownPly();
  let w = S.evals[ply];
  if (w === undefined) for (let p = ply; p >= 0 && w === undefined; p--) w = S.evals[p];
  const c = shownChess();
  const over = gameOver(c);
  if (over) w = over.winner === null ? 0.5 : over.winner === 'w' ? 1 : 0;
  w = w ?? 0.5;
  const bar = $('evalbar');
  bar.classList.toggle('flipped', S.flipped);
  $('evalWhite').style.height = `${w * 100}%`;
  const label = $('evalLabel');
  const whiteAhead = w >= 0.5;
  label.textContent = over?.reason === 'Checkmate' ? (over.winner === 'w' ? '1-0' : '0-1')
    : over ? '½' : Math.abs(toPawns(w)).toFixed(1);
  label.className = 'evalbar-label ' + (whiteAhead !== S.flipped ? 'bottom' : 'top');
}

function setStatus(main, sub = '', cls = '') {
  const el = $('status');
  el.className = 'status ' + cls;
  // always render both lines so the card keeps its height (no layout shift while thinking)
  el.innerHTML = `<span class="status-main">${main}</span><small title="${sub}">${sub || '&nbsp;'}</small>`;
}

function renderStatus() {
  const over = gameOver();
  if (!S.mcts) return;
  if (S.viewPly !== null) {
    const p = S.viewPly;
    setStatus('Reviewing: ' + (p === 0 ? 'starting position' : `after move ${Math.ceil(p / 2)}${p % 2 ? '' : ' …'}`),
      'Arrow keys to step through · click the board to return to the game');
  } else if (over) {
    const text = over.winner === null ? 'Draw' : over.winner === S.human ? 'You won!' : 'ChessBrain won';
    setStatus(text, over.reason, over.winner === S.human ? 'win' : '');
  } else if (S.thinking) {
    const secs = ((performance.now() - S.thinkStart) / 1000).toFixed(1);
    setStatus('ChessBrain is thinking …', `${secs} s · ${S.thinkSims} simulations`);
  } else {
    setStatus('Your move' + (S.chess.inCheck() ? ' – check!' : ''), S.moves.length ? '' : 'Drag a piece or click it, then its target.');
  }
  $('thinkBar').style.width = S.thinking ? `${Math.max(4, S.thinkTarget * 100)}%` : '0';
}

function modelLabel(m) { return m ? `Iteration ${m.iteration}` : ''; }

function renderPlayers() {
  const model = S.models.find((m) => m.id === S.modelId);
  const topColor = S.flipped ? 'w' : 'b';
  for (const [el, color] of [[$('playerTop'), topColor], [$('playerBottom'), enemy(topColor)]]) {
    const ai = color !== S.human;
    const piece = color === 'w' ? '♔' : '♚';
    const side = `<span class="side-dot ${color === 'w' ? 'white' : 'black'}" title="${color === 'w' ? 'White' : 'Black'}"></span>`;
    el.innerHTML = ai
      ? `<div class="avatar ai"><img src="img/logo-64.png" alt=""></div><span class="name">ChessBrain</span><span class="tag">${modelLabel(model)}</span>
         <span class="clock">${S.thinking ? '<span class="typing"><i></i><i></i><i></i></span>' : ''}${side}</span>`
      : `<div class="avatar you">${piece}</div><span class="name">You</span><span class="clock">${side}</span>`;
  }
}

function renderMoves() {
  const box = $('moves');
  if (!S.moves.length) {
    box.innerHTML = '<p class="empty">No moves yet. Move a piece to start.</p>';
  } else {
    const cur = shownPly() - 1;
    let html = '';
    for (let i = 0; i < S.moves.length; i += 2) {
      html += `<div class="mrow"><span class="mnum">${i / 2 + 1}.</span>${cell(i, cur)}${i + 1 < S.moves.length ? cell(i + 1, cur) : '<span></span>'}</div>`;
    }
    box.innerHTML = html;
    const el = box.querySelector('.mv.current');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }
  // explanation for the last reviewed move (when reviewing: for the shown one)
  const detail = $('detail');
  detail.innerHTML = '';
  if (!S.review) return;
  const upto = shownPly() - 1;
  const plies = Object.keys(S.notes).map(Number).filter((p) => p <= upto).sort((a, b) => b - a);
  if (plies.length) {
    const p = plies[0], n = S.notes[p];
    detail.innerHTML = `<span class="pill" style="background:${n.color}">${n.symbol} ${n.name}</span>Your move <b>${S.sans[p]}</b>` +
      (n.better ? ` · better was <b>${n.better}</b>` : '');
  } else if (S.pending.some((p) => p.gid === S.gid)) {
    detail.textContent = 'Reviewing your move …';
  }
}

function cell(ply, cur) {
  const n = S.review ? S.notes[ply] : null;
  const waiting = S.review && !n && S.pending.some((p) => p.gid === S.gid && p.ply === ply);
  const sym = n ? `<span class="sym" style="background:${n.color}" title="${n.name}">${n.symbol}</span>`
    : waiting ? '<span class="sym wait">…</span>' : '';
  return `<span class="mv${ply === cur ? ' current' : ''}" data-ply="${ply}">${S.sans[ply]}${sym}</span>`;
}

function renderInfo() {
  const model = S.models.find((m) => m.id === S.modelId);
  const parts = [];
  if (model) parts.push(`Network: ${model.blocks} blocks × ${model.channels} channels, iteration ${model.iteration}`);
  if (S.backend) parts.push(`Runs on ${S.backend === 'webgl' ? 'your GPU (WebGL)' : S.backend}`);
  if (S.speed) parts.push(`≈ ${Math.round(S.speed)} simulations/s`);
  $('engineInfo').textContent = parts.join(' · ');
  for (const b of $('strength').children) b.classList.toggle('on', b.dataset.v === S.strength);
}

function render() {
  renderBoard();
  renderEval();
  renderStatus();
  renderPlayers();
  renderMoves();
  renderInfo();
  $('undo').disabled = !S.moves.length;
}

// ------------------------------------------------------------------ Verlauf / Navigation

function view(ply) {
  const n = S.moves.length;
  if (ply !== null) { ply = Math.max(0, Math.min(ply, n)); if (ply === n) ply = null; }
  S.viewPly = ply;
  S.selected = null;
  render();
}
const stepView = (d) => view(shownPly() + d);

$('moves').addEventListener('click', (e) => {
  const mv = e.target.closest('.mv');
  if (mv) view(+mv.dataset.ply + 1);
});
$('navStart').onclick = () => view(0);
$('navPrev').onclick = () => stepView(-1);
$('navNext').onclick = () => stepView(1);
$('navEnd').onclick = () => view(null);
document.addEventListener('keydown', (e) => {
  if (e.target.closest('select, input')) return;
  if (e.key === 'ArrowLeft') { stepView(-1); e.preventDefault(); }
  else if (e.key === 'ArrowRight') { stepView(1); e.preventDefault(); }
  else if (e.key === 'Home') view(0);
  else if (e.key === 'End') view(null);
});

$('copyPgn').onclick = async () => {
  const c = chessAt(S.moves.length);
  const model = S.models.find((m) => m.id === S.modelId);
  const ai = `ChessBrain (${modelLabel(model)})`;
  c.setHeader('Event', 'ChessBrain');
  c.setHeader('White', S.human === 'w' ? 'You' : ai);
  c.setHeader('Black', S.human === 'b' ? 'You' : ai);
  const over = gameOver(c);
  c.setHeader('Result', over ? (over.winner === 'w' ? '1-0' : over.winner === 'b' ? '0-1' : '1/2-1/2') : '*');
  const btn = $('copyPgn');
  try { await navigator.clipboard.writeText(c.pgn()); btn.textContent = 'Copied ✓'; } catch { btn.textContent = 'Not possible'; }
  setTimeout(() => { btn.textContent = 'Copy PGN'; }, 1500);
};

// ------------------------------------------------------------------ Buttons & Optionen

$('newWhite').onclick = () => newGame('w');
$('newBlack').onclick = () => newGame('b');
$('undo').onclick = undo;
$('flip').onclick = () => { S.flipped = !S.flipped; render(); };

const reviewToggle = $('reviewToggle');
reviewToggle.checked = S.review;
reviewToggle.onchange = () => {
  S.review = reviewToggle.checked;
  store.set('review', S.review);
  if (!S.review) S.pending = [];
  render();
};

const advToggle = $('advToggle');
advToggle.checked = false;                                  // always starts off (not remembered)
try { localStorage.removeItem('chessbrain.advanced'); } catch { /* old setting, no longer used */ }
$('advanced').hidden = true;
advToggle.onchange = () => { $('advanced').hidden = !advToggle.checked; };

for (const [v, label] of STRENGTHS) {
  const b = document.createElement('button');
  b.dataset.v = v;
  b.innerHTML = `<b>${v === 'max' ? 'Max' : v}</b><span>${v === 'max' ? `up to ${MAX_SECONDS} s` : label}</span>`;
  b.onclick = () => { S.strength = v; store.set('strength', v); renderInfo(); kick(); };
  $('strength').appendChild(b);
}

$('modelSelect').onchange = (e) => loadModel(e.target.value);

// ------------------------------------------------------------------ Modelle laden

function showLoading(text, progress) {
  $('loading').hidden = text === null;
  if (text !== null) $('loadingText').textContent = text;
  $('loadingBar').style.width = `${Math.round((progress || 0) * 100)}%`;
}

let loadToken = 0;
async function loadModel(id) {
  const token = ++loadToken;
  const entry = S.models.find((m) => m.id === id);
  if (!entry) return;
  const old = S.net;
  S.mcts = null;
  resetSearch();
  render();
  showLoading(`Loading ${modelLabel(entry)} …`, 0);
  try {
    const net = await Net.load(entry.file + `?v=${encodeURIComponent(entry.uploaded || '')}`,
      (p) => showLoading(`Loading ${modelLabel(entry)} … ${Math.round(p * 100)} %`, p));
    showLoading('Preparing the network …', 1);
    await net.evaluate(1);                                  // erster Aufruf kompiliert die Shader
    if (token !== loadToken) { net.dispose(); return; }
    S.net = net;
    S.mcts = new MCTS(net);
    S.modelId = id;
    if (old) setTimeout(() => old.dispose(), 5000);         // a search step may still be running
    showLoading(null);
    render();
    kick();
  } catch (e) {
    console.error(e);
    showLoading(`Could not load the model: ${e.message || e}`, 0);
  }
}

async function init() {
  render();
  showLoading('Starting TensorFlow.js …', 0);
  try {
    S.backend = (await tf.setBackend('webgl')) ? 'webgl' : '';
  } catch { S.backend = ''; }
  if (!S.backend) { await tf.setBackend('cpu'); S.backend = 'the CPU (slow, no WebGL)'; }
  await tf.ready();
  try {
    const res = await fetch('models/manifest.json', { cache: 'no-cache' });
    S.models = (await res.json()).models.sort((a, b) => b.iteration - a.iteration);
  } catch (e) {
    showLoading('No models found (models/manifest.json is missing).', 0);
    return;
  }
  if (!S.models.length) { showLoading('No models uploaded yet.', 0); return; }
  const sel = $('modelSelect');
  sel.innerHTML = S.models.map((m, i) =>
    `<option value="${m.id}">${modelLabel(m)}${i === 0 ? ' · latest' : ''}</option>`).join('');
  const id = S.models[0].id;                                // always start with the newest model
  try { localStorage.removeItem('chessbrain.model'); } catch { /* old setting, no longer used */ }
  sel.value = id;
  engineLoop();
  await loadModel(id);
}

setInterval(() => { if (S.thinking) renderStatus(); }, 100);
setInterval(renderInfo, 2000);
init();

// for testing in the console
window.ChessBrain = { S, Pos, Node, MCTS, humanMove, newGame, undo, view, gameOver };
