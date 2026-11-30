#!/usr/bin/env node
/**
 * Mine real session transcripts for tool failures.
 *
 * The plugin can only learn from the conversations it sees. This script reads
 * what already happened: every `session.v4.jsonl.zstd` under `$DSH_HOME/sessions`
 * is a sequence of independent zstd frames, one JSON event per frame.
 *
 * Output: `<dsh-home>/dsh-self/mining.json`
 *   { version, generatedAt, totals: {sessions, results, errors}, rows: [...] }
 * where each row is a recurring failure shape with its tool, count, the distinct
 * sessions it appeared in, and one sample message.
 *
 * Usage: node tools/mine.mjs [--home <dir>] [--out <file>] [--min-sessions 2]
 */
import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { mergeStats, sequenceStats } from '../src/sequence.js'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function parseArgs(argv) {
  const out = { home: process.env.DSH_HOME || path.join(homedir(), '.dsh'), out: null, minSessions: 2 }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--home') out.home = argv[++i]
    else if (flag === '--out') out.out = argv[++i]
    else if (flag === '--min-sessions') out.minSessions = Number(argv[++i]) || 1
  }
  return out
}

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.name.endsWith('.jsonl.zstd')) out.push(full)
  }
  return out
}

/** Decode every frame in a concatenated zstd file. */
function* frames(buffer) {
  const starts = []
  let at = 0
  while ((at = buffer.indexOf(MAGIC, at)) !== -1) {
    starts.push(at)
    at += 4
  }
  for (let index = 0; index < starts.length; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      yield zlib.zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8')
    } catch {
      // A magic byte inside payload data; the next real frame is still found.
    }
  }
}

/** Collapse a message into a stable shape so different instances count as one. */
export function shapeOf(text) {
  return String(text ?? '')
    .split('\n')[0]
    .replace(/\/Users\/[^\s"'`]+/g, '<path>')
    .replace(/\/private\/[^\s"'`]+/g, '<path>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b\d+(\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
}

function textOf(message) {
  const parts = Array.isArray(message?.content) ? message.content : []
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join(' ')
    .trim()
}

/** Harvest tool names from assistant tool-use blocks, so results can be named. */
function recordCallNames(event, calls) {
  if (event?.type !== 'assistant/message') return
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const id = part.id ?? part.toolCallId ?? part.callId
    const name = part.name ?? part.toolName
    if (typeof id === 'string' && typeof name === 'string') calls.set(id, name)
  }
}

export function mine({ home = process.env.DSH_HOME || path.join(homedir(), '.dsh'), minSessions = 2 } = {}) {
  const root = path.join(home, 'sessions')
  const files = walk(root)
  const sequences = []
  const rows = new Map()
  let results = 0
  let errors = 0

  for (const file of files) {
    let buffer
    try {
      buffer = readFileSync(file)
    } catch {
      continue
    }
    const sessionId = path.basename(path.dirname(file))
    const ordered = []
    const calls = new Map()
    const args = new Map()
    for (const chunk of frames(buffer)) {
      // One zstd frame carries a batch of JSONL lines, not a single event.
      for (const raw of chunk.split('\n')) {
      if (raw.trim() === '') continue
      let event
      try {
        event = JSON.parse(raw)
      } catch {
        continue
      }
      if (event.type === 'tool/call' && event.data?.callId) {
        const name = String(event.data.name ?? "unknown")
        const rawArgs = String(event.data.arguments ?? "")
        calls.set(event.data.callId, name)
        args.set(event.data.callId, rawArgs)
        if (["read", "write", "edit"].includes(name)) {
          let parsed = {}
          try { parsed = JSON.parse(rawArgs) } catch { parsed = {} }
          ordered.push({ tool: name, args: parsed })
        }
        continue
      }
      if (event.type !== 'tool/result') {
        recordCallNames(event, calls)
        continue
      }
      results += 1
      const message = event.data?.message
      if (message?.isError !== true) continue
      errors += 1
      const tool = calls.get(message.toolCallId) ?? 'unknown'
      const text = textOf(message)
      const shape = shapeOf(text) || '(empty)'
      const key = `${tool}\u0000${shape}`
      const at = Number(event.time) || 0
      const callArgs = args.get(message.toolCallId) ?? ''
      const row = rows.get(key) ?? {
        tool,
        shape,
        count: 0,
        sessions: new Set(),
        sample: text.slice(0, 240),
        callArgs: callArgs.slice(0, 600),
        argSamples: [],
        firstSeen: at,
        lastSeen: at,
      }
      row.count += 1
      row.sessions.add(sessionId)
      if (callArgs && row.argSamples.length < 8 && !row.argSamples.includes(callArgs)) {
        row.argSamples.push(callArgs.slice(0, 600))
      }
      if (at > 0) {
        row.firstSeen = row.firstSeen === 0 ? at : Math.min(row.firstSeen, at)
        row.lastSeen = Math.max(row.lastSeen, at)
      }
      rows.set(key, row)
      }
    }
    for (const target of ['edit', 'write']) {
      const one = sequenceStats(ordered, { target, lookback: 12 })
      if (one.total > 0) sequences.push({ target, ...one })
    }
  }
  const list = [...rows.values()]
    .filter((row) => row.sessions.size >= minSessions)
    .map((row) => ({
      tool: row.tool,
      shape: row.shape,
      count: row.count,
      sessions: row.sessions.size,
      sample: row.sample,
      callArgs: row.callArgs,
      argSamples: row.argSamples,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.count - a.count)
    .slice(0, 200)

  return { sessions: files.length, results, errors, sequences: Object.fromEntries(['edit', 'write'].map((target) => {
        const mine = sequences.filter((one) => one.target === target)
        return [target, mergeStats(mine)]
      })), rows: list }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2))
  const started = Date.now()
  const mined = mine({ home: args.home, minSessions: args.minSessions })
  const target = args.out ?? path.join(args.home, 'dsh-self', 'mining.json')
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(
    target,
    JSON.stringify(
      {
        version: 1,
        generatedAt: new Date().toISOString(),
        totals: { sessions: mined.sessions, results: mined.results, errors: mined.errors },
        sequences: mined.sequences,
        rows: mined.rows,
      },
      null,
      2,
    ),
  )
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(
    `mined ${mined.sessions} sessions, ${mined.results} results, ${mined.errors} errors -> ${mined.rows.length} recurring shapes in ${seconds}s`,
  )
  console.log(
    `sequences: edit ${mined.sequences.edit.violations}/${mined.sequences.edit.total} without a prior read, write ${mined.sequences.write.violations}/${mined.sequences.write.total}`,
  )
  console.log(`written to ${target}`)
  for (const row of mined.rows.slice(0, 8)) {
    console.log(`  ${row.tool} ×${row.count} in ${row.sessions} sessions · ${row.shape}`)
  }
}
