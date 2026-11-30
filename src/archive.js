/**
 * Keep a copy of every rule that is retired or demoted.
 *
 * The ledger proves something happened; an archive means a removal is not a
 * disappearance. Retired rules already stay in session state, but a revoked
 * rule can be pruned later — and a demoted one is gone from the tier that ran
 * it. This module writes the full patch out before that can happen.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const MAX_ARCHIVED = 200

/** Only the fields a future restore would need, plus why it was archived. */
export function snapshotOf(patch, reason, at = new Date().toISOString()) {
  return {
    id: patch?.id ?? '',
    kind: patch?.kind ?? '',
    payload: patch?.payload ?? '',
    why: patch?.why ?? '',
    watch: patch?.watch ?? null,
    verdict: patch?.watch?.verdict ?? null,
    status: patch?.status ?? '',
    createdAt: patch?.createdAt ?? '',
    archivedAt: at,
    reason,
  }
}

/**
 * Write the snapshot and drop the oldest files once the folder is full.
 * A failed archive must not block the revoke it was meant to record.
 */
export function archivePatch(patch, { dir, reason = 'revoked', at = new Date().toISOString(), max = MAX_ARCHIVED } = {}) {
  try {
    mkdirSync(dir, { recursive: true })
    const name = `${String(patch?.id ?? 'unknown')}-${at.replace(/[:.]/g, '-')}.json`
    writeFileSync(path.join(dir, name), JSON.stringify(snapshotOf(patch, reason, at), null, 2))
    const files = readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort()
    for (const old of files.slice(0, Math.max(0, files.length - max))) {
      try {
        unlinkSync(path.join(dir, old))
      } catch {
        // A locked file is not a reason to fail the archive.
      }
    }
    return { ok: true, file: path.join(dir, name) }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** Newest first, for `self_patch(action:"archive")`. */
export function listArchive(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .reverse()
    .slice(0, 20)
}
