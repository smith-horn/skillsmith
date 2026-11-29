/**
 * SMI-7282: side-effect module. Importing it points the global console's
 * stdout-writing methods at stderr. Each stdio MCP server imports it first,
 * before any other module, so nothing but JSON-RPC reaches stdout.
 * See stdout-guard.ts for why.
 */
import { installStdoutGuard } from './stdout-guard.js'

installStdoutGuard()
