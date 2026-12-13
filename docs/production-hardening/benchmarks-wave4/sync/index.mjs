// Prototype, local advisory metadata only. Caller owns a single immutable
// anchor, ACL and graph generation. Append only new, indexed, unquarantined
// rows after admission. Dispose on lifecycle, ACL or non-append changes.
// Remote vectors must be canonical decoder outputs. All egress validation,
// readiness, retained journal order and authenticated admission remain separate.
export function createIndex(sv, anchor, authors, initial = []) {
  const acl = [...authors];
  const slots = new Map(acl.map((author, i) => [author, i]));
  const rows = acl.map(() => []);
  const byDigest = new Map();
  let contributions = new Uint8Array(8 * Math.max(16, initial.length));
  let next = 0;
  const all = [];
  let ordinary = /^[0-9a-f]{64}$/.test(anchor) && acl.length <= sv.AUTHOR_SV_V2_MAX_AUTHORS
    && acl.every((a, i) => typeof a === 'string' && a.length && (!i || a > acl[i - 1]));
  let summary;
  const xor = new Uint8Array(8);
  const pending = [];
  function rank(group, seq) {
    // Count entries strictly below seq, with a cheap contiguous/tail case.
    const n = group.length;
    if (!n || seq <= group[0].authorSequence) return 0;
    if (group[n-1].authorSequence < seq) return n;
    if (group[n-1].authorSequence === n-1) return seq;
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (group[mid].authorSequence < seq) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function append(entry) {
    summary = undefined;
    all.push(entry);
    if (!ordinary) return;
    const i = slots.get(entry.author);
    const seq = entry.authorSequence;
    if (i === undefined || !Number.isSafeInteger(seq) || seq < 0 || byDigest.has(entry.digest)) {
      ordinary = false;
      return;
    }
    const group = rows[i], pos = rank(group, seq);
    if (pos < group.length && group[pos].authorSequence === seq) {
      ordinary = false;
      return;
    }
    if (pos === group.length) group.push(entry);
    else group.splice(pos, 0, entry);
    byDigest.set(entry.digest, -1);
    pending.push(entry);
  }
  for (const entry of initial) append(entry);

  function combine(out, part, offset=0) {
    for (let i = 0; i < 8; ++i) out[i] ^= part[offset+i];
  }
  function covered(missing) {
    // Retain only hashes that were actually requested. Entries still pending
    // after this pass must all be among the rows missing from this peer.
    if (pending.length) {
      const skip = missing?.length ? new Set(missing) : undefined;
      let kept = 0;
      for (const entry of pending) {
        if (skip?.has(entry)) {
          pending[kept++] = entry;
          continue;
        }
        const part = sv.computeCoveredDigestFingerprint([entry.digest]);
        if (next === contributions.length) {
          const grown = new Uint8Array(next*2);
          grown.set(contributions);
          contributions = grown;
        }
        contributions.set(part, next);
        byDigest.set(entry.digest, next);
        next += 8;
        combine(xor, part);
      }
      pending.length = kept;
    }
    const out = xor.slice();
    if (missing) for (const entry of missing) {
      const offset = byDigest.get(entry.digest);
      if (offset >= 0) combine(out, contributions, offset);
    }
    return out;
  }
  function diff(remoteSv, options = {}) {
    if (!ordinary || options.equivocatingAuthors?.size || remoteSv.epochAnchorDigest !== anchor
        || remoteSv.highSeqs.length > acl.length) {
      return sv.diffAuthorSequenceVector({ ...options, localAnchorDigest: anchor, localAuthors: acl,
        localVertices: all, remoteSv });
    }
    let ahead = false, gapIdx = 0;
    const missing = [];
    for (let i = 0; i < rows.length; i++) {
      const group = rows[i], high = remoteSv.highSeqs[i] ?? 0;
      const stop = rank(group, high);
      let claimed = high, overlap = stop;
      while (gapIdx < remoteSv.gaps.length && remoteSv.gaps[gapIdx].authorIndex === i) {
        const gap = remoteSv.gaps[gapIdx++];
        const left = rank(group, gap.startSeq);
        const right = rank(group, gap.startSeq + gap.length);
        overlap -= right - left;
        claimed -= gap.length;
        for (let j = left; j < right; ++j) missing.push(group[j]);
      }
      if (overlap < claimed) ahead = true;
      for (let j = stop; j < group.length; ++j) missing.push(group[j]);
    }
    if (!ahead && missing.length < all.length) {
      const remote = remoteSv.coveredDigestFingerprint;
      if (!remote || remote.length !== 8) return divergent();
      // XOR is its own inverse. Subtract only the missing rows, once each.
      const local = covered(missing);
      for (let i = 0; i < 8; ++i) if (local[i] !== remote[i]) return divergent();
    }
    missing.sort((a,b) => a.authorSequence - b.authorSequence || slots.get(a.author) - slots.get(b.author));
    const batches = sv.frameAuthorSvDeltaBatches({epochAnchorDigest: anchor,
      envelopes: missing.map(e => e.envelopeBytes), maxVerticesPerBatch: options.maxVerticesPerBatch,
      maxBatchBytes: options.maxBatchBytes});
    return Object.freeze({mode:'delta', missingVertices:Object.freeze(missing), batches,
      remoteAhead: ahead || remoteSv.truncated === true });
  }
  function divergent() {
    return Object.freeze({mode:'fallback-exact', reason:'equivocation-detected',
      missingVertices:Object.freeze([]), batches:Object.freeze([]), remoteAhead:true});
  }
  function read(kind = 'ask') {
    if (!summary) {
      const held = new Map();
      for (const e of all) {
        let seqs = held.get(e.author);
        if (!seqs) held.set(e.author, seqs = []);
        seqs.push(e.authorSequence);
      }
      // Reuse exact clamping semantics, exclude the suffix outside the clamped
      // high. No held entry can be in a gap built from that same held set.
      const input = {epochAnchorDigest: anchor, authors: acl, heldSequencesByAuthor: held};
      if (!ordinary) summary = sv.buildAuthorSequenceVector({...input, heldVertices: all});
      else {
        const shape = sv.buildAuthorSequenceVector(input);
        const fp = covered();
        if (shape.truncated) {
          for (let i = 0; i < rows.length; ++i) {
            const group = rows[i];
            for (let j = rank(group, shape.highSeqs[i] ?? 0); j < group.length; ++j) {
              combine(fp, contributions, byDigest.get(group[j].digest));
            }
          }
        }
        summary = {...shape, coveredDigestFingerprint: fp};
      }
    }
    // Never hand the mutable private fingerprint to a caller.
    return Object.freeze({...summary, kind, coveredDigestFingerprint: summary.coveredDigestFingerprint.slice()});
  }
  return Object.freeze({append, diff, read});
}
