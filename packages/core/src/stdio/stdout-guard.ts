/**
 * SMI-7282: keep stdout for the MCP protocol only.
 *
 * Over stdio, the server speaks JSON-RPC on stdout. Any other byte written
 * there corrupts the stream, and a strict client drops the message or the
 * connection. Node's console writes `log`, `info`, `debug`, `dir`, `dirxml`,
 * `table`, `count`, `group*` and `time*` output to stdout, so a stray call in
 * any module (the server's own code or a dependency such as this package) breaks
 * the protocol.
 *
 * `installStdoutGuard()` points every stdout-writing console method at stderr.
 * Each stdio MCP server (@skillsmith/mcp-server, doc-retrieval-mcp) runs it by
 * importing `@skillsmith/core/stdio/install` first: ES modules evaluate imports
 * before the importing module's body, so a guard installed inside `main()`
 * would run after other modules' top-level code. This file has no side
 * effects, so tests can import it safely.
 *
 * Code that must write to stdout on purpose (the `--version`/`--help` answer,
 * printed before the server starts) uses `process.stdout.write` directly.
 */
import { Console } from 'node:console'

/** Console methods that write to stdout in Node. */
export const STDOUT_CONSOLE_METHODS = [
  'log',
  'info',
  'debug',
  'dir',
  'dirxml',
  'table',
  'count',
  'countReset',
  'group',
  'groupCollapsed',
  'groupEnd',
  'time',
  'timeEnd',
  'timeLog',
] as const

type StdoutConsoleMethod = (typeof STDOUT_CONSOLE_METHODS)[number]

/**
 * Re-point the stdout-writing methods of `target` at a console whose stdout is
 * `stderr`. One shared Console instance serves all of them, so group indentation
 * and count/time state stay consistent across calls.
 */
export function installStdoutGuard(
  target: Console = console,
  stderr: NodeJS.WritableStream = process.stderr
): void {
  const toStderr = new Console({ stdout: stderr, stderr })
  for (const method of STDOUT_CONSOLE_METHODS) {
    const fn = toStderr[method] as (...args: unknown[]) => void
    ;(target as unknown as Record<StdoutConsoleMethod, (...args: unknown[]) => void>)[method] =
      fn.bind(toStderr)
  }
}
