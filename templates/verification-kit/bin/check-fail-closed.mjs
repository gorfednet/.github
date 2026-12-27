#!/usr/bin/env node
/**
 * A runner choice that becomes a GitHub-hosted runner when its setting is unset (plan row 1.488).
 *
 * `runs-on: ${{ fromJSON(vars.HEAVY_RUNS_ON || '"ubuntu-latest"') }}` reads as "run on the pool" and means "run on
 * the pool, or on billed hosted runners if nobody set the variable". On 6 October 2026 five MoonMan jobs on `main`
 * (quality, test, server, build, e2e) were found running hosted that way. Nothing was red.
 *
 * Each `runs-on` expression is evaluated, not matched as text: once with every `vars.*` and `inputs.*` unset, and
 * again with them set. It fails when unset gives a hosted name and some set value does not. So `||`, `&&` and
 * `!= ''` spellings are one rule, and these pass: a plain `ubuntu-latest`, a hosted runner a condition picks whatever
 * the settings say (`visibility == 'public' && '"ubuntu-latest"' || vars.X`), and a fallback to a name no runner has
 * (`fromJSON(vars.X || 'no pool')`, which fails the job at startup). Anything else an expression reads (`github.*`,
 * `matrix.*`) is tried both ways; one call or comparison that mixes it with a setting is unreadable. A value that
 * names `self-hosted` outside its expressions is not read. A public repository is held to it too: its free runner is a plain `ubuntu-latest`.
 *
 * Known limits: a runner that reaches `runs-on` through a matrix, a job output, a YAML alias, an input's `default:` or
 * an input of another name is not traced. Nor is a job in flow style (`{ runs-on: ... }`), or a hosted name with no
 * `ubuntu-`, `macos-` or `windows-` inside the expression.
 *
 * Usage: node verification-kit/bin/check-fail-closed.mjs [--root <dir>]
 * Exit 0 pass, 1 a fallback, 2 nothing to read or an expression this cannot read (rule 2).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isMain } from '../lib/isMain.mjs'

const TOOL = 'check-fail-closed'
const RUNS_ON = /^(\s*(?:-\s+)?)["']?runs-on["']?\s*:(.*)$/
const SETTING = /^(?:vars|inputs|github\.event\.inputs)\./
const HOSTED = /(?:^|[^a-z0-9-])(?:ubuntu|macos|windows)-/i
const TOKEN = /\s*(?:('(?:[^']|'')*')|(&&|\|\||[=!<>]=|[<>!()[\],.*])|([A-Za-z_][\w-]*)|(-?\d[\w.]*))/y
const POOL = 'pool'
const EXPRESSION = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/g
const MAX_CASES = 1 << 14

const isHosted = (value) => typeof value === 'string' && HOSTED.test(value) && !/self-hosted/i.test(value)

function parse(source) {
  const tokens = []
  TOKEN.lastIndex = 0
  while (source.slice(TOKEN.lastIndex).trim() !== '') {
    const at = TOKEN.lastIndex
    const m = TOKEN.exec(source)
    if (!m) throw new Error(`unreadable at "${source.slice(at).trim().slice(0, 30)}"`)
    tokens.push(m[1] ? { text: m[1].slice(1, -1).replaceAll("''", "'"), kind: 'string' } : { text: m[2] ?? m[3] ?? m[4], kind: m[2] ? 'op' : m[3] ? 'name' : 'number' })
  }
  let i = 0
  const at = (text) => tokens[i]?.kind === 'op' && tokens[i].text === text
  const take = (text) => {
    if (!at(text)) throw new Error(`expected "${text}", found "${tokens[i]?.text ?? 'the end'}"`)
    i += 1
  }
  const binary = (ops, next) => () => {
    let left = next()
    while (ops.some(at)) left = { op: tokens[i++].text, args: [left, next()] }
    return left
  }
  const primary = () => {
    const token = tokens[i++]
    if (token?.kind === 'string' || token?.kind === 'number') return { value: token.kind === 'number' ? Number(token.text) : token.text }
    if (token?.kind === 'op' && token.text === '!') return { op: '!', args: [primary()] }
    if (token?.kind === 'op' && token.text === '(') {
      const inner = or()
      take(')')
      return inner
    }
    if (token?.kind !== 'name') throw new Error(`unexpected "${token?.text ?? 'end'}"`)
    if (/^(?:true|false|null)$/i.test(token.text)) return { value: { true: true, false: false, null: '' }[token.text.toLowerCase()] }
    if (at('(')) {
      const args = []
      for (take('('); !at(')'); ) {
        args.push(or())
        if (!at(')')) take(',')
      }
      take(')')
      return { op: token.text.toLowerCase(), args }
    }
    let path = token.text
    while (at('.') || at('[')) {
      if (at('.')) path += `.${tokens[(i += 2) - 1]?.text}`
      else {
        take('[')
        const key = or()
        path += `.${key.value ?? '*'}`
        take(']')
      }
    }
    return { path: path.toLowerCase() } // contexts are case-insensitive
  }
  const or = binary(['||'], binary(['&&'], binary(['==', '!='], binary(['<=', '>=', '<', '>'], primary))))
  const tree = or()
  if (i !== tokens.length) throw new Error(`unexpected "${tokens[i].text}"`)
  return tree
}

/** Every way to give each key one of its values. */
function* cases(choices) {
  const keys = [...choices.keys()]
  if (keys.reduce((n, k) => n * choices.get(k).length, 1) > MAX_CASES) throw new Error('too many conditions to try')
  function* from(n, picked) {
    if (n === keys.length) yield picked
    else for (const value of choices.get(keys[n])) yield* from(n + 1, new Map(picked).set(keys[n], value))
  }
  yield* from(0, new Map())
}

/** True when leaving the settings unset is what puts this expression on a hosted runner. */
export function fallsBackToHosted(source) {
  const tree = parse(source)
  const settings = new Map() // setting -> values to try when set
  const unknowns = new Map() // anything else that decides a branch -> both answers
  const isOpen = (node) => (node.path ? !SETTING.test(node.path) : (node.args ?? []).some(isOpen))
  const visit = (node) => {
    const logic = ['||', '&&', '!', 'fromjson', 'format'].includes(node.op)
    if (node.path && SETTING.test(node.path)) settings.set(node.path, settings.get(node.path) ?? [POOL])
    else if (node.path || (node.op && !logic && isOpen(node))) {
      if (JSON.stringify(node).match(/"path":"(?:vars|inputs|github\.event\.inputs)\./)) throw new Error(`"${node.op}" mixes a setting with another context`)
      unknowns.set(JSON.stringify(node), [true, false])
      return
    }
    node.args?.forEach(visit)
    if (!node.op || logic) return
    const literals = node.args.filter((a) => 'value' in a && a.value !== '').map((a) => a.value)
    for (const a of node.args) if (settings.has(a.path)) settings.get(a.path).push(...literals)
  }
  visit(tree)

  const evaluate = (node, set, open) => {
    if ('value' in node) return node.value
    if (node.path && SETTING.test(node.path)) return set.get(node.path) ?? ''
    const known = open.get(JSON.stringify(node))
    if (known !== undefined) return node.path && known ? { opaque: node.path } : known
    const arg = (n) => evaluate(node.args[n], set, open)
    const text = (n) => String(arg(n)).toLowerCase()
    const same = () => (typeof arg(0) === 'string' && typeof arg(1) === 'string' ? text(0) === text(1) : Number(arg(0)) === Number(arg(1))) // GitHub coerces mixed types to numbers
    switch (node.op) {
      case '||': return arg(0) || arg(1)
      case '&&': return arg(0) && arg(1)
      case '!': return !arg(0)
      case '==': return same()
      case '!=': return !same()
      case 'fromjson': return { false: false, null: '', 0: 0 }[arg(0)] ?? arg(0)
      case 'contains': return text(0).includes(text(1))
      case 'startswith': return text(0).startsWith(text(1))
      case 'endswith': return text(0).endsWith(text(1))
      case 'format': return String(arg(0)).replace(/\{(\d+)\}/g, (_, n) => String(arg(Number(n) + 1)))
      default: throw new Error(`"${node.op}" is not something this check can evaluate`)
    }
  }
  for (const open of cases(unknowns)) {
    if (!isHosted(evaluate(tree, new Map(), open))) continue
    for (const set of cases(settings)) if (!isHosted(evaluate(tree, set, open))) return true
  }
  return false
}

/** Each `runs-on` in a workflow with its line and whole value, comments removed. */
export function runnerChoices(text) {
  const lines = text.split(/\r?\n/)
  const plain = (value) => (/^\s*["']/.test(value) ? value.replace(/^(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'))\s+#.*$/, '$1') : value.replace(/(^|\s)#.*$/, ''))
  return lines.flatMap((line, i) => {
    const found = RUNS_ON.exec(line)
    if (!found) return []
    let value = plain(found[2])
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '') continue
      const indent = lines[j].search(/\S/)
      if (indent < found[1].length || (indent === found[1].length && !/^\s*- /.test(lines[j]))) break // the next key; a list may sit level with its key
      value += ` ${plain(lines[j]).trim()}`
    }
    value = value.trim()
    const singleQuoted = value.split('${{')[0].split("'").length % 2 === 0
    return [{ line: i + 1, value: singleQuoted ? value.replaceAll("''", "'") : value }]
  })
}

export function main(argv) {
  const root = argv.length === 0 ? '.' : argv[0] === '--root' && argv.length === 2 ? argv[1] : ''
  if (root === '') {
    console.error(`${TOOL}: takes only --root <dir>, got ${JSON.stringify(argv.join(' '))}.`)
    return 2
  }
  const dir = join(resolve(root), '.github', 'workflows')
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort() : []
  const choices = files.flatMap((name) => runnerChoices(readFileSync(join(dir, name), 'utf8')).map((c) => ({ ...c, name })))
  if (files.length === 0) {
    console.error(`${TOOL}: no workflow files in ${dir}. A run that read nothing proves nothing.`)
    return 2
  }
  let bad = 0
  let unread = 0
  for (const { name, line, value } of choices) {
    if (/self-hosted/i.test(value.replace(EXPRESSION, ''))) continue
    if (value.split('${{').length - 1 !== [...value.matchAll(EXPRESSION)].length) {
      unread += 1
      console.error(`✗ .github/workflows/${name}:${line} could not be read (an unclosed expression): ${value}`)
    }
    for (const [, source] of value.matchAll(EXPRESSION)) {
      if (!/\b(?:vars|inputs)\b/i.test(source) || !HOSTED.test(source)) continue
      try {
        if (!fallsBackToHosted(source)) continue
        bad += 1
        console.error(`✗ .github/workflows/${name}:${line} goes to a hosted runner when its setting is unset: ${value}`)
      } catch (error) {
        unread += 1
        console.error(`✗ .github/workflows/${name}:${line} could not be read (${error.message}): ${value}`)
      }
    }
  }
  if (bad > 0) console.error("\nAn unset setting must stop the job, not pick a hosted runner. Drop the fallback: fromJSON(vars.X), or fromJSON(vars.X || 'no pool - set X').")
  if (bad > 0) return 1
  if (unread > 0) return 2
  console.log(`✓ ${TOOL}: ${choices.length} runs-on value(s) in ${files.length} workflow file(s), none hosted by an unset setting`)
  return 0
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
