/**
 * SMI-7282: installStdoutGuard() must leave no console method writing to stdout.
 *
 * The list of stdout-writing calls below is written out independently of
 * STDOUT_CONSOLE_METHODS, so the test can't pass by agreeing with the module's
 * own list. A control run on an unguarded Console proves each call really does
 * write to stdout, so an empty stdout after guarding means something.
 */
import { Console } from 'node:console'
import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { installStdoutGuard } from './stdout-guard.js'

function sink(): { stream: Writable; text: () => string } {
  const chunks: string[] = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString())
      cb()
    },
  })
  return { stream, text: () => chunks.join('') }
}

/** Each call writes MARK-<name> to stdout on an unguarded Node Console. */
const STDOUT_CALLS: Array<[string, (c: Console) => void]> = [
  ['log', (c) => c.log('MARK-log')],
  ['info', (c) => c.info('MARK-info')],
  ['debug', (c) => c.debug('MARK-debug')],
  ['dir', (c) => c.dir('MARK-dir')],
  ['dirxml', (c) => c.dirxml('MARK-dirxml')],
  ['table', (c) => c.table([{ v: 'MARK-table' }])],
  ['count', (c) => c.count('MARK-count')],
  ['group', (c) => c.group('MARK-group')],
  ['groupCollapsed', (c) => c.groupCollapsed('MARK-groupCollapsed')],
  [
    'timeLog',
    (c) => {
      c.time('MARK-timeLog')
      c.timeLog('MARK-timeLog')
    },
  ],
  [
    'timeEnd',
    (c) => {
      c.time('MARK-timeEnd')
      c.timeEnd('MARK-timeEnd')
    },
  ],
]

describe('SMI-7282 installStdoutGuard', () => {
  it.each(STDOUT_CALLS)('control: unguarded console.%s writes to stdout', (name, call) => {
    const out = sink()
    const err = sink()
    call(new Console({ stdout: out.stream, stderr: err.stream }))
    expect(out.text()).toContain(`MARK-${name}`)
  })

  it.each(STDOUT_CALLS)(
    'guarded console.%s writes nothing to stdout and its text to stderr',
    (name, call) => {
      const out = sink()
      const err = sink()
      const target = new Console({ stdout: out.stream, stderr: err.stream })
      installStdoutGuard(target, err.stream)
      call(target)
      expect(out.text()).toBe('')
      expect(err.text()).toContain(`MARK-${name}`)
    }
  )

  it('keeps group indentation working after the redirect', () => {
    const out = sink()
    const err = sink()
    const target = new Console({ stdout: out.stream, stderr: err.stream })
    installStdoutGuard(target, err.stream)
    target.group('outer')
    target.log('inner')
    target.groupEnd()
    target.log('after')
    expect(err.text()).toBe('outer\n  inner\nafter\n')
    expect(out.text()).toBe('')
  })
})
