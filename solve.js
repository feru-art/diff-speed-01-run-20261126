// A faster drop-in for makefun-diff 1.0.0: run(input) returns the same patch
// string for { old, new } — common line prefix kept, then common suffix of the
// rest, then a furthest-reaching Myers search between them where a deletion
// wins a tie against an insertion, and the patch is rendered with hunks of
// up to 3 context lines, change runs at most 6 kept lines apart sharing one.
//
// Speed comes from representation only: lines are interned to integer ids
// (only cross-text equality is ever tested, so a line seen only in the new
// text needs no shared id), the search runs on typed arrays with 16-bit
// trace layers when the texts fit, and the patch is assembled from parts.

function cutLines(text) {
  const lines = [];
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf('\n', at);
    if (nl < 0) { lines.push(text.slice(at)); break; }
    lines.push(text.slice(at, nl + 1));
    at = nl + 1;
  }
  return lines;
}

function internIds(oldLines, newLines) {
  const table = new Map();
  const a = new Int32Array(oldLines.length);
  const b = new Int32Array(newLines.length);
  for (let i = 0; i < oldLines.length; i++) {
    let id = table.get(oldLines[i]);
    if (id === undefined) { id = table.size; table.set(oldLines[i], id); }
    a[i] = id;
  }
  let fresh = table.size;
  for (let j = 0; j < newLines.length; j++) {
    const id = table.get(newLines[j]);
    b[j] = id === undefined ? fresh++ : id;
  }
  return [a, b];
}

// Ops for A vs B (already-trimmed views): 0 keep, 1 delete, 2 insert.
function middleOps(A, B) {
  const n = A.length, m = B.length;
  if (n === 0) return new Int8Array(m).fill(2);
  if (m === 0) return new Int8Array(n).fill(1);
  const narrow = n < 65535 && m < 65535;
  const SENT = narrow ? 65535 : -1;
  const layers = [];
  let prev = null;
  let foundD = -1;
  for (let d = 0; d <= n + m; d++) {
    const cur = narrow ? new Uint16Array(2 * d + 1) : new Int32Array(2 * d + 1);
    if (d === 0) {
      let x = 0;
      while (x < n && x < m && A[x] === B[x]) x++;
      cur[0] = x;
      if (x === n && x === m) foundD = 0;
    } else {
      {
        const pv = prev[0];
        let x = pv !== SENT && pv + d - 1 < m ? pv : SENT;
        if (x !== SENT) {
          let y = x + d;
          while (x < n && y < m && A[x] === B[y]) { x++; y++; }
          if (x === n && y === m) foundD = d;
        }
        cur[0] = x;
      }
      for (let k = -d + 2; k <= d - 2; k += 2) {
        const pd = prev[k + d - 2];
        const pi = prev[k + d];
        const delX = pd !== SENT && pd < n ? pd + 1 : -1;
        const insX = pi !== SENT && pi - k - 1 < m ? pi : -1;
        if (delX < 0 && insX < 0) { cur[k + d] = SENT; continue; }
        let x = delX >= insX ? delX : insX;
        let y = x - k;
        while (x < n && y < m && A[x] === B[y]) { x++; y++; }
        cur[k + d] = x;
        if (x === n && y === m) foundD = d;
      }
      {
        const pv = prev[2 * d - 2];
        let x = pv !== SENT && pv < n ? pv + 1 : SENT;
        if (x !== SENT) {
          let y = x - d;
          while (x < n && y < m && A[x] === B[y]) { x++; y++; }
          if (x === n && y === m) foundD = d;
        }
        cur[2 * d] = x;
      }
    }
    layers.push(cur);
    prev = cur;
    if (foundD >= 0) break;
  }
  const ops = new Int8Array((n + m + foundD) / 2);
  let w = ops.length;
  let x = n, y = m;
  for (let d = foundD; d >= 1; d--) {
    const k = x - y;
    const pv = layers[d - 1];
    let delX = -1, insX = -1;
    if (k - 1 >= -(d - 1)) { const v = pv[k + d - 2]; if (v !== SENT && v < n) delX = v + 1; }
    if (k + 1 <= d - 1) { const v = pv[k + d]; if (v !== SENT && v - k - 1 < m) insX = v; }
    const useDel = delX >= insX;
    const cx = useDel ? delX : insX;
    while (x > cx) { ops[--w] = 0; x--; y--; }
    if (useDel) { ops[--w] = 1; x--; } else { ops[--w] = 2; y--; }
  }
  while (x > 0) { ops[--w] = 0; x--; y--; }
  return ops;
}

function buildPatch(oldLines, newLines, ops) {
  const n = oldLines.length, m = newLines.length;
  let deleted = 0, inserted = 0;
  for (let t = 0; t < ops.length; t++) { if (ops[t] === 1) deleted++; else if (ops[t] === 2) inserted++; }
  const hunks = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i] === 0) { i++; continue; }
    const s = i;
    while (i < ops.length && ops[i] !== 0) i++;
    const last = hunks[hunks.length - 1];
    if (last && s - last[1] <= 6) last[1] = i;
    else hunks.push([s, i]);
  }
  const oldAt = new Int32Array(ops.length + 1);
  const newAt = new Int32Array(ops.length + 1);
  for (let t = 0; t < ops.length; t++) {
    oldAt[t + 1] = oldAt[t] + (ops[t] === 2 ? 0 : 1);
    newAt[t + 1] = newAt[t] + (ops[t] === 1 ? 0 : 1);
  }
  const parts = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const [rs, re] of hunks) {
    const hs = Math.max(0, rs - 3);
    const he = Math.min(ops.length, re + 3);
    parts.push(`@ ${oldAt[hs] + 1} ${oldAt[he] - oldAt[hs]} ${newAt[hs] + 1} ${newAt[he] - newAt[hs]}\n`);
    let t = hs;
    while (t < he) {
      if (ops[t] === 0) {
        const line = oldLines[oldAt[t]];
        if (line.endsWith('\n')) parts.push('=', line); else parts.push('=', line, '\n%\n');
        t++;
        continue;
      }
      const dels = [], inss = [];
      while (t < he && ops[t] !== 0) {
        if (ops[t] === 1) dels.push(oldAt[t]); else inss.push(newAt[t]);
        t++;
      }
      for (const oi of dels) { const line = oldLines[oi]; if (line.endsWith('\n')) parts.push('-', line); else parts.push('-', line, '\n%\n'); }
      for (const ni of inss) { const line = newLines[ni]; if (line.endsWith('\n')) parts.push('+', line); else parts.push('+', line, '\n%\n'); }
    }
  }
  return parts.join('');
}

export function run(input) {
  if (input.old === input.new) {
    const t = input.old;
    let n = 0;
    let at = t.indexOf('\n');
    while (at >= 0) { n++; at = t.indexOf('\n', at + 1); }
    if (t.length > 0 && !t.endsWith('\n')) n++;
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const oldLines = cutLines(input.old);
  const newLines = cutLines(input.new);
  const [a, b] = internIds(oldLines, newLines);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const mid = middleOps(a.subarray(p, a.length - s), b.subarray(p, b.length - s));
  const ops = new Int8Array(p + mid.length + s);
  ops.set(mid, p);
  return buildPatch(oldLines, newLines, ops);
}
