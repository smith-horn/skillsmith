// ruflo-bridge-probe.budget.mjs -- SMI-7349 (plan R-2): one deadline for the whole probe.
//
// The invariant (ruflo-bridge-probe.mjs): the writer never terminates without having
// written something. The hook SIGTERMs at 60 s and SIGKILLs at 65 s, and SIGKILL cannot
// write. Fixed per-call timeouts cannot hold that bound: the lock wait before probing is
// up to 65 s, and D4 makes its docker calls in sequence (4 + H x (1 + T) calls for H
// store-holding processes with T descriptors each), so its old 5 s-per-call ceiling
// reached 40 s with the usual two holders -- well past the "~10 s" the budget assumed.
//
// So every wait takes the SMALLER of its nominal time and what is left before
// DEADLINE_MS from process start, and a wait with nothing left fails at once. Each
// caller already treats a timeout as "could not ask" (unreadable / D4 inconclusive),
// which is a written verdict, never a silent kill.
export const HOOK_SIGTERM_MS = 60_000
/** Kept back for classification and the atomic state write. */
export const WRITE_RESERVE_MS = 5_000
export const DEADLINE_MS = HOOK_SIGTERM_MS - WRITE_RESERVE_MS

/** Nominal times, fresh process, no lock wait. Their sum must stay within DEADLINE_MS. */
export const NOMINAL = Object.freeze({
  firstCall: 30_000, // initialize + memory_bridge_status (cold model load)
  generate: 5_000, // embeddings_generate in the same session; measured <= 45 ms warm
  secondCall: 8_000, // D4's second status call
  d4: 10_000, // every D4 docker exec together
})
/** One D4 docker exec, at most. */
export const D4_EXEC_MS = 5_000

/**
 * @param {number} startMs epoch ms the process started (Date.now() - uptime)
 * @param {() => number} now
 */
export function createBudget(startMs, now = Date.now, deadlineAt = startMs + DEADLINE_MS) {
  const remaining = () => Math.max(0, deadlineAt - now())
  return {
    deadlineAt,
    remaining,
    /** min(nominal, remaining); 0 means "no time left: do not start the wait". */
    slice: (nominal) => Math.max(0, Math.min(nominal, remaining())),
    /** A budget ending at min(this deadline, now + totalMs): D4's own cap. */
    child: (totalMs) => createBudget(startMs, now, Math.min(deadlineAt, now() + totalMs)),
  }
}

/** When this Node process started, from its own uptime. */
export function processStartMs(now = Date.now, uptime = process.uptime) {
  return now() - Math.round(uptime() * 1000)
}
