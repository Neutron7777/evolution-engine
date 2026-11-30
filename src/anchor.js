/**
 * External anchor for a session's hash chain.
 *
 * The chain lives inside the session sidecar, so anyone who can edit that file
 * can also drop its tail or rebuild it. The anchor keeps the last hash in a
 * second file with a different lifecycle: a shortened or rebuilt chain no
 * longer matches it. This raises the bar; it is not a security boundary, since
 * the same user can rewrite both files.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const safeId = (id) => String(id ?? '').replace(/[^A-Za-z0-9._-]/g, '_')

export function createAnchorStore({ root, persist = true, onError = () => {} } = {}) {
  const base =
    typeof root === 'string' && root.length > 0 ? root : process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const dir = path.join(base, 'dsh-self', 'anchors')

  const fileOf = (sessionId) => path.join(dir, `${safeId(sessionId)}.json`)

  async function read(sessionId) {
    try {
      return JSON.parse(await readFile(fileOf(sessionId), 'utf8'))
    } catch (error) {
      if (error?.code !== 'ENOENT') onError(error)
      return null
    }
  }

  async function write(sessionId, value) {
    if (persist === false) return
    try {
      await mkdir(dir, { recursive: true })
      const target = fileOf(sessionId)
      const temporary = `${target}.tmp`
      await writeFile(temporary, JSON.stringify(value, null, 2))
      await rename(temporary, target)
    } catch (error) {
      onError(error)
    }
  }

  return { read, write, fileOf }
}
