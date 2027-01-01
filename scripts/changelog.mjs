#!/usr/bin/env node
/**
 * Release notes / changelog generator.
 *
 * - If CHANGELOG.md already contains a section for the tag's version, that
 *   section is used as the release notes (curated entries are preserved).
 * - Otherwise conventional commits since the previous tag are grouped into
 *   sections (Features, Bug Fixes, Performance, ...) with commit links and a
 *   compare link; the section is prepended to CHANGELOG.md.
 *
 * Usage:
 *   node scripts/changelog.mjs --tag v1.5.0 --repo owner/repo \
 *     --out RELEASE_NOTES.md --update-changelog CHANGELOG.md
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i++
    } else {
      out[key] = true
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const tag = args.tag || process.env.GITHUB_REF_NAME
if (!tag) {
  console.error(
    'Usage: node scripts/changelog.mjs --tag v1.2.3 [--repo owner/repo] [--out RELEASE_NOTES.md] [--update-changelog CHANGELOG.md]',
  )
  process.exit(1)
}
const repo = String(args.repo || process.env.GITHUB_REPOSITORY || '')
const outFile = String(args.out || 'RELEASE_NOTES.md')
const changelogPath = args['update-changelog'] ? String(args['update-changelog']) : ''
const version = String(tag).replace(/^v/, '')
const date = String(args.date || new Date().toISOString().slice(0, 10))

function git(argv, allowFail = false) {
  try {
    return execFileSync('git', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err) {
    if (allowFail) return ''
    throw err
  }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractSection(text, ver) {
  const re = new RegExp(`^## \\[?${escapeRe(ver)}\\]?\\b.*$`, 'm')
  const m = re.exec(text)
  if (!m) return null
  const start = m.index
  const rest = text.slice(start + m[0].length)
  const next = /\n## \[?/.exec(rest)
  const end = next ? start + m[0].length + next.index : text.length
  return text.slice(start, end).trim()
}

const HEADER =
  '# Changelog\n\n' +
  'All notable changes to this project are documented in this file.\n\n' +
  'The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),\n' +
  'and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).\n\n'

const changelogText = changelogPath && fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, 'utf8') : ''
let section = changelogText ? extractSection(changelogText, version) : null
const reused = Boolean(section)

if (!section) {
  let prev = args.prev ? String(args.prev) : ''
  if (!prev) {
    const merged = git(['tag', '--merged', `${tag}^`, '--sort=-version:refname'], true)
    prev = merged
      .split('\n')
      .map((s) => s.trim())
      .find((t) => t && t !== tag) || ''
  }
  const range = prev ? `${prev}..${tag}` : tag
  const raw = git(['log', '--pretty=format:%H%x09%s', '--reverse', range], true)
  const commits = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf('\t')
      return { hash: line.slice(0, idx), subject: line.slice(idx + 1).trim() }
    })
    .filter((c) => c.hash && c.subject)

  const TYPE_SECTION = {
    feat: '✨ Features',
    fix: '🐛 Bug Fixes',
    perf: '⚡ Performance',
    refactor: '♻️ Refactoring',
    docs: '📝 Documentation',
    test: '🧪 Tests',
    tests: '🧪 Tests',
    build: '🔧 Build & CI',
    ci: '🔧 Build & CI',
    style: '🎨 Styling',
    chore: '🧹 Chores',
  }
  const ORDER = [
    '✨ Features',
    '🐛 Bug Fixes',
    '⚡ Performance',
    '♻️ Refactoring',
    '📝 Documentation',
    '🧪 Tests',
    '🔧 Build & CI',
    '🎨 Styling',
    '🧹 Chores',
    '📦 Other Changes',
  ]
  const buckets = new Map()
  for (const c of commits) {
    const m = /^(feat|fix|perf|refactor|docs|test|tests|build|ci|style|chore)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i.exec(
      c.subject,
    )
    let sec = '📦 Other Changes'
    let text = c.subject
    if (m) {
      sec = TYPE_SECTION[m[1].toLowerCase()] || sec
      const scope = m[2] ? `**${m[2]}:** ` : ''
      text = `${scope}${m[4].trim()}${m[3] ? ' (breaking)' : ''}`
    }
    const short = c.hash.slice(0, 7)
    const link = repo ? `([${short}](https://github.com/${repo}/commit/${c.hash}))` : `(${short})`
    if (!buckets.has(sec)) buckets.set(sec, [])
    buckets.get(sec).push(`- ${text} ${link}`)
  }

  const lines = [`## [${version}] - ${date}`]
  for (const sec of ORDER) {
    if (!buckets.has(sec)) continue
    lines.push('', `### ${sec}`, '', ...buckets.get(sec))
  }
  if (commits.length === 0) lines.push('', '- No changes recorded.')
  if (repo && prev) {
    lines.push('', `**Full Changelog**: https://github.com/${repo}/compare/${prev}...${tag}`)
  } else if (repo) {
    lines.push('', `**Full Changelog**: https://github.com/${repo}/commits/${tag}`)
  }
  section = lines.join('\n')
}

// Release body: drop the leading "## [version] - date" heading (the release title already shows it)
const body = section.replace(/^## .*\n+/, '').trim()
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
fs.writeFileSync(outFile, body + '\n')
console.log(`Wrote ${outFile}${reused ? ' (reused CHANGELOG.md section)' : ' (generated from commits)'}`)

if (changelogPath) {
  if (reused) {
    console.log(`${changelogPath} already contains ${version}; left unchanged`)
  } else {
    let text = changelogText || HEADER
    if (!changelogText) {
      text = HEADER + section + '\n'
    } else {
      const idx = text.search(/^## /m)
      const before = idx >= 0 ? text.slice(0, idx).trimEnd() + '\n\n' : text.trimEnd() + '\n\n'
      const after = idx >= 0 ? text.slice(idx).trimStart() : ''
      text = before + section + '\n' + (after ? '\n' + after : '')
    }
    fs.writeFileSync(changelogPath, text.endsWith('\n') ? text : text + '\n')
    console.log(`Updated ${changelogPath}`)
  }
}
