// ChessBrain in the browser: network (TensorFlow.js), position encoding and MCTS, like chessbrain/*.py.
import { Chess } from 'https://cdn.jsdelivr.net/npm/chess.js@1.4.0/dist/esm/chess.js';

export { Chess };

const tf = window.tf;
const BIG_PAWN = 4;
const PIECE_PLANE = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };
export const BATCH = 8;
const PLANES = 19;
const POLICY_PLANES = 73;
const C_PUCT = 1.5;
const FPU_REDUCTION = 0.25;

// ------------------------------------------------------------------ moves -> policy index (encoding.py)

const sq88 = (s) => (7 - (s >> 4)) * 8 + (s & 7);    // 0x88 (chess.js) -> 0..63 (a1 = 0)
export const sqName = (s) => 'abcdefgh'[s & 7] + (1 + (s >> 3));
const PROMO = { n: 1, b: 2, r: 3 };                 // a queen promotion counts as a normal move

const MOVE_TABLE = (() => {
  const t = new Int32Array(4 * 4096).fill(-1);
  const dirs = [[0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]];
  const jumps = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
  for (let frm = 0; frm < 64; frm++) {
    const f = frm & 7, r = frm >> 3;
    dirs.forEach(([df, dr], d) => {
      for (let dist = 1; dist < 8; dist++) {
        const tf_ = f + df * dist, tr = r + dr * dist;
        if (tf_ < 0 || tf_ > 7 || tr < 0 || tr > 7) break;
        t[frm * 64 + tr * 8 + tf_] = (d * 7 + dist - 1) * 64 + frm;
      }
    });
    jumps.forEach(([df, dr], k) => {
      const tf_ = f + df, tr = r + dr;
      if (tf_ >= 0 && tf_ < 8 && tr >= 0 && tr < 8) t[frm * 64 + tr * 8 + tf_] = (56 + k) * 64 + frm;
    });
    if (r === 6) {
      for (let p = 0; p < 3; p++) for (let j = 0; j < 3; j++) {
        const tf_ = f + j - 1;
        if (tf_ >= 0 && tf_ < 8) t[(p + 1) * 4096 + frm * 64 + 56 + tf_] = (64 + p * 3 + j) * 64 + frm;
      }
    }
  }
  return t;
})();

/** Position der Logit eines Zugs in der Netzausgabe (NHWC: Feld * 73 + Ebene). */
function logitIndex(m, white) {
  let from = sq88(m.from), to = sq88(m.to);
  if (!white) { from ^= 56; to ^= 56; }
  const idx = MOVE_TABLE[(PROMO[m.promotion] || 0) * 4096 + from * 64 + to];
  return (idx & 63) * POLICY_PLANES + (idx >> 6);
}

export const uciOf = (m) => sqName(sq88(m.from)) + sqName(sq88(m.to)) + (m.promotion || '');

// ------------------------------------------------------------------ Stellung (chess.js, schnell)

/** chess.js with Zobrist keys for repetition detection. The search uses chess.js'
 *  internen Funktionen von chess.js benutzt (ohne SAN-Berechnung, viel schneller). */
export class Pos {
  constructor(uciMoves = []) {
    this.c = new Chess();
    this.keys = [this.c._hash];
    for (const u of uciMoves) this.pushUci(u);
  }
  get white() { return this.c._turn === 'w'; }
  legal() { return this.c._moves({ legal: true }); }
  push(m) { this.c._makeMove(m); this.keys.push(this.c._hash); }
  pop() { this.c._undoMove(); this.keys.pop(); }
  pushUci(u) {
    const m = this.legal().find((x) => uciOf(x) === u);
    if (!m) throw new Error('Illegal move ' + u);
    this.push(m);
  }
  inCheck() { return this.c.inCheck(); }
  /** Stellung kam schon einmal vor (wie board.is_repetition(2) in python-chess). */
  repeated() {
    const k = this.keys, key = k[k.length - 1];
    const stop = Math.max(0, k.length - 1 - this.c._halfMoves);
    for (let i = k.length - 3; i >= stop; i -= 2) if (k[i] === key) return true;
    return false;
  }
  /** Value for the side to move if the game ends here, otherwise null (mcts.terminal_value). */
  terminal(moves, repeated) {
    if (!moves.length) return this.inCheck() ? -1 : 0;
    if (repeated || this.c._halfMoves >= 100 || this.c.isInsufficientMaterial()) return 0;
    return null;
  }
  /** Kodiert die Stellung in `out` ab `offset` (NHWC 8x8x19, wie encode_board). */
  encode(out, offset, repeated) {
    out.fill(0, offset, offset + 64 * PLANES);
    const c = this.c, us = c._turn, flip = us === 'b' ? 56 : 0;
    for (let i = 0; i < 128; i++) {
      if (i & 0x88) { i += 7; continue; }
      const p = c._board[i];
      if (!p) continue;
      const sq = sq88(i) ^ flip;
      out[offset + sq * PLANES + PIECE_PLANE[p.type] + (p.color === us ? 0 : 6)] = 1;
    }
    const them = us === 'w' ? 'b' : 'w';
    const cu = c.getCastlingRights(us), ct = c.getCastlingRights(them);
    const half = Math.min(c._halfMoves, 255) / 100;
    const last = c._history[c._history.length - 1];
    let ep = -1;
    if (last && (last.move.flags & BIG_PAWN)) ep = sq88((last.move.from + last.move.to) >> 1) ^ flip;
    for (let sq = 0; sq < 64; sq++) {
      const o = offset + sq * PLANES;
      if (cu.k) out[o + 12] = 1;
      if (cu.q) out[o + 13] = 1;
      if (ct.k) out[o + 14] = 1;
      if (ct.q) out[o + 15] = 1;
      if (sq === ep) out[o + 16] = 1;
      out[o + 17] = half;
      if (repeated) out[o + 18] = 1;
    }
  }
}

// ------------------------------------------------------------------ network (model.py, TensorFlow.js)

function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}
const HALF_TABLE = (() => { const t = new Float32Array(65536); for (let i = 0; i < 65536; i++) t[i] = halfToFloat(i); return t; })();

export class Net {
  static async load(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`model not found (${res.status})`);
    const total = +res.headers.get('content-length') || 0;
    const reader = res.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (onProgress && total) onProgress(got / total);
    }
    const buf = new Uint8Array(got);
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
    return new Net(buf.buffer);
  }

  constructor(buffer) {
    const magic = new TextDecoder().decode(new Uint8Array(buffer, 0, 4));
    if (magic !== 'CBW1') throw new Error('unknown model format');
    const headLen = new DataView(buffer).getUint32(4, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 8, headLen)));
    const base = 8 + headLen, half = header.dtype === 'float16';
    this.arch = header.arch;
    this.iteration = header.iteration;
    this.w = {};
    for (const t of header.tensors) {
      const n = t.shape.reduce((a, b) => a * b, 1);
      let data;
      if (half) {
        const src = new Uint16Array(buffer, base + t.offset, n);
        data = new Float32Array(n);
        for (let i = 0; i < n; i++) data[i] = HALF_TABLE[src[i]];
      } else {
        data = new Float32Array(buffer.slice(base + t.offset, base + t.offset + n * 4));
      }
      this.w[t.name] = tf.tensor(data, t.shape);
    }
    this.input = new Float32Array(BATCH * 64 * PLANES);
  }

  dispose() { Object.values(this.w).forEach((t) => t.dispose()); }

  forward(x) {
    const w = this.w, C = this.arch.channels;
    const conv = (h, name, act) => tf.fused.conv2d({ x: h, filter: w[name + '.w'], strides: 1, pad: 'same', bias: w[name + '.b'], activation: act });
    const dense = (h, name, act) => tf.fused.matMul({ a: h, b: w[name + '.w'], bias: w[name + '.b'], activation: act });
    let h = conv(x, 'stem', 'relu');
    for (let i = 0; i < this.arch.blocks; i++) {
      let y = conv(h, `b${i}.c1`, 'relu');
      y = conv(y, `b${i}.c2`, 'linear');
      const s = dense(dense(tf.mean(y, [1, 2]), `b${i}.se1`, 'relu'), `b${i}.se2`, 'linear');
      const [g, b] = tf.split(s, 2, 1);
      y = tf.add(tf.mul(tf.sigmoid(g).reshape([-1, 1, 1, C]), y), b.reshape([-1, 1, 1, C]));
      h = tf.relu(tf.add(h, y));
    }
    const policy = conv(conv(h, 'p1', 'relu'), 'p2', 'linear').reshape([-1, 64 * POLICY_PLANES]);
    let v = conv(h, 'v1', 'relu').reshape([-1, 64 * 32]);
    v = tf.tanh(dense(dense(v, 'v2', 'relu'), 'v3', 'linear')).reshape([-1]);
    return [policy, v];
  }

  /** Evaluates the first n positions in this.input. Returns logits (n x 4672, NHWC) and values. */
  async evaluate(n) {
    const [p, v] = tf.tidy(() => this.forward(tf.tensor4d(this.input, [BATCH, 8, 8, PLANES])));
    // Synchronous readback: the async variant polls with timers, which background tabs throttle to ~1/s.
    const logits = p.dataSync(), values = v.dataSync();
    p.dispose(); v.dispose();
    return { logits, values, n };
  }
}

// ------------------------------------------------------------------ MCTS (mcts.py)

export class Node {
  constructor() {
    this.moves = null; this.lidx = null; this.P = null; this.N = null; this.W = null; this.Q = null;
    this.PU = null; this.unv = null; this.nTotal = 0; this.wTotal = 0; this.children = null;
    this.value = 0; this.terminal = null;
  }
  get expanded() { return this.P !== null; }
  bestIndex() {
    let best = 0, score = -1;
    for (let i = 0; i < this.N.length; i++) {
      const s = this.N[i] + this.P[i] * 1e-3;
      if (s > score) { score = s; best = i; }
    }
    return best;
  }
  q() { return (this.wTotal + this.value) / (this.nTotal + 1); }
  /** Best move and its winning chance (0..1) for the side to move (best_value in play.py). */
  best() {
    const i = this.bestIndex();
    const q = this.N[i] > 0 ? this.Q[i] : this.q();
    return { i, move: this.moves[i], win: (q + 1) / 2 };
  }
  child(m) {
    if (!this.expanded) return null;
    const u = typeof m === 'string' ? m : uciOf(m);
    const i = this.moves.findIndex((x) => uciOf(x) === u);
    return i >= 0 ? this.children[i] : null;
  }
}

function update(node, i, v) {
  const n = node.N[i] + 1, w = node.W[i] + v;
  node.N[i] = n; node.W[i] = w; node.Q[i] = w / n; node.PU[i] = node.P[i] / (1 + n); node.unv[i] = 0;
  node.nTotal += 1; node.wTotal += v;
}
function revert(node, i, v) {
  const n = node.N[i] - 1, w = node.W[i] - v;
  node.N[i] = n; node.W[i] = w; node.Q[i] = n > 0 ? w / n : 0; node.PU[i] = node.P[i] / (1 + n);
  node.unv[i] = n > 0 ? 0 : 1; node.nTotal -= 1; node.wTotal -= v;
}
function backup(path, v) {
  for (let k = path.length - 1; k >= 0; k--) { v = -v; update(path[k][0], path[k][1], v); }
}
function expand(node, logits, base, value) {
  const k = node.lidx.length;
  const p = new Float64Array(k);
  let max = -Infinity;
  for (let i = 0; i < k; i++) { p[i] = logits[base + node.lidx[i]]; if (p[i] > max) max = p[i]; }
  let sum = 0;
  for (let i = 0; i < k; i++) { p[i] = Math.exp(p[i] - max); sum += p[i]; }
  for (let i = 0; i < k; i++) p[i] /= sum;
  node.P = p; node.N = new Float64Array(k); node.W = new Float64Array(k); node.Q = new Float64Array(k);
  node.PU = p.slice(); node.unv = new Float64Array(k).fill(1); node.nTotal = 0; node.wTotal = 0;
  node.children = new Array(k).fill(null); node.value = value;
}
function select(node) {
  const fpu = (node.wTotal + node.value) / (node.nTotal + 1) - FPU_REDUCTION;
  const c = C_PUCT * Math.sqrt(node.nTotal + 1);
  let best = 0, score = -Infinity;
  for (let i = 0; i < node.P.length; i++) {
    const s = node.Q[i] + fpu * node.unv[i] + c * node.PU[i];
    if (s > score) { score = s; best = i; }
  }
  return best;
}
const setMoves = (node, moves, white) => {
  node.moves = moves;
  node.lidx = Int32Array.from(moves, (m) => logitIndex(m, white));
};

export class MCTS {
  constructor(net) { this.net = net; }

  /** Walks down to a leaf: {node, path} (needs the network, planes are in net.input[slot]),
   *  'pending' (leaf already queued) or null (terminal position, already backed up). */
  descend(root, pos, slot) {
    let node = root;
    const path = [];
    let result;
    try {
      while (node.P !== null) {
        const i = select(node);
        path.push([node, i]);
        pos.push(node.moves[i]);
        node = node.children[i] || (node.children[i] = new Node());
      }
      if (node.terminal === null) {
        if (node.moves !== null) return 'pending';
        const moves = pos.legal(), rep = pos.repeated();
        const t = pos.terminal(moves, rep);
        if (t === null) {
          setMoves(node, moves, pos.white);
          pos.encode(this.net.input, slot * 64 * PLANES, rep);
          return (result = { node, path });
        }
        node.terminal = t;
      }
      backup(path, node.terminal);
      return null;
    } finally {
      for (let k = 0; k < path.length; k++) pos.pop();
    }
  }

  async expandRoot(root, pos) {
    if (!root.expanded) {
      root.terminal = null;
      const moves = pos.legal();
      if (!moves.length) throw new Error('the game is already over');
      setMoves(root, moves, pos.white);
      pos.encode(this.net.input, 0, pos.repeated());
      const { logits, values } = await this.net.evaluate(1);
      expand(root, logits, 0, values[0]);
    }
    // Matt in 1 an der Wurzel sofort als Gewinn eintragen
    for (let i = 0; i < root.moves.length; i++) {
      pos.push(root.moves[i]);
      const mate = pos.legal().length === 0 && pos.inCheck();
      pos.pop();
      if (mate) {
        const child = root.children[i] || (root.children[i] = new Node());
        child.terminal = -1;
        if (root.N[i] === 0) update(root, i, 1);
        return;
      }
    }
  }

  /** `sims` simulations in one game, up to BATCH leaves per network call (virtual loss). */
  async search(root, pos, sims) {
    await this.expandRoot(root, pos);
    let done = 0;
    while (done < sims) {
      const items = [];
      while (items.length < BATCH && done < sims) {
        const leaf = this.descend(root, pos, items.length);
        if (leaf === 'pending') break;
        done++;
        if (leaf === null) continue;
        for (const [n, i] of leaf.path) update(n, i, -1);
        items.push(leaf);
      }
      if (!items.length) continue;
      const { logits, values } = await this.net.evaluate(items.length);
      items.forEach((it, k) => {
        for (const [n, i] of it.path) revert(n, i, -1);
        expand(it.node, logits, k * 64 * POLICY_PLANES, values[k]);
        backup(it.path, values[k]);
      });
    }
  }
}

/** True if the most visited move can no longer be overtaken in `remaining` more simulations. */
export function decided(root, remaining) {
  if (!root.expanded || root.N.length < 2) return root.expanded;
  let a = -1, b = -1;
  for (const n of root.N) { if (n > a) { b = a; a = n; } else if (n > b) b = n; }
  return a - b > remaining;
}

/** Gewinnchance (0..1) -> Bauerneinheiten (Umrechnung wie bei Leela, wie in play.py). */
export function toPawns(win) {
  const q = Math.max(Math.min(2 * win - 1, 0.99), -0.99);
  return 1.11714640912 * Math.tan(1.5620688421 * q);
}
