/**
 * Append-only hash chain for the session's self-modification evidence.
 *
 * Why this exists: the red team (bench/v3/attacks/REDTEAM.md, attacks D1-D4 and
 * section 6.2) showed that the session sidecar is plain JSON — writable by the
 * same user who is being measured, with no signature and no manifest. A hash
 * chain cannot make a record true, but it can make one property checkable: the
 * records that are still present were not edited, reordered or spliced after
 * they were written. Editing any record breaks every hash that follows it.
 *
 *   hash = sha256(prev + "\n" + stableJSON({ seq, at, type, payload }))
 *
 * Contract:
 *   - `at` is supplied by the caller; this module never reads a clock.
 *   - Pure: no filesystem, no environment, no I/O; `node:crypto` for sha256 only.
 *   - Never throws and never mutates its arguments: bad input yields safe
 *     values, and `appendRecord` always returns a fresh array.
 *   - Records carry exactly the fields `state.js#normalizeLedger` keeps:
 *     `{ seq, at, type, payload, prev, hash }`.
 *
 * Wiring this into `store.js` / `index.js` is the project manager's job
 * (docs/CONTRACT.md); this module deliberately does not touch either.
 *
 * What the chain cannot prove is listed in the closing note at the end.
 */
import { createHash } from 'node:crypto'

/** Records kept per chain; appending past this drops the oldest from the head. */
export const LEDGER_MAX = 200

/** The hash a chain starts from. `lastHash([])` returns these same 64 zeros. */
const GENESIS = '0'.repeat(64)

/** The only shape `prev` and `hash` may take: sha256, lowercase hex. */
const HASH_PATTERN = /^[0-9a-f]{64}$/u

/** Deepest nesting the encoder walks before giving up. JSON payloads are shallow. */
const MAX_DEPTH = 100

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isHash = (value) => typeof value === 'string' && HASH_PATTERN.test(value)

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit, arrays in order,
 * no whitespace. Equal values always produce the same string, so a payload
 * written as `{ b: 1, a: 2 }` and one written as `{ a: 2, b: 1 }` hash alike.
 *
 * Where JSON.stringify has an opinion it is followed (drops undefined/function
 * members, writes null for them inside arrays, honours `toJSON`). Where JSON has
 * no representation at all (undefined, function, symbol, bigint) it returns
 * `undefined` instead of throwing. Cycles and over-deep values throw; every
 * caller catches, so a hostile payload can never escape as an exception.
 */
function stableJSON(value, seen = new Set(), depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('value is nested too deeply')
  if (value === null) return 'null'

  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type !== 'object') return undefined
  // Same precedence as JSON.stringify: an object's own toJSON wins.
  if (typeof value.toJSON === 'function') return stableJSON(value.toJSON(), seen, depth + 1)
  if (seen.has(value)) throw new Error('value contains a cycle')

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      // Visit holes like JSON.stringify does: they become null, not ''.
      const parts = new Array(value.length)
      for (let index = 0; index < value.length; index += 1) {
        const encoded = stableJSON(value[index], seen, depth + 1)
        parts[index] = encoded === undefined ? 'null' : encoded
      }
      return `[${parts.join(',')}]`
    }
    const parts = []
    for (const key of Object.keys(value).sort()) {
      const encoded = stableJSON(value[key], seen, depth + 1)
      if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

/**
 * Detach one payload into a plain JSON value. The round trip through the
 * encoder means a record never shares a reference with the caller: mutating the
 * object handed to `appendRecord` cannot silently change a hashed record.
 * Anything JSON cannot represent (cycle, bigint, function, toJSON that throws)
 * becomes `null` — data loss, but never an exception and never a bad hash.
 */
function normalizePayload(payload) {
  try {
    const encoded = stableJSON(payload)
    return encoded === undefined ? null : JSON.parse(encoded)
  } catch {
    return null
  }
}

/** sha256 over the previous hash and the stable body — the one hash recipe. */
function hashRecord(record) {
  const body = stableJSON({
    seq: record.seq,
    at: record.at,
    type: record.type,
    payload: record.payload,
  })
  return createHash('sha256').update(`${record.prev}\n${body}`, 'utf8').digest('hex')
}

/** Next seq from the tail's own seq; a truncated segment continues numbering. */
function nextSeq(tail, length) {
  const seq = isObject(tail) ? tail.seq : 0
  return Number.isInteger(seq) && seq > 0 ? seq + 1 : length + 1
}

function broken(brokenAt, reason) {
  return { ok: false, brokenAt, reason }
}

/**
 * Append one record and return a new chain. The input array and its records are
 * never modified — frozen chains are fine — and the new record is a fresh object.
 *
 * The caller supplies `{ at, type, payload }` (plus any fields it likes, which
 * are ignored). `seq`, `prev` and `hash` are always computed here, so a caller
 * cannot break the link by passing its own.
 *
 * Truncation: once the chain would exceed LEDGER_MAX the oldest records are
 * dropped from the head. The survivors are copied verbatim, so the first
 * surviving record's own `prev` still points at the hash of the record that was
 * dropped — that hash is the anchor the segment keeps.
 *
 *   截断后 verify 只覆盖现存段。 `verifyChain` treats such a first record as an
 *   anchor (seq > 1, prev = the dropped predecessor's hash) and checks hashes
 *   only inside the segment that is still present. Losing the head is therefore
 *   indistinguishable from normal rotation, and it is exactly what makes the
 *   lost records unrecoverable: they cannot be verified or re-attached, because
 *   the chain never sees them again.
 */
export function appendRecord(chain, record) {
  let base = []
  try {
    base = Array.isArray(chain) ? Array.from(chain) : []
    if (!isObject(record)) return base

    const tail = base.length > 0 ? base[base.length - 1] : null
    const type = typeof record.type === 'string' ? record.type.trim() : ''
    const entry = {
      seq: nextSeq(tail, base.length),
      at: typeof record.at === 'string' ? record.at : '',
      type: type.length > 0 ? type : 'unknown',
      payload: normalizePayload(record.payload),
      prev: lastHash(base),
      hash: '',
    }
    entry.hash = hashRecord(entry)
    base.push(entry)
    return base.length > LEDGER_MAX ? base.slice(base.length - LEDGER_MAX) : base
  } catch {
    // Safe value: whatever was already a usable array, never a thrown error.
    return Array.isArray(base) ? base : []
  }
}

/**
 * Hash of the last record in the chain, or the genesis hash for an empty chain.
 * A tail whose hash is not a sha256 string yields genesis: `summarize` reports
 * that chain as `ok: false`, so a broken tail is never mistaken for a clean one.
 */
export function lastHash(chain) {
  try {
    if (!Array.isArray(chain) || chain.length === 0) return GENESIS
    const tail = chain[chain.length - 1]
    return isObject(tail) && isHash(tail.hash) ? tail.hash : GENESIS
  } catch {
    return GENESIS
  }
}

/** One record's verdict against its predecessor; returns a reason or null. */
function checkRecord(record, previous) {
  if (!isObject(record)) return 'record is not an object'

  const { seq, prev, hash, at, type } = record
  if (!Number.isInteger(seq) || seq < 1) return 'seq is not a positive integer'
  if (!isHash(prev)) return 'prev is not a sha256 hash'
  if (!isHash(hash)) return 'hash is not a sha256 hash'
  if (typeof at !== 'string') return 'at is not an ISO time string'
  if (typeof type !== 'string' || type.trim() === '') return 'type is not a short string'
  if (!Object.prototype.hasOwnProperty.call(record, 'payload')) return 'payload is missing'

  if (previous === null) {
    // First record of the segment: either the head of a full chain, or the
    // anchor of one that was truncated. Both links must be self-consistent.
    if (seq === 1) {
      if (prev !== GENESIS) return 'the first record of a full chain must chain to the genesis hash'
    } else if (prev === GENESIS) {
      return 'a truncated first record cannot chain to the genesis hash'
    }
  } else {
    if (seq !== previous.seq + 1) return `seq ${seq} is not consecutive`
    if (prev !== previous.hash) return 'prev does not point at the previous record hash'
  }

  if (hashRecord(record) !== hash) return 'hash does not match the record content'
  return null
}

/**
 * Walk the chain and report the first record that does not hold up.
 *
 * `brokenAt` is the 0-based index into the array that is passed in, so a
 * caller can point at the bad record; `reason` says which rule failed. An empty
 * chain is `ok`; a non-array is not (a ledger that vanished must not read as
 * clean), and neither is anything in between.
 *
 * Only the surviving segment is covered: a truncated chain's first record is
 * accepted as an anchor, so head rotation is not reported as a break.
 */
export function verifyChain(chain) {
  try {
    if (!Array.isArray(chain)) return broken(null, 'chain is not an array')
    if (chain.length === 0) return { ok: true, brokenAt: null }

    let previous = null
    for (let index = 0; index < chain.length; index += 1) {
      let reason
      try {
        reason = checkRecord(chain[index], previous)
      } catch (error) {
        reason = `record could not be read: ${error instanceof Error ? error.message : 'unknown error'}`
      }
      if (reason) return broken(index, reason)
      previous = chain[index]
    }
    return { ok: true, brokenAt: null }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error'
    return broken(null, `chain could not be read: ${detail}`)
  }
}

/**
 * Compact verdict for embedding in a report or a collector manifest:
 * `{ records, lastHash, ok }`.
 *
 * `lastHash` is the value a caller should pin somewhere outside the chain (a
 * report, a manifest, another machine): it is the only thing that makes a
 * later rewrite or a dropped tail visible. `records` is the current length, a
 * truncated chain's length, not the original count.
 */
export function summarize(chain) {
  const records = Array.isArray(chain) ? chain.length : 0
  return { records, lastHash: lastHash(chain), ok: verifyChain(chain).ok }
}

/**
 * Closing note — forgeries this chain does not stop (state them, do not hide
 * them):
 *
 *   1. Whole-chain rewrite. There is no key and no MAC, so anyone who knows the
 *      recipe can recompute every hash over any content. The chain detects
 *      edits made without recomputation, not a determined forger.
 *   2. Dropped tail. Any prefix of a valid chain is valid; deleting the last N
 *      records verifies `ok`. Only an externally pinned `lastHash` exposes it.
 *   3. Dropped head / rotation. A truncated segment verifies by design
 *      (rule 3), so removing the oldest records is invisible.
 *   4. Empty ledger. `[]` is `ok`; "no records yet" and "records deleted" are
 *      the same value. The caller must treat a missing ledger as suspect.
 *   5. Swapped chain. Nothing binds the chain to a session, a run, an arm or a
 *      machine, so another session's valid chain verifies here unchanged.
 *   6. Forged time and content. `at` comes from the caller and no record is
 *      checked against an outside source, so back-dated or invented entries
 *      verify as long as they are internally consistent.
 *
 * The honest claim is therefore narrow: a verified chain shows the surviving
 * records were not edited or reordered after they were appended. It does not
 * show they were true when written, and it cannot see what was removed.
 */
