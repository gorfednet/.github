/**
 * One simulator, its own Safari, and a page we can ask questions of. Knows nothing about any site:
 * `bin/ios-safari-edges.mjs` says what to open and what to judge.
 *
 * A small proxy stands between Safari and the address, so any site, local or live, gets the agent
 * script that measures and marks the page. It only ever sends GETs, so a run can't post a form or
 * a question to a live site, it asks public DNS (`publicUpstream.mjs`), and a page's own requests to other hosts are refused. The gestures are real touches (`Drive.swift`), because
 * a scroll made by script never shrinks Safari's address bar.
 */
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CONTROL, CONTROL_PAGE } from './phoneEdges.mjs'
import { isLoopback, proveResolver, upstream } from './publicUpstream.mjs'

const run = promisify(execFile)
const PROJECT = fileURLToPath(new URL('../ios-safari', import.meta.url))
const SAFARI = 'com.apple.mobilesafari'
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const TRANSPARENCY = ['com.apple.Accessibility', 'EnhancedBackgroundContrastEnabled']
const OWNERS = [
  [SAFARI, 'PreferredCapsuleLayoutStyle', '-int', '3'], // the compact tab bar: one row
  [SAFARI, 'WBSAutoDarkModeEnabled', '-bool', 'true'], // Adaptive Dark Mode
]
/** What a run that was killed leaves set: the values above that a phone out of the box doesn't have. */
const LEFT_OVER = OWNERS.concat([[...TRANSPARENCY, '-bool', 'true']]).map(([domain, key, , value]) => [domain, key, value === 'true' ? '1' : value])
/**
 * The phones a page is checked on. A phone out of the box is not enough: on the other two (iOS 27.3)
 * Safari starts a fixed header 62 points down and paints the page above it, behind the clock.
 * `status-band` has Reduce Transparency on, and Safari draws a solid band to 49 points. `status-shade` has it
 * off: a soft shade that fades out.
 */
export const PHONES = {
  plain: { dark: false, settings: [] },
  'status-band': { dark: true, settings: [...OWNERS, [...TRANSPARENCY, '-bool', 'true']] },
  'status-shade': { dark: true, settings: [...OWNERS, [...TRANSPARENCY, '-bool', 'false']] },
}

/**
 * What a page loads from other hosts goes through the proxy too, or the simulator would ask this
 * machine's DNS for it. Links in the markup are rewritten here; a script the page adds later is
 * caught in the page (`agent`).
 */
export function throughProxy(html, host) {
  return html.replace(/(<(?:script|link|img|iframe|source)\b[^>]*?\s(?:src|href)=["'])https?:\/\/([^/"'?#]+)/gi,
    (_, before, to) => before + (to === host ? '' : `/__bars/out/${to}`))
}

const agent = `<script>addEventListener('securitypolicyviolation',(e)=>{(window.__barsRefused??=new Set()).add((e.blockedURI.match(/^\\w+:\\/\\/([^\\/]+)/)??[,e.blockedURI])[1])});(()=>{const d=Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype,'src');Object.defineProperty(HTMLScriptElement.prototype,'src',{...d,set(v){const u=new URL(v,location.href);d.set.call(this,u.origin===location.origin?v:'/__bars/out/'+u.host+u.pathname+u.search)}})})();(async()=>{const me=Math.random();for(;;){try{const r=await fetch('/__bars/ask?page='+me+'&at='+encodeURIComponent(location.href));const q=await r.json();if(q==='stop')return;if(!q)continue;
let v;try{v=await (0,eval)(q.js)}catch(e){v={__failed:String(e)}}
await fetch('/__bars/answer?id='+q.id,{method:'POST',body:JSON.stringify(v??null)})}catch{await new Promise(f=>setTimeout(f,300))}}})()</script>`

/** First in the head, or first of all in a page that leaves the tag out. */
export const withAgent = (html) => /<head(\s[^>]*)?>/i.test(html) ? html.replace(/<head(\s[^>]*)?>/i, (head) => head + agent) : html.replace(/^(\s*<!doctype[^>]*>)?/i, (start) => start + agent)

/** A queue one side fills and the other long-polls. */
function mailbox() {
  const items = []
  let waiting = null
  return {
    put(item) {
      if (waiting) { const give = waiting; waiting = null; give(item) } else items.push(item)
    },
    take: (ms) => items.length ? Promise.resolve(items.shift()) : new Promise((resolve) => {
      const timer = setTimeout(() => { if (waiting === give) waiting = null; resolve(null) }, ms)
      const give = (item) => { clearTimeout(timer); resolve(item) }
      waiting = give
    }),
    /** The page that was asking has gone: what comes next belongs to its successor. */
    drop() { items.length = 0; waiting?.(null); waiting = null },
  }
}

const read = async (request) => {
  let body = ''
  for await (const chunk of request) body += chunk
  return body
}

export async function openDevice({ udid, address }) {
  const get = upstream(address)
  const canaries = isLoopback(address) ? 0 : await proveResolver()
  const answer = await get(address, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1' }).catch((error) => ({ error }))
  if (answer.headers?.location) throw new Error(`${address} sends a visitor to ${answer.headers.location}: give that address`)
  if (answer.status !== 200) throw new Error(`${address} does not answer (${answer.error?.message ?? answer.status})`)
  const { host } = new URL(address)
  const questions = mailbox()
  const gestures = mailbox()
  const answers = new Map()
  let gestureDone = null
  let page = null
  const retired = new Set()
  let expected = () => false
  let arrived = () => {}
  let id = 0
  /** How each page opened by name was answered: a missing page has the site's header too, and is not the page. */
  const statuses = new Map()
  /** Other hosts the proxy asked, or would not ask, and got nothing from. */
  const unanswered = new Set()
  const carried = (search) => search.match(/bars-\d+-\d+/)?.[0]

  /** A request cut off half way is Safari being stopped, not an error to end the run on. */
  const server = createServer((request, response) => { serve(request, response).catch((error) => { const [, host] = request.url.match(/^\/__bars\/out\/([^/?]+)/) ?? []; if (host) unanswered.add(host); if (!response.headersSent) response.writeHead(502); response.end(String(error)) }) })
  const serve = async (request, response) => {
    // Another page open on this Mac could ask this port too, under a name of its own.
    if (request.headers.host !== `127.0.0.1:${port}`) { response.writeHead(403); return response.end() }
    // Read as a path of the site, whatever it looks like: `//host.example/` is no other host here.
    const url = new URL('http://x' + request.url)
    const local = url.pathname.replace(/^\/+/, '/')
    const send = (body) => response.end(body)
    if (url.pathname === '/__bars/ask') {
      const from = url.searchParams.get('page')
      if (from !== page) {
        // Every page opened here carries a name, and only the one named last is taken on, or its
        // newest copy when a busy Safari loads it again. Any other is told to stop: Safari shares
        // six connections among all its tabs, and old ones asking would starve the one in hand.
        if (retired.has(from) || !expected(url.searchParams)) return send('"stop"')
        retired.add(page)
        page = from
        questions.drop()
        arrived()
      }
      let question = await questions.take(5000)
      while (question && !answers.has(question.id)) question = await questions.take(5000)
      return send(JSON.stringify(question))
    }
    if (url.pathname === '/__bars/answer') {
      const body = await read(request)
      answers.get(Number(url.searchParams.get('id')))?.(JSON.parse(body))
      return send('')
    }
    if (url.pathname === '/__bars/next') return send((await gestures.take(20000)) ?? 'wait')
    if (url.pathname === '/__bars/done') { gestureDone?.(await read(request)); return send('') }
    if (url.pathname === CONTROL.path) { statuses.set(carried(url.search), 200); response.writeHead(200, { 'content-type': 'text/html' }); return send(withAgent(CONTROL_PAGE)) }
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); return send('') }
    const out = url.pathname.match(/^\/__bars\/out\/([^/]+)(\/.*)?$/)
    const from = out ? `https://${out[1]}${out[2] ?? '/'}${url.search}` : new URL(local + url.search, address).href
    const { status, headers, body } = await get(from, { accept: request.headers.accept ?? '*/*', 'user-agent': request.headers['user-agent'] ?? '' })
    if (!out && carried(url.search)) statuses.set(carried(url.search), status)
    const type = headers['content-type'] ?? 'application/octet-stream'
    // What still asks another host by itself is refused: it would go through this machine's DNS, and could be a POST.
    const reply = { 'content-type': type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'self'" }
    if (headers.location) {
      const to = new URL(headers.location, from)
      reply.location = to.host === host ? to.pathname + to.search : `/__bars/out/${to.host}${to.pathname}${to.search}`
    }
    response.writeHead(status, reply)
    if (!type.includes('text/html') || out) return send(body)
    send(withAgent(throughProxy(body.toString().replace(/<meta[^>]+content-security-policy[^>]*>/gi, ''), host)))
  }
  // A free port each time: with a fixed one, two runs on one Mac answer each other's simulator.
  await new Promise((ready, failed) => server.once('error', failed).listen(0, '127.0.0.1', ready))
  const { port } = server.address()

  const { stdout } = await run('xcrun', ['simctl', 'list', 'devices', '--json'])
  const [runtime, phone] = Object.entries(JSON.parse(stdout).devices)
    .flatMap(([name, all]) => all.map((one) => [name, one])).find(([, one]) => one.udid === udid) ?? []
  if (!phone) { server.close(); throw new Error(`no simulator has the id ${udid}: xcrun simctl list devices available`) }
  const wasBooted = phone.state === 'Booted'
  const { stdout: xcode } = await run('xcodebuild', ['-version'])
  const version = createHash('sha256').update(xcode).update(readFileSync(join(PROJECT, 'Drive.swift'))).update(readFileSync(join(PROJECT, 'Frames.swift'))).update(readFileSync(join(PROJECT, 'Drive.xcodeproj', 'project.pbxproj'))).update(runtime).digest('hex').slice(0, 12)
  const build = join(homedir(), 'Library', 'Caches', 'ios-safari-edges', version)
  const spawned = (...of) => run('xcrun', ['simctl', 'spawn', udid, ...of])
  const undo = []
  let closing = false
  /** The settings of the phone before go back first, so no phone is checked with a part of another. */
  const restore = async () => {
    if (!undo.length) return
    await run('xcrun', ['simctl', 'terminate', udid, SAFARI]).catch(() => {})
    const failed = []
    // Twice each: a second Ctrl-C reaches the command that is putting one back, not only this script.
    while (undo.length) { const one = undo.pop(); await one().catch(one).catch((error) => failed.push(error.message)) }
    if (failed.length) throw new Error(`the simulator's settings were not all put back: ${failed.join('; ')}`)
    await spawned('notifyutil', '-p', 'com.apple.accessibility.cache.enhance.background.contrast')
  }
  let look
  const off = async () => {
    await restore().catch((error) => { console.error(error.message); process.exitCode = 1 })
    if (look) await run('xcrun', ['simctl', 'ui', udid, 'appearance', look]).catch(() => {})
    server.closeAllConnections()
    server.close()
    if (!wasBooted) await run('xcrun', ['simctl', 'shutdown', udid]).catch(() => {})
  }
  try {
    await run('xcrun', ['simctl', 'bootstatus', udid, '-b'])
    look = (await run('xcrun', ['simctl', 'ui', udid, 'appearance'])).stdout.trim()
    // Tabs from earlier runs stay asleep in a Safari that has just started.
    await run('xcrun', ['simctl', 'terminate', udid, SAFARI]).catch(() => {})
    // Built from a copy: Xcode writes into a project it opens, and this one is a kit file. Built once
    // for each version of the driver and of iOS: compiling it takes longer than checking a page.
    if (!existsSync(join(build, 'built'))) {
      mkdirSync(build, { recursive: true, mode: 0o700 })
      cpSync(PROJECT, join(build, 'project'), { recursive: true })
      await run('xcodebuild', ['build-for-testing', '-project', join(build, 'project', 'Drive.xcodeproj'), '-scheme', 'Drive', '-destination', `id=${udid}`, '-derivedDataPath', build, '-quiet'], { maxBuffer: 1e8 })
      await run('xcrun', ['swiftc', '-O', '-suppress-warnings', join(PROJECT, 'Frames.swift'), '-o', join(build, 'frames')])
      writeFileSync(join(build, 'built'), '')
    }
  } catch (error) { await off(); throw error }
  const hands = spawn('xcodebuild', ['test-without-building', '-project', join(build, 'project', 'Drive.xcodeproj'), '-scheme', 'Drive', '-destination', `id=${udid}`, '-derivedDataPath', build], {
    env: { ...process.env, TEST_RUNNER_BARS_URL: `http://127.0.0.1:${port}` },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  // Xcode talks on stderr when all is well too: kept for the one case where it ends early.
  let said = ''
  hands.stderr.on('data', (words) => { said = (said + words).slice(-2000) })

  /** The timer is cleared, or each one holds the finished script open for its full length. */
  const within = (promise, ms, what) => {
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms: ${what}`)), ms) })
    const gone = handsOff.then((code) => { if (closing) return promise; throw new Error(`xcodebuild ended (${code}) during: ${what}\n${said}`) })
    return Promise.race([promise, late, gone]).finally(() => clearTimeout(timer))
  }
  /** The kit has no packages, and node reads neither a picture nor a movie: `Frames.swift` does. */
  const pixels = async (file) => {
    const { stdout: read } = await run(join(build, 'frames'), [file], { encoding: 'buffer', maxBuffer: 1 << 30 })
    return { width: read.readUInt32LE(0), height: read.readUInt32LE(4), data: read.subarray(8) }
  }
  const arrival = (matches) => new Promise((resolve) => { expected = matches; arrived = resolve })
  let count = 0
  /** A path with a name of its own in the query, and the arrival of the page that carries it. */
  const named = (path) => {
    const name = `bars-${process.pid}-${++count}`
    const [before, hash] = path.split(/(?=#)/)
    return { name, path: `${before}${before.includes('?') ? '&' : '?'}${name}${hash ?? ''}`, there: arrival((query) => query.get('at')?.includes(name)) }
  }
  const reach = async ({ name, there }, path) => {
    await within(there, 60000, `${path} to open (a redirect that drops the query looks like this too)`)
    if (statuses.get(name) !== 200) throw new Error(`${path} was answered ${statuses.get(name)}, so it is not the page on the list`)
  }
  const handsOff = new Promise((resolve) => { hands.on('exit', resolve); hands.on('error', (error) => resolve(error.message)) })
  let camera, screenHeight
  // Stopped by hand, the simulator would keep the settings of the phone it was.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
    if (closing) return
    console.error('stopping: the simulator\'s settings are being put back')
    closing = true; camera?.kill('SIGINT'); hands.kill(); setTimeout(() => off().finally(() => process.exit(1)), 1000)
  })

  const device = {
    /** The hosts above since it was last asked. */
    unanswered() { const hosts = [...unanswered]; unanswered.clear(); return hosts },
    model: `${phone.deviceTypeIdentifier.split('.').pop().replaceAll('-', ' ')}, iOS ${runtime.split('iOS-').pop().replaceAll('-', '.')}`,
    canaries,
    /** Asked again every 5 seconds: a busy machine loses a question with the request that took it. */
    async ask(js, ms = 60000) {
      const mine = ++id
      const answer = new Promise((resolve) => answers.set(mine, resolve))
      const put = () => questions.put({ id: mine, js })
      put()
      const again = setInterval(put, 5000)
      try {
        const said = await within(answer, ms, js.slice(0, 80))
        // A script that threw in the page is no answer: read as one, a page that was never measured is called clear.
        if (said?.__failed) throw new Error(`the page said ${said.__failed} to: ${js.slice(0, 80)}`)
        return said
      } finally { clearInterval(again); answers.delete(mine) }
    },
    /** In the open tab, answered when the new page is asking. */
    async goto(path) {
      const next = named(path)
      await device.ask(`setTimeout(() => location.assign(${JSON.stringify(next.path)}), 30), 1`)
      await reach(next, path)
      // The page asks from its head, before it has a body and before its own scripts have drawn it.
      await device.ask("new Promise((done) => { const ready = () => setTimeout(() => done(1), 500); document.readyState === 'complete' ? ready() : addEventListener('load', ready, { once: true }); setTimeout(ready, 20000) })")
    },
    async gesture(name, ms = 60000) {
      const done = new Promise((resolve) => { gestureDone = resolve })
      gestures.put(name)
      const result = await within(done, ms, name)
      if (result === 'unknown') throw new Error(`gesture ${name}: ${result}`)
      return result
    },
    /** A new tab, named, so a page left open by the run before is not taken for it. */
    async openTab(path) {
      const first = named(path)
      await run('xcrun', ['simctl', 'openurl', udid, `http://127.0.0.1:${port}${first.path}`])
      await reach(first, path)
    },
    /** Safari as one of `PHONES`, and stopped: it reads these settings when it starts. */
    async become(name) {
      const { dark, settings } = PHONES[name]
      await restore()
      await run('xcrun', ['simctl', 'terminate', udid, SAFARI]).catch(() => {})
      // A run that was killed leaves its settings behind, and every phone after it would be the wrong one.
      const left = []
      for (const [domain, key, value] of LEFT_OVER) if ((await spawned('defaults', 'read', domain, key).catch(() => null))?.stdout.trim() === value) left.push(`xcrun simctl spawn ${udid} defaults delete ${domain} ${key}`)
      if (left.length) throw new Error(`the simulator is not a phone out of the box: a run that was cut off left settings behind. Take them out first:\n${left.join('\n')}`)
      for (const [domain, key, type, value] of settings) {
        if (closing) throw new Error('stopped')
        const before = (await spawned('defaults', 'read', domain, key).catch(() => null))?.stdout.trim()
        undo.push(() => before === undefined ? spawned('defaults', 'delete', domain, key) : spawned('defaults', 'write', domain, key, type, type === '-bool' ? String(before === '1') : before))
        await spawned('defaults', 'write', domain, key, type, value)
      }
      await spawned('notifyutil', '-p', 'com.apple.accessibility.cache.enhance.background.contrast')
      await run('xcrun', ['simctl', 'ui', udid, 'appearance', dark ? 'dark' : 'light'])
    },
    /** Films what `during` does. Gives the movie's size and its rows of colour, one frame after another. */
    async film(file, during) {
      camera = spawn('xcrun', ['simctl', 'io', udid, 'recordVideo', '--codec=h264', '--mask=ignored', '--force', file], { stdio: ['ignore', 'ignore', 'pipe'] })
      const ended = new Promise((resolve) => { camera.on('exit', resolve); camera.on('error', resolve) })
      try {
        await within(new Promise((resolve) => camera.stderr.on('data', (words) => { if (/Recording started/.test(words)) resolve() })), 30000, 'film')
        await during()
      } finally { camera.kill('SIGINT'); await within(ended, 30000, 'the film to end').catch(() => camera.kill('SIGKILL')) }
      const { height, data } = await pixels(file)
      if (height !== screenHeight) throw new Error(`the film is ${height} rows tall and the screenshots ${screenHeight}`)
      return { height, rows: data }
    },
    async shot(file) {
      await run('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', '--mask=ignored', file])
      const { width, height, data } = await pixels(file)
      screenHeight = height
      return { width, height, data, channels: 4 }
    },
    /** Leaves the simulator as it was found, but for a tab in Safari for each phone. */
    async close() {
      await device.gesture('upright', 10000).catch(() => {})
      closing = true
      gestures.put('stop')
      await within(handsOff, 20000, 'close').catch(() => hands.kill())
      await off()
    },
  }
  return device
}
