/**
 * One file for rules promoted across every workspace.
 *
 * Shape: `{ version, patches, promotions }`, where `promotions` counts how many
 * distinct workspaces have adopted a rule fingerprint. Atomic replace on write,
 * corrupt files are skipped and never overwritten.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

export const GLOBAL_VERSION = 1

export function emptyGlobal() {
  return { version: GLOBAL_VERSION, patches: [], promotions: {} }
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizePromotions(raw) {
  if (!isObject(raw)) return {}
  const out = {}
  for (const [fingerprint, value] of Object.entries(raw)) {
    if (!isObject(value)) continue
    out[String(fingerprint)] = {
      improved: Number.isInteger(value.improved) && value.improved > 0 ? value.improved : 0,
      recurred: Number.isInteger(value.recurred) && value.recurred > 0 ? value.recurred : 0,
      sessions: Array.isArray(value.sessions)
        ? value.sessions.filter((entry) => typeof entry === 'string').slice(0, 20)
        : [],
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    }
  }
  return out
}

export function normalizeGlobal(parsed) {
  const source = isObject(parsed) ? parsed : {}
  const state = emptyGlobal()
  if (Array.isArray(source.patches)) {
    state.patches = source.patches.filter((patch) => isObject(patch) && typeof patch.payload === 'string')
  }
  const promotions = normalizePromotions(source.promotions)
  if (Object.keys(promotions).length > 0) state.promotions = promotions
  return state
}

export function createGlobalStore({ root, persist = true, onError = () => {} } = {}) {
  const base =
    typeof root === 'string' && root.length > 0 ? root : process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const file = path.join(base, 'dsh-self', 'global.json')
  let broken = false

  async function load() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyGlobal()
      broken = true
      onError(error)
      return emptyGlobal()
    }
    try {
      return normalizeGlobal(JSON.parse(text))
    } catch (error) {
      // Never overwrite a file we could not read.
      broken = true
      onError(error)
      return emptyGlobal()
    }
  }

  async function save(state) {
    if (persist === false || broken) return
    try {
      await mkdir(path.dirname(file), { recursive: true })
      const temporary = `${file}.tmp`
      const payload = {
        version: GLOBAL_VERSION,
        patches: Array.isArray(state?.patches) ? state.patches : [],
        promotions: normalizePromotions(state?.promotions),
      }
      await writeFile(temporary, JSON.stringify(payload, null, 2))
      await rename(temporary, file)
    } catch (error) {
      onError(error)
    }
  }

  return { load, save, fileOf: () => file }
}
