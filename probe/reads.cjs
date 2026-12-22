// Preloaded: in the `node --test` parent only, logs where each read of the test child's stdout ended.
if (!process.env.NODE_TEST_CONTEXT && process.env.READS_LOG && process.execArgv.includes('--test')) {
  const { ChildProcess } = require('node:child_process'); const fs = require('node:fs')
  const real = ChildProcess.prototype.spawn
  ChildProcess.prototype.spawn = function (...args) {
    const r = real.apply(this, args); let at = 0, tail = Buffer.alloc(0)
    this.stdout?.on('data', (d) => { at += d.length; tail = Buffer.concat([tail, d]).subarray(-6); fs.appendFileSync(process.env.READS_LOG, `${d.length} ${at} ${tail.toString('hex')}\n`) })
    return r
  }
}
