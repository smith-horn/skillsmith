# Ruflo MCP Server Guide

Agent spawning, swarm orchestration, and SPARC development reference.

> **Note**: The package was renamed from `claude-flow` to `ruflo` in v3.5.x. The `.mcp.json` server key is `ruflo`, so every tool is exposed as `mcp__ruflo__<name>` (confirmed against the served build, SMI-6744; the prefix is the same at 3.42.4 and 3.56.1) — not the old `mcp__claude-flow__` prefix an earlier revision of this guide used.

## Setup

Configured via `.mcp.json` (auto-loaded by Claude Code). The server runs as a long-lived Docker Compose service (`skillsmith-ruflo-1`, ADR-170), not an `npx`-spawned process — `scripts/mcp-ruflo-launcher.sh` authenticates the running container before it execs into it:

```json
{
  "mcpServers": {
    "ruflo": {
      "type": "stdio",
      "command": "./scripts/mcp-ruflo-launcher.sh"
    }
  }
}
```

Bring up the service (once per machine, from the main checkout): `./scripts/ruflo-service-up.sh`.

Verify: `claude mcp list | grep ruflo`

## Launcher

`scripts/mcp-ruflo-launcher.sh` runs six checks (0-5), in order, before it `exec`s into the running `skillsmith-ruflo-1` container ([ADR-170](../../docs/internal/adr/170-ruflo-mcp-server-tree-store-and-topology.md)):

0. `SKILLSMITH_RUFLO_LAUNCHER_DISABLE=1` kill switch — checked first, before any docker call. No `npx` fallback by design.
1. Container liveness, then the container's ID is resolved once and used for every later docker call, so a container swapped in under the same name fails closed instead of silently being attached to.
2. Service command authentication: the running container's Entrypoint, Cmd, and WorkingDir must equal the § 1 / § 4 literals exactly.
3. `RUFLO_CLI_PIN` vs the served `@claude-flow/cli` version, read via a sentinel-tagged probe run inside the container.
4. Authority quad (§ 5): the `/srv/ruflo` mount's volume identity, instance-nonce label, and EACH of the two store files' `store_generation` row (`.swarm/memory.db` and `.swarm/agentdb-memory.db` -- the served `@claude-flow/cli` keeps both, and a swapped or copied copy of either one must be caught independently) must all match the machine-local authority file at `~/.skillsmith/ruflo-store.json`; an empty or partially-initialised volume is refused by name, distinct from a generation mismatch.
5. Per-spawn guard (`scripts/ruflo-launch-guard.mjs`), piped into the container immediately before exec — writability probes, then the runtime's `state.lock` decision taken under an OS-released mutex (SQLite `BEGIN IMMEDIATE` on `state.lock.launcher.db`, a kernel lock the holder's death releases) — the guard never waits, writes or deletes the runtime's lock (SMI-7320 D-9). It evaluates the runtime's own dead-owner predicate: a lock the runtime will reclaim proceeds, a live owner refuses (exit 5), anything the runtime will never clear itself refuses with operator recovery steps (exit 6). Before the mutex it also checks the vector store (SMI-7320 D-10): a non-redb store, or an absent one without the creation marker, refuses (exit 8). The launcher's final `docker exec` also passes `TRANSFORMERS_CACHE` (the Dockerfile-warmed model cache root; SMI-7320 D-4), beside `XDG_CONFIG_HOME`; compose sets the same value.

**Guard exit codes** (each prints one `[ruflo] guard: ...` line naming the failing check — read the guard's own header for the current message text):

| Code | Meaning | Recovery |
|------|---------|----------|
| 0 | authorized | — |
| 1 | a writability probe failed, OR `getconf CLK_TCK` did not measure the assumed USER_HZ=100 (the message says which) | for a probe failure, fix cwd/volume permissions (ADR-170 § 4); for a CLK_TCK mismatch, the image's tick rate changed — do not edit `USER_HZ` to match, file a Linear issue (`classifyLiveOwner()`'s live/recycled arithmetic depends on it) |
| 2 | entrypoint realpath mismatch | recreate the `ruflo` service |
| 3 | the launcher mutex is held by another launcher past the 3 s busy timeout | retry — nothing to delete (a live holder releases on exit; a dead one already did); the message names the last recorded holder pid |
| 4 | the mutex database `state.lock.launcher.db` is unusable (not a database, a directory, unreadable) | remove ONLY that file — it holds no state — never `state.lock` or `state.json` |
| 5 | the runtime's `state.lock` is held by a live server (another session mid-transaction) | retry — nothing to delete (also returned when `state.lock` changed hands between the guard's two reads, or a live server is mid-reclaim) |
| 6 | `state.lock` or `state.lock.reclaim` is in a state the runtime will never clear by itself: unresolved or unreadable, failing its dead-owner predicate (foreign host, recycled pid, bad pid), the container's pid namespace or boot id unreadable, or an orphaned `state.lock.reclaim` | operator recovery, as the guard prints it: 1) `docker exec skillsmith-ruflo-1 cat <path>` to inspect the record; 2) confirm no ruflo server is running in the container (stop those sessions first) with the `PROC_SCAN_CMD_HINT` command below; 3) remove ONLY that file with `docker exec skillsmith-ruflo-1 rm -f <path>` (never `state.json` or `state.lock.launcher.db`); 4) retry |
| 7 | internal error, including a missing `better-sqlite3` in the image (an image defect, not a lock problem) | file a Linear issue |
| 8 | the vector store `/srv/ruflo/.swarm/agentdb-memory.db.ruvector` is not redb (RVF, SQLite, empty), unreadable, or absent without the creation marker `.swarm/.allow-store-create` (SMI-7320 D-10: with the file absent and native init failing, 3.84.0's RVF fallback writes RVF at this path) | the owner-approved store re-creation, never a repair in place: 1) record the file's first bytes, size and mtime; 2) move it, and `<file>.idmap.json` if present, into `.swarm/backups/` with a dated name (delete nothing); 3) record `agentdb-memory.db`'s entry count; 4) under a moratorium, `docker exec skillsmith-ruflo-1 touch /srv/ruflo/.swarm/.allow-store-create`, then one start through the launcher; the file must come back redb, with native init lines and no fallback line; 5) remove the marker (`docker exec skillsmith-ruflo-1 rm /srv/ruflo/.swarm/.allow-store-create`) and confirm a marker-less start proceeds. The guard only reads the marker: it permits an absent store, never a wrong one, for as long as it exists |

Nothing under `/srv/ruflo/.claude-flow/policy/` is deleted by hand for codes 3 or 5. Code 6 is the exception: remove only the one file the guard names, by its steps above. For code 4 only: `docker exec skillsmith-ruflo-1 rm -f /srv/ruflo/.claude-flow/policy/state.lock.launcher.db` (the mutex database carries no state and is recreated on the next spawn). To see who holds what: `docker exec skillsmith-ruflo-1 ps -eo pid,etimes,args` is not available (the image has no `ps`); use the literal copy of `scripts/ruflo-launch-guard.mjs`'s own `PROC_SCAN_CMD_HINT` constant -- `docker exec skillsmith-ruflo-1 sh -c 'for p in /proc/[0-9]*; do printf "%s " "${p#/proc/}"; tr "\0" " " < "$p/cmdline"; echo; done'` -- which that file's own header now says this guide must be updated together with.

Disable the launcher entirely (no `npx` fallback): `SKILLSMITH_RUFLO_LAUNCHER_DISABLE=1`.

## Cutover

Check 3 refuses when `RUFLO_CLI_PIN` and the served version differ. Which way they differ decides what to do (3.84.0 has been served since the SMI-7320 cutover on 2026-12-15; 3.56.1 was served from 2026-11-17).

- **Pinned newer than served** ("the service has not been cut over yet"): this checkout's `RUFLO_CLI_PIN` is newer, but `skillsmith-ruflo-1` still serves an older image. That happens during a pin bump that is not cut over yet, or on a branch that kept a newer pin after a rollback. Do not rebuild the image or edit `RUFLO_CLI_PIN`. Rebase onto `main`; if `main` itself is newer, wait for the cutover broadcast. If you are the one running the cutover, follow step 7 of [smi-6744-ruflo-pin-bump.md](../../docs/internal/implementation/smi-6744-ruflo-pin-bump.md) in order; it holds the exact commands.
- **Served newer than pinned**: this checkout is behind `main`. Rebase it (or sync the main checkout), then reconnect.

How the 3.56.1 cutover ran (2026-11-17; step 7 of the plan):

1. Broadcast the moratorium; no other session touches ruflo, its image or its volume until "done".
2. Merge the pin-bump PR.
3. Stage the revert PR (with CI run) so a rollback does not leave main's launcher pinned to the new version.
4. Record the rollback anchor: tag the currently served image ID and save it to a tar.
5. Tag the validated candidate image as `skillsmith-ruflo`, only after the two 7.4 checks pass (on failure: stop, leave the old container running, merge the staged revert); the running container keeps the old image until the start step (step 8).
6. Quiesce the service, record the anchor inventory (per-file sha256/size, nonce label, both `store_generation` rows, authority file), and back up the volume.
7. Anchor the existing policy ledger (7.5b) in a throwaway `docker run -t` container on the stopped volume.
8. Start with `./scripts/ruflo-service-up.sh`.
9. Run V-7 through V-9 (launcher line, bridge probe verdict, canary round trip).
10. Broadcast "done".

7.5b's anchor ran with `docker run -t` from a runner whose stdin was a socket; no host TTY is needed.

Since SMI-7338, validation twins run only through `scripts/ruflo-twin.sh`, which is reviewed before its first run (SMI-7320 plan § Twin runner).

Rollback restores the 7.5 backup unconditionally and re-tags the saved anchor image; see the plan's § Rollback.

## MCP Tools

The registry serves **400 tools** at 3.84.0, served since the 2026-12-15 cutover (measured by SMI-7320 V-1 on candidate `sha256:d7d93b85…`, the image the cutover served; 358 at 3.56.1, 353 at 3.42.4. Of the 42 tools 3.84.0 added, 25 are denied, with `hooks_codemod` also newly denied, and 17 stay callable by owner decision; the five `mission_*` tools added at 3.56.1 stay unclassified by SMI-6744 D-2) — most of it is not granted. `CLAUDE.md`'s § Ruflo MCP Server names the small subset this repo actually uses; the rest needs an explicit ask, and a large share of the memory-mutating surface (`memory_import`, `memory_import_claude`, `memory_migrate`, `memory_search`, `memory_search_unified`, `memory_store`, and more) sits in `.claude/settings.json`'s `permissions.deny` by design (SMI-6744 A0.6: no corpus content enters ruflo's index before Wave 4's structural guarantee). `memory_list`, `hooks_intelligence_attention` and `embeddings_search` are denied too (SMI-7184: when the bridge is down, their sql.js fallback rewrites `memory.db` under the store lock, but with no WAL-sidecar refusal). `memory_cleanup` is denied as well (SMI-7185: with `dryRun:false` it deletes expired rows across every namespace, and every call, dry run included, reads through the same fallback); `memory_delete` stays allowed, an accepted risk. `hooks_model-route` is also denied (SMI-5659: it writes `.swarm/model-router-state.json` on every call and is not sandboxed by worktree cwd) — never call it. Its sibling `hooks_route` is classified Allowed (`docs/internal/architecture/ruflo-tool-classification.md` § `hooks_*`) and is **not** in `permissions.deny`.

| Tool | Purpose | Required input | Notes |
|------|---------|-----------------|-------|
| `mcp__ruflo__swarm_init` | Initialize a swarm with persistent state tracking (topology, consensus) | none — `topology`, `maxAgents`, `strategy`, `config` all optional | `topology` enum includes hierarchical/mesh/hierarchical-mesh/ring/star/hybrid/adaptive/pheromone-adaptive |
| `mcp__ruflo__agent_spawn` | Spawn a Ruflo-tracked agent (cost attribution + memory persistence + swarm coordination) | `agentType` | `model` enum: `haiku`/`sonnet`/`opus`/`opus-4.7`/`inherit` |
| `mcp__ruflo__coordination_orchestrate` | Orchestrate multi-agent coordination (vote/sync/load-balance) | `task` | `strategy` enum: `parallel`/`sequential`/`pipeline`/`broadcast` |
| `mcp__ruflo__swarm_shutdown` | Shutdown a swarm and update persistent state | none — `swarmId`, `graceful` optional | |
| `mcp__ruflo__memory_retrieve` | Read back a value previously stored via `memory_store`, by exact (namespace, key) | `key` | `namespace` optional, default `"default"`; on the sql.js fallback it rewrites `memory.db` under the store lock and refuses while WAL sidecars exist; the handler reports that refusal as `found:false` / `deleted:false`, with no error (SMI-7184) |
| `mcp__ruflo__memory_list` | Enumerate stored memory entries without semantic search | none — `namespace`, `limit`, `offset` optional | **denied** in `.claude/settings.json`'s `permissions.deny` (SMI-7184) — its sql.js fallback rewrites `memory.db` when the bridge is down |
| `mcp__ruflo__memory_delete` | Remove a stored memory entry by exact (namespace, key) | `key` | `namespace` optional, default `"default"`; on the sql.js fallback it rewrites `memory.db` under the store lock and refuses while WAL sidecars exist; the handler reports that refusal as `found:false` / `deleted:false`, with no error (SMI-7184) |
| `mcp__ruflo__memory_bridge_status` | Report memory bridge status — AgentDB vectors, SONA learning, intelligence patterns, connection health | none | reaches the sql.js fallback, which rewrites `memory.db` when the bridge is down (SMI-7184) |
| `mcp__ruflo__memory_store` | Persistent key-value store with vector embedding | `key`, `value` | **denied** in `.claude/settings.json`'s `permissions.deny` — present in the live registry (confirmed 2026-09-23) but not currently callable from this repo |

**Retired names, not live tools**: `task_orchestrate`, `memory_usage`, and `swarm_destroy` do **not** exist in the live registry (SMI-5777) — `coordination_orchestrate`, `memory_retrieve`/`memory_delete`, and `swarm_shutdown` above are their respective replacements. Full list: `tools/list` (400 tools at 3.84.0).

## Specialist Agent Types

| Agent | Role | Specialization |
|-------|------|----------------|
| `architect` | System design | API contracts, infrastructure, DDD |
| `coder` | Implementation | Backend, frontend, React, Astro, Rust |
| `tester` | QA | Unit, integration, E2E, security tests |
| `reviewer` | Code review | Security audit, best practices |
| `researcher` | Analysis | Codebase exploration, documentation |

## Example: Spawning Agents for a Wave

```javascript
// 1. Initialize swarm
mcp__ruflo__swarm_init({
  topology: "hierarchical",
  maxAgents: 8,
  strategy: "specialized"
})

// 2. Spawn specialist team (all in a single message for parallel execution;
//    agentType is a free-form string — architect/coder/tester/reviewer/researcher
//    per this guide's own convention below, not an enum the schema enforces)
mcp__ruflo__agent_spawn({ agentType: "architect", model: "opus", task: "Design the API contract" })
mcp__ruflo__agent_spawn({ agentType: "coder", model: "sonnet", task: "Implement SMI-XXX feature" })
mcp__ruflo__agent_spawn({ agentType: "tester", model: "sonnet", task: "Write tests for SMI-XXX" })
mcp__ruflo__agent_spawn({ agentType: "reviewer", model: "opus", task: "Review the SMI-XXX diff" })

// 3. Coordinate via coordination_orchestrate (task_orchestrate does not exist, SMI-5777)
mcp__ruflo__coordination_orchestrate({
  task: "Implement SMI-XXX feature",
  strategy: "parallel"
})

// 4. Shut down when the wave is done
mcp__ruflo__swarm_shutdown({ graceful: true })
```

## Hive Mind Orchestration

Configs in `.claude/hive-mind/`:

```bash
# Direct form: the config lives on the host, but the served @claude-flow/cli only sees
# skillsmith-ruflo-1's own mount (/srv/ruflo, ADR-170 § 1) -- copy the config in first, then
# reference it by its in-container path (SMI-6744 Wave 4 removes the root ruflo devDependency,
# Checkpoint 4 row 5, so the fastmcp edge is gone from the lockfile; the host tree follows at
# the post-merge refresh).
docker cp .claude/hive-mind/your-config.yaml skillsmith-ruflo-1:/srv/ruflo/
docker exec skillsmith-ruflo-1 node /opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js swarm --config /srv/ruflo/your-config.yaml
```

### Resource Profiles

| Profile | Max Agents | Use Case |
|---------|------------|----------|
| `laptop` | 2 | M1/M4 MacBook development |
| `workstation` | 4 | Desktop with more resources |
| `server` | 8+ | CI/CD or cloud execution |

### When to Version Configs

- **Version**: Reusable templates, team workflows, release processes
- **Gitignore**: One-time tasks, personal preferences, experiments

See [.claude/hive-mind/README.md](../../.claude/hive-mind/README.md) for full documentation.

## SPARC Development

SPARC-mode CLI invocation (`ruflo sparc modes/tdd/run`) does **not** exist in the installed v3 CLI — `sparc` is not a recognized subcommand (`docker exec skillsmith-ruflo-1 node /opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js sparc --help` → `[ERROR] Unknown command: sparc / Did you mean: start, swarm, status`). For SPARC-style workflows use:

- This guide's [Hive Mind Orchestration](#hive-mind-orchestration) section above for `ruflo swarm` invocations
- The repo's own `sparc-methodology` skill (`.claude/skills/sparc-methodology/SKILL.md`) for the SPARC development methodology itself

### Concurrent Execution Rules

1. ALL operations MUST be concurrent/parallel in a single message
2. **NEVER save working files to the root folder**
3. Use Claude Code's Task tool for spawning agents concurrently
4. Batch ALL todos in ONE TodoWrite call

### MCP Server Setup

```bash
./scripts/ruflo-service-up.sh
```

See `.claude/agents/` for available agent definitions.

## Related Skills

- [Hive Mind Execution Skill](../../.claude/skills/hive-mind-execution/SKILL.md)
- [Hive Mind Advanced Skill](../../.claude/skills/hive-mind-advanced/SKILL.md)
