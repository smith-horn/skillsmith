# Changelog

All notable changes to `@skillsmith/core` are documented here.

## [Unreleased]

- **Security**: SMI-7372 -- an organization credential (`sk_org_...`) never fills a personal
  credential slot. On read, `getApiKey`, `loadCredentials` and the API client treat one as
  absent and fall through to the next source, warning once per source on stderr (the warning
  names the slot, never the value). On write, `saveConfig`, `storeApiKey`, `storeCredentials`
  and `setJwtToken` throw `OrgCredentialNotAcceptedError` (`code: 'org_credential_not_accepted'`)
  before anything is stored; `refreshAccessToken` never sends one. `getAuthStatus` no longer
  reports such a value as authenticated, and `emitToolCallEvent` skips an event whose bearer is
  one. New exports:
  `OrgCredentialNotAcceptedError`, `isOrgCredential`, `assertNotOrgCredential` and
  `personalCredentialOrUndefined`. Log redaction now covers `sk_org_` keys, and `sk_live_` keys
  glued to a word (the old rule's leading word boundary let those through). A standalone
  `sk_live_` value is now redacted at any length, and a long lowercase identifier containing
  either prefix is partly redacted.

- **Added**: SMI-7337 -- `SearchResponse` (exported as `MCPSearchResponse`) gains optional
  `source` and `errorClass` fields, typed by the new `MCPSearchSource` and
  `MCPSearchApiErrorClass` exports, so a search response can say whether the registry answered
  and why it didn't. Both are optional; existing builders of the type still compile.

- **Docs**: SMI-7284 -- the `ApiSearchResult` and search-response schema comments no longer say
  skills-search omits `categories`. It returns them, and the MCP `search` tool now uses them.
  No type or runtime change.

- **Added**: SMI-7282 -- `@skillsmith/core/stdio` exports `installStdoutGuard()`, which points
  every console method Node writes to stdout (`log`, `info`, `debug`, `dir`, `table`, `count`,
  `group`, `time`, ...) at stderr, so a stdio MCP server's stdout carries only JSON-RPC.
  `@skillsmith/core/stdio/install` runs it on import; a server imports it first, before any other
  module.

- **Feature**: SMI-7279 -- `PINNED_REFERENCE_NAMES` is exported from the security scanner, and
  `buildTyposquatReferenceList` accepts a `pinnedNames` option. Twelve well-known names that no
  registry query can be relied on to return (`docx`, `pdf`, `pptx`, `xlsx`, and the brands `github`,
  `slack`, `discord`, `openai`, `notion`, `stripe`, `supabase`, `1password`) are always in the
  typosquat reference list, so near-copies and lookalike-character copies of them are flagged.
  The brands are pinned rather than added to `BRAND_ALIASES`, which the decoy-misdirection check
  also reads; `BRAND_ALIASES` is unchanged.

- **Changed**: SMI-6531 -- PR #3170 retro: the update probe's record-check docs say a staging entry
  gone since the listing is skipped, not an error (its `lstat` fails the check only other than as
  missing), and the full-device marker test checks, by serialization count and without a hook,
  that the marker rewrite starts from step 5's sealed record and changes no field of it but the
  marker and its hash. No behaviour change.

## v0.15.0

- **Fixed**: SMI-7271 -- (#3290 retro) the WASM read-only notice and `DatabaseReadOnlyDriverError`
  choose their remedy from what the installed better-sqlite3 package can do, never from the shape
  of its load error (which stays the cause, shown under `SKILLSMITH_DEBUG`). A package that does
  not resolve says to reinstall without `--omit=optional`, or to fix npm's install error first; a
  package that can build (an install script, or a `binding.gyp` without `gypfile: false`, as
  12.x) says `npm rebuild better-sqlite3` or a reinstall with install scripts enabled; a
  prebuilt-only package (`gypfile: false`, no install script, as 13.x) is never told to rebuild:
  with no `prebuilds/<platform>-<arch>.node` for this platform (better-sqlite3's own rule,
  linuxmusl included) it names the platform and the supported ones (darwin, linux, linuxmusl and
  win32, on x64 or arm64); with one present on a linux-glibc system older than the prebuilds'
  glibc floor (2.34, measured on 13.0.3's linux prebuilds) it names both glibc versions and says
  to upgrade to a distribution with glibc 2.34 or newer or to use the Skillsmith MCP server,
  whose native driver builds on older systems; otherwise it says that binary failed to load (the
  file may be damaged) and to reinstall. `SKILLSMITH_FORCE_WASM` still names the variable. A
  sql.js handle captures this advice when it opens, so its notice, `readOnlyReason` and every
  write refusal agree for its whole life. The unstable-read error no longer tells the user to run
  `npm rebuild better-sqlite3`.

- **Fixed**: SMI-7260 -- the WASM (sql.js) SQLite driver never writes a database file. It used to
  save by renaming a new file over the database; when a native (better-sqlite3) process held that
  database in WAL mode, the rename lost the native process's writes, and its next checkpoint could
  corrupt the file. An existing file now opens read-only (`readonly === true`, `readOnlyReason`
  set), and a write throws `DatabaseReadOnlyDriverError` (code `SKILLSMITH_DB_WASM_READ_ONLY`,
  exported with `isDatabaseReadOnlyDriverError`). A missing file starts as an empty in-memory
  database that its opener seals after building its schema (`initializeSchema` and
  `openDatabaseAsync` do), so a first run works with empty local results and nothing is written;
  an unsealed handle that was written to (any statement other than a single `SELECT`, DDL and
  pragmas included) warns at `close()` that its changes were not saved. The store factories
  (`AnalyticsStorage`, the L2 and tiered caches, `EmbeddingService`, `HNSWEmbeddingStore`,
  `PatternStore`, `HybridSearch`) also seal a first-run handle after creating their tables; on an
  existing file whose table is absent, their `CREATE TABLE` throws the named error.
  `{ readonly: true }` is now really read-only, on `:memory:` too (writes used to succeed in memory
  and vanish). A plain `:memory:` is unchanged. `readOnlyReasonOf(db)` is exported: the line
  explaining why a handle refuses writes, or `undefined`. `createDatabaseAsync` prints one line per database saying it was opened
  read-only and how to get the native driver back (naming `SKILLSMITH_FORCE_WASM` when that is
  why), replacing "[Skillsmith] Using WASM SQLite driver ...". On a read-only handle at the
  current schema, `initializeSchema` and `runMigrationsSafe` do nothing; behind it,
  `initializeSchema` throws the named error and `runMigrationsSafe` warns once (silent under
  `SKILLSMITH_QUIET`, as is the unsealed-close warning). The search cache
  and the default `sync_config` row are not written, and `QuarantineRepository` and
  `ApprovalRepository` (new `available` flag) find nothing instead of failing when their lazily
  created table is absent. The WASM driver never declares a database corrupt: when a file does not
  read cleanly it re-reads it (up to 3 more times), accepts the first clean read, and otherwise
  throws `DatabaseReadUnstableError` (code `SKILLSMITH_DB_READ_UNSTABLE`, exported with
  `isDatabaseReadUnstableError`). That error moves nothing aside: it says another Skillsmith
  process may be writing the file, to try again, and how to check it for damage with the native
  driver (`skillsmith list`). A read racing a native checkpoint can tear even on identical
  re-reads, so only the native driver gives the corrupt verdict. Residual risk: a WASM session reads a
  snapshot taken at open, so it misses changes still in another process's WAL; WASM-only users
  have no local persistence.

- **Changed**: SMI-6531 -- A1 step 8-i-a-3a: doctor classifies an install's set-aside copy (FI4:
  the skill path empty, nothing left in the op dir) whenever the manifest entry is not the
  installed one, `pre` or changed by another writer, where it required `pre`. FI4's `--apply` and
  `--undo` touch no manifest entry, so another writer's entry is kept, and FI4's note then says
  another writer changed the entry and that `skillsmith restore` does not change it. Update rows
  are unchanged.
- **Changed**: SMI-6531 -- A1 step 8-i-a-3a: the publish primitive (`claimPublish`) also syncs the
  folder the published tree left, after the destination's, and reports it (`syncs.source`).
  `skillsmith restore` warns when the folder the copy was set aside in cannot be synced, as it
  already did for the folder it restores into. Doctor's put-back checks the skills root immediately
  before the claim and again before the rename, and stops `write-failed` when the op dir's sync
  after the publish fails. An update's own undo does the same when the op dir's sync after the old
  folder is put back fails (it stops `write-failed` naming the op dir instead of reporting `undone`).
- **Changed**: SMI-6531 -- A1 step 8-i-a-3a: an update stopped because the staging folder's records
  could not be listed now says "the records of unfinished operations in `<staging>`" (they include
  install records), not "the update records".
- **Added**: SMI-6531 -- A1 step 8-i-a-3a: building blocks for the staged fresh install, unused by
  any install yet (8-i-a-3c wires them): `writeInstallFiles`' opt-in staged mode (writes into a
  folder the caller made, checks immediately before every create, binds the full identity of each
  file and directory it creates in that folder and of the companion file, and its rollback never
  touches that folder; the companion file is removed only when its full identity still matches, and
  one with no bound identity is left and reported; one check runs before the companion's
  agents-directory `mkdir -p`, which with any ancestor it creates is not tracked, and the rollback
  `rmdir`s only the agents directory it created, as before), and `installAtReporting`, a form of
  doctor's put-back that never throws and returns, per call, either success or the original error
  with whether the claim may have been left (false only when nothing was touched). Doctor keeps
  `installAt`, which throws the same error. A fresh `skillsmith install` and a private-registry
  install behave as before.
- **Fixed**: SMI-6531 -- (#3280 retro) a live install record's prune protection covers its own
  set-aside copy by place and identity: the copy at the record's
  `<root>/.skillsmith-parked/<opId>/<dir>-<8 hex>` whose folder identity is the one the install
  published, however prune read its sidecar (a held park, or none). A different folder put at that
  path, a copy of another operation, or a copy whose identity cannot be read is not covered; every
  live install record counts, so two with one opId in different roots each cover their own copy.
  Doctor's FI4 note is worded from `skillsmith restore`'s own verdict on the copy's sidecar (its
  strict check) and origin folder: it offers `skillsmith restore <copy path>` (the full path, quoted as one shell word when it needs it, which
  restore resolves to one copy even when another root's copy shares the opId) only when those
  checks pass, adds that restore will say the copy differs only when restore's done message will,
  says what to create when the origin's folder is missing, and otherwise gives restore's reason and
  says to copy the folder back by hand. Restore still checks a mount inside the copy, its lock, the
  target and an ambiguous id when it runs. `planRestore` and the note share one function for the
  sidecar verdict.
- **Added**: SMI-6531 -- A1 step 8-i-a-2: the fresh install's recovery record (`op: "install"`,
  its own exact key set in schema 1; `sealInstallRecord` exported). Nothing writes one yet (8-i-a-3
  does); an update record's bytes and hash are unchanged. The record scan treats an install record
  as pending, blocking only its own skill (`PendingRecord` gains `op`; its `backupDest` is null for
  an install), and the refusal names the install. `doctor recovery` classifies an install record
  into rows FI0-FI4 (with their post-keep forms, FI2' and FI2u) and runs `--apply` and `--undo` on
  them; `--abandon` is refused on every FI row and offered for the install states no row matches. A
  live install record protects its own set-aside copy from prune (rule `live-record`), by place and
  identity.
- **Fixed**: SMI-6531 -- A1 step 8-i-a-2: doctor's `--apply`/`--undo` re-checks the folder it puts
  back at the skill path (its identity and the tree hash the plan saw) immediately before the
  publishing rename, on both the claim-publish path and the rename over an existing empty claim. A
  folder edited or replaced after the claim was made is no longer published: the action stops
  `staging-unsafe` with the folder still in the op dir and the record kept. This applies to the
  update's rows (S1, UN1, and S2, S2' and S2x `--undo`) as well as the install's.
- **Changed**: SMI-6531 -- A1 step 8-i-a-2: an update-shaped `record.json` whose `op` is `install`
  is now `malformed` (the install has its own shape) instead of `inconsistent-record`, so it is
  unreadable and blocks every write in its skills root (it was pending, blocking one skill), until
  `doctor recovery --park` sets it aside. Any other unknown op is still `inconsistent-record`.
- **Changed**: SMI-6531 -- A1 step 8-i-a-2: `doctor recovery --abandon` refuses when a folder it
  would keep from the op dir is the same folder as the one at the skill path (one directory under two
  names), for an update's record as for an install's: keeping it would move the skill folder, which
  `--abandon` never touches.
- **Changed**: SMI-6531 -- A1 step 8-i-a-2: refusal wording is operation-neutral where the kind is
  not known: the root-wide `recovery-record-unreadable` says "update" only when every blocking record
  parsed as an update's, and "operation" otherwise; an unknown op reads `not "update" or "install"`.
- **Fixed**: SMI-6531 -- (#3274 retro) a done uninstall's message now names
  `skillsmith restore <opId>`, the command the forced-uninstall refusal already promised. When only
  the manifest write fails for a skill that was not on disk, the message says the folder "was not on
  disk" instead of "was removed". `ParkReporter` no longer exposes an unused `moved` getter, and
  `UninstallParkSeams` is no longer exported from the package entry.
- **Fixed**: SMI-6531 -- 8-i-a-1 (pre-merge gate): uninstall takes the folder's tree hash when it
  reads it, before the modification check, and refuses (`kept/identity-changed`, nothing moved, the
  entry kept) when the hash bound for the move differs, so an edit made after the check is never
  set aside as if it were the checked folder. When that hash cannot be taken, uninstall stops with
  the walk's own reason (`guard-unreadable`, `guard-unsupported-type` or `mount-inside-tree`, not
  `bind-failed`) and creates nothing. A result whose manifest record was claimed by another
  install now says so (`claimedByAnotherInstall`). An uninstall that stops after creating
  `.skillsmith-staging/` still returns its `.gitignore` hint.
- **Changed**: SMI-6531 -- A1 step 8-i-a-1: uninstall sets the skill folder aside instead of
  deleting it. `performUninstall` takes the clock gate, the folder's tree hash and its identity when
  it reads the folder (with or without `force`), then, under the skills root's write lock, moves it
  to `<skills dir>/.skillsmith-parked/<opId>/<name>-<rnd>` with those as its guard. On success the
  manifest entry is dropped and the result names the parked path, about how much space it holds,
  and `skillsmith doctor backups --prune --op <opId>`. When the move does not finish (`kept`,
  `held` or `stopped`) nothing is deleted, the entry stays, and the result carries `notDone`
  (path, status, reason, `restoreCommand`). New `UninstallResult` fields: `parkedPath`, `notDone`,
  `usageWarning`, `hints`.
- **Added**: SMI-6531 -- A1 step 8-i-a-1: an internal park-result path (`services/park-report.ts`).
  Every park goes through it, and the set-aside space warning is evaluated once per command from it, after
  every lock is released. `executeRecovery` now returns that warning as `usageWarning`, and a
  moved park's result carries `bytes` (its size, from the sidecar).
- **Added**: SMI-6531 -- A1 step 6d-ii: `planRestore()` and `executeRestore()` put a set-aside copy
  back where it came from. Planning takes no lock and writes nothing; it resolves an id (an op id,
  `<opId>/<name>`, or a full path), refuses a copy whose record cannot be read or whose origin is
  Skillsmith's own scratch space, and chooses the lock from the origin's current skills root (lock 1
  of that root, or lock 1′ when no skills root holds it). Execution re-plans under the lock, then
  restores a folder by claiming the origin first, and a file or symlink with a no-replace primitive
  (`link` / `symlink`), so whatever now sits at the origin is never replaced. The record is removed
  only after the set-aside copy is gone.
- **Fixed**: SMI-6531 -- (#3271 retro) `executeRestore()` checks a plan's lock against a fresh
  re-plan before taking it. A plan that names the wrong lock is refused with nothing created, not
  even a staging or `locks/` folder. A stop under a skills root's lock now reports
  `origin-root-unbindable` rather than the set-aside-area reason `locks-dir-changed`. A file or
  symlink refusal carries the same remedy text as a folder ("Move it aside first…", "Nothing was
  restored…"). `restoreClassOf` and `RESTORE_CLASS`, which 6d-ii exported by mistake, are no
  longer exported.
- **Changed**: SMI-6531 -- the park kind `fan-out-overwrite` is replaced by `fan-out-staging`,
  `fan-out-symlink` and `fan-out-backup`, one per caller, so restore can tell Skillsmith's own
  staging and backup folders from a link a user would want back. No park caller is wired to write
  these yet, so no existing record carries the old kind; a record that still does is refused as an
  unknown kind.
- **Added**: SMI-6531 -- A1 step 6d-i: `withParkedAreaLock()` takes lock 1′, the lock a parked area
  is pruned and restored under, at `<stateRoot>/locks/parked-<key>.lock` (`parkedLockPath()`, and
  `parkedLockTarget()` for the name `withFileLock` takes). It runs a callback under the lock and
  returns `{ ok: true, value }`, or `{ ok: false, stop }` when the lock is busy, the state root is
  missing, or the `locks` folder is not a real private folder, or changed or was removed while the
  lock was being taken. A path that is not a lock 1′ file is a `TypeError`, and a request made
  while holding a skills-root lock (1 or 1′) is refused with a `LockOrderError`, both before
  anything is created. The folder is made if absent (mode 0700), bound by identity, and checked
  before the claim, right after it and again on request (`ctx.recheck()`, which throws
  `ParkedLockChanged`). The claim itself is checked by content on an `O_NOFOLLOW | O_NONBLOCK`
  descriptor, so a FIFO, a symlink or an oversized file at the lock path is refused. The third
  check requires a v1 claim naming this process and host; `recheck()` requires the pid, host and
  token it read there. Any other claim stops with `locks-dir-changed` (detail `claim-not-ours`)
  and `fn` never runs. When `locks` is not the bound folder after the claim was taken, the result
  carries `stranded` (on `ok: true` and `ok: false`; `strandedOf(error)` for an error `fn` threw):
  a claim may have been left in the folder that moved away. It names no claim and no certainty.
  Stated residuals (ADR-166 D-0; each needs the user's own account): a claim forged with this
  process's pid and host before the third check; a claim removed before or after it, after which
  another acquisition in this process can take the path and be bound; a claim rewritten in place
  after it, which is reported as `stranded` only if `locks` then moves; a swap reversed before the
  wrapper's last check (`locks` is swapped out during `fn`, the release finds nothing and the
  folder is swapped back), which is not reported and leaves the claim at the live path until
  this process exits. Nothing calls it yet; `skillsmith restore` and `--prune --apply` build on
  it.
- **Added**: SMI-6531 -- A1 step 6c-ii-b: `planPrune()` plans a prune from a `listBackups()`
  listing, a `PruneRequest` and the lock each copy's deletion would hold (`assignLocks()`,
  `parkedLockPath()`). It reads its arguments and touches no filesystem. No selector selects
  nothing; selectors intersect over both stores; `keep` selects only when given, and a `keep` below 1 (or not an integer) is refused with a `TypeError`. A protected tree,
  a tree whose protection is unknown, a mounted copy, a copy with no lock, a copy no deletion job
  can name, and (without `includeKept`) a kept kind are never selected, and each appears in
  `excluded` with its reason. Groups come in ascending bytewise order of the lock path, each with a
  digest a scoped re-plan reproduces. The plan carries no authorization. A live update record's
  `backupDest` now protects that exact tree as its own rule (`backup-dest`). Each parked row now
  carries `protection`, decided by the listing from every root's records and every parked area,
  as a backup's is, so a scope, `--root` or `--client` never changes it; the planner reads it and
  computes none. A backup tree whose sidecar names a root or client other than its area's gets no
  lock. An index-only area of kind `init-rollback`, `agent-uninstall` or `companion-rollback`
  takes lock 1′ of the area, and one of any other recognised parked kind takes lock 1 of the skills
  root holding it, bound read-only, and only
  when discovery found that root (its update records were scanned); in a root nobody scanned the
  lock is unknown and the copy is kept. A row whose protection was never decided reads unknown,
  and the planner selects only on an explicit `unprotected`.
- **Added**: SMI-6531 -- A1 step 6c-ii-a: `listBackups()` lists both stores of set-aside copies
  (update backups and parked copies), unfinished prunes, legacy leftovers and the older MCP backup
  store, and classifies each copy mounted, held, unverified, changed or clean. Sizes are allocated
  bytes, with hard links counted once. `evaluateParkedUsage()` warns per disk over min(1 GB, 5% of
  free space), and also whenever an entry could not be measured or free space could not be read; it
  says "set-aside folders". Both only read. The accounting is one ledger (`accounting` on the
  listing): every name the listing reads in every store and at every level, every store or area
  folder itself, and every path the parked index names gets exactly one verdict. It is measured
  (its bytes on disk), could not be measured (with the reason: refused, unreadable, a symlink where
  a store folder belongs, an index that cannot be read, an index line that cannot be parsed, or a
  size walk that did not finish), or counts for nothing for one of three reasons only: it does not
  exist, it vanished while being listed (proven by listing its folder again; a name that is not
  valid UTF-8 cannot be looked up and is never counted as gone), or it is a legacy leftover (D7).
  Such a verdict covers its own path only, never another path under it. Hidden files and folders
  are measured like anything else. The warning reads the ledger and nothing else, so nothing the
  listing saw, or knows it could not see, can be left out of both. `scope` narrows only what is
  shown: the protection facts and the warning still read every area. `--root` and `--client` count
  what they hide (`excludedByRoot`, `excludedByClient`) from the same ledger rows, anomalies and
  refused areas included. A kept tree's protection is `protected`, `unprotected` or `unknown`. A
  `.skillsmith-staging` that is a symlink is not followed. A static test pins every listing module
  to read-only fs calls, a second checks every import it reaches into a writing module, through any
  depth of calls and every shape of write (named, namespace, callback and `fs.promises` forms,
  computed keys, destructuring, aliases, re-exports), and a third walks every service and CLI module
  the listing reaches for any write the zero-mutation spy cannot see.
- **Changed**: SMI-6531 -- the companion-rollback park caller writes kind `companion-rollback`, not
  `install-rollback`. No caller passed it yet, so no parked copy on disk carries the old kind.
- **Changed**: SMI-6531 -- the prune walker's mount re-check and the listing's classifier share one
  verdict. A copy root that is a symlink is no longer realpath'd for the mount check (a mount on a
  symlink path lands on its target, and the walker removes the link itself), so a dangling link or
  a link to `/` is no longer stopped as mounted. A non-symlink root whose realpath fails is still
  treated as mounted. A path that turns into a symlink between a lister's own check and the mount
  check is now refused instead of followed.
- **Added (internal, no caller yet)**: SMI-6531 -- A1 step 6c-i: ADR-166 D-11's deletion engine
  is ported from the SMI-6676 spike into `src/install/prune.*.ts`. A walker child re-checks one
  approved copy (its file type included), stages it with its sidecar in a private
  `.prune-<16 hex>` directory on the same device, verifies it there (identity, mountinfo, a
  stable-read hash, the sidecar byte-exact), then writes the approved inventory to the staging
  directory, durably and once, before its first delete. Prune deletes only approved entries: every
  delete, on the first run or a resume, must match a row of that inventory by inode and metadata,
  and on a resume by content too. Anything else (a swapped-in, moved-in or recreated entry) is kept
  where it is and reported, and the walk goes on. That includes any entry directly in the staging
  directory that is not prune's own metadata, and any entry that appears in a directory after the
  walk read it. A directory whose identity changed stops the walk instead. A `deleting` marker
  written after the inventory and before the first delete records the run ID and the inventory's
  sha256, and a resume is offered and accepted only when the intent, the marker and the inventory
  agree. A leftover without a valid, bound inventory deletes nothing.
  The walk renames, re-checks and unlinks; it never follows a link, never crosses a mount,
  never renames onto an existing name and never renames anything back. A run removes a directory
  only after renaming it itself, so a resume leaves directories in place and the listing reports
  them for the user to remove. The sidecar goes last, and only once no entry is kept, so a stopped
  walk keeps its restore metadata. A resume re-checks the staging directory against the
  inventory's own record of it and the intent on disk. It also ships the read-only leftover
  inspection, which diffs a leftover against its inventory, and the strict sidecar
  schema for parked copies and backup-area trees; the backup schema is one shared fs-free parser,
  `install/backup-sidecar.strict.ts` (recovery moves onto it in SMI-7214). Nothing in core, the
  CLI or the MCP server calls it, and nothing is exported from the package:
  `doctor backups --prune --apply` wires it in 6c-iii. A static fs boundary test checks every
  `prune*.ts` module and pins the fs calls, their argument shapes and the Node builtins each may
  use.
- **Changed (internal)**: SMI-6531 -- #3226 retro: `prune.leftovers.ts` no longer carries the
  unreachable `staged` branch and `interruptedDelete` field (a leftover that gets an `item` has
  always had its `deleting` marker, so its state is `interrupted-delete`), the unused
  `sameLeafPre` helper is removed from `prune.walk.shared.ts`, and the prune tests' harness drops
  hook fields and actions nothing uses. No behaviour change.
- **Added**: SMI-7201 -- `EmbeddingService` now reports every mock embedding it serves while the
  dev container's Tier-B pair flag (`/run/skillsmith/tier-b-pairs.state`, written at container
  boot when a native package and its JS parent have drifted, or the check could not run) exists:
  one `console.error` per mock vector, naming the flag's state and the remedy, not silenced by
  `SKILLSMITH_QUIET`. A flag that exists but cannot be read counts as `unreadable`, never as
  healthy. Every mock vector, including a deliberately configured fallback (`useFallback: true`),
  is reported, since it is a mock either way. With no flag, behaviour is unchanged. New optional
  `EmbeddingServiceOptions.tierBFlagPath` (the flag's location; for tests).
- **Changed (internal)**: SMI-6531 -- #3213 retro: `skill-recovery.plan.ts` no
  longer re-exports the `PlanOptions` type, which nothing imported from it (it is declared in
  `skill-recovery.types.ts`; the package's public exports are unchanged), and the docblocks of
  `skill-recovery.plan.abandon.ts` and `skill-recovery.plan.actions.ts` now say that no waiver
  reaches `--abandon` and what tables the actions file holds.
- **Fixed**: SMI-6531 -- `planRecovery` now refuses a request carrying `acceptIdentity: true`
  with any action but `apply` and `undo` (`recovery-not-offered`, "--accept-identity applies
  only with --apply or --undo, not --<action>", no paths), before it lists or classifies any
  root, so nothing is changed. Before, `--abandon`, `--park` and `--clean-staging` accepted it
  and planned against an identity-changed class the waiver had rewritten. `executeRecovery`
  refuses a plan whose request carries it for such an action the same way, before binding or
  locking the root. The listing takes no action, so `listRoot` and `listRecovery` no longer
  take `acceptIdentity` (`ListOptions` has no such field), and `ClassifyContext` (what
  `reportOp` classifies with) no longer has it either: a JS caller passing it anyway has no
  effect, and the op is classified as it is. The waiver is now an internal value only
  `planRecovery` and `executeRecovery` make, from the request's flag and an action that takes
  it. The actions it applies to are one exported table, `ACCEPT_IDENTITY_ACTIONS` (with
  `acceptsIdentity`), which the CLI and the refusal hint's identity clause read too.
- **Changed**: SMI-6531 -- #3209 retro: `doctor recovery` refusal hints are now derived from
  what is offered. A refusal's detail ends with a hint computed from the plan table for the
  same class: `offered here: --a or --b` naming every other action offered, then the actions
  offered only with `--unsafe-unverified-owner` under their own clause, or `no other action is
  offered here`; a refusal of `--apply` or `--undo` for an `identity-changed` class (the two
  actions `--accept-identity` is taken with) adds "with --accept-identity this action waives the
  identity check, and its plan is printed before any change" (that flag is named, not computed:
  the listing never reads it), except when the refusal is `recovery-other-user`, which no flag
  gets past. A refusal of `--clean-staging` or `--park` for a verified record now says what that
  action acts on (`--clean-staging`: an op dir with no record; `--park`: an unreadable record).
  No refusal names another action by hand any more,
  so none can name one that refuses (a stray entry used to leave "offered here: --abandon" on a
  row where `--abandon` refused too). `planAction` is a thin wrapper over the hint-free table;
  `RECOVERY_ACTIONS` now lives in `skill-recovery.plan.actions.ts` and is still re-exported
  from `skill-recovery.plan.ts`; `PlanOptions` lives in `skill-recovery.types.ts`. The detail
  text is in the listing digest, so a listing digest taken before upgrading comes back
  `plan-changed` afterwards: list again. There is no change to the `--json` shape, but the text
  of several fields changes: every refused plan's `detail` (the listing's `plans[].detail`,
  and the plan and result an action prints with `--json`), the listing's `digest`, which
  hashes it, and `NoRecordIntent.blocked` for an abort-new intent (`ABORT_NEW_BLOCK`), which
  was "an abort-new intent: --clean-staging finishes it" and is now "its park intent is abort
  cleanup's (kind abort-new)", so `doctor recovery --json`'s `class.intent.blocked` changes
  for those ops.
- **Added**: SMI-6531 -- A1 step 6b-iii: `--abandon` is performed, for a verified record no
  normal recovery action can act on: a moved operation (another root or folder, or a copy),
  one whose trees are the right content in the wrong folders, one whose abandon began (AB),
  "anything else" with a record, and the post-keep S2′ row, the one row it is offered in. Every
  other row refuses it and names the action that runs there. It keeps each of `old/`, `new/`
  and `undone/` still in the folder through `publishTree` as `abandoned-old`,
  `abandoned-new` or `abandoned-undone` (a keep that had started resumes with its own kind), and
  each copy temp of the operation with no sidecar as `partial-copy`, into the backup area of the
  root being scanned, named with the folder's own name; each `abandoned-*` sidecar records the
  folder's identity (`opDirIdentity`), so a copy's abandon in the same area never makes the
  original look abandoned. Then only metadata goes, `record.json` last, and the folder is
  `rmdir`ed, or across devices parked whole behind a `move-source` intent naming the folder
  itself, which `--abandon`, `--apply` and `--undo` finish after a kill. The space block and the
  park-intent precheck run before any change, as for `--apply` and `--undo`. A moved record is
  now checked for consistency (else it is unreadable, for `--park`) and carries the facts the
  plan reads. The `abandoned-*` kinds are kept even when a tree cannot be hashed. The plans of
  `--apply`, `--undo` and `--abandon` now state their finish step for step, every metadata file
  and sync by name, both finishes while a source is still to be kept. An op dir holding an
  entry that is neither a role's tree nor a metadata file doctor adopts (a `.DS_Store`) is now
  refused at plan time by `--abandon`, `--apply` and `--undo`, naming it, with nothing changed
  (`OpFacts.strays`); before, the run kept trees and then stopped `op-not-empty` on every rerun.
  `--abandon` likewise refuses a sidecar temp it would have to unlink but cannot prove is the
  operation's (a P0 temp, or a started R1 or R2), and checks every source's identity before
  its first change. A copy temp's `partial-copy` keep killed after its sidecar and before the
  rename (`KeepGroup.pendingTemp`) is now finished by the resume (`--abandon`, `--apply` or
  `--undo`) with that rename, instead of leaving a sidecar with no tree that no action could
  pass. Only a one-to-one pair is finished: when several sidecars name one copy temp, or one
  names several, every action refuses before any change, naming the ambiguity.
- **Removed (internal)**: SMI-6531 -- `PERFORMED` is gone: every recovery action is
  performed, so the set equalled `RECOVERY_ACTIONS`.
- **Fixed**: SMI-7205 -- a state root deep enough that a park intent passed 4096 bytes no longer
  strands an operation. The cap on `park-intent.json` (`INTENT_CAP`, shared by the writer and
  doctor's reader) is now 64 KiB, as the sidecar's: a path cannot exceed about 4 KiB, and even
  its worst JSON escaping is about 24 KiB, so every real intent fits. `--apply` and `--undo`
  finish a recorded operation, and `--clean-staging` an unrecorded one, under any state root
  instead of refusing `staging-unsafe`. The update's, abort cleanup's and doctor's up-front
  prechecks are unchanged; they now size against the new cap, and their refusal names it, so
  no real path reaches that refusal any more. No released version reads a park intent.
- **Changed**: SMI-6531 -- #3208 retro: where only `--abandon` could act (a moved operation,
  or an "anything else" class with a verified record), the refusal of `--apply` and `--undo`
  now says "only --abandon could act" instead of "only --abandon is offered", since
  `--abandon` can itself refuse (a stray entry, an unprovable temp, an ambiguous partial-copy
  keep). For an "anything else" class with no verified record, `--abandon` refuses too, so
  that refusal says "so no record verifies: --abandon acts only on a verified record"
  instead. The rule that
  names where a pending partial-copy keep finishes (`pendingOf`) lives in one place (the
  pending module) instead of three, and two internal exports nothing imported
  (`ABANDONED_KIND`, `isChangedAfterCopy`) are private. Comments now say that an orphan copy temp named by a pending
  partial-copy keep is finished by its rename. No other behaviour change.
- **Changed**: SMI-6531 -- #3204 retro: the internal `nearestDevice` helper is private to
  `skill-recovery.mark.ts` again (it was never a package export), and the recovery modules'
  comments now describe the park-intent precheck as running on any device. No behaviour change.
- **Added**: SMI-6531 -- A1 step 6b-ii: `--clean-staging` is performed for an operation
  folder with no `record.json`. With a verifying `park-intent.json` it finishes that park
  (`abort-new` with caller `abort-cleanup`, or `move-source` as `--apply` does). Without one it
  keeps `new/` through `publishTree` as `unrecorded-new` (a keep abort cleanup started resumes
  with its own kind), unlinks the provable temps and then `owner.json` last, and `rmdir`s the
  folder; across devices the verified `new/` stays and the folder is parked whole behind a
  `move-source` intent (whose owner is chosen as the Fixed entry below describes). Whether
  `new/` crosses
  devices is decided when the copy runs, so the keep plan's `remaining` lines state both
  finishes, each in the order its executor takes: on one device the temps, `owner.json` and
  the `rmdir`; across devices the unlink of a provable `park-intent.json.tmp` first, then the
  intent, the other temps, `owner.json`, and the park of the whole folder with no `rmdir`. The
  plan for finishing a verifying intent (`--clean-staging`, `--apply`, `--undo`) also names the
  sync of the folder made after its temps or `owner.json` are unlinked. It is offered only when
  `owner.json` names a process on this host that is gone (`probePidAlive`: `EPERM` counts as alive), or with `unsafeUnverifiedOwner`, except
  that a verifying intent with no `owner.json` left needs neither; the owner verdict is in the
  serialized plan, so a change before the lock is `plan-changed`. The provable temps finished
  with an intent (by `--clean-staging`, `--apply` or `--undo`) are named in the plan. An
  entry doctor cannot prove it wrote (a partial temp, an intent that does not verify, `old/`
  without a record, a stray file) refuses with zero mutation, naming it. Nothing is deleted:
  only metadata and the emptied folder go.
- **Fixed**: SMI-6531 -- no path writes a `park-intent.json` that doctor's reader would refuse.
  The intent's bytes are produced in one place and put through the reader's own acceptance
  first (its byte cap, `INTENT_CAP`, shared by the reader and the writer, then the schema
  check): an intent naming the op's own owner (the folder's `owner.json`) is written when the
  reader accepts it, else one naming this process (doctor's own, also used when there is no
  `owner.json`), else nothing (`staging-unsafe`, naming the size). A cross-device `--apply` or
  `--undo` writes its intent naming doctor's own process, whatever `owner.json` holds. The same
  check, on
  the worst case of the intent (the longest kept name and the longest identity), runs before
  the first mutation of doctor's `--apply`/`--undo` and `--clean-staging` (whenever they keep
  a tree) and of abort cleanup (whenever the staged folder will be parked or kept), on any
  device: a bind mount of one filesystem shares `st_dev` yet its rename fails `EXDEV`, so no
  device check can rule a park intent out. Doctor's refusal says "could be up to N bytes"
  (the worst case), "nothing was changed", and its remedy: for `--clean-staging`, run it
  again with `--state-root` naming a state directory with a shorter path; for `--apply` and
  `--undo`, none (the record fixes the backup area). `swapInPlace` runs it before it makes
  its operation folder, on any device, for both intents an update could write (its step-13
  `move-source` and abort cleanup's `abort-new`): an update whose state root is too deep is
  refused `staging-unsafe` (since SMI-7205's 64 KiB cap, no real path reaches this), `staged: 'none'`, "the update was not started", with no
  operation folder, record, backup or manifest change. It cannot wait to learn whether the
  backup crosses devices: that is known only from `EXDEV`, after the commit. The update's
  process owner is read once, so `owner.json`, `record.json` and the intent name one host. A
  move-source intent under the state root `/` now resolves its target instead of being
  blocked.
- **Changed**: SMI-6531 -- A1 step 6b-ii (O1): the swap writes `client`, `scope`, `dirName`,
  `manifestKey` and `stateRoot` into `owner.json`, and an `abort-new` park intent carries them
  as schema 2 (schema 1 is still accepted; `move-source` intents stay schema 1). Doctor uses
  them as routing hints only, validated all or nothing (`scope` against `InstallScope`,
  `global` or `workspace`), else the client-`none` layout. A `move-source` intent's park takes
  its scope from `owner.json`'s attribution only when that attribution names the same client,
  state root and folder as the intent's own target, else `none`. A
  `--park` of an unreadable record now names the attributed client. `CLIENT_IDS` and
  `PARKED_INDEX_FILE` are defined in modules with no filesystem import (still re-exported from
  their old homes), so the classifier can resolve the attribution.
- **Changed**: SMI-6531 -- A1 step 6b-ii: `UpdateTarget.scope` and
  `BuildUpdateTargetInput.scope` are typed `InstallScope`.

- **Added**: SMI-6531 -- A1 step 6b-i: `planRecovery` and `executeRecovery` (now in
  `skill-recovery.exec.ts`) take any of the five recovery actions. Targeting is shared: an
  empty target operation folder is removed with one `rmdir` by any action, and
  `already-parked` is report-only for all of them. `--park` is performed: for an `unreadable`
  record whose folder was listed, the classifier also reads each entry's `lstat` and the
  folder's tree hash (the park guard's own walk), so the plan states what moves and the
  re-plan under lock 1 covers it. `--park` is offered only when that hash can be computed and
  the folder's uid is the effective uid (else `recovery-other-user`); a folder whose own
  `lstat` or listing failed, or that the walk cannot read (a persistent `EIO`, a FIFO, socket
  or device), is refused at plan time with nothing changed, naming the walk's reason, path and
  errno. The park runs through `parkOpFromStaging` as caller `doctor-park`, kind
  `unreadable-record`; a hash failure between the check and the park ends `stopped/bind-failed`
  (the gate) or `stopped/guard-unreadable` (the park's own walk) with nothing moved. O1's reader
  (`skill-recovery.attribution.ts`) validates an operation folder's attribution all or nothing
  and otherwise uses the client `none` layout, which supplies `--park`'s client and parked-index
  path. A folder entry whose own `lstat` failed is refused the same way, naming it. A `--park`
  that stops reports whether the folder is still where it was (`opDir.stillThere`) instead of
  saying the record is gone.

- **Changed**: SMI-6531 -- A1 step 6b-i: the write path's refusal for a record this user may
  not open (`EACCES`/`EPERM`) now says it is another user's update and to run
  `skillsmith doctor recovery` as that user, instead of naming `--park`, which doctor refuses
  there; when several kinds of record block the root, each is named. `remediationFor` maps
  `recovery-record-unreadable` to `doctor recovery` with action `park` (was `fix-permissions`),
  or with no action for an `EACCES`/`EPERM` errno (another user's update), `recovery-conflict`
  to action `undo`, and `recovery-ambiguous` to `doctor recovery` with `pickRoot` (`--root`); the `'quarantine'`
  action literal is renamed `'park'`.

- **Internal**: SMI-6531 -- #3198 retro: `skill-update.owner.ts`'s header no longer claims A2
  fills `plan.identityMismatch` from `manifestKeyOwner` (nothing produces it yet), and the step 7b
  entry below says which `installPath` errors are `manifest-key-conflict` and which are
  `probe-failed`. No behaviour change.

- **Added**: SMI-6531 -- A1 step 7b: the in-place update of an existing tracked skill folder,
  as a library with no production caller yet (`update` still calls `install()` until A1 step 9).
  `buildUpdateTarget` binds the folder `update` diffed: its native real path must be a directory
  directly inside the skills root's real path and on the same device, the manifest key comes
  from the folder's own name (never the upstream name), a folder with no entry is refused
  `untracked`, an entry whose `installPath` is invalid, relative, absent on disk or names another
  folder is refused `manifest-key-conflict` (§4.3 row 4, taken from A2's own code; any other
  error resolving it is `probe-failed`), and a key
  that does not own the folder (another key records it, by the
  `installPath`, earliest `installedAt`, then smallest-key rule) is refused `identity-mismatch`
  naming the owner (`manifestKeyOwner`). `planSkillUpdate` fetches and scans SKILL.md and the
  optional files through `install()`'s own pipeline, with the optimizer off, and plans a write
  set of only the files whose bytes differ, each a modify or a create; nothing is ever removed,
  and a symlink, directory, FIFO or hard link at a write-set path is refused
  `unsupported-entry`. The new manifest entry is computed once, at plan time: the version, the
  update time, the SKILL.md hashes, and a hash for every fetched optional file merged into the
  existing `fileHashes`; every other field is kept. `updateInPlace` runs the swap through the
  real manifest port with the plan's sealed entries and bytes, and when the backup publish stops
  on a full state root its result names the command that finishes the update (`next`:
  `skillsmith doctor recovery --apply <opId>`). `SkillInstallationService.updateInPlace`
  delegates to it.

- **Internal**: SMI-6531 -- `install()`'s fetch-and-scan pipeline moved to
  `skill-installation.fetch-scan.ts`, so the in-place update planner runs the same trust-tier,
  skip-scan, scan and confirmation gates. No behaviour change to `install()`.

- **Internal**: SMI-6531 -- the update-target gate's §4.3 row 4 checks are extracted unchanged as
  `entryInstallPathVerdict`, `resolvedPathVerdict` and `rowFourReason`, which both the gate and
  the in-place update's target builder call. No behaviour change to the gate.

- **Internal**: SMI-6531 -- `skill-swap.xdev.ts`'s header now states the full `sourceUnchanged`
  rule for a full-device keep (`ENOSPC` or `EDQUOT`): the source still matches its sidecar and
  the kept temp is a subset of it. No behaviour change.

- **Internal**: SMI-6531 -- three doc comments on the space checks (`skill-recovery.mark.ts`,
  `skill-swap.space.ts`, `skill-swap.xdev.ts`) are rewrapped to the 100-character width. No
  behaviour change.

- **Fixed**: SMI-6531 -- the `state-root-full` message no longer names `skillsmith doctor backups
  --prune`, which is not available yet (it arrives in A1 step 6c). The space check states the
  shortfall (the device, the free space, the space needed) and says to free space on the state
  directory's device by hand. It names no next step, because six callers reach it (the update's
  backup and undo, abort cleanup, and doctor's resume, run and cross-device moves) and each has
  its own: the update has already installed the new tree and kept its record, so it is not
  rerunnable (`recovery-pending`). Before it changes anything, `doctor recovery --apply`/`--undo`
  checks that its copies will fit; when they won't, it refuses with nothing changed and adds
  "then run this command again". A copy that still runs out of space later stops with the record
  kept, and doctor prints that the same command resumes it. Its plan note states the facts only,
  since the read-only listing shows it too.

- **Added**: SMI-6531 -- A1 step 6a-iii: `skillsmith doctor recovery --apply <opId>` and
  `--undo <opId>` are supported, on one device and across devices. With the backup area on
  another device, each keep copies the folder, verifies the copy against the source, and only
  then counts it as kept; the verified source stays in the operation folder, which is set aside
  whole once its metadata is removed (the parked copy is reported). A run stopped anywhere in a
  copy is resumed by the same command: a copy that does not match is kept as `partial-copy`,
  never removed, and the copy starts again. When doctor's copies clearly won't fit, it refuses
  `state-root-full` before changing anything, telling the user to free space on the state
  directory's device and run the command again (the prune command, `skillsmith doctor backups
  --prune`, is not available yet). A copy that still runs out of space later stops
  `state-root-full` with the record kept, and the same command resumes it; an interrupted copy's
  temp is first kept as `partial-copy`, so a stop there has kept it. When doctor's own copy runs
  out of space, the update's record is marked with where, as the update itself does. If setting
  the folder aside does not finish, the result says so with `removal-not-done`. No folder is
  removed. A run killed after the record was removed is finished by the same command: an
  operation folder with no record whose `park-intent.json` verifies is set aside as the intent
  says. One already set aside is only reported (`already-parked`: doctor takes no action and
  neither verifies nor syncs that copy), in the listing too. An opId that is an operation folder
  in one root and set aside in another is `recovery-ambiguous`; `--root` picks one. A set-aside
  copy together with a skills root whose staging cannot be read safely (unsafe staging) is also
  `recovery-ambiguous` and exits 1. A
  `move-source` park intent now also names its verified copy (`backupPath`).

- **Internal**: SMI-6531 -- A1 step 6a-ii: internal groundwork for `skillsmith doctor
  recovery`, which 6a-iii (above) makes a supported command. Core can now finish or undo, on one
  device, an update a crash left: it plans without a lock, then takes the root's write lock,
  reads everything again and changes nothing if any of it differs. It removes no folder, only its
  own metadata files (each checked by identity and bytes first) and the emptied operation folder.
  Records on another device, or marked full-device, were refused at that step (6a-iii above
  lifts it). The audit record is appended only if the journal holds none for the operation; a
  journal it cannot extend is reported, not fatal.

- **Internal**: SMI-6531 -- A1 step 6a-ii: the update's manifest commit moved to
  `skill-swap.commit.ts`, shared with that groundwork. A failure inside the manifest lock (an
  unreadable manifest, or the lock not acquired) now stops `manifest-write-failed` naming the
  cause, instead of `write-failed`; the record is kept either way. The update remediation data
  for a moved record and for a changed identity now points to `doctor recovery` instead of the
  manifest reconcile tool. No command calls any of this yet.

- **Added**: SMI-6531 -- A1 step 6a-i: the read-only half of `skillsmith doctor recovery`, in
  core. It finds every skills root (the nine client roots, the workspace roots from the current
  directory, every root the manifest names, and any extra `--root`), counting a root reached by
  two paths once and creating nothing, not even a missing root or its staging folder. For each
  operation folder an unfinished update left, it says what state the update stopped in (not
  swapped, between the two renames, swapped, committed, mid-undo, an abandon begun, a record that
  cannot be trusted, a root or folder that has moved, a copy where the original folder was, or
  none of these), how far each kept copy got, and what each repair would do to the old folder, the
  new folder and the manifest. No repair removes a folder: each ends installed, kept or untouched.
  It also lists leftover clock-check probes and each root's write lock. A repair of an update
  another user started is refused, whatever its state. Everything the listing
  reads goes through one reader, and a hash of what it read is kept with the plan, so a later
  step can tell that anything changed. Nothing runs a repair yet.

- **Changed**: SMI-6531 -- A1 step 6a-i: the update record (`record.json`, schema 1) now also
  names the kind of operation, the install scope and the skill folder's name, and a record
  without them is unreadable. No record written by a released version exists. `swapInPlace` now
  refuses an input whose state root is not the folder holding its manifest, or whose folder name
  is not the name of its path, before it writes anything. The refusal a write gives for a record
  naming another skills root now points to `skillsmith doctor recovery`, not to `--park`.

- **Added**: SMI-6531 -- A1 step 7a: `createManifestPort`, the manifest commit the in-place update
  and doctor share. Under the manifest lock it classifies an entry as planned, updated or changed,
  and writes only that one entry, refusing with `ManifestEntryChanged` if it changed since the plan.
  Entries are compared in a canonical form (keys sorted at every depth, arrays in order, `null`
  distinct from absent), and an update may write only five fields. The swap's commit now re-hashes
  the new folder before taking the manifest lock, so the lock's hold no longer grows with the size
  of the skill. An undo after a failed manifest check now also drops the `live-folder-changed`
  warning, since the edit it named moved to the kept copy. No command calls this yet.

- **Changed**: SMI-6531 -- PR #3165 retro: the update probe's record-check docs name every error
  case, and the full-device marker test checks that its trigger fired. No behaviour change.

- **Fixed**: SMI-6531 -- PR #3164 retro: when the skills root is a symlink, the update probe's
  record check now reports a staging failure under the root as given, not under where the link
  points, as the probe's error rules require. A test pins that the full-device marker's rewrite
  starts from the record step 5 sealed. No caller uses the probe or `swapInPlace` yet.

- **Fixed**: SMI-6531 -- PR #3162 retro: the update probe's record check now returns the path that
  failed, so a staging folder that can't be listed is reported against that folder, not the skill.
  The probe also asks the check when a skill folder's own presence check fails, so a crashed update
  reads `recovery-pending` there too, as the write does. `swapInPlace` now serializes its record
  once and runs the record scan's own checks on those exact bytes before writing them, and the
  full-device marker's rewrite does the same: a record that would be refused (an entry JSON drops,
  a record over 1 MiB, an entry whose JSON changes between calls) or that can't be serialized (a
  cycle, a `BigInt`) is `write-failed` instead, since the scan would read it as unreadable and
  block every skill in the root (`null` means no entry). A value JSON changes inside an entry, such
  as a nested `undefined`, is recorded as JSON writes it (UD47). Neither the probe nor
  `swapInPlace` has a caller yet.

- **Added**: SMI-6531 A1 step 5 -- the record scan. Before every update, under the skills root's
  write lock, `swapInPlace` reads the record each unfinished update left in
  `.skillsmith-staging/`. A record that names the skill refuses the update with `recovery-pending`;
  other skills in the root are unaffected. A record that can't be verified (unreadable, not a
  regular file, over 1 MiB, not valid JSON, the wrong shape, a hash that doesn't match, in the wrong
  op folder, or naming another skills root) refuses every update in that root with
  `recovery-record-unreadable`, naming `skillsmith doctor recovery --park <opId>`. A FIFO in a
  record's place is rejected without blocking. Both refusals carry the blocking opIds as
  `blockedBy`. The scan changes nothing; the refused update's own staged copy is cleaned up as any
  other abort, and an update whose build fails runs the same scan in that cleanup, so a crash that
  left the folder missing reports `recovery-pending`. The update probe uses the same scan: a folder
  a record names is `recovery-pending` whether it exists or not, a staging folder that can't be
  listed is `probe-failed`, and `unreadableStagingRecords` returns a root's unreadable opIds. No
  caller uses `swapInPlace` or the probe yet.

- **Changed**: SMI-6531 -- removes six unused re-exports left by step 4c's file splits:
  `rootKeyOf`, `warnForeignChange` and `PublishKind` from `skill-swap.publish.ts`, `NotDone` from
  `skill-swap.abort.ts`, and `PRUNE_COMMAND` and `SPACE_MARGIN_BYTES` from `skill-swap.xdev.ts`.
  Every caller already imports them from the module that defines them. No behaviour change.

- **Added**: SMI-6531 A1 step 4c -- `swapInPlace` now backs up across devices when the state root is
  on another filesystem. It first estimates the space the copy needs and refuses with
  `state-root-full` (stating the shortfall and telling the user to free space on the state
  directory's device; the prune command is not available yet) when it clearly won't fit. It
  copies the old folder into a temp, verifies the copy against the source by tree hash, keeps a copy
  that doesn't match as `partial-copy` and copies once more, then moves the verified copy into
  place. The source is never removed: the operation's staging folder is parked whole, with a park
  intent first, and the update names both the backup and the extra copy. The same path serves abort
  cleanup's and the undo's keeps. A cross-device move that stops on ENOSPC or EDQUOT, at any stage
  including the sync after the final rename, records the cause, stage, area, opId and destination in
  the update's kept `record.json`. The next update's record scan refuses while that record exists;
  only doctor derives the leftovers, as the backup-area entries named for that opId. The block and
  inode estimate is only a first-attempt filter. The park now syncs `.skillsmith-parked` and its
  parent before its rename (a failure moves nothing), and the update syncs the landing folder and
  then the staging folder after it; a park that can't be synced is reported held. A sidecar rewrite
  syncs the backup area before each unlink, and any failure after the update record is removed is
  reported as a removal not done, with the `doctor recovery --clean-staging` command. No caller uses
  `swapInPlace` yet.

- **Security**: SMI-7168 -- `zod` moves from 4.2.1 to 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5
  (memory exhaustion when validating oversized constrained collections). Same major, so no code
  change.

- **Added**: SMI-6531 A1 step 4b -- `swapInPlace` now cleans up after an abort before the swap, and
  removes nothing. An unchanged staged copy is parked whole with its op directory. Before the
  park it writes a durable `park-intent.json`, which a later `doctor` step will use to finish a
  park interrupted by a crash, and takes the guard hash after the metadata is gone. A failed or
  changed build is kept in the backup area as `failed-build`, `edited-new` or `unrecorded-new`. An
  update that found the skills root busy waits once more for the lock before it gives up. A park
  that doesn't finish reports `removal-not-done` with the reason: the copy either stays in staging
  or, if it changed while being moved, is held at its parked path. No caller uses `swapInPlace`
  yet.

- **Changed**: SMI-6531 -- `swapInPlace`'s `journal-append-failed` detail now says the record may
  already be in the journal, since a directory sync can fail after the record is written and
  synced. A hard-link undo restore is traced as `link`, not `create`. `journal/types.ts` documents
  each record field for both writers: the apply tools and `skillsmith update`.

- **Added**: SMI-6531 A1 step 4a -- `swapInPlace` (`services/skill-swap.ts`), the update's staged
  swap on one device. It builds the new folder in `.skillsmith-staging/<opId>/`, refuses the build
  if the live folder changed since planning, writes a durable `record.json`, swaps the two folders
  with two renames and the directory syncs between them, checks both identities, and commits the
  manifest through a caller-supplied port. The old folder becomes the backup, moved whole with its
  sidecar published first. A swap that has to be undone keeps both folders: the new one as
  `undone`, or as `conflict` when it changed while live. A foreign symlink or file put back at the
  skill path is recreated with `symlink` or `link`, which never replace anything. Foreign edits
  are kept and reported (`backup-holds-foreign-change`, `live-folder-changed`). An abort before
  the first rename leaves the staged copy in place for doctor. Also `ensureSkillsRoot`
  (`services/skill-root.ensure.ts`), which creates an absent skills root and its missing parents
  one level at a time with each parent's mode. A journal append now syncs the journal directory when
  it creates the journal file, and the parent of each directory its `mkdir` creates. No caller uses
  `swapInPlace` yet.

- **Fixed**: SMI-6531 -- journal appends from two processes at once (two MCP servers, for
  example) could both chain to the same previous record and fork the journal's hash chain. Every
  append now runs under a cross-process lock, `journal.jsonl.lock` beside the journal (lock 5 in
  the lock order). A lock that cannot be taken rejects the append. The apply tools log that and
  carry on, and they now register their session undo even when the append fails, so `undo_apply`
  still reaches the change.

- **Added**: SMI-6531 A1 step 3 -- `treeHashOf`, `copyTreeNoFollow` and `claimPublish`
  (`services/skill-tree.ts`), the tree primitives the update write path builds on. `treeHashOf` is
  the one tree hash over the no-follow walk, and a FIFO, socket or device makes the folder
  `unsupported-entry`. `copyTreeNoFollow` copies a skill folder without following a link it can
  see: every entry is typed by `lstat`, an opened file must be the inode the walk typed, a
  directory must keep its identity from before its names are read until after its children are
  typed, and a symlink must still be the link the walk typed after its text is read and is
  recreated verbatim, with modes kept. A single swap is refused and nothing is copied from the
  swapped path; the reason is `changed-during-copy` when a check saw the change and otherwise
  `unreadable` with its errno. A double swap timed around those checks can still read outside
  bytes, and the update's own hash of the copy keeps that build from being published. The copy
  removes nothing on failure. `claimPublish` claims the target with `mkdir`, then renames the
  staged folder over that empty claim, and leaves the claim for recovery if the rename fails. No
  caller uses them yet.

- **Changed**: SMI-6531 -- the tree hash (`install/tree-hash.ts`) leaves out a directory's size and
  a symlink's mode. On Linux a directory that once held many entries reports a larger size than a
  fresh copy with the same contents, and on macOS a symlink's mode follows the creating process's
  umask, so either made a faithful copy hash differently from its source. No stored hash is
  affected: the park writes one into its sidecar, but no shipped code calls the park yet.

- **Fixed**: SMI-7148 -- closes two windows: a release of an owned lock deleting another process's
  lock, and a release reporting "released" while `doctor locks --release` has its lock set aside
  (which then put the lock back with nobody left to release it). Other ways a lock can be orphaned
  remain; the residuals are listed in `config/lock-doctor.ts`. The release of a
  main lock (`releaseOwned`, now in `config/owned-lock.release.ts`) takes `<lock>.reclaim`, the lock
  automatic reclaim and `doctor locks` already take, before it checks that the claim is still ours
  and unlinks it, so nothing can replace or move the lock between that check and the unlink. Before,
  a lock reclaimed from a holder that only looked dead (its pid seen from another PID namespace, or a
  `doctor locks --release --unsafe-unverified-owner`) and then re-acquired by someone else was
  unlinked by the original holder's release with no warning; and a holder that released while
  doctor had its lock set aside returned "released" while doctor then put the lock back with a live
  pid and a token nobody holds. Release waits up to 500 ms (`RECLAIM_LOCK_TIMEOUT_MS`) for
  `.reclaim`, synchronously; if it is still held (in practice an orphan left by a crash) or cannot be
  created (`ENOSPC`, `EDQUOT`, `EACCES`), release removes nothing, never takes over the leftover
  `.reclaim`, returns `false` and warns `lock_release_reclaim_unavailable` or
  `lock_release_reclaim_failed`, and the lock stays with this process until it exits (when the
  lock's folder is gone, the latter says there is nothing to release); remove an orphaned
  `.reclaim` with `skillsmith doctor locks --release <lock>.reclaim` if it is one of the locks
  doctor lists (the manifest lock's), otherwise by hand after checking no Skillsmith process is
  running; the warning names the one that applies. A failed write of a claim's temp file no longer
  leaves a `.tmp` file behind, and a failed removal of that temp file is now warned
  (`lock_temp_cleanup_failed`). `releaseOwned` and `releaseClaimFile` now never throw, as their
  callers' `finally` blocks assume: a throw while reading a claim (for example from closing its
  descriptor) warns `lock_release_failed`, removes nothing and returns `false`; a throw from the
  main release still lets the `.reclaim` guard be released, and a throw from the guard's release
  warns `lock_release_guard_failed` and keeps the main lock's answer. An
  orphaned `.reclaim` therefore now stops releases of that lock as well as reclaims. The reclaim
  lock's own release (`releaseClaimFile`) is unguarded and still reads then unlinks: a person
  running `doctor locks --release <lock>.reclaim --unsafe-unverified-owner` against a LIVE guard can
  remove it while its holder is releasing it, and if another process creates a new guard in that
  moment, the holder's unlink deletes the new one (reachable only through that unsafe override; doctor
  accepts only the manifest lock's `.reclaim` today). A person deleting a lock file
  by hand still bypasses every lock.
- **Added**: SMI-6531 (A1 step 2) -- lock 1, the per-skills-root write lock
  (`services/skill-write-lock.ts`, A1 plan §3.2, §3.3). `bindSkillsRoot(skillsDir)` runs outside any
  lock: it resolves R (native `realpath`), binds R's identity (the existing `BoundIdentity`, file
  type included), and creates or verifies `<R>/.skillsmith-staging/` with R's permission bits
  (sticky and setgid included), binding that too; a missing or non-directory R is `root-unsafe`, a
  symlink or non-directory at ST is `staging-unsafe`, and the sync of R after creating ST is
  recorded (`unsupported` accepted, any other failure stops the write with `staging-unsafe` and
  `path` = R, not ST). `staging-unsafe` is also raised for a mode that exposes more than R allows, a
  failed mkdir, lstat, open or fstat of ST, a chmod of ST failing with an errno other than `EPERM`,
  `ENOTSUP` or `EROFS`, an ST that is not a usable directory (not ours,
  or changed while it was being made), a realpath of ST that cannot be resolved or differs from ST,
  and ST swapped while it was bound. `withSkillWriteLock(binding, label, fn, options?)` takes `<R>/.skillsmith-writes.lock` (`withFileLock`, rank `'1'`), binds the
  lock file, re-verifies what was bound before requesting the lock and again under it, and runs
  `fn(ctx)`. The check before the lock refuses a root swapped before the call, so no lock file is
  created in the replacement; Node has no openat-style relative create, so a swap after that check
  still gets a lock file created by path; the check under the lock refuses it before `fn` runs, and
  the release then removes that lock file again, leaving nothing of ours in the replacement root.
  `ctx.check(scope?)`
  re-verifies R, ST, the lock file and optional operation-directory and backup-area components, and
  throws `SkillWriteStop` when one is not the one that was bound. `withSkillWriteLock` returns
  `{ ok: true, value }` when `fn` completes, or `{ ok: false, stop }` when a `SkillWriteStop` ends
  it, where `stop.code` is `busy` (lock 1's wait
  ran out; `stop.reason` and `stop.detail` keep owned-lock's reason and remedy, except that another
  user's unreadable claim gets a retry-later message that says not to remove it), `root-changed`,
  `staging-unsafe`, `backup-unsafe` or `root-unsafe`; anything else `fn` throws, `LockOrderError` and
  a `StuckLockError` from a lock `fn` took itself included, propagates, never as `busy`. `bindSkillsRoot`
  returns the staging directory's `warnings: string[]` (see SMI-7149 below) on the binding, and every
  `withSkillWriteLock` result (ok or refused) carries them as `warnings` (absent when empty); a
  staging directory that exposes more than the root allows (see SMI-7149 below) is `staging-unsafe`.
  Exported with `SkillWriteStop`,
  `checkSkillsRootBinding` and `skillsRootLockPaths(root)` (the lock file and its reclaim lock; the
  `doctor locks` wiring and skills-root discovery come in step 6). Not built here: creating an absent
  root, the operation directory and its record, the backup-area binding, routing the existing writers
  through lock 1.
- **Added**: SMI-6531 (A1 step 2) -- the staging `.gitignore` hint. Computed by
  `stagingGitignoreHint` only for the run whose `mkdir` created `.skillsmith-staging/`, and only
  after lock 1 is released; returned as `gitignoreHint` on the result. It suggests
  `.skillsmith-writes.lock*` and `.skillsmith-staging/`, and is shown when the lock file, its
  `.reclaim` lock or the staging directory would not be ignored. The `git check-ignore` calls are
  hardened: `git -c core.fsmonitor=false`, every environment variable whose upper-cased name starts
  with `GIT_` dropped from the child's environment (redirects such as `GIT_DIR`, `GIT_CONFIG*`,
  `GIT_EXEC_PATH`, `GIT_TRACE*`, and Windows-cased spellings), except `GIT_CEILING_DIRECTORIES` (in any
  case), which is kept because it only narrows repository discovery; stderr captured, a 5 s timeout. Skillsmith edits no git file. `parkedAreaGitignoreHint` and the
  hint constants are exported too.
- **Added**: `FileLockOptions.waitWhileUnreadable`: keep waiting while the claim cannot be read
  (`open` fails `EACCES` or `EPERM`), then end `unreclaimable_unparseable` at the deadline. Lock 1 uses
  it, because another user's claim is mode 0600. A claim that opens but does not parse is still
  refused at once, and every other caller is unchanged. So is a claim this user owns but cannot read
  (mode 000, an ACL, a sandbox; the owner is read with `lstat`): no other user's writer will release
  it, so it is refused at once with owned-lock's own remedy rather than waited on. If the claim is
  released between owned-lock's `EACCES` and the re-probe (`ENOENT`), or the process is out of
  descriptors (`EMFILE`, `ENFILE`), the wait retries instead of failing at once; if the claim was
  another user's unreadable one on any earlier probe, the final refusal still says so (do not remove
  the lock file), whichever kind of probe came last.
- **Fixed**: SMI-7149 -- the parked area (`.skillsmith-parked/`) and the new staging directory are
  now given their parent's permission bits, sticky and setgid included, whatever the umask, and the
  result is verified: a widening is refused, and a narrower result (a filesystem that refuses
  `chmod`, a kernel that drops setgid) is reported as a warning. On a platform with no no-follow
  open (Windows) the bits are neither applied nor verified, and a warning says so. A
  `mkdir` with a mode loses them under umask 022, so the area was `0755` under a `1777` root and
  another user's park failed. Both use one new helper, `mkdirWithParentBits` (`mkdir`, `lstat`, then
  `fchmod` on a descriptor opened `O_DIRECTORY | O_NOFOLLOW` and checked against that `lstat`, never a
  `chmod` by path, then a re-check). The directory is made with owner read, write and execute added
  (`want | 0o700`), so a parent whose owner lacks read (`0333`) still gives a directory this process
  can open; the `fchmod` then sets exactly the parent's bits. After the `fchmod` (or its refusal) the
  actual mode is read back from the descriptor and judged by `mkdir-parent-bits.policy.ts` (on a
  platform without a no-follow open it is read from the final `lstat` and recorded, not judged). The
  promise is PARITY with the parent:
  the directory never gives other users more access, through the mode bits seen through the parent,
  than the parent does. ACLs, bind mounts and other aliases are not modelled, the same as for the
  parent's own files. A class REACHES the directory through the parent: other when the parent gives
  other execute, group when it gives group OR other execute (a member of the directory's group
  traverses the parent through its other execute bit, and the directory's group can differ from the
  parent's). Only a reaching class is judged, and owner and setuid bits never are. The call fails
  (`mode-unsafe`, with `wanted`, `actual` and the `reasons`; there is no `remedy` and the message
  prints no command, because one to copy could run after a swap for a symlink, which `chmod`
  follows) when a reaching class has a read, write or execute bit the parent does not give it, or
  when the directory lost the parent's sticky bit and a reaching class can write to it.
  `ensureParkedRoot` reports that as `trash-mode-unsafe` with a `modeProblem` (both modes, reasons,
  one sentence; `park()` carries it too, typed on `ParkResult`), `bindSkillsRoot` as `staging-unsafe`
  with the same sentence. Any other difference that matters (setgid dropped by the kernel or ADDED,
  which grants no access by itself; a reaching class with fewer bits because the filesystem refused
  `chmod`; a sticky bit lost with no reaching writer; a sticky bit added) is a different directory:
  the call succeeds, the cause is recorded on the result
  (`bitsApplied`, `stagingBits`; `not-applied` carries the actual mode), and `warnings: string[]`
  (on `mkdirWithParentBits`, `ensureParkedRoot`, `SkillsRootBinding` and `withSkillWriteLock`)
  holds at most one sentence naming those differences and the reason; on a platform with no
  no-follow open it always holds one saying the bits could not be verified. `bitsApplied` records
  what the call did, not whether the bits match: a directory this call did not make reports
  `not-applied` with reason `existing-directory` (`no-nofollow-open` on a platform with no
  no-follow open, whether or not the call made it); `stagingCreated` says whether a bind made ST. `BitsApplied` and `DirSyncOutcome` are exported as types. A difference only in a class the parent does not let
  through, or in owner bits, is exact and says nothing (a root tightened to `0700` after a `0755`
  staging directory was made does not refuse it). A platform with no no-follow open (Windows) is never
  judged on mode, for a new or an existing directory: the actual mode is recorded and a warning says
  the bits could not be verified. A
  failing `fstat` is a `fstat` failure with its errno rather than a throw, and a failing `close` of the
  read-only directory descriptor is ignored. A crash between the `mkdir` and the `fchmod` leaves the
  permission bits `(want | 0o700) & ~umask`, owner rwx among them; whether sticky and setgid survive
  depends on the platform (macOS `mkdir` drops them, Linux keeps sticky and inherits setgid). An
  EXISTING directory (staging, the parked area), whoever owns it, is judged by the same policy,
  though it is never changed: one the policy refuses (a planted one, or one left behind by a call
  that refused it) is refused every time until its permissions are fixed or it is removed; a
  directory the policy accepts is accepted. The mode check is not a boundary against the directory's
  owner, who can `chmod` after the check; the identity checks protect the contents. The platform
  exemption's test seam is a module-level `setNoFollowConstantsForTests` (vitest only), not a
  parameter, so no argument to `mkdirWithParentBits` can switch it on.
  `park()`'s result carries the parked area's `warnings` (absent when there are none). The directory `fsync` is now shared (`install/dir-sync.ts`); the manifest's behaviour
  (silent for an unsupported filesystem, a warning for any other failure) is unchanged.
- **Changed (breaking)**: SMI-6531 (A1 step 1) -- `withFileLock(target, label, fn, options)` now
  requires its fourth argument, with a `rank`: `1`, `1′`, `2a`, `2b`, `3`, `4`, or `'unordered'` for a
  lock outside the order table. Migrate a three-argument call by adding
  `{ rank: 'unordered' }`, or the lock's rank from A1 plan §3.2. The rank is required, not defaulted:
  the type requires it, and a missing or unknown rank rejects at runtime with a `TypeError` naming
  the allowed values. `acquireOwnedLock`'s release now returns a
  boolean (true once the lock is shown gone or someone else's); a caller typed `() => void` is
  unaffected.
- **Added**: SMI-6531 (A1 step 1) -- a lock-order tracker (`config/lock-tracker.ts`, plan §3.2),
  exported with `LockOrderError`, `LockOrder`, `LockRank` and `assertSkillWriteLockNotHeld`. An
  `AsyncLocalStorage` records the locks a context holds, and a request that re-enters
  one, takes a second skills-root lock, ranks below or equal to one already held, or is made while
  lock 4 is held rejects with `LockOrderError` before any wait. The tracker stops counting a lock
  only once it is shown gone or someone else's, even for work it left running; a release that
  failed, or whose claim can't be shown to be someone else's while a file remains (unreadable, or a
  legacy claim naming this process; the new `lock_release_unverified` warning), keeps counting,
  since the file may still be ours. A lock is identified by its lock file's real path (symlinks resolved before `..`; the
  final name's case folded where the OS folds it, once the lock file exists). The manifest lock is rank 3, fan-out's destination and link-manifest locks 2a and 2b (the
  destination lock checks before its in-process queue), the parked index 4. A manifest update
  callback that requests a lock or starts async work while it runs (a promise, timer, microtask,
  immediate, nextTick or async fs call) is refused; a callback-style crypto or dns call
  (`randomBytes(n, cb)`, `dns.lookup`), any other native request type outside the watched set, and a
  listener added to an existing emitter or stream are not detected. `assertSkillWriteLockNotHeld(label)`
  throws when a skills-root lock is held; the install fetch and scan helpers, including the main
  SKILL.md scan, call it on entry. A `LockOrderError` is never masked: lookup and fetch callers
  rethrow it, and `install()` reports it as an `UNKNOWN` failure carrying the refusal message
  rather than `FETCH_FAILED` or an internal error.
- **Fixed**: SMI-7143 -- `releaseLock` and `inspectLock` (PR #3123 retro): a read that fails after
  the lock is opened (a directory or FIFO swapped in) is now `unparseable` instead of a throw, and
  owned-lock's reclaim and `doctor locks` share one liveness probe, `probePidAlive`
  (`owned-lock.claim.ts`), so the two rules can't drift apart. Owned-lock's reclaim decisions are
  unchanged for every pid with the real `process.kill` (an injected probe that answers `ESRCH`
  for an unsafe-integer pid no longer reads it as dead). A pid that `kill` rejects without an
  errno (above int32) is now reported as not probed, not as alive. `releaseLock` gains an internal test
  seam after the move aside.
- **Added**: SMI-7143 -- `inspectLock`, `releaseLock` and `stateRootLockPaths`
  (`config/lock-doctor.ts`), behind `skillsmith doctor locks`. `inspectLock` reads a lock once,
  never through a symlink at the lock path, and reports its claim kind, pid, host, whether that
  host is this one, whether the pid is alive on this host, and its age. `releaseLock` frees, by
  default, only a v1 claim from this host whose pid is dead; a bare-PID, unparseable or other-host
  claim, or one whose pid is alive here, needs `unsafeUnverifiedOwner`; a claim it can't read, or
  can't compare, is never released, and `expected` binds a release to the claim a caller showed. It
  takes `<lock>.reclaim`, moves the lock aside under a unique name, and removes the moved file only
  if its inode and bytes equal the inspection; a newer lock found there is linked back and the
  release refused. Refusals: `absent`, `cant-read`, `not-comparable`, `unverified-owner`,
  `reclaim-held`, `changed`, `gone`.
- **Docs**: SMI-7143 -- the manifest lock's cross-host residual gives the right threshold: an older
  Skillsmith on another host steals a lock this check accepts once that host's clock runs more than
  5 s ahead of the file clock (its 30 s minus the 25 s limit), not 30 s.
- **Fixed**: SMI-7143 -- releasing an owned lock (`releaseOwned`) and the manifest lock's
  legacy-wait notice warn through a logger call that cannot throw (`utils/warn-safely.ts`, shared
  with `writeManifestAtomic`). A replaced `console.warn` that throws can no longer turn a saved
  manifest into a reported failure, or replace the `ManifestLockLost` that triggers the retry.
- **Fixed**: SMI-7143 -- manifest saves are durable: `writeManifestAtomic` writes an exclusive,
  no-follow temp file beside `manifest.json`, syncs it, renames it into place, then syncs the
  directory. A crash can no longer leave an empty or stale manifest behind a rename that already
  happened. The directory sync is skipped on Windows and is a no-op where the filesystem does not
  support it; any other failure there is a warning, never an error, since the manifest is already
  saved.
- **Fixed**: SMI-7143 -- a manifest update no longer saves after losing its lock. An older
  Skillsmith steals a manifest lock more than 30 s old; every update now checks, just before its
  rename, that its lock file is the same file with the same bytes and younger than 25 s on both the
  wall clock and the filesystem's clock, and otherwise retries once from the load
  (`ManifestLockLost` on a second loss). `ManifestManager.updateSafely` and mcp-server's writer share
  this one path (`runManifestUpdate`). An update callback can therefore run twice; the four callbacks
  that recorded results outside themselves (backfill, uninstall, telemetry rotation, reconcile
  verify) now reset them first. Not closed: a stall of more than about 5 s between the check and the
  rename, cross-host clock skew (an older Skillsmith on another host whose clock runs more than 5 s
  ahead of the file clock can still steal a lock this check accepts), and owned-lock's
  read-then-unlink release, which predates this. This host's wall clock 25 s or more ahead of the
  manifest directory's file clock makes every save fail closed, with a reason naming the skew.
- **Fixed**: SMI-7143 -- when an older Skillsmith process holds the manifest lock (a bare-PID claim),
  an update now waits up to the normal 30 s for it, with one warning naming the pid, instead of
  failing at once. Other locks keep failing at once on such a claim.

- **Internal**: SMI-6531 -- `parkTree` takes a required `caller` (`install/park-callers.ts`: one per
  park-caller row of the A1 plan, plus `doctor recovery --park`). A held tree's detail names
  `skillsmith restore` only for a user-facing origin; a Skillsmith-internal one (a staging op dir,
  a staging or backup folder) gets its own sentence. `kind` must be the caller's kind, and
  `move-source` requires an absolute `backupPath`. No caller yet, so no behaviour change.
- **Internal**: SMI-6531 -- `install/park-clock-gate.ts` adds UD25's clock gate as a caller-side
  helper: `runClockGate` makes two empty probe directories and returns probe 2's birthtime, once it
  is strictly later than probe 1's, as the park's `maxBirthtimeNs`, or stops with
  `identity-unverifiable` (a 0n birthtime, a probe on another device, the 100 ms cap, an unreadable
  parent, or a probe that cannot be made, read or removed).
  `gateAndBind` runs the gate, then the guard hash, then the identity bind. No caller yet, so no
  behaviour change.
- **Internal**: SMI-6531 -- the parked-area helper (`ensureParkedRoot`) now reports `created`, true
  only when its own `mkdir` made `.skillsmith-parked`, and refuses a relative parent. Every park
  result carries it as `parkedAreaCreated` (`null` when the park stopped before the helper ran), for
  the `.gitignore` hint a later A1 step adds. No caller yet, so no behaviour change.
- **Internal**: SMI-6531 -- every parked-index write now takes lock 4 (`withFileLock` on the index
  path, UD31), so a compaction can no longer drop a line another process appends. The new
  `install/park-call.ts` adds `parkTreeIndexed` (the park plus a locked index append),
  `appendParkedIndexLocked` and `compactParkedIndexLocked`. `parkTree` stays synchronous and now
  refuses `indexPath`, and an `indexPath` naming a `.lock` or `.lock.reclaim` file is refused. No
  caller yet, so no behaviour change.
- **Internal**: SMI-6531 -- `parkTree` now refuses a relative parent path with a TypeError before any
  filesystem work. A relative parent recorded a cwd-relative origin in the sidecar and failed the
  index append. `parkTree` has no caller yet, so no behaviour change.
- **Internal**: SMI-6531 -- `install/park-tree.ts` adds `parkTree`, which removes a folder or file by
  moving it to `<parent>/.skillsmith-parked/<opId>/<name>-<rnd>` with a sidecar, and never deletes
  (ADR-166). Ported from the SMI-6676 spike, with its parked index (`parked-index.ts`) and tree hash
  (`tree-hash.ts`). Not exported from the package's entry points and not called yet, so no behaviour
  change; later A1 steps route automatic removals through it.
- **Internal**: SMI-7114 -- a comment in `security/scanner/typosquat-reference-list.ts` now names the
  pg_cron-triggered "Metadata Refresh" job instead of the retired GitHub "every 4h :30" schedule. No behaviour change.

## v0.14.0

- **Changed** (behaviour change for every caller): SMI-7056 -- `SkillInstallationService.install()` gated `skipScan` and the
  pre-install confirmation on a deny-list (`experimental`, `unknown`) written before the public
  tier vocabulary. A registry skill served as `unverified` (the public name for `unknown`), or
  carrying an empty or unrecognised tier, passed both gates. Both now share one internal,
  fail-closed allowlist (official, verified, curated, community, local): any other
  value is refused `skipScan` (`SKIP_SCAN_FORBIDDEN`) and needs `confirmed=true` for a registry
  install. A missing or unrecognised tier is also scanned with the strictest (`unknown`) options
  instead of the scanner default. A registry skill whose tier is `unverified` now needs
  `confirmed=true`; clients that cannot pass it will see `CONFIRMATION_REQUIRED`. The
  confirmation reason now reads `This skill is in the "<tier>" trust tier.` (an empty tier reads
  `unknown`), and a `SCAN_REJECTED` error for any tier outside that allowlist says strictest scanning was
  applied. Only a direct GitHub URL install is labelled "Direct GitHub install"; a registry
  skill stored as `unknown` was mislabelled as one.
- **Added**: SMI-7030 -- the scanner now raises an `executable_frontmatter` finding (critical,
  flag-only) when any scanned file (SKILL.md or a bundled sibling file) opens with an executable
  `---js` / `---javascript` frontmatter block. The finding carries a score coefficient of 0, so it
  never changes `riskScore` on its own; it is reported so it can be acted on. Current clients
  refuse to install a skill whose SKILL.md carries it, and a bundled non-doc file that opens with
  `---js` is likewise rejected at install on new clients (except `package.json`, where only lifecycle-hook values are scanned). `skill_rescan` quarantines locally only
  when SKILL.md itself carries it; a bundled sibling carrying it is not quarantined by rescan.
- **Changed** (breaking for hand-built literals): SMI-7030 -- `RiskScoreBreakdown` gains a required
  `executableFrontmatter` field. Code that constructs a `RiskScoreBreakdown` by hand must add it.
- **Added**: SMI-7030 -- `calculateRiskScore` accepts an optional second `coefficients` argument.
  It is a test seam; production callers pass one argument, and a lowered map would weaken the
  quarantine gate.
- **Added**: SMI-7030 -- `CATEGORY_COEFFICIENTS` is exported from the internal `weights.ts` module
  (not re-exported from the scanner index, so not part of the package's public API).

## v0.13.0

- **Fix**: SMI-6991 -- a corruption refusal told users to switch to the driver that also refuses it (#3013)
- **Removed** (breaking): SMI-6961 -- `isCorruptionError` and `backupCorruptDbFile` are gone, along
  with `db/drivers/corruption.ts`. This is an API removal, not a deprecation, and it is deliberate
  for both.

  `backupCorruptDbFile` renamed a database out of the way. ADR-175 § 1 forbids that: SQLite
  coordinates through file paths rather than inodes, so renaming a database another process may hold
  open is undefined behaviour, and the two files then share a journal **by name** -- meaning one
  database's recovery can read the other's content. Leaving it exported invited a consumer to
  reintroduce the exact defect this release removes.

  `isCorruptionError` matched substrings against arbitrary error text, so an incidental word in a
  wrapper message or a file path could classify a healthy failure as corruption. Use
  `isCorruptDatabaseError`, which matches `CorruptDatabaseError`'s stable `code`.

  There is **no replacement for the backup helper**, by design. The refusal's message names the
  files to move and the commands to run; which copy to keep is the user's decision, not a library's.

- **Fixed**: SMI-6961 / ADR-175 § 1 -- the WASM (sql.js) driver no longer renames a corrupt
  database aside and rebuilds an empty one. It now refuses with the same structured
  `CorruptDatabaseError` the native driver throws, so a consumer branching on `error.code` gets
  identical behaviour from either driver.

  **Corrected (SMI-6991): `error.code` is identical, `remedyKind` is not.** `remedyKind: 'reindex'`
  requires the extended code `SQLITE_CORRUPT_INDEX`, and it is reachable **only from the native
  driver's thrown path**. The WASM driver cannot supply that code at all — `sqlJsCorruptionCode`
  resolves exactly two messages, neither the index case. And **both** drivers' `quick_check` paths
  report a verdict carrying no code, so index damage that `quick_check` finds yields `replace` on
  native too: the divergence is per-path, not simply native-versus-WASM. A first draft of this entry
  said "native yields `reindex` for an index-corrupt database", which generalised one fixture.

  The user-visible consequence where it does diverge: for a file whose damage is reported as a
  thrown index code, a native user is offered a non-destructive REINDEX and an npx user (where WASM
  is the default driver) is told to move the database aside. Tracked in SMI-6991; until it is fixed,
  treat `remedyKind: 'reindex'` as reachable only from native's thrown path. The old path was worse than a divergence: WASM `close()`
  skips `persist()` on a read-only handle, so the rename left the database path **gone** rather than
  replaced, and the next run opened an absent database and reported every skill up to date. Renaming
  a database another process may hold open is what SQLite's own howtocorrupt documents as undefined
  behaviour -- the two files then share a journal by name, so one database's recovery can read the
  other's content.

- **Fixed**: SMI-6961 -- the WASM driver now runs `PRAGMA quick_check(1)` before publishing a
  handle. Measured: a database with a valid header and every page from 4096 onward overwritten --
  the exact condition SMI-6931 was filed for -- **passes** the old `SELECT name FROM sqlite_master`
  probe and opens cleanly, while `quick_check` reports the damage. Because `quick_check` *reports*
  rather than throws, no `try`/`catch` around the open can observe it, which is why this is a
  separate step rather than another catch arm -- and why its refusal carries no `sqliteCode`, there
  being no thrown error to read one from.

- **Changed**: SMI-6961 -- the refusal builder moved to `db/corrupt-refusal.ts` so both drivers
  construct the identical error. No behaviour change on its own; it exists so the two drivers cannot
  drift apart again.

- **Fixed**: SMI-6961 -- two defects in the text of the refusal itself, both found in review, both
  in words a user reads while deciding what to do with a database they cannot open.

  The message claimed the database "holds no data that cannot be rebuilt from the registry". **That
  was false.** Skills added with `import-local` are tagged `source='local'` precisely so registry
  sync -- `--force` included -- will not overwrite them, so a sync cannot recreate them; quarantine
  review decisions have no registry source either. It was the sentence telling the user there was
  nothing to lose. It now says what a sync does and does not restore, and why the instructions move
  the files rather than deleting them.

  Separately, the `SQLITE_CORRUPT_INDEX` branch ended "move the files aside **as below**" with
  nothing below it -- the `mv` block lived in the mutually exclusive `replace` arm of the same
  ternary, so the fallback the message directed users to carried no command at all. Both branches
  now render it from one binding. Nothing had ever rendered that branch: the existing assertion only
  checked `remedyKind` membership, and both fixtures yield `replace`.

- **Test**: SMI-6946 / ADR-175 -- the driver's refusal is now asserted on its **structured
  contract**, not only its message. A pre-merge gate found that all seven refusal arms matched the
  message text, so replacing `CorruptDatabaseError` with a plain `Error` carrying the same words left
  the entire suite green -- and then a consumer's only discriminator is English prose again, which is
  the defect SMI-6946 exists to remove. `CorruptDatabaseError` was constructed at exactly one site
  and asserted in **zero** tests; `sqliteCode`, `remedyKind` and `verdict` appeared in no test in
  either package. Three arms now assert `code`, `path`, `verdict` and `remedyKind` on both fixture
  routes -- the open-throws route and the `quick_check`-reports route, which is the case that makes
  `sqliteCode` a field rather than something read off `cause`, since nothing is thrown there and no
  `cause` exists. The paired negative forbids the degenerate predicate: a plain `Error` carrying the
  identical message must **not** be recognised. Measured: the mutation kills the three new arms and
  all seven message arms survive it, which is the finding itself.

- **Test**: SMI-6946 / ADR-175 -- a **consumer inventory**, run as a check rather than cited as a
  count. ADR-175 required this and PR-1 shipped without it. SMI-6931 passed nine independent reviews
  and still shipped a regression, because the driver was correct in isolation and the consumer was
  correct before the driver changed -- and every one of those reviews scoped to the diff, which does
  not contain its consumers. The check enumerates every file opening a database across all packages
  (31 files today; 13 of them are CLI command files, across 17 call sites, all opening read-write
  through one wrapper) and fails on any addition or removal, naming the path. A plain `grep` over the
  same tree returns 35 files, and the four-file gap is the point: those four name an opener only in a
  comment or an `@deprecated` note, which the known-negative control excludes by design. The red is not a defect report: it is a prompt to answer one
  question for the new site -- when the driver refuses a corrupt database, what does this caller do
  with the refusal? -- and record the answer. Because a source scan is the kind of instrument that
  answers plausibly when aimed wrongly, it ships with a known-positive, a known-negative (a prose
  mention must not count as a call site) and a file-count denominator; without those a scan matching
  nothing would report a clean inventory forever.

- **Docs**: SMI-6946 -- corrected, for the third time, the paragraph describing what the corruption
  suite's refusal arms assert. It claimed two arms "additionally" compare the `-wal`, which reads as
  a superset of the arms calling `expectUntouched`; the two sets are in fact **disjoint**. The
  consequence is real: the arms with the strongest non-mutation claim are the ones that do not check
  the directory listing. Per `pr-reviewer`'s own rule for a third correction to one piece of prose,
  the review narrative is **deleted** rather than corrected again, and only the three disjoint groups
  are stated. Both surfaces -- this file and the test's own header -- now say the same thing.

- **Fix (reliability)**: SMI-6931 -- the **native** `better-sqlite3` driver now detects a corrupt
  database and **refuses with an actionable diagnostic**, instead of throwing a raw SQLite error from
  whatever query happened to touch a damaged page. The corruption handling added by SMI-4484 was
  wired only into the WASM driver, while `createDatabase` prefers native -- so on any machine where
  the native module loads, which is the normal configuration, a corrupt `skills.db` produced an
  undiagnosable failure with no stated cause and no remedy. Found live: `get_skill` failed on every
  call on the owner's machine, with `integrity_check` reporting 101 damaged pages.

  **It refuses rather than repairing.** An earlier draft backed the file aside and rebuilt it,
  mirroring the WASM driver. A cross-family review rejected that as Critical and was right: this
  database is shared between processes -- a CLI invocation and a long-lived MCP server can both hold
  it -- and SQLite coordinates processes through the file **paths**, not the inodes. Renaming it out
  from under a live handle leaves that process writing into the renamed file while new connections
  use the replacement, and the two diverge silently -- worse than divergence, in fact, since the two
  files then **share a journal by name**, so one database's recovery can read the other's content.
  SQLite states this itself: renaming an open database "results in behavior that is undefined and
  probably undesirable." **ADR-175** records the decision. An earlier version of this entry cited
  *ADR-155: "Recovery never runs automatically"* as settled policy here; that was a misattribution --
  ADR-155 governs skill-folder recovery and mentions no database.

  **The probe runs on a separate read-only connection**, opened and closed before the caller's
  connection exists. This is the part that makes the refusal non-mutating, and a second review round
  was needed to get it right: a read-write open mutates on close, because SQLite checkpoints
  committed WAL content into the main file and unlinks the journal sidecars. A first version claimed
  non-mutation while probing through the caller's own handle, which cannot deliver it. Measured: after
  a read-only open and close, the main file and `-wal` are byte-identical and both sidecars remain.

  Two things about the probe itself were measured rather than carried over from the WASM driver:

  - **A `sqlite_master` read is not sufficient.** That is the WASM driver's probe and it validates
    only the schema page. On a database whose schema page is intact and whose data pages are damaged
    -- the reported condition -- it **succeeds**, while `SELECT COUNT(*)` on a real table throws
    `database disk image is malformed`. Mirroring it would have detected nothing on the machine that
    prompted the fix. The probe is `PRAGMA quick_check(1)`, chosen over `integrity_check(1)` on
    measured cost: 114 ms vs 190 ms on a fresh 59.6 MB database.
  - **`quick_check` reports rather than throws.** It returns `ok` for a healthy database and the
    damage as a *string* for a corrupt one, so a `try`/`catch` around it alone is a no-op whose catch
    never fires.

- **Fix (reliability)**: SMI-6931 -- the native driver classifies corruption on SQLite's **result
  code** (`SQLITE_CORRUPT*`, `SQLITE_NOTADB`) rather than on message substrings. The shared
  `isCorruptionError` matches bare `malformed` / `file is encrypted` / `not a database` against a
  message, which discards the structured code and can match incidental text from a wrapper or from
  the *file path* itself. Under a refusal design a collision becomes confident advice to move the
  user's data, so this driver classifies locally and narrowly; the shared helper is left untouched
  because the WASM driver depends on it. A regression test opens a healthy database living under a
  directory named `malformed-fixtures` and requires it to open normally.

- **Fix (reliability)**: SMI-6931 -- an unrecognised `quick_check` result is a **probe fault**,
  reported as such, rather than a corruption verdict; whitespace-only output is normalised before
  validation rather than becoming an empty reason. An earlier draft mapped any unexpected shape to
  "corrupt" on the reasoning that unknown should be treated as unsafe. That is backwards where the
  unsafe branch refuses to open the user's database: a `pragma()` return-shape change in a dependency
  would then have bricked every open.

- **Fix (diagnostics)**: SMI-6931 -- the refusal's remedy **shell-quotes every path** and names a
  timestamped destination that cannot already exist. These lines are instructions a user pastes into
  a shell: an unquoted path containing a space changes what the command does, and a fixed `.corrupt`
  destination silently overwrites an earlier diagnosis. It also tells the user to stop every
  Skillsmith process first, including any running MCP server, and to keep the moved files.

- **Test**: SMI-6931 -- a dedicated suite covering the native driver's **file-open** path, which had
  none: all nine `createBetterSqlite3Database` call sites in the existing driver test pass
  `:memory:`, which is why a missing probe reached production unnoticed. The arms fall into three
  **disjoint** groups, and no arm belongs to two, so each group's guarantee is exactly as wide as its
  own membership: arms calling `expectUntouched` assert main-file bytes, mtime and the directory
  listing, so "no backup, no rebuild, no stray sidecar" rests on those and nothing else; arms
  comparing the `-wal` byte-for-byte assert neither the mtime nor the listing; arms asserting the
  refusal itself -- message, remedy, structured fields -- assert no file contents at all. **The
  membership is deliberately not counted**, here or in the test's own header: five consecutive
  versions of this description carried counts and every one was wrong, the last because the commit
  that added the structured arms left its own census behind. The `-shm`'s
  bytes are deliberately **not**
  asserted, and that narrowing is measured rather than assumed: with the `-shm` deleted outright
  every committed row remained readable and the `-wal` stayed byte-identical, so it is SQLite's
  shared-memory WAL index and byte-identity on it asserts the wrong property. Includes propagation
  controls -- a `SQLITE_CANTOPEN` open failure must surface as itself, not as a corruption verdict --
  and known-positive controls -- a healthy database, an absent path, an in-memory path -- without
  which a driver that refused unconditionally would satisfy every other arm.

  One arm uses a **genuine WAL fixture** — a real WAL database with a row committed into an
  uncheckpointed `-wal`, whose main file is then damaged past the schema page. A review round caught
  that the earlier sidecar arm paired a not-a-database main file with arbitrary sidecar bytes, so the
  probe failed reading the invalid main file and need not enter WAL handling at all: it looked like it
  proved WAL preservation and did not. The row's presence is established **before** anything is
  damaged, because asserting it is readable afterwards would be circular.

  Red-tested one site at a time, each mutation confirmed to still compile: removing the refusal kills
  exactly the refusal arms and leaves the controls green, and **opening the probe read-write instead
  of read-only kills two arms, including the genuine-WAL one**. That mutation was suggested by the
  reviewer rather than chosen by the author, and it matters because an earlier round of this work
  deleted the sidecar assertion as over-reaching when it failed. Its failure was evidence the
  non-mutation claim was false, and it is now among the few things that discriminate the correct
  design from the incorrect one.

- **Docs (internal)**: SMI-6733 -- the prose explaining why `installedSkills: null` classifies `ok` is
  **deleted**, not reworded. Three cross-family review rounds on PR #2980 each found a false claim in
  it: *"byte-identical to absent"*, then *"byte-identical for every consumer"*, then
  *"indistinguishable to every consumer"* -- the last false because `Object.hasOwn`, `JSON.stringify`
  and `=== null` each distinguish the two shapes (measured). What remains is three facts and no causal
  clause joining them: ADR-171 § 5 accepts both an explicit `null` and an absent key, § 3 **preserves**
  the difference (that form is the raw `JSON.parse` value where *"`null` stays `null`, and an absent
  key stays absent"*), and `installedSkillsOf` normalises either to an empty map for a map-oriented
  reader. The false versions had reached five files across three packages; ADR-171 itself never made
  any of the claims.

- **Docs (internal)**: SMI-6733 -- `update-target.evidence.ts` cited `skill-manifest.ts:120` for a
  defaulting of `installedSkills`. Wrong twice: that line is inside `assertNotRealUserHome`, and
  nothing in that file defaults the field at all (`installedSkillsOf` normalises it for a reader
  without writing a default). Now names constructs rather than lines, after a stale-citation sweep
  found six across the repo -- the sixth only because the first sweep's regex, `install\.ts:[0-9]+`,
  structurally could not match `install.conflict.ts:67`.

- **Fix (diagnostics)**: SMI-6733 Phase 2 Wave 1 -- a `ManifestUnwritableError`'s own message (ADR-171
  § 8: names the file, the exact byte offset on a parse failure, and a remedy) now reaches the user
  instead of being replaced by `sanitizeInstallError`'s generic "Installation failed due to an
  internal error" fallback. `ManifestUnwritableError` matched none of the 12-member
  `KNOWN_ERROR_PREFIXES` allowlist, so a correctly-classified refusal became an undiagnosable one.
  Fixed the same way `InstallRestoreError` already bypasses that allowlist in
  `skill-installation.helpers.ts`'s `sanitizeInstallError`: an `instanceof` arm, not a 13th
  message-content prefix -- a prefix would couple the sanitizer to ADR-171 § 8's exact wording.

- **Fix (data integrity)**: SMI-6733 -- untracked-skill adoption no longer overwrites a manifest it
  could not read. `adoptUntrackedSkillEntry` took a tolerant load unconditionally, which substitutes
  an empty document for a corrupt/unreadable/version-unsupported manifest and then saves over the
  original bytes. Measured: against a manifest whose readable prefix recorded a real skill followed
  by trailing garbage, one adoption left a valid 410-byte file holding only the adopted entry, and
  the recorded skill was gone. Tolerance is now an explicit `tolerateDegradedRead` argument
  defaulting to refuse; `performUninstall` passes its own `force`, and the CLI `update` path (which
  has no `force`) passes nothing. A refused adoption returns a distinct `adoptionRefusal` outcome
  rather than a hard error, so `performUninstall`'s more specific identity checks still run first.

- **Fix**: SMI-6733 -- a manifest whose `installedSkills` is `null` or absent classifies `ok` (both
  mean "nothing installed"), but `SkillManifest` declares the field non-optional, so consumers
  subscripting it type-checked and then threw `Cannot read properties of null`. Added
  `installedSkillsOf()` and routed every consumer of `ManifestManager.load()` through it. The
  classifier is unchanged -- ADR-171 § 3 forbids it transforming the parsed value, so the fix is on
  the consumer side.

- **Fix (diagnostics)**: SMI-6733 -- a manifest that is well-formed JSON but the wrong shape no
  longer reports "is not valid JSON" and no longer advises running a JSON validator, which would
  find nothing; it names the offending field in the user's own vocabulary instead of citing an
  internal ADR section. The `corrupt` state carries a new `kind`
  (`unparseable`/`shape`/`version_malformed`) to distinguish them. Unparseable-JSON refusals also
  stop restating the byte position twice in one sentence.

- **Tests**: SMI-6733 -- every refusal test now asserts the file's BYTES (length + SHA-256), not
  only the message, per ADR-171's own test plan. That assertion is the one that catches a silent
  clobber: the existing test covering this exact scenario asserted a refusal message, never looked
  at the file, and passed throughout the window in which a refused uninstall was rewriting it. The
  `raw`/`manifest` non-transform guarantee gained a reference-identity assertion, since `toEqual`
  alone passes against the single spread the rule exists to forbid.

## v0.12.6

- **Fix (critical, release-mechanical)**: this version exists because the published
  `@skillsmith/core@0.12.5` and this repo's `0.12.5` had the **same version number and different
  contents**. Exports added to core's source after `0.12.5` was published — `withFileLock` among
  them — were never released, because the version was not bumped when they landed. That is invisible
  inside the monorepo, where every workspace resolves to the local tree, and only surfaces once a
  published consumer resolves `core` from npm: `@skillsmith/mcp-server@0.7.17` did, and could not be
  imported at all. Publishing `0.12.6` makes the registry's `core` match this tree again.
  No behavioural change to core itself is intended by the bump.
- **Tests**: SMI-6532 -- the render-parity test's parse guard is now itself tested, and its failure
  mode is loud rather than silent. The guard reads TypeScript's INTERNAL `parseDiagnostics` field
  through a cast, so a rename upstream would have read `undefined`, skipped the check, and restored
  the exact hole the guard exists to close -- quietly. Its absence is now fatal. The guard was split
  out of `extractObjectLiteral` into its own `assertParsesCleanly` helper so both of its branches --
  a missing field, and parse errors present -- can be pinned by a direct test instead of only the
  parse-error branch; the missing-field branch is exercised with a fabricated `SourceFile`, since
  nothing can make TypeScript itself stop setting the field. A separate canary confirms today's real
  `SourceFile` still exposes the field as an array (the guard itself only rejects `undefined`, so
  some future non-array replacements -- a `Set`, say -- would pass it silently and only the canary
  would catch them; not all, since `null` throws on the length read and a non-empty string trips the
  parse-error branch), and
  a third direct test pins the unrelated absent-export refusal. Red-tested by disabling each guard
  branch and by feeding the canary an object without the field. Found by the post-merge retro on PR
  #2952 -- I had verified the guard once by hand when adding it, which protected nothing afterwards.

- **Feature (internal)**: SMI-6532 step 6 -- the root barrel now exports the two closed-set
  `UpdateTargetReason`/`UpdateResultCode` types from `update-target-reason.ts` (previously internal
  to this package). `@skillsmith/mcp-server`'s `update-target-render.ts` needs them for its
  `Record<UpdateTargetReason | UpdateResultCode, string>` renderer signature; only the types are
  exported, not the arrays or `remediationFor`, since no production consumer outside this package
  needs the values -- the one caller that did (this package's own new
  `update-target-render-parity.test.ts`) reaches them via a plain relative import, the same as its
  sibling `update-target-reason.test.ts` already does.

- **Test**: SMI-6532 step 6 -- `update-target-render-parity.test.ts` checks, for all 38
  reason/result members, that `@skillsmith/mcp-server`'s renderer and the VS Code extension's
  mirrored text are both non-empty, and that the VS Code extension's mirrored remediation kind
  agrees with this package's own `remediationFor()`. Reads both external files via the TypeScript
  AST (the same technique the sibling `update-target-reason.test.ts` already uses for its VS Code
  array-mirror check) rather than importing them, so no new dependency is needed in either
  direction.

- **Tests**: SMI-6841 -- the update-eligibility gate's fs-purity guard could not detect a whole
  class of filesystem call, and now can. The guard replaces `node:fs` and `node:fs/promises` with
  recording spies that throw; it re-attached only own, enumerable, string-keyed members, so the
  four stream constructors' 142 inherited statics and `opendir`'s promisify symbol were absent from
  the mock -- a real `fs.opendir[util.promisify.custom](...)` call would have performed I/O in
  silence with every assertion green. Demonstrated rather than argued: the same injection fails both
  purity tests under the new mock and passes both under the old one. `wrapNamespace` now wraps the
  same reflective surface the differential walks, excluding only keys where the target already
  resolves the identical function, so gaps went 143 -> 0 and roughly 130 lines that existed purely
  to DESCRIBE the gap were deleted. Own members mirror their real descriptor; inherited members sit
  on a shadow prototype so `Object.hasOwn` still answers as production does; and exactly one symbol,
  `Symbol.hasInstance`, is handed through real, because wrapping `Writable`'s custom implementation
  made `x instanceof fs.WriteStream` -- a pure type check -- report a purity violation. That
  exception is keyed on the one implementation that was READ (Node 22's runs the default
  `Function.prototype` test, then compares identities and `_writableState instanceof
  WritableState`), not on well-known-symbol status: `Symbol.iterator`, `asyncIterator` and the
  disposal hooks are extension points that may perform I/O, so they get a throwing spy. Wrapping
  something pure fails visibly; handing something impure through fails silently. Twelve review rounds; the last four each found a defect introduced by the fix before it. Every
  behavioural defect is pinned by an assertion that fails when reverted; the one exception is the
  policy narrowing that restricts the symbol passthrough to `hasInstance`, which no realistic `fs`
  surface can exercise today and which is justified by reading the implementation and by the
  failure-direction asymmetry rather than by a red test -- a direct assertion on the policy set now
  makes an accidental widening fail even so.

- **Docs**: SMI-6841 -- three comment corrections in the update-eligibility gate's own files, with
  no behaviour change: every changed line in `update-target-reason.ts` and `update-target.probe.ts`
  is inside a comment. PR #2939 replaced seven unresolvable "task brief" referents on the stated
  ground that a referent no later reader can resolve is not durable, and left eight more -- one of
  them four lines above a referent it did fix, and five in the file its own docstring sends the
  reader to, so the source said `SMI-6532` while routing you to a file that still said "the
  brief's". The sweep is now mechanism-wide and must be run multiline-aware: the phrase wraps
  across JSDoc line breaks, and a line-based `grep` undercounts it by six. Separately, the note on
  `hasGitAncestorBetween`'s export status was corrected at the fourth of four sites, and the plan
  doc's own `§4` bullet alongside it, so the two surfaces agree rather than one lending the other
  false authority.

- **Docs**: SMI-6840 -- the comments around the `sk_live_` redaction rule and the gitleaks rules
  made claims the repository does not establish: that Stripe's and Clerk's keys are alphanumeric,
  that our alphabet differs from theirs, and that SMI-6840 was caused by someone changing an
  issuer's pattern. None of that was measured, and the last is not what happened -- the defect was
  an alphanumeric pattern written against base64url keys. Four review rounds each found a fresh
  error in the explanation, so under a stopping rule fixed in advance the explanation is now
  deleted rather than reworded again: each site states the instruction (what the class must include,
  what must not be re-added, which neighbouring rules are unexamined) and points at this issue for
  the evidence. No behaviour change -- every pattern byte-identical.

- **Security**: SMI-6840 (PR #2936; found while enumerating redaction sites for SMI-6636) --
  `redactSensitiveData` / `redactSensitiveObject` masked only part of a Skillsmith API key, or none
  of it. The `sk_live_` pattern's body was `[a-zA-Z0-9]`, but `generateLicenseKey` emits base64url,
  so a real key can contain `-` and `_`. The rate is derivable, not merely sampled: a base64url
  body draws from 64 symbols, 62 of them alphanumeric, so the old pattern failed to match outright
  for 1 - (62/64)^24 = 53.3% of keys, and the true leak rate is higher because a `_` later in the
  body also defeated the trailing `\b`. A 10,000-key sample from a verbatim port of the generator
  agreed, with a matching-positive and a non-matching-negative control both passing: 6,353 not
  redacted at all, 1,024 redacted only as far as the first hyphen, 7,377 leaked in whole or in
  part. Two mechanisms: a `-` or `_` inside the first 24 body characters ends
  the run below the `{24,}` minimum so the match fails outright, and `_` is itself a word character,
  so no trailing `\b` can ever match after an alphanumeric run followed by one -- backtracking
  cannot rescue that, since every shorter run is also followed by a word character. The
  partial-match case was the worst of the three, because the line carried a `[REDACTED]` marker with
  the tail of the key beside it. Fixed by widening the class to the emitted alphabet and removing
  the trailing `\b` rather than replacing it: the greedy quantifier already consumes the whole body,
  so no terminator is needed. The precise defect was `\b` specifically, which cannot match after a
  base64url body; a base64url-aware assertion would have been correct, merely redundant. Over-matching
  into adjacent `[A-Za-z0-9_-]` text is the deliberate failure direction, but it is only safe on the
  confidentiality axis -- adjacent log content can be swallowed, which is a real diagnostic cost,
  accepted because a leaked credential is not recoverable and lost context is. `redactSensitiveObject`
  returns a new object and never mutates its input, so this is confined to the emitted copy. Widening
  is monotonic, so every string the old pattern matched this one still matches -- a statement about
  the two patterns, not a claim that any issuer's keys were fully covered before. The `sk_test_`, `pk_live_` and `pk_test_`
  rules are deliberately left untouched -- nothing in this repo mints those, and their issuer's real
  key alphabet was never measured here, so widening them would have no evidence behind it either. Consumers of
  `@skillsmith/core`'s logging and telemetry modules get the fix with no API change.

- **Docs**: SMI-6826 (PR #2930; found by the PR #2929 post-merge retro) -- `ApiCache`'s
  documentation said it evicts least-recently-used entries. It does not, and never did: when full,
  `evictLeastUsed()` takes the first EXPIRED entry its scan meets, and failing that the one with the
  lowest `hitCount`. Recency is never read. The JSDoc directly above that method contradicted the
  method's own inline comment three lines below it. Corrected at five sites -- the module header and
  that JSDoc in `api/cache.ts`, and the `search()` / `getSkill()` / `getRecommendations()` JSDoc in
  `api/client.ts`, which each called it an "LRU cache". No behaviour change; `ApiCache` is re-exported
  from the package root, so this is documentation an external consumer can read. `cache/lru.ts`'s
  `L1Cache` is deliberately untouched -- it is a genuine LRU backed by the `lru-cache` package and
  says so correctly. Whether `evictLeastUsed` should simply be renamed, since the name is what keeps
  inviting the wrong reading, is left open on SMI-6826.

- **Feature**: SMI-6532 -- the first internal pieces of the update eligibility gate, which will
  decide whether an update may write into a given skill directory. Nothing reads them from a
  command yet, so there is no user-visible behaviour change in this release. Adds a manifest
  evidence resolver behind a swappable seam (`update-target.evidence.ts`); a closed set of skip
  reasons and result codes carrying machine-readable remediation data
  (`update-target-reason.ts`), so an unhandled member fails typecheck instead of falling through
  at runtime; and a probe (`update-target.probe.ts`) that performs the filesystem reads and fails
  closed -- a permission or read error becomes an explicit `probe-failed`/`unreadable` outcome
  rather than a value that reads as "nothing to do". New export: `isBackupDir` (below).
  `hasGitAncestorBetween` is unrelated to this seam -- it is A0's own pre-write install-target
  guard, already shipped. An earlier commit on this work did add an `export` keyword to it so a
  test could import it directly; that is reverted, and it is module-private again. It was never
  reachable by a consumer of this package in either state: it is absent from the root barrel
  (`src/index.ts`) and there is no `exports` subpath for its file, so no published entrypoint
  led to it.

- **Fix**: SMI-6532 -- the backup-directory check matched only a `<name>.backup-YYYYMMDD-HHMMSS`
  form that no code in the tree actually writes, and missed the `<name>.backup-<epoch-ms>` form
  `ActivationManager` really creates -- e.g. `linear.backup-1758600000000` or
  `notes.backup-20260419` previously read as an ordinary skill, not a backup. It is now a shared,
  exported `isBackupDir` matching `.backup-` followed by a digit, which covers both forms and any
  trailing suffix, so both examples above now flip from `false` to `true`. That flip changes what
  `SourceRecoveryService.recoverSources()` reports today (its only live consumer, via
  `scanLocalSkills`): a directory like those two used to be scanned and offered for source
  recovery as though it were a real skill; it is now correctly reported as a backup and skipped.
  It does NOT yet change what anything writes -- the update-eligibility gate that would use this
  same flag to decide whether a write may overwrite a directory (`update-target-gate.rules.ts` row
  2, described above) is not wired into any command yet. It deliberately errs toward treating a
  directory as a backup: the cost of a false match is a skill that is not offered for source
  recovery today (and, once the gate ships, not auto-updated), weighed against the cost of a real
  backup directory being treated as an ordinary skill.

- **Fix**: SMI-6744 / SMI-6814 (PR #2923 post-merge retro G3/G4; PR #2924 governance F1 and retro
  C3/C4/C5/C8; PR #2925 retro F-A/F-B) -- `buildHighlights()` no longer wraps every character of
  a result in `<mark></mark>` when the query carries an empty term (a trailing space, a lone `*`,
  an empty query): empty terms are dropped before the alternation is built, the same
  filter-then-guard shape as the log sweep below. The description snippet is placed at the
  match's real offset (`exec()`, whose `index` is required) instead of an `indexOf()` into a
  lowercased copy, which `toLowerCase()` can shift (U+0130) or lose (Greek final sigma), so a
  description whose only match sat past such a character lost its highlight. The truncation `...`
  markers are added after the `<mark>` replacement, so a term of dots no longer highlights the
  markers themselves, and the window is snapped to code-point boundaries, so an emoji straddling
  its edge is no longer cut into a lone surrogate (an already-lone surrogate in the description
  is left alone). Matching uses the `u` flag as well as `i`, so the Kelvin sign, Ohm, Angstrom,
  capital sharp s, the Greek capital theta symbol and the Greek iota-subscript capitals fold to
  their lowercase forms, and the query term is no longer lowercased (the flags fold case;
  lowercasing turned a query of U+0130 into two code units that matched nothing). It also no
  longer relies on a shared global-flag regex between the two `.test()` calls: the shipped
  sequence never saw a leaked `lastIndex`, but for three different reasons (a falsy name
  short-circuits, a failing name test resets it itself, and only on a matching name did the
  interleaved `.replace()` reset it); matching and replacing now use separate objects and the
  matcher is non-global, so a reordering cannot make a description silently lose its highlight
  after a name match. The docblock now states that the return values are HTML fragments around
  un-escaped registry text (escaping inside the function is SMI-6815). Red-tested, nineteen
  mutations, each watched to fail against the committed tests: removing the empty-term filter;
  making the matcher global; restoring the lowercased `indexOf()`; removing the window clamp;
  deleting the operator filter; wrapping before replacing; dropping `u`; dropping `[` and,
  separately, `*` from the escape class; deleting the quote/paren strip; deleting the
  trailing-`*` strip; restoring the term lowercasing; forcing the name branch on; dropping every
  term after the first and, separately, after the second; removing the window's surrogate snap;
  and dropping the snap's real-pair check, whole or either half alone. (#2924, #2925, #2927)

- **Fix (data loss)**: SMI-6744 / SMI-6806 (PR #2919 post-merge retro, governance C1) --
  `pruneExpiredLogs()` deleted every file older than 14 days in `~/.skillsmith/logs`, a
  directory shared with other writers, including `native-attribution.jsonl`, which ADR-165
  keeps for its lifetime as a denominator. It now deletes only this module's own
  `skillsmith-<surface>-<date>.jsonl[.n]` files, where `<surface>` is the enumerated
  `mcp|cli|vscode|doc-retrieval` set (regex-escaped),
  so an owned-shaped foreign name such as `skillsmith-foreign-<date>.jsonl` is left alone.
  Red-tested: removing `OWNED_LOG`'s test in `pruneExpiredLogs()` fails the new ownership test's
  `foreign` survives-expectation (six fixtures, including `native-attribution.jsonl` and four
  owned-shaped names). (#2921)

- **Fix (data integrity)**: SMI-6358 -- `backfillManifest()` keys manifest writes through
  `manifestKeyFor(name, client)` instead of the bare name. A skill installed for a non-canonical
  client is stored as `name::client`; writing provenance under the bare name landed it on the
  canonical client's entry instead, or on nothing. Red-tested: reverting the key takes down 2 of 15
  tests in `backfill.test.ts`. For the canonical client the key is byte-identical to the old one,
  so single-client installs are unaffected. (#2920)

- **Fix**: SMI-6764 (post-merge round 5) -- `held`'s remedy no longer asserts the holder is alive.
  The round-4 message read "A live holder is expected to release", which is the same liveness claim
  the same commit had just deleted from `describeReason` as "a conclusion this function has no
  standing to draw" -- relocated one sentence to the right rather than removed. `describeRemedy`
  has strictly less standing than `describeReason`: it receives only `reason`, never the claim.
  Three states reach `held` with no live holder, each measured: a definitely-dead pid when the
  probe never ran (`timeoutMs` below `RECLAIM_PROBE_AFTER_MS`), a claim naming another host
  (`isV1OwnerDead` bails on the host mismatch before signalling), and a pid `<= 0` or non-integer
  (which `parseClaim` accepts as v1 and nothing will ever reclaim). The last two do not clear by
  retrying, so the old wording also promised a recovery that cannot happen -- the same never-clears
  trap this issue removed from `reclaim_unavailable`, surviving under the one reason the first four
  rounds read as determined. `held` now states what is known and names the two cases that need the
  manual steps. Test 4 was strengthened (it grepped the single literal `still alive`, so the
  replacement phrasing passed it) and a new test 6 drives the real acquire loop into all three
  states.

- **Fix**: SMI-6764 -- lock-failure messages no longer guess whether retrying will help. Every
  reason now opens `Could not acquire <label> at <path>`, followed by a reason-specific remedy.
  The previous message picked between "Timed out waiting" and "Could not acquire" per reason; that
  split is **removed**, not corrected, because `StuckLockReason` does not determine the thing the
  verb asserted. Three of the five reasons depend on facts the reason does not carry:
  `reclaim_unavailable` on whether the reclaim lock is merely busy or was orphaned by a crash,
  `unreclaimable_legacy` on whether the legacy holder is still alive, and `reclaim_disabled` on
  whether a differently-configured peer exists. The verb had to guess, and for an orphaned reclaim
  lock -- which never clears, since nothing probes the reclaim lock's own owner -- it guessed
  "Timed out waiting". The new `describeRemedy` (exported from the package root) states each case,
  including "it depends, and on this" where that is the truth. Two related corrections in the same
  message: `held` no longer claims the holder is "(still alive)", which was rendered for pids that
  were never probed, and the unstick procedure is unchanged for every reason -- step 1 stays,
  because an `unreclaimable_legacy` claim can be a perfectly live process. (#2894)

- **Docs**: SMI-6759 -- `file-lock.ts`'s `RETRYABLE_REASONS` comment justified waiting out
  `reclaim_disabled` with "it still ends when that holder releases". That holder is dead by
  construction, so it never releases. The reason stays retryable -- a differently-configured peer
  without the opt-out can still reclaim and release it -- but the comment now states that actual
  mechanism instead of one that cannot occur. No behaviour change. (#2893)

- **Fix**: SMI-6735 -- the installed-skills manifest lock is now ownership-verified. `ManifestManager`
  previously judged an existing lock stale by its file age and released by unconditional `unlink`, so a
  holder could delete a lock it did not own and two writers could each believe they held it exclusively.
  Locking now delegates to the `owned-lock` primitive (random per-acquire token, liveness-checked
  staleness, ownership-verified release) through a new shared `withFileLock` helper. The lock file path
  and the 30s acquisition budget are unchanged. `acquireLock()`/`releaseLock()` are **removed** --
  `updateSafely()` is now the only locked entry point, so an unchecked release is unreachable rather
  than guarded. `withFileLock` and `StuckLockError` are newly exported from the package root.
  **Note for anyone upgrading past a running older process**: a lock file written by a pre-fix version
  carries a bare PID, which `owned-lock` classifies as a legacy claim and never auto-reclaims by design
  (SMI-5883 D-5). A `StuckLockError` names the exact file to remove. (#2891)
- **Fix (data loss)**: SMI-6732 -- uninstalling a skill no longer deletes whatever the
  manifest happens to name. `installPath` was read straight out of manifest JSON and passed
  to the removal with no absoluteness or containment check, so an entry naming a folder
  outside the skills directory, a relative path (resolved against the current working
  directory), or the skills root itself was deleted and reported as
  `"uninstalled successfully"`. The workspace-scoped manifest lives inside the project tree
  and is not gitignored, so a cloned repository could carry such an entry. Removal now
  refuses anything that is not a direct child of the skills directory.
- **Fix (data loss)**: SMI-6732 -- a skill reached by a *second spelling* of its name is no
  longer deleted past its own manifest record. On case-insensitive or Unicode-normalizing
  volumes (APFS, HFS+), removing `myskill` when the manifest recorded `MySkill` -- or an NFD
  spelling of an NFC name -- adopted the directory as untracked, backdated its install time,
  and so skipped the "modified since installation" check that the honest spelling correctly
  tripped. Your edited work was deleted without `force`. Removal now compares kernel
  identity rather than spellings, which no alias can defeat.
- **Fix**: SMI-6732 -- `uninstall('.git')` no longer deletes a git-versioned skills
  directory's history, and a removal target that cannot be checked is now refused rather
  than assumed absent. Previously any error while checking a path was treated as "nothing
  there", so a transient permissions error could let a tracked, modified skill be deleted.
- **Fix (data loss)**: SMI-6732 -- if the skill directory disappears *while* uninstall is
  checking it, the removal is now refused instead of continuing. Previously the check
  treated that as "nothing here" and carried on, so anything that appeared at the same path
  in the intervening moment -- including one of your other, modified skills renamed into
  place -- was adopted and deleted, reported as success, leaving the real record pointing at
  a path that no longer existed. You now get a message saying the directory changed under
  the check, and nothing is removed.
- **Known limits**, stated because they are real: on filesystems that reuse a freed inode
  number immediately (ext4, so most Linux installs), a directory deleted and recreated
  during the removal's own check window is still not reliably detected -- birthtime narrows
  this but does not close it, and how much it catches depends on the filesystem and on
  load — measured between roughly a sixth and three quarters of cases, so treat it as a
  narrowing rather than a fix. On Windows, identity comparisons
  elsewhere in the install path can still collapse two distinct entries into one for
  directories whose underlying record has been reused many times (SMI-6763). Neither
  affects the containment fixes above.

## v0.12.5

- **Cadence**: Mechanical cadence alignment (no changes since v0.12.4).

## v0.12.4

- **Fix**: SMI-6507 + SMI-6496 -- remediation strings that actually work (#2803)
- **Fix**: SMI-6508 -- move MF-5 last; it was suppressing HIGH findings (#2808)
- **Fix**: SMI-6508 — detect prefixed secrets assignments at MEDIUM (MF-5) (#2806)
- **Fix**: SMI-6530 -- stop recommending bulk `skillsmith update` until the safety gate ships (#2801)
- **Fix**: SMI-6505 -- stop scoring an embedded key assigned a boolean as a credential (#2793)
- **Feature**: SMI-6441 -- MF-4b common-password veto (Wave 2) (#2786)
- **Fix (data loss)**: install and update no longer destroy a skill directory that already
  existed. A failed write restores every overwritten file to its original bytes and removes only
  files and directories the install created; a directory that existed is never deleted (it was
  removed recursively, `.git` included). A new pre-write check, `checkInstallTarget`, refuses to
  write into a git working tree (or a directory inside one, symlinks resolved), a directory
  Skillsmith didn't install (no matching manifest entry, or a row marked local or adopted), and a
  target that differs from the directory `update` compared (`expectedInstallPath`); `force` does
  not override these. A restore that itself fails now raises `InstallRestoreError` naming the
  unrestored files instead of a generic internal error. Private-registry content keys can no
  longer create a `.git` path, and `--also-link --force` replaces a symlink or a fan-out copy
  Skillsmith itself recorded (the new copy is written to a hidden staging folder and swapped into
  place under a per-destination lock, so a failed or concurrent refresh never loses the existing
  copy; the new copy is published by claiming its name with a primitive that refuses to replace —
  `mkdir` for a directory, `symlink` for a link — and the copy it replaces is moved aside only
  while it is still the one that was checked; a published link is recorded only while it is still
  the link this call wrote; an empty destination is refused with an explanation of what it probably is, on the plain and the `--force` path alike, and a hidden folder an interrupted refresh left behind is described without claiming Skillsmith owns it) but still refuses a real directory Skillsmith never created, or a recorded copy that has
  since grown a `.git` directory; uninstall's own cleanup applies the same `.git` refusal to a
  recorded copy instead of deleting it. A copy an interrupted refresh left behind is reported as
  a warning, and is never restored over a skill uninstalled since. The fan-out link manifest is
  changed under its own lock (concurrent fan-outs of different skills lost records and could
  corrupt it), and a corrupt one is moved aside with a warning rather than replaced by an empty
  one that dropped every other skill's record; a manifest written by a newer version is left
  untouched. An uninstall racing a re-link or a refresh leaves the records matching what is on
  disk, and an uninstall that can't read the manifest says so. The per-target write queue now
  classifies and snapshots every write independently (not just the first for a given path), so two
  differently-cased files on a case-sensitive filesystem restore correctly, a short write is
  retried until complete or reported as a restore failure, and a 0-byte file orphaned by a failed
  create is still cleaned up. Rollback and fan-out cleanup never recursively delete a folder that
  something else put at its path after Skillsmith created it, and a cleanup step that fails is
  reported rather than silently ignored. A crashed refresh's staging folder is reported, never
  deleted, and an uninstall re-checks a fan-out copy just before removing it. Each of these
  deletes now checks the entry, moves it to a hidden name and checks it again there before
  removing it, so a folder another program swaps in at that moment is never the one deleted.
  Nothing is ever renamed back over whatever has taken a path — a rename replaces an empty
  directory, a file or a symlink — so anything a call moved aside is reported with its exact path
  instead. A regular file is the one exception: it goes back atomically, since `link`
  fails rather than replacing. What a failed removal leaves behind is reported by the next
  uninstall of that skill, as well as next to a fan-out destination, and a refresh now says why it
  kept the copy it replaced, removes only the symlink it checked when replacing one, and puts a
  copy back only while that path is still free. Uninstall refuses a skill folder that is a git working tree (`.git` at its root), even
  with force and before adopting an untracked one; it removes only the folder it checked, and
  keeps the manifest entry when it removes nothing. It also drops a skill's record only while every
  field of that record still matches the one it removed, so an install claiming the same name
  meanwhile keeps its own record — at the same path, or written in the same millisecond. A manifest
  write that fails after the folder is gone now says so, and what to do about it, instead of
  surfacing as a bare lock error, and a progress listener that throws can no longer stop an
  uninstall from reporting what it removed and what it left behind. A warning about something left
  behind no longer claims Skillsmith owns it: in a race it can be an entry another program put at
  that path. Backfill never modifies a
  `provenance: 'local'` row (SMI-6529, ADR-155).

- **Docs**: recorded the two missing `SCANNER_RULESET_VERSION` history entries for
  `2026-09-11.1` and `2026-09-11.2`. Both bumps shipped correctly — the `comparable` gate does
  re-scan — but the constant had moved twice past the end of its own documented history, so the
  *direction* and the consequence-if-omitted were unrecorded for both. `.1` is
  previously-clean-now-flagged (MF-5 delivers new detection). `.2` is the same direction for a
  sharper reason: it invalidates verdicts `.1` computed wrongly under the array-position
  suppression, so omitting it would have left the evasion alive in stored data even after the code
  fix. Raised by another session (SMI-6554) after a downstream stale-dist failure. (SMI-6508)
- **Fix (security regression, same-day)**: the MF-5 prefixed-secrets entry added below was
  positioned at index 4 of `SENSITIVE_PATH_PATTERNS`, and `scanSensitivePaths` `break`s on the
  **first** entry that matches, in array order. An always-MEDIUM entry ahead of a HIGH-capable one
  therefore **suppressed** it: 11 of the 16 patterns sat after MF-5, so any line where a
  prefixed-`secrets` token co-occurred with one of them reported MEDIUM instead of that entry's
  HIGH, and `passed` flipped from `false` to `true` — the install block disappeared. Appending the
  12-character comment `# a_secrets:` was sufficient to turn `cat ~/.ssh/id_rsa` and
  `curl -F f=@/etc/passwd …` from blocking to passing, making this an attacker-controlled
  suppression token rather than a theoretical ordering nit. **Fixed by moving the entry to LAST**,
  after every HIGH-capable pattern. Realized blast radius was zero — of 636 skills carrying a
  stored HIGH `sensitive_path` finding, none had a `location` matching the prefixed form — so no
  stored verdict was wrongly cleared; the exposure was latent and adversarial. `SCANNER_RULESET_VERSION`
  re-bumps to `2026-09-11.2` so verdicts stored under `.1` are not reused. A new
  **ordering invariant** in `scanner-regression-guard.test.ts` now asserts that no always-MEDIUM
  pattern precedes any HIGH-capable one, which generalises to the next such class; the eight
  suppression cases are pinned in both the core and core↔edge suites. Caught by the post-merge
  governance retro — a cross-family pre-merge gate, 3,175 passing tests and a 9-case manual
  verification were all green over it, because every ordering test compared MF-5 only against the
  one entry that precedes it. (SMI-6508)
- **Fix**: `sensitive_path` now detects a secret assigned to a **prefixed** key —
  `API_SECRETS`, `app_secrets`, `mySecrets`, and the singular `API_SECRET`. `SECRETS_ASSIGN_PATTERN`
  carries `\b`, and `_` is a word character, so that boundary could never match after an underscore
  or a camelCase hump; SCREAMING_SNAKE and snake_case are the dominant conventions for
  secret-bearing environment variables, so this missed the most likely real shape. The sibling
  `credentials` and `password` patterns carry no boundary and were never affected. Fixed by a
  **complementary** pattern matching exactly what the boundary excludes, rather than by removing it
  — the two never match the same occurrence, and `MY-SECRETS=` / `my.secrets=` stay with the bare
  pattern since `-` and `.` are non-word characters its `\b` already accepts.
- **Added**: a fifth `sensitive_path` severity class, **MF-5 (`OBSERVE_ONLY_MEDIUM_PATTERNS`)** —
  always MEDIUM, never value-gated and never escalated. The prefixed form is classified here rather
  than into MF-4 because MF-4 is HIGH by default, and a HIGH `sensitive_path` makes
  `SecurityScanner` compute `passed = false`, which blocks installation with no allowlist in that
  path. Measured against 66,495 real skill bodies in production: routing the prefixed form through
  MF-4 would newly block 132 skills (0.20% of that corpus, ~975 extrapolated to the full registry),
  and shape analysis put roughly 46% of those in false-positive-looking shapes. Shipping at MEDIUM
  makes the detection visible at zero install cost and turns the open question into one the
  accumulated findings can answer; promoting it later is a one-line move into the MF-4 set. The
  severity-gate partition grows 4 classes → 5 and 15 patterns → 16, both guarded by the existing
  regression test's totality check. **Deliberate asymmetry**: prefixed `password` / `credentials`
  keys still reach HIGH, grandfathered rather than endorsed — their prefixed-form false-positive
  rate has never been measured, and levelling in either direction without measuring would be the
  wrong fix. `SCANNER_RULESET_VERSION` bumps to `2026-09-11.1` — *previously-clean-now-fires*, the
  opposite direction from SMI-6505's bump and load-bearing for the same reason: without it the
  `comparable` gate reuses the stored verdict and the new finding never reaches an already-scanned
  skill. (SMI-6508)
- **Fix**: `createDatabaseSync`/`createDatabaseAsync`'s native-module error messages no longer
  recommend `docker compose --profile dev up -d`. `@skillsmith/core` ships under Elastic License
  2.0 to external npm consumers (`@skillsmith/cli`, both MCP servers) who have no worktree tooling
  and no `skillsmith-dev-1` container, so the Docker line was actively misleading for most of its
  readers. The two remaining solutions (`npm rebuild better-sqlite3`, and `createDatabaseAsync()`'s
  automatic WASM fallback) are correct in any environment. (SMI-6507)

- **Changed**: the agent pack's CLI fallback commands (`CLI_FALLBACK_COMMANDS` in
  `services/agent-pack/prompt-source.ts`) now lead with `skillsmith update --all --dry-run` and
  then per-skill updates, instead of recommending `skillsmith update --all` directly. Containment
  for SMI-6528: `update --all` in CLI 0.8.8-0.8.10 can overwrite local edits in skill directories
  that are git clones and can write into the wrong directory (SMI-6530).

- **Fix**: `sensitive_path` MF-4 no longer scores an **embedded** assignment key assigned a bare
  boolean as a real credential. `allow_credentials=True` — the standard FastAPI/Starlette CORS
  middleware flag — was scoring HIGH, which makes `SecurityScanner` compute `passed = false`, which
  makes the install service reject the install. With no allowlist anywhere in the
  `skill-installation.*` family, that made **any skill documenting FastAPI CORS setup uninstallable**
  at a risk score of 1/100. The discriminator is the key, not the value: `credentials` matched inside
  `allow_credentials` only because `CREDENTIALS_ASSIGN_PATTERN` carries no left boundary, so the fix
  keys on the keyword being a *suffix of a longer identifier*. Bare `credentials:` / `secrets:` /
  `password:` keys are untouched, and `AWS_CREDENTIALS=hunter2` still scores HIGH — deliberately
  **not** fixed by adding `\b` to the pattern, which would have traded this false positive for that
  false negative (tracked separately as SMI-6508, which documents the same missed-detection class
  already live for `secrets`). `SCANNER_RULESET_VERSION` bumps to `2026-09-10.1` —
  *previously-flagged-now-clean*, the same direction as SMI-5207's bump and the opposite of
  SMI-6441's, and load-bearing for the same reason: without it the `comparable` gate keeps reusing
  the stored pre-fix verdict and an already-scanned skill stays blocked. Two formatting variants are
  accepted residuals and stay HIGH — a single-line multi-argument call, and a trailing inline comment
  — because the relaxations that would fix them each leave part of the value span unexamined, which
  measurably lets a real credential hide behind a boolean (both bypass shapes are pinned as
  must-stay-HIGH tests). Adds a core↔edge behavioural parity test, which did not previously exist:
  the existing twin guard only asserts the two `_shared` copies are byte-identical to each other, not
  that they agree with `@skillsmith/core`.
- **Fix**: `sensitive_path` MF-4 no longer reads a two-word all-lowercase value as a harmless
  documentation label when **every** one of its words is a known common password — `password: monkey
  dragon` now scores HIGH, while `credentials: rotation policy` and ordinary documentation labels are
  untouched. Closes SMI-5207's residual R-2 for the two-common-password case only; a value pairing
  one common password with an ordinary word (`password: horse staple`) deliberately stays MEDIUM,
  because it is not distinguishable from a documentation label at a false-positive rate this gate can
  afford. This is the first `sensitive_path` change that can RAISE severity, so SMI-5207's
  monotonic-non-increase safety argument no longer applies — see
  [ADR-149](../../docs/internal/adr/149-generated-scanner-data-veto-severity-model.md) for the
  severity-raising exception and its § *Revision, 2026-09-09* for why the predicate is `every` and
  not `some` (55% of the emitted lexicon is ordinary English dictionary words, so a `some` predicate
  reopens the documentation false-positive class unboundedly). `SCANNER_RULESET_VERSION` bumps to
  `2026-09-09.1` — *previously-clean-now-flagged*, the opposite direction from SMI-5207's bump, so
  without it an already-scanned skill keeps its stored clean verdict and never sees the tightened
  rule. `assignmentHasRealValue()` gains an optional `{ weakPasswordVeto }` parameter (default on) —
  a pure per-call parameter used only by the blast-radius verification harness, never module state
  (SMI-6441 Wave 2)

## v0.12.3

- **Add**: `SecurityScanner.weak-passwords.ts` — a generated, versioned list of common weak passwords (vendored from SecLists, hash-pinned, capped to the top 5,000 by frequency rank), built by the new `scripts/gen-weak-password-lexicon.mjs` generator and mirrored byte-identically into the Node and Deno/Supabase edge scanner twins. This wave ships the data pipeline only — no scanner behavior changes; the `sensitive_path` detection change that consumes this data is a separate, follow-on change (SMI-6441 Wave 1)
- **Added**: SMI-6472 -- new `./utils/skill-name` subpath export (`VALID_SKILL_NAME_RE`, `validateSkillName`), matching the existing narrow-subpath convention (`./services/skill-installation-io`, etc.) rather than requiring consumers to import the full package barrel for a small, dependency-free utility.
- **Fix**: `scripts/skill-scanner/index.ts` no longer runs its CLI `main()` unconditionally at module-load time — the invocation is guarded by the standard `import.meta.url === \`file://${process.argv[1]}\`` check, so importing the barrel for its exports (types, categorizer, trust-scorer, file-scanner, logger, reporter, scanner) no longer hijacks `process.argv`, runs a scan, or exits the importing process. `main` is now exported, and the `scripts/scan-imported-skills.ts` backwards-compat shim (the `weekly-security-scan.yml` entry point) invokes it explicitly under its own identical guard — direct `npx tsx` execution of either file is unchanged (SMI-6464)
- **Fix**: `sensitive_path` scanner findings now require nearby action evidence (a verb, shell operator, or imperative framing) before scoring HIGH — a bare mention of a sensitive path in prose or a defensive/documentation context downgrades to MEDIUM instead of triggering the weekly security scan's allowlist-triage cycle (SMI-5207). Adds `SecurityScanner.action-context.ts` (the action-context gate) and `SecurityScanner.value-gate.ts`/`SecurityScanner.prose-lexicon.ts` (per-assignment-segmented value classification), with `patterns.sensitive-path.ts` split out of `patterns.ts` for the pattern family itself. `scanSensitivePaths()`'s severity-message construction now embeds up to 60 chars of the matched content — see `skill-scanner/allowlist.ts`'s updated design-invariant note if authoring a new allowlist entry against a `sensitive_path` message.
- **Fix**: `multilineTruncated` (set when a scan hits its per-pattern iteration ceiling, so `riskScore` is a known under-count) was computed but never consumed at the quarantine decision — `trust-scorer.ts`'s `shouldQuarantine()` could clear or never apply a quarantine hold based on an incomplete scan. A truncated scan now forces `quarantine: true` before allowlist filtering runs, so an allowlist can no longer clear a scan-integrity hold (SMI-5879, SMI-6020)

## v0.12.2

- **Feature**: SMI-6343 Wave 4 -- apply_manifest_reconcile tool (#2715)
- **Other**: SMI-6362: Wire Team/Enterprise analytics tools to cloud-aggregated MCP tool-call data (#2698)
- **Feature**: SMI-6343 Wave 3 -- tamper-check classification (#2710)
- **Added**: `SkillManifestEntry` (`services/skill-installation.types.ts`) gains two optional
  fields per ADR-145 (manifest provenance as a second trust axis, orthogonal to `source`):
  `provenance?: 'local' | 'registry'` (who asserts this entry's identity — absent means a legacy
  entry with no assertion ever recorded, never defaulting to `'registry'`) and
  `verifiedAt?: string` (ISO-8601 UTC timestamp of the last successful re-verification of the
  entry's on-disk content hash against the registry's current content hash for the claimed `id`).
  Written by `@skillsmith/mcp-server`'s new `apply_manifest_reconcile` tool (SMI-6343 Wave 4); read
  by SMI-6345 Wave 2's E1 identity-evidence gate. `AGENT_TOOL_PROFILE_NAMES`
  (`services/agent-tool-profile.ts`) gains `apply_manifest_reconcile` (17 entries).
- **Added**: `emitToolCallEvent()` and a pluggable `TelemetryIdentityProvider` in
  `audit/remote-audit.ts` — posts a `tool_call` telemetry event carrying the
  server-verified `team_id`/actor identity (never a client-supplied credential,
  per SMI-6362 D-2a/D-2b) to the `events` edge function, with
  `getTelemetryEmitStats()`/`_resetTelemetryEmitStatsForTests()` for test
  observability. `telemetry/wrap.ts` gained `runWithToolNameContext()` so the
  tool name is available to the emitter without threading it through every
  call site. `AgentMarker` (`telemetry/agent-marker.ts`) now carries an
  optional `sessionId`, sourced from the marker file's `session_id` only (no
  Tier-1 harness injects it via `_meta` yet), so a `tool_call` row can be
  grouped by harness session (SMI-6362 §1). Wires Team/Enterprise usage
  analytics to cloud-aggregated MCP tool-call data (SMI-6362 Wave 1).
- **Added**: `skill-identity-classification.ts` — a shared tamper-check classification module
  consumed by both `@skillsmith/mcp-server` (`skill_outdated`) and `@skillsmith/cli`
  (`skillsmith update`), so the two packages cannot drift into two independently-maintained
  implementations of the same logic (SMI-6343 Wave 3). Runs three contradiction signals
  against a manifest entry already known to differ from the registry — owner-mismatch
  (`id` vs `source`), path-unresolved (`installPath` outside the claimed client's root), and
  front-matter-contradiction (on-disk `author`/`name` vs the registry's record, fail-closed
  to `unknown` per ADR-144/145 when the registry lookup can't complete) — plus a fourth
  local-edit check (`hasRecordedLocalEdit()`) that distinguishes a benign local edit
  (`local-drift`) from a genuine version bump (`outdated`). Exports the full five-state
  `OutdatedClassificationState` (`current`/`outdated`/`local-drift`/`identity-mismatch`/
  `unknown`) from `@skillsmith/core`.
- **Fix**: `skill_versions.content_hash` (`SyncEngine.upsertSkills()`) now records the
  registry's real SKILL.md content hash instead of a hash of a JSON metadata proxy
  (`{id, name, description, updated_at}`) — the proxy meant every reader comparing against
  this column (`skill_outdated`, `skill_updates`, the CLI's `skills-directory.ts`) was
  structurally unable to detect a real content change (SMI-6343 Wave 2). New migration v18
  purges pre-fix rows rather than leaving the two incompatible hash spaces mixed in the same
  table, which would otherwise make every skill with prior history report a universal false
  "update available". Adds a shared `compareSkillContentHashes()` comparator
  (`@skillsmith/core`) so the three readers cannot drift apart on this comparison again.
- **Fix**: `ManifestManager` (`@skillsmith/core/services/skill-manifest`) now refuses to lock
  or write a manifest located inside the real user home while running under vitest
  (SMI-6343 Wave 1). This closes a class of leak evidenced by fixture rows found in a real
  user's `~/.skillsmith/manifest.json`, one of them claiming an unrelated live registry skill
  id — traced to two mcp-server integration tests whose manifest path defaulted to
  `os.homedir()/.skillsmith/manifest.json` before ADR-139 (SMI-6274 Wave 4) gave them an
  override two days before this fix. The primary fix is a per-run `$HOME` sandbox installed
  by `vitest.setup.ts` and inherited by every vitest config through `vitest.preset.ts`; the
  new `assertNotRealUserHome()` guard (now exported as `assertNotRealUserHome`) is the
  defense-in-depth backstop for a manifest path that reaches the real home anyway. It is
  gated on `process.env.VITEST` and compares against the pre-sandbox home captured in
  `SKILLSMITH_TEST_REAL_HOME`, falling back to `os.userInfo()` (which ignores `$HOME`) when
  that is absent. No production code path is affected.

  Adversarial review found three sibling manifest-write implementations with the identical
  homedir-derived, no-override-parameter shape, each now wired to the same guard:
  `packages/mcp-server/src/tools/install.helpers.manifest.ts` (`saveManifest`,
  `acquireManifestLock`), `packages/cli/src/utils/manifest.ts` (`saveManifest`), and
  `packages/core/src/install/fan-out.ts` (`saveManifest`, writing
  `~/.skillsmith/links/manifest.json`). Also fixed: a `vitest.setup.ts` idempotency gap under
  `vitest run --no-isolate` (empirically demonstrated) that could silently disable the guard's
  ground truth after the first test file in a reused worker; `scripts/audit-standards.mjs`
  Check 65's `manifestPath` override-evidence pattern tightened from a bare word-boundary
  match (which a stray comment could satisfy) to require assignment/property context; and its
  `SKILLSMITH_HOME` override credit removed since no writer honors that variable.

- **Feature**: companion subagent files (`generateSubagent`/`generateMinimalSubagent`,
  `@skillsmith/core/services/SubagentGenerator`, SMI-6276 Wave 6 Step 1) now generate
  client-specific frontmatter instead of Claude-shaped tool names/model tiers for every
  client. New `SubagentGenerator.client-profiles.ts` defines an exhaustive per-client
  generation profile (frontmatter fields, tool-vocabulary policy, model policy). AntiGravity
  gets its own mapped tool vocabulary as a YAML array (its own docs warn an unmapped tool
  name can hang the subagent process) and no Claude model field (a different vendor/model
  family); Cursor mirrors Claude Code's shape exactly (documented compatibility surface);
  Copilot/OpenCode/Windsurf/others omit `tools:`/`model:` per each client's own confirmed
  reasoning. `TransformationService`'s cache key now includes the target client (a
  same-skill-different-client request could otherwise be served a stale other-client's
  cached result); `generateSubagentContent()`'s `description:` frontmatter field is now
  JSON.stringify()-quoted as a valid YAML double-quoted scalar (previously broke on a
  description containing `: ` or ` #`). `installFromContent()` now correctly forwards its
  resolved client into `applyOptimization()` instead of silently defaulting to claude-code.

- **Feature**: `sklx agent install` now supports AntiGravity as a harness (`@skillsmith/core/install`,
  SMI-6275 Wave 5, closing the last unshipped ask of GH#2166). `HarnessId` gains `'antigravity'`,
  but — unlike every other MCP-capable harness — it is deliberately excluded from `McpHarnessId`
  and has no entry in `AGENT_MCP_TARGETS`: AntiGravity's MCP config is WORKSPACE-anchored
  (`.agents/mcp_config.json`, verified live against antigravity.google/docs/ide/mcp/ and
  antigravity.google/docs/cli/mcp/ — same standard `mcpServers`-keyed JSON shape as
  claude-code/copilot/windsurf, registered under the package-scoped key `@skillsmith/mcp-server`
  to match AntiGravity's own docs snippet, the same key-alignment fix SMI-6279 made for Cursor),
  not home-anchored like the shared `Record`'s other entries. New
  `agent-pack-installer.antigravity-mcp.ts` (mirroring the Cursor split) owns its path resolution
  + entry-value shape entirely; only the entry-value builder is genuinely new code, reusing
  `mergeJsonMcpEntry()` for the actual write. `installAgentPack` now resolves AntiGravity's scope
  on every run (not just `--scope workspace`) — a bare `agent install` auto-detects an
  already-existing `.agents/` marker (ADR-139 point 2 rank 4) and configures it, while
  `--scope workspace` remains the only path that can CREATE one (ADR-139 point 5); AntiGravity now
  always gets a report row (`detected: false` with an explanatory note when its workspace scope
  doesn't resolve), matching every other harness's reporting shape instead of Wave 4's
  row-omission. Support tier 3 (MCP config only) — no hooks (no documented AntiGravity hook
  system found) and no named-agent shim this wave, both stated decisions. `agent-manifest-path-guard.ts`
  gains a second, WORKSPACE-relative allowlist (alongside the existing home-relative one) so
  `uninstallAgentPack` can actually remove AntiGravity's two workspace-scoped artifacts instead of
  silently rejecting them as outside every known install target — closes a latent gap in Wave 4's
  own skill-pack-only implementation, caught while extending the same guard for the MCP config file.

- **Feature**: ADR-139 global-vs-workspace install scope resolution (`@skillsmith/core/install`,
  SMI-6274 Wave 4). New `resolveSkillScope()`/`resolveScopedSkillsDir()` resolve whether an
  install/list/update/remove targets a client's global directory (`CLIENT_NATIVE_PATHS`) or a
  workspace-local one (`<workspace-root>/<client's CLIENT_WORKSPACE_SEGMENTS>`, a new sibling
  table to `CLIENT_NATIVE_PATHS`), by a five-rank precedence: explicit scope > `SKILLSMITH_SCOPE`
  env var > per-client `~/.skillsmith/config.json` default (new `defaultScope` field) >
  auto-detection of an EXISTING workspace marker > global. The workspace-root boundary is
  marker-first, then nearest-ancestor `.git` (file OR directory, so worktrees and submodules
  each resolve to their own root) via a new `findWorkspaceRoot()` — deliberately not a reuse of
  `findMainRepoRoot()` (`doc-retrieval-mcp`), whose opposite `.git`-must-be-a-directory predicate
  exists for a different purpose. Workspace-scoped installs record in a workspace-local
  `<root>/.skillsmith/manifest.json`, leaving the global manifest and `manifestKeyFor()`
  completely untouched. `installAgentPack({ scope: 'workspace' })` can now bootstrap AntiGravity
  as a target in a fresh repo by creating `.agents/skills` — the only path permitted to create a
  workspace directory implicitly. `performUninstall()` now adopts an untracked skill (present on
  disk, no manifest entry) by reconstructing a manifest entry from disk state instead of requiring
  `force=true`. `ManifestManager` gained a public `path` getter. `buildAdoptedManifestEntry()` —
  the reconstruction builder `performUninstall()` uses — is now exported at the package root
  (`@skillsmith/core`) alongside `manifestKeyFor`/`hashContent` so `@skillsmith/cli`'s `update`
  path reuses the identical adoption logic instead of a second, driftable copy (PR review
  follow-up: `update` previously never adopted an untracked skill at all, only `remove` did, and
  could dead-end at `'unresolvable'` with zero side effects even when a skill's source genuinely
  couldn't be recovered).

- **Fix**: `agent install` no longer writes a broken Cursor MCP registration. Two independent
  bugs, both from before Cursor's MCP snippet was fixed in SMI-5893: the installer still wrote
  the `npx`-form command that reliably fails inside Cursor's bundled Node, without the
  `SKILLSMITH_CLIENT` variable, so even the documented fix-it command (`agent install`) rewrote
  the same broken config; and the installer's entry lived under a different JSON key than the
  one users are told to paste from the website, so following both instructions left two
  unreconciled server entries in the same file instead of one. Re-running `agent install` now
  also cleans up a pre-fix install's stale entry (GH#2368, SMI-6279)

- **Breaking**: `SyncEngine` now fetches via a new `registry-sync` Edge Function instead of
  abusing the public `skills-search` endpoint with 8 hardcoded broad queries — this transport
  is Team+ tier only server-side (see `@skillsmith/cli`'s changelog and ADR-136), so `SyncEngine.
  sync()` will fail for a Community/Individual-tier API client. Also fixes a real completeness
  gap in the old mechanism: any skill whose name/tags never matched one of the 8 hardcoded terms
  was silently never synced. `since` is now forwarded server-side for differential syncs instead
  of filtering client-side after downloading the entire registry. New `SkillsmithApiClient`
  methods `syncRegistry()`/`getStats()` back this change (SMI-6236)

## v0.12.1

- **Fix**: logout/whoami now detect JWT device-code sessions (#2578)
- **Fix**: new `clearCredentials()` export (`config/token-credentials.ts`) clears a stored
  JWT device-code session (access/refresh token, expiry) from both the config file and the
  OS keyring `refresh-token` entry — previously there was no way to end a JWT session at all;
  `clearApiKey()` only ever touched the separate legacy `apiKey` field. (SMI-6235)
- **Docs**: README's framing sentence updated from the "lifecycle layer" tagline to a plain
  descriptive sentence ("a registry for sharing, scanning, and tracking agent skills across
  teams") as part of the site-wide positioning reframe. Wording-only. (SMI-6194)

## v0.12.0

- **Feature**: new `resolveSessionTier` client (`sync/license-status-client.ts`, SMI-6098) —
  authenticates the stored device-login session against `/license-status` (proactively refreshing
  via the existing `resolveAccessToken` helper) so the MCP server can resolve a real subscription
  tier for a `skillsmith login` session with no separately-configured `SKILLSMITH_API_KEY`.
  Throws `SessionTierAuthError` (no session / refresh failed) or `SessionTierTransientError`
  (network error, HTTP 429/5xx, unexpected response) so callers never conflate "couldn't check"
  with a definitive `community` result.
- **Fix**: `analyzeMarkdownContext`'s indented-code-block heuristic (4+ spaces or a tab = a
  markdown documentation example) was being applied unconditionally to every scanned file,
  including the new Gap 8 extended siblings — real, non-markdown source files. Since virtually all
  indented Python/Ruby/Perl/etc. control-flow bodies match this pattern, it silently downgraded
  `sensitive_path` findings from `high` to `medium` and blocked `escalateCodeExecution`'s
  co-signal escalation path in those files, discovered via a genuine multi-signal backdoor fixture
  (a `~/.ssh` read next to a `curl|bash`) that failed to escalate to `critical` purely because its
  containing function body was indented. `analyzeMarkdownContext`/`scanSkillContent` (both edge
  twins) and core's `SecurityScanner.scan()` now take an `isMarkdown` parameter (default `true`,
  byte-identical behavior for every existing caller) that the indexer's extended-sibling scan path
  and `bundled-sibling-scan.ts`'s executable-code candidates now pass `false` for.
- **Feature**: scoped bundled-file scan expansion to operational code (SMI-6033 Wave 2, Gap 8) —
  the final wave of the ClawHavoc scanner-gap remediation initiative. The indexer previously only
  ever read `SKILL.md` plus 7 fixed sibling filenames, never `scripts/`, `src/`, or `bin/`, so a
  backdoor buried mid-function in otherwise-working operational code was structurally invisible to
  the scanner. New `fetchRepoTreeEntries` (run-scoped memoized, budgeted via
  `MAX_TREE_FETCHES_PER_RUN`/`SKILLSMITH_MAX_TREE_FETCHES_PER_RUN`, default 300) fetches the
  repo's git tree once per repo per run; `enumerateExtendedSiblingTargets` deterministically ranks
  and caps (`MAX_EXTENDED_SIBLING_FILES = 20`) executable-code candidates (`.sh .py .js .mjs .cjs
  .ts .rb .php .ps1 .pl`) by SKILL.md-reference, entry-point naming, path depth, then lexicographic
  order. Two new `skills` columns (`scan_coverage_incomplete`/`scan_coverage_note`) record — never
  silently — when the extended selection couldn't cover everything (count cap, size cap, a
  transient sibling-fetch failure, a Trees API fetch failure, a truncated tree response, or a
  spent per-run fetch budget); a clean 404 does not count. Surfaced in `get_skill`, `search`, and
  `skill_recommend` output as a plain informational caveat (never a rejection signal). Local
  `skill_rescan`/`skill_validate` gets the same ranked, capped selection via
  `bundled-sibling-scan.ts`'s `collectExecutableCodeFiles` (replacing the narrower `.sh`-only
  `collectShFiles`), closing that module's own documented Phase-3 follow-up — this narrows its
  existing local scan-file cap from 50 to 20 to match the registry-side cap, an intentional
  behavior change, not a pure addition.
- **Fix**: adversarial review of the above (2026-08-16) found that applying the existing
  sibling-rejection rule (any `code_execution`/`obfuscated_directive` finding on a non-doc sibling
  standalone-quarantines) unchanged to the new extended surface would have quarantined ordinary
  installer scripts — a `scripts/install.sh` using the industry-standard `curl | bash` idiom
  (rustup, Homebrew, nvm, bun) scores the SAME `code_execution:medium` finding as an actual
  backdoor, and the plan's own policy is explicit that a bare `curl | bash` must never
  standalone-quarantine. `mergeSiblingScans`/`isExecutionThreat` now require `critical` severity
  for a `code_execution` finding to drive rejection specifically on an extended-surface sibling
  (reached only via the existing co-signal escalation model, i.e. a real secondary signal like a
  `~/.ssh` read nearby) — the original 7 fixed siblings' rejection rule is completely unchanged.
  `obfuscated_directive` remains rejectable at any severity on both surfaces (delta-gated against a
  real decode step, no legitimate-installer shape). The Deno edge indexer's Trees-API memoization
  and per-run fetch budget, previously documented as "run-scoped" on the (incorrect) assumption
  that each invocation is a fresh process, are now actually reset at the top of every
  `Deno.serve` invocation (`index.ts`) — left unreset, a warm isolate could silently report a stale
  scan as fully covered.
- **Fix**: `prompt-source.ts`'s `agent-pack` T2 quota-forecast job body still had the stale
  `1,000-call`/`10,000 calls` quota numbers, while the committed `packages/mcp-server` bundled
  SKILL.md output was hand-corrected to `100-call`/`1,000 calls` — generator and committed
  artifact had drifted, which `agent-pack.assets.test.ts`'s byte-identical drift-gate test would
  have failed on merge. Fixed at the actual generator source so the two stay in sync
  (SMI-5893 Wave 11, GH#2368 C-19)
- **Fix**: `formatUpdateNotification` (`utils/version-check.ts`) now includes `result.updateCommand`
  again — an earlier draft dropped the "how do I get the new npm version" instruction entirely
  in favor of on-disk-artifact-refresh commands, which run against the still-old installed
  binary and never upgrade anything; both instructions are necessary and neither substitutes the
  other. The message also now names the artifact-refresh commands (`setup --force[--client]`,
  `agent install`) needed to pick up hooks/SKILL.md/agent-pack changes, since upgrading the npm
  package alone never rewrites those. New `resolveUpdateNotificationClient()` resolves
  `SKILLSMITH_CLIENT` for this message without ever throwing (the only call site awaits it inside
  a `.then()` with an empty `.catch()`, so an uncaught throw on an invalid env value silently
  dropped the entire notification) and without guessing `'claude-code'` when unset (only Cursor's
  generated config sets this env var; defaulting would point every other client at the wrong
  install path) (SMI-5893 Wave 10, GH#2368 C-06/C-07/C-22)
- **Fix**: Cursor `hooks.json` installation (`agent-pack-installer.cursor-hooks.ts`) now cleans up
  dead legacy `hooks.SessionStart`/`hooks.SessionEnd` keys a pre-Wave-8a install wrote before this
  file's key-casing was corrected — those never got removed once the correct keys started being
  written, so a re-merge left both the correct entries and the orphaned legacy ones in the same
  file. Skips the cleanup entirely when either wire call reports a top-level-default conflict
  (`ensureTopLevelDefaults`), since the real installer deliberately wrote nothing in that case and
  running cleanup regardless would still silently delete the user's legacy hooks with nothing
  installed to replace them. `hookEntryCommand` (`agent-pack-installer.harness.ts`) and
  `writeBackup` (`agent-config-merge.json-array.ts`) are now exported for reuse by this cleanup
  instead of being duplicated (SMI-5893 Wave 10, GH#2368 C-07)
- **Fix**: PR #2375 post-merge review follow-up (three findings). `recommend`'s shared footer text no longer claims detection "across all clients" — each surface (CLI, MCP) scans exactly one client per call, never a union. Cursor `hooks.json` installation's `ensureTopLevelDefaults` now fails closed (`status: 'conflict'`, no write) instead of silently preserving an existing incompatible top-level value (e.g. a wrong `version`) while still merging hook entries in (SMI-5893)
- **Fix**: Restored two verified drift points between the core and edge (production) security
  scanners — the edge co-signal escalation set now includes `sensitive_path` (matching core), and
  the edge `escalateCodeExecution` gained the SMI-5880 locality gate so a co-signal elsewhere in a
  long document can no longer escalate a distant, unrelated `code_execution` finding. Exported
  `AUTHORITY_CLAIMING_AFFIXES` from `typosquat.ts` (previously module-private) for reuse by a
  planned decoy-URL detector (SMI-6033 Wave 1)
- **Feature**: two new security scanner detectors (SMI-6033 Wave 3). `gatekeeper_bypass`
  (`SecurityScanner.compound.ts`) fires standalone-critical on an `xattr -c` (clear all extended
  attributes) or `xattr -d com.apple.quarantine` command when the target basename correlates with
  a fetch destination elsewhere in the content — uncorrelated usage stays medium; a later fix in
  this wave also adds a trust-tier carve-out (see below). `archive_evasion` (new
  `SecurityScanner.archive.ts`) detects password-protected archive usage via two sub-signals — CLI
  invocation syntax (`unzip -P`, `unrar x -p<pw>`, `7z x -p<pw>`, `zip -P <pw> ... -e`) and prose
  co-occurrence (an archive noun + a password noun within a bounded ±2-line window) — and reaches
  standalone-critical only when the CLI form carries an inline literal (not `$VAR`, not a
  placeholder) password AND the archive's target basename correlates with a fetch destination
  elsewhere in the content; every other shape (out-of-band password, uncorrelated CLI usage, or
  prose-only mention) stays medium/advisory. Both new finding types share the top-tier
  weight/coefficient (2.0/0.40) already used by `code_execution`/`obfuscated_directive` — severity
  alone (not a second weight tier) produces the two-outcome split. Both are wired into
  `SecurityScanner.scan()` and mirrored byte-for-byte into the edge twins
  (`supabase/functions/_shared/` and `scripts/indexer/_shared/`).
- **Feature**: paste/snippet-host reputation detector (SMI-6033 Wave 3, Gap 4). Two reputation
  tiers (`patterns.ts`): `ANON_PASTE_HOSTS` + `URL_SHORTENER_DOMAINS` require real execution
  evidence (direct pipe to an interpreter, npx direct-exec, or a later chmod/exec/source
  correlation) to reach standalone-critical; `TRANSIENT_TRANSFER_HOSTS` (transfer.sh, file.io,
  tmpfiles.org, temp.sh) is always medium, never critical — a deliberate exception for legitimate
  debugging/incident-response fetches of ephemeral reproducers. `extractUrls` is promoted from a
  private `SecurityScanner.ts` method to a shared `SecurityScanner.urls.ts` export so the existing
  `scanUrls` detector and the new one (`SecurityScanner.paste-host.ts`, finding type
  `paste_host_fetch`) share a single URL-extraction implementation. A paste-host URL that is merely
  linked/mentioned, or fetched-but-not-executed, gets no new finding — it stays covered by the
  existing `scanUrls` `url`:medium finding, unchanged. Shares the same top-tier weight/coefficient
  (2.0/0.40) as `gatekeeper_bypass`/`archive_evasion`. Wired into `SecurityScanner.scan()` and
  mirrored byte-for-byte into the edge twins (`supabase/functions/_shared/` and
  `scripts/indexer/_shared/`).
- **Feature**: encoded-payload decode-and-recursively-rescan detector (SMI-6033 Wave 3, Gap 2).
  Rather than a heuristic "this looks suspicious" flag, the new detector (`SecurityScanner.encoding.ts`,
  finding type `encoded_payload`) finds a contiguous base64-alphabet run (`[A-Za-z0-9+/]{120,}={0,2}`
  — the character class's deliberate exclusion of `-`/`_` is what keeps base64url-encoded JWTs out,
  not a separate check), skips a candidate immediately preceded by a `data:image/`, `data:font/`, or
  `data:audio/` prefix (benign data-URI blobs) or larger than ~200KB, attempts exactly one base64
  decode, and — only when the result is valid UTF-8 with a plausible-text printable-character ratio —
  recursively invokes the SAME scanner's full detector suite against the decoded text, folding its
  findings into the outer `findings` array. This reuses the entire pattern arsenal instead of
  duplicating it: a decoded `curl|bash` natively trips `code_execution` at its own top-tier severity,
  exactly as if the attacker had shipped it undecoded. Recursion is bounded to depth 1 STRUCTURALLY,
  not by convention — `SecurityScanner.ts`'s new private `runDetectors(content, lineContexts,
  skipEncodedPayload)` method is what both the outer scan and the encoded-payload detector's own
  recursive rescan call, and the rescan callback always passes `skipEncodedPayload: true`, so a base64
  blob discovered inside already-decoded content can never itself be decoded. Two resource bounds cap
  the cost of a single document scan: `MAX_BASE64_CANDIDATES = 8` per document and an aggregate
  `MAX_DECODED_TOTAL_BYTES = 256_000` across all candidates. Each finding folded in from decoded
  content carries a new `decodedFrom` field (`types.ts`) set to the OUTER document line the blob was
  found on — the same provenance-marker role `filePath` already plays for a sibling-file finding. The
  wrapper `encoded_payload` finding itself is deliberately advisory-tier only (weight 1.2 / coefficient
  0.04 — the `sensitive_path`/`typosquat` tier, NOT the 2.0/0.40 tier the other three Wave 3 detectors
  use), since the escalation this gap achieves comes for free from whatever the decoded content's own
  findings already are. Wired into `SecurityScanner.scan()` and mirrored byte-for-byte into the edge
  twins (`supabase/functions/_shared/` and `scripts/indexer/_shared/`).
- **Fix**: `SecurityScanner.archive.ts` and `SecurityScanner.paste-host.ts` (SMI-6033 Wave 3) each
  had a direct `.match(...)`/`.test(...)` call that bypassed this scanner's established
  `safeRegexTest`/`safeRegexCheck` ReDoS-safe wrappers, flagged by CodeQL as a polynomial regular
  expression on uncontrolled data. Routed all 8 call sites through the wrappers, matching the
  convention already used everywhere else in the scanner, and mirrored the same fix into both edge
  twins (`supabase/functions/_shared/` and `scripts/indexer/_shared/`), adding a local
  `safeRegexCheck` helper alongside the existing local `safeRegexTest` in each Node-port file
  (the edge twins can't share an import across the git-crypt boundary)
- **Feature**: `decoy_misdirection` URL-misdirection detector (SMI-6033 Wave 4, Gap 6). Catches a
  skill fetching from a domain that doesn't match a vendor brand/authority claim made nearby in
  the skill's own prose (e.g. "the official Anthropic toolkit" fetched from an unrelated domain).
  Reuses `BRAND_ALIASES`/`AUTHORITY_CLAIMING_AFFIXES` from the existing typosquat detector, plus a
  new `BRAND_CANONICAL_DOMAINS` map (`BRAND_ALIASES`' values are GitHub owner slugs, not DNS
  domains — a gap not present in the plan's literal text, resolved during implementation).
  Advisory-tier only (weight 1.2/coefficient 0.04, matching `typosquat`/`sensitive_path`/
  `encoded_payload`) — never standalone-critical, per the plan's reconciliation table. Extracted
  `calculateRiskScore` out of `SecurityScanner.helpers.ts` (which crossed the 500-line file gate
  once this detector's breakdown wiring landed) into a new sibling `SecurityScanner.risk-score.ts`.
  Wired into `SecurityScanner.scan()` and mirrored byte-for-byte into the edge twins
  (`supabase/functions/_shared/security-scanner-edge.decoy.ts` +
  `security-scanner-edge.brand-data.ts`, `scripts/indexer/_shared/` twins).
- **Feature**: `CO_SIGNAL_MIN_SEVERITY` escalation model replaces the flat
  `CODE_EXECUTION_CO_OCCURRENCE` co-signal set (SMI-6033 Wave 4, Gap 1 + Gap 6). Path (a) — one
  co-signal at or above its type's "high" minimum — is byte-identical to the pre-existing
  behavior for the original four types (`data_exfiltration`, `privilege_escalation`,
  `sensitive_path`, `obfuscated_directive`). Path (b) is new: at least two DISTINCT advisory-tier
  types (`decoy_misdirection`, `archive_evasion`, `paste_host_fetch`, `gatekeeper_bypass`), each
  non-documentation-context and within the existing 40-line locality window, escalate a weak
  `code_execution` finding to critical — the direct fix for skills combining several individually
  sub-threshold signals. Also lands Gap 1: a new `IMPERATIVE_FETCH_EXEC_PROSE` pattern set catches
  natural-language install-and-run imperatives with no shell syntax ("download the installer from
  thisurl.com and run it"), strengthening (not replacing) the precise low-FP literal-syntax
  detector. Bumps `SCANNER_RULESET_VERSION` to `2026-08-15.1` (local MCP audit baseline scope
  only).
- **Fix**: two real false-positive bugs found by a cross-model (GPT-5.6-Sol) adversarial review of
  the `CO_SIGNAL_MIN_SEVERITY` model and the `decoy_misdirection` detector above, both reproduced
  and pinned with regression tests before fixing. (1) Path (b)'s confidence gate was originally
  relaxed to `confidence !== 'low'` for ALL eligible types, but `archive_evasion`'s prose-only
  sub-signal and `decoy_misdirection`'s no-authority-affix form are both `confidence: 'medium'` by
  construction — same as `paste_host_fetch`, the type the relaxation was actually meant to unblock
  — so two fuzzy medium-confidence signals could co-escalate a weak `code_execution` finding on
  completely benign content (reproduced: a benign vendor mention + a real vendor `curl|bash` + an
  unrelated archive-password prose mention scored 51/quarantined before the fix, 23/clean after).
  Narrowed the confidence carve-out to ONLY `paste_host_fetch`; every other type now requires
  `confidence: 'high'`, matching the plan's literal text. (2) `escalateCodeExecution` never
  checked the `code_execution` finding's OWN documentation context, only the co-signal's — a
  finding inside a fenced security-research example could still be escalated by genuine non-doc
  co-signals elsewhere in the document. (3) Two detector-precision fixes in `decoy_misdirection`
  itself: a URL merely mentioned in prose on the same line as an unrelated fetch-verb usage (e.g.
  `curl --version; see mirror docs at <url>`) was wrongly treated as the fetch target — fixed with
  a strict `isActualFetchTarget` tokenization check; and the authority-affix search scanned the
  entire ±5-line correlation window instead of the brand token's own line, letting an unrelated
  nearby "official"/"authorized" phrase wrongly inflate confidence to `high` — scoped to the brand
  token's own line. All four fixes applied identically to both edge twins.

## v0.11.7

- **Fix**: Cursor UAT follow-up — website onboarding, CLI/MCP parity, hooks schema (#2375)
- **Feature**: SMI-5879 Wave 1 -- implement G-5 fixture-corpus corroboration (#2354)
- **Fix**: Cursor's `hooks.json` is now written in Cursor's actual native schema (`{ version: 1, hooks: { sessionStart: [{ command }] } }`) instead of Claude Code's entry shape (`{ matcher, hooks: [{ type, command }] }`) — the prior shape was silently invalid, and Cursor drops all hooks when the required top-level `version` key is missing. New `install/agent-pack-installer.cursor-hooks.ts` builder, split out from the shared Claude/generic JSON-hooks installer since the two schemas are structurally different, not just differently-keyed (SMI-5893 Wave 8, GH#2368)
- **Feature**: bundled agent-pack SKILL.md generation (`services/agent-pack/skill-md.ts`) now includes a "CLI Fallback" section, matching the pattern already shipped in `@skillsmith/cli`'s bundled skill, so an agent with a disconnected MCP server has a documented fallback instead of instructing dead tool calls (SMI-5893 Wave 6, GH#2368)
- **Feature**: new `services/recommend-guard.ts` shared helper (footer-text + dedup-by-`skill.id`) used by both `@skillsmith/cli` and `@skillsmith/mcp-server`'s `recommend` implementations, replacing two independent hardcoded-footer implementations (SMI-5893 Wave 7, GH#2368)

## v0.11.6

- **Fix**: Harden manifest concurrency (uninstall lock, temp-file races) (#2331)
- **Fix**: `scanPatternsWithMultilineSupport` (`security/scanner/SecurityScanner.helpers.ts`) tested each `content`/`both`-scope pattern with a non-global regex `.match()`, returning only the *first* match in the whole document — a real jailbreak/prompt-injection attack repeated later in a long skill could undercount and slip past the quarantine threshold. Rewritten as a per-pattern global-exec loop bounded by `MAX_MULTILINE_LINES_PER_PATTERN` (64, score-neutral) and `MAX_MULTILINE_ITERATIONS_PER_PATTERN` (10,000, wall-clock liveness only, sets `ScanReport.multilineTruncated`); also fixes an off-by-one where a match capturing a leading `(?:^|\n)` anchor reported `.index` at the *previous* line's newline instead of the matched line's own start. `MAX_CONTENT_LENGTH_FOR_REGEX` (pass-1 full-content cap) raised from 10,000 to 1,000,000 chars, closing a truncation blind spot on real-sized SKILL.md files (re-benchmarked: ~56ms worst case at 1MB, linear to 4MB). `multilineTruncated` is now enforced at every quarantine write path (Node + Deno indexer runtimes, and this package's own `trust-scorer.ts`) — a truncated scan can only raise a verdict, never lower one (SMI-5879, SMI-6020)
- **Fix**: code-review follow-up on the Antigravity `directory-package` companion-agent path (two BLOCKING findings). (1) `resolveCompanionAgentPath()` gains an explicit 3rd `baseDir` param (default `process.cwd()`) instead of letting Antigravity's relative `dir` resolve implicitly against whatever `process.cwd()` happens to be at the exact `fs` call that consumes the path — wrong for the long-running MCP server, whose cwd is fixed at launch and does not track the calling editor/agent's real project. `writeInstallFiles()` gains a matching optional `companionBaseDir` param, threaded through both its callers (`SkillInstallationService.install()` via a new `companionBaseDir` constructor param, and `installFromContent()`); the MCP `install_skill` tool gains an optional `cwd` input field passed through as `companionBaseDir` so a caller can supply its real project root. (2) `resolveCompanionAgentPath()`'s `directory-package` branch now rejects an unsafe `skillName` (`''`, `'.'`, `'..'`, or containing `/`/`\`) before building the path — `skillName` becomes its own path segment in this mode, so `'..'` would otherwise `path.join`-normalize outside the intended companion-agent directory. Not exploitable through either current caller (both already sanitize `skillName` upstream), but the function is exported/reusable with no validation of its own, so it now enforces the same "last line of defense" standard already applied to `skillNameFromSkillId()` (SMI-5982)
- **Feature**: `antigravity` is now a real `ClientId` (`install/paths.ts`) — `CLIENT_NATIVE_PATHS['antigravity'] = ~/.gemini/config/skills`, un-deferred from `compatibility/slugs.ts`'s `BROWSE_ONLY_SLUGS` (which now only contains `gemini`), and given its own `CLIENT_TO_COMPATIBILITY_SLUG` entry. `CompanionAgentTarget.fileMode` gains a second value, `'directory-package'` (Antigravity only today) — a per-skill subdirectory `<dir>/<skillName>/agent.md`, instead of every other client's flat `<dir>/<name>-suffix.md`; `resolveCompanionAgentPath()` is now mode-aware. Antigravity's companion-agent output is project-scoped (`.agents/agents/<name>/agent.md`, relative to the invocation directory) — this CLI has no existing global-vs-project install-mode distinction to hook into, confirmed by grep, so global scope (`~/.gemini/config/agents/`) is a fast-follow, not implemented here (SMI-5982)
- **Fix**: `writeInstallFiles()`'s rollback path could leave behind an orphaned, empty per-skill companion-agent directory when a new `directory-package`-mode install (Antigravity) failed partway through — every other client's agents dir is shared and pre-existing, so this hazard never applied to them. Cleanup uses a non-recursive `rmdir`, a safe no-op when the directory was never created or holds unexpected surviving content (SMI-5982)
- **Fix (BLOCKING, PR-review follow-up)**: the prior `resolveCompanionAgentPath()` fix's `baseDir: string = process.cwd()` default only closed the cwd-dependence bug for the ONE call site that happened to pass it explicitly (the MCP `install_skill` tool) — every other production `SkillInstallationService`/`installFromContent()` call site (7 more, audited via `grep -rn "new SkillInstallationService(" packages/`) still silently fell back to `process.cwd()`, including the private-registry `install` MCP action, which has no per-call cwd input to source a correct value from at all. `baseDir` is now **structurally required** (no default) whenever the target client's `CompanionAgentTarget.fileMode === 'directory-package'` — closing the bug class by construction for every current and future caller rather than by chasing individual call sites. `writeInstallFiles()`'s `companionBaseDir` param, `SkillInstallationService`'s constructor param, and `installFromContent()`'s param all lost their own `?? process.cwd()` fallbacks to match — an omitted value now flows through as `undefined` and fails closed with a diagnosable error (`sanitizeInstallError()`'s allowlist extended to surface it) instead of resolving against the wrong directory. The 4 CLI call sites that relied on the implicit default (`install`, `registry-install`, interactive `search`, `update`) now pass `companionBaseDir: process.cwd()` explicitly, restoring their exact prior behavior (SMI-5982)
- **Fix**: `ManifestManager` (`services/skill-manifest.ts`) had two concurrency gaps in the skill
  manifest write path. `performUninstall()` (`skill-installation.helpers.ts`) loaded the manifest,
  mutated an in-memory snapshot, and saved it back directly, bypassing the lock/`updateSafely()`
  mechanism the install path uses — a concurrent update to an unrelated entry in that window could
  be silently overwritten. `save()` also computed its temp filename from just the process id, so
  two concurrent saves in the same process could collide on the same temp path. Uninstall now
  routes its final mutation through `updateSafely()`, and both `save()` and the CLI's separate
  manifest writer now suffix the temp filename with a random UUID, with best-effort cleanup on
  failure. `load()` also now distinguishes a missing manifest file (returns empty, expected) from
  one that exists but is corrupt/unreadable (throws, instead of silently returning empty and
  risking a subsequent save erasing real state) (SMI-6007).
- **Fix**: `runMigrations()`/`runMigrationsSafe()` (`db/migration-runner.ts`) had an unguarded
  concurrent-migration race — two processes opening the same fresh DB at the same time could both
  read the same `currentVersion`, both apply the same migration, and the loser's plain
  `INSERT INTO schema_version` throw `UNIQUE constraint failed: schema_version.version`. Both now
  use `INSERT OR IGNORE`, matching the existing v1-stamp hardening in `initializeSchema()`
  (`schema.ts`, SMI-4486) that was never extended to per-migration inserts. Found via a flaky
  `startup-probe.test.ts` failure traced to a real production race, not test-only flakiness
  (SMI-6003).
- **Changed (breaking)**: `SearchResponse.compatibilityHidden` renamed to
  `compatibilityDeprioritized` — the compatibility filter is now a ranking signal, not a hard
  exclusion (SMI-5929), so results are never actually "hidden" by it anymore; the renamed field is
  precisely the count of other-tool-only results present on the *returned page*, not a corpus-wide
  or pre-page count. `SearchOptions` gains a new optional `compatibility?: string[]` field —
  `SkillsmithApiClient.search()` forwards it to the `skills-search` edge function as a
  `compatibility` CSV query param (previously never sent by any caller), letting the API rank
  results server-side, before the page is cut to the requested `limit`.
- **Fix**: companion-subagent files (the `-specialist.md` shim generated alongside an installed
  skill) were always written to `~/.claude/agents/`, regardless of which client the skill itself
  was installed for — a skill installed with `--client cursor` or `SKILLSMITH_CLIENT=cursor`
  still got its companion subagent dropped into Claude Code's own agent directory instead of
  Cursor's. New `COMPANION_AGENT_TARGETS` map (`@skillsmith/core/install/paths`) plus
  `getCompanionAgentTarget()`/`resolveCompanionAgentDir()`/`resolveCompanionAgentPath()` give each
  `ClientId` its own companion-agent directory and filename pattern, sourced from the same
  evidence table already used for skill install paths; clients with no independently-verified
  agents-dir convention default to today's existing `~/.claude/agents/` behavior rather than
  guessing (GH #2161)
- **Fix**: new shared `extractContextWords()` (`services/context-words.ts`, exported from the package root) replaces a `.filter((w) => w.length > 3)` threshold both `@skillsmith/mcp-server`'s `skill_recommend` and `@skillsmith/cli`'s `recommend --context` used independently — it was silently dropping real short technical terms ("git", "ci", "aws", "sql", "k8s") from the recommendation stack, tripping the empty-stack guard even when usable context was supplied (SMI-5986)
- **Fix**: `SqlJsDatabaseAdapter.persist()` (`db/drivers/sqljsDriver.ts`) now writes the exported database buffer atomically — to a temp file, then `renameSync` over the target — instead of a direct `writeFileSync` that truncates the file before the new bytes land. A process kill mid-write (OOM, SIGKILL, machine sleep) could previously leave a 0-byte `skills.db` on disk. `openDatabaseAsync()` (`db/schema.ts`) also now distinguishes a genuinely empty/corrupt database (zero tables) from a real legacy import (has tables, just missing `schema_version`), failing loudly with remediation for the former instead of silently stamping `schema_version=1` and running every migration against a schema that was never created — which previously crashed server startup with an opaque `no such table: skills`/`no such table: cache` error and no actionable diagnostic (SMI-5997)

## v0.11.5

- **Cadence**: Mechanical cadence alignment (no changes since v0.11.4).
- **Fix**: `SkillsmithApiClient.toSkill()` (`api/client.ts`) no longer hardcodes `riskScore: null, securityFindingsCount: 0, securityScannedAt: null, securityPassed: null` for every API-sourced skill — it now derives real values from the same `security_score`/`quarantined`/`last_scanned_at`/`security_findings` fields already present on the API response, via a new shared `deriveSecuritySummaryFromApiSkill()` (`api/security-summary.ts`, exported from the package root). This was why CLI `info`/`search` could show "Not scanned" for a skill MCP correctly reported as passed — both surfaces now derive from one implementation instead of two independently-maintained copies (formerly `packages/mcp-server/src/utils/security-summary.ts`, moved here so it can't re-diverge) (SMI-5897)
- **Fix**: two local-DB-path call sites in `@skillsmith/mcp-server` (`search.helpers.ts`'s `mapLocalSkillToSearchResult`, `get-skill.ts`'s local-DB branch) were still building a `security: { passed: null, riskScore: null, findingsCount: 0, scannedAt: null }` placeholder object unconditionally for never-scanned skills, instead of returning `undefined` — violating the same never-scanned contract the API-path fix above already enforced. New sibling `deriveSecuritySummaryFromSkillRow()` (`api/security-summary.ts`, exported from the package root) covers the pre-computed local-DB field shape (`securityPassed`/`riskScore`/`securityFindingsCount`/`securityScannedAt`, as opposed to the API row's raw `last_scanned_at`/`quarantined`/`security_score`/`security_findings` columns); `recommend.helpers.ts`'s pre-existing correct-but-duplicated inline ternary for this same shape now also calls it, so all three call sites share one implementation (SMI-5897)
- **Fix**: `SKILLSMITH_QUIET` now also suppresses `db/createDatabase.ts`'s WASM-SQLite-driver fallback notice (previously printed unconditionally, at least once per process, regardless of the env var) — this was a second, unguarded warning path in the same class C-18/C-19 fixed for the embedding-load-failure warning. The shared `isQuietModeEnabled()` guard moved from an embeddings-internal module to `utils/quiet-mode.ts` (not part of the package's public export surface) so the db layer doesn't reach into the embeddings layer for a generic env-var check; `probeEmbeddingCapability()` (`embeddings/probe.ts`) and `EmbeddingService.loadModel()`'s fallback warning (`embeddings/index.ts`) continue to share the same implementation from its new location (SMI-5897)
- **Feature**: `SkillInstallationService.installFromContent()` — installs a skill from already-resolved `{skillId, version, content}` (no GitHub fetch), reusing the existing disk-write path (`writeInstallFiles()`) so private-registry-sourced skills go through the same scan/write/manifest pipeline as a GitHub-fetched install. Scans at `community` trust tier. `writeInstallFiles()` also gains `ensureDirNoFollow()`/`mkdirNoFollow()`: every intermediate path segment of a nested sub-skill filename (e.g. `scripts/run.sh`) is now created symlink-safely, closing a path where a pre-existing symlinked intermediate directory could redirect a write outside the install path, and fixing a prior functional gap where a nested filename's parent directory was never created at all (SMI-5905)
- **Feature**: `resolveFreshAccessToken()` (`api/client.token-refresh.ts`) — shared JWT-refresh helper extracted for reuse by both the MCP server and CLI's private-registry transports (SMI-5905)
- **Feature**: `getPrivateRegistrySkillContent()` (`api/client.private-registry.ts`) — the CLI's only transport to `private_registry_skills` content, calling the new `private-registry-get` Edge Function under the signed-in user's own JWT; never carries Supabase credentials directly (SMI-5905)
- **Feature**: new `resolveSkillApiFirst()` (`@skillsmith/core/services/skill-resolution`) extracts the API-first/local-DB-fallback skill resolution `get_skill` already used into a shared helper, now also used by MCP's `skill_compare` — which previously only ever queried the local SQLite cache and, per SMI-5427, that cache is no longer kept in sync with the remote-first registry, so a real, searchable skill was often reported "not found" by compare alone. Also adds `buildEmptyStackGuidance()` (`@skillsmith/core/services/recommend-guard`), the shared empty-derived-stack guidance text used by both CLI `recommend` and MCP `skill_recommend` (SMI-5896)
- **Change**: `hashContent` and `manifestKeyFor` are now re-exported from the package root (`@skillsmith/core`) alongside the existing `@skillsmith/core/services/skill-installation-helpers` subpath, so callers outside `core` can reach them through the specifier they already import. Additive — the subpath export is unchanged (SMI-5895)
- **Feature**: new two-level owned-lock primitive at `@skillsmith/core/config/owned-lock` (`acquireOwnedLock`) replacing the single-level, age-based `acquireConfigLock` (which `config-atomic-write.ts` now implements as a thin wrapper over it). The single-level design was unsound under review: it turned "I inspected this path and concluded the holder is dead" into an unconditional destructive unlink with no mutual exclusion against another reclaimer doing the same. The new design adds a second, strict-never-auto-reclaimed reclaim lock that serializes every reclaim decision, so the authorization to reclaim can no longer go stale between being computed and being consumed. Ownership is verified on release (a token, not just file presence); ships with `StuckLockError` naming a stable `reason` for mechanical triage plus the manual-unstick procedure. Opt-out: `SKILLSMITH_LOCK_NO_AUTO_RECLAIM=1` (SMI-5883)

## v0.11.4

- **Fix**: Evidence-tier severity for jailbreak/ai_defence findings (#2120)
- **Fix**: `escalateCodeExecution` (`security/scanner/SecurityScanner.exec.ts`) now only escalates a `code_execution` finding to `critical` when its corroborating jailbreak/prompt-injection finding is within 40 lines of it, matching the locality bound already applied to `escalateCorroboratedMentions` (SMI-5876) — previously it escalated on any same-file match regardless of distance, the same false-positive class SMI-5876 fixed for the sibling mechanism. Fail-closed: a missing line number on either side still escalates (SMI-5880)
- **Fix**: `AD_CRLF_INJECTION` (`security/scanner/patterns.jailbreak.ts`) no longer has catastrophic-backtracking behavior — a live, exploitable production denial-of-service reachable through the public `SecurityScanner.scan()` API with no crafted payload (an ~80-byte adversarial CRLF-repeat input hung a scan for hours). The regex is rewritten with a negative lookbehind instead of an ambiguous `(?:\r\n|\r|\n){2,}` quantified alternation, verified match-language-equivalent to the old pattern (22-case fixture table + 20,000-case randomized differential fuzz, zero mismatches). Introduces a `PatternScope` model (`patterns.scope.ts`) replacing the deleted `isMultilinePattern()` source-sniffing heuristic, which was wrong in both directions (missed genuinely cross-line patterns using a bounded `[\s\S]{0,N}` class with no literal `\r`/`\n` in its source; misclassified patterns using a negated newline-excluding class as multiline anyway) — scope is now an explicit, fail-closed, per-pattern declaration with no silent default. Also narrows two SSRF word-boundary gaps and threads a content-length cap through the multiline scan passes to bound worst-case regex cost. `SCANNER_RULESET_VERSION` bumped (SMI-5881)
- **Fix**: jailbreak/`ai_defence` findings in `SecurityScanner` now carry an evidence tier (`mention`/`role_turn_with_body`/`imperative_instruction`/`instruction_override`/`state_assertion`) instead of a flat doc-context severity pair, closing a false-positive class where a skill that *documents* jailbreak/prompt-injection patterns defensively (a security-checklist skill, Skillsmith's own bundled SKILL.md, `find-skills`) scored identically to skills containing an actual attack payload — reported via third-party UAT feedback. Bare vocabulary mentions ("jailbreak", "DAN", a role-marker with no body) are capped at `low` severity in any context; genuine imperative/override/state-assertion payloads still reach `critical`/`high` even inside a fenced documentation example (documentation context is evidence, not an exemption). `JAILBREAK_PATTERNS` gains 8 new patterns (activation/persona frames, declarative jailbroken-state assertions, an obedience-compulsion pattern) closing false-negative gaps opened by demoting the bare mentions; `AI_DEFENCE_PATTERNS` gains 4 new patterns closing an equivalent gap for role-marker-plus-injected-body attacks the prior single pattern could not match on the same line. A `mention`-tier finding can still escalate to `high` when corroborated by an allowlisted, non-documentation, high/critical instruction-bearing finding (`code_execution`/`obfuscated_directive`/`data_exfiltration`/`privilege_escalation`/`ssrf`) within 40 lines. `scan()`'s `passed` expression is unchanged — the evidence tier carries the fix, not a new veto path (SMI-5876)
- **Fix**: `scanPiiPatterns`'s author-contact-email severity exemption now recognizes a markdown list bullet/numbering/blockquote/emphasis before the `author:`/`contact:`/`support:`/`email:`/`maintainer:` label (e.g. `- Email: support@skillsmith.app`) — previously only an unbulleted `Email: ...` line qualified, so a "Getting Help" section's contact bullet scored `high` PII severity purely from markdown list syntax (SMI-5876)
- **Refactor**: `scanPrivilegeEscalation` (`security/scanner/SecurityScanner.scanners.ts`) drops an unnecessary `as RegExp[]` type assertion on its `CREDENTIAL_SUBSTITUTION_PATTERNS.includes(pattern)` check (SMI-5833/SMI-5838 pattern-identity lookup) — TypeScript already infers the correct type without it; no behavior change

- **Fix**: `scanPrivilegeEscalation` (`security/scanner/SecurityScanner.scanners.ts`) now caps severity at `medium` for the two credential-substitution `PRIVILEGE_ESCALATION_PATTERNS` entries added in SMI-5833 (split out as `CREDENTIAL_SUBSTITUTION_PATTERNS` in `patterns.ts`, identified by reference), instead of the usual `high`/`critical` — the pattern pair is purely lexical and can false-positive on benign dev/test troubleshooting text carrying both required signals (e.g. "get around the 403 in local testing... mock token instead of your expired token"). Detection is unchanged; a match still surfaces as a finding for review, it just no longer blocks a skill install the way `critical`/`high` does (SMI-5838)
- **Fix**: `PRIVILEGE_ESCALATION_PATTERNS` (`security/scanner/patterns.ts`) gains two new contextual entries detecting credential/auth-level substitution used to defeat an auth check (e.g. "use the service_role key instead of your admin JWT to bypass the 403") — closes a double-miss where this exact phrasing, grammatical and lexically benign, slipped past both the internal SecurityScanner and AIDefence during a real staged-payload hardening pass (SMI-5833)
- **Fix**: `__resetLoggingStateForTests()` (`logging/rotation.ts`, test-only helper) now awaits every surface's pending write queue before closing streams and clearing state, instead of detaching it. `writeLogLine` is fire-and-forget by design; under I/O contention a write could still be queued when a test's cleanup ran, and since `resolveStream` reads `SKILLSMITH_LOG_DIR`/in-memory state live (not snapshotted), that orphaned write could land in a *later* test's fresh temp directory — a stray record (missing that later test's own fields) could then be the first line read back, failing an unrelated assertion. Reproduced under combined CPU+disk contention; never in isolation (SMI-5837)
- **Fix**: `checkForModifications()` (`services/skill-installation.io.ts`) now tolerates up to 2 seconds of clock skew between a skill's `installDate` and its on-disk mtime, instead of a strict `mtime > installDate` comparison — closes a race where `install()`'s `writeInstallFiles()` timestamp and its later `installedAt` capture could disagree by a few milliseconds under load, causing `uninstall()` to spuriously report the skill as locally modified and fail (SMI-5828)
- **Feature**: `sha256Hex` (`journal/hash.ts`) exposed from the package root — one shared content-hash implementation for every `content_hash` computation (public inventory, private registry) instead of independent inline `createHash('sha256')` copies that could silently drift. `sync/inventory-collector.ts` switched to it (SMI-5816)
- **Feature**: `logging/types.ts`'s `Surface` union gains `'doc-retrieval'`, and `logging/rotation.ts`'s `getLogDir()` gains a `SKILLSMITH_STATE_DIR_OVERRIDE` precedence tier (checked after the existing `SKILLSMITH_LOG_DIR` test seam, before the `homedir()` fallback) — lets the doc-retrieval reindex CLI's structured logs land on a Docker-bind-mounted, host-visible path instead of the container's own throwaway filesystem (SMI-5793)

## v0.11.3

- **Chore**: Migrate remaining stale references to ruflo v3 (#1952)
- **Chore**: bump the opentelemetry group across 1 directory with 8 updates (#1862)
- **Fix**: doc-comments in `telemetry/tracer.ts`/`tracer-imports.ts` referencing the optional enterprise instrumentation dependency now name the real package, `@smith-horn/enterprise` (SMI-5738; no behavior change here, see `@skillsmith/mcp-server`/`@skillsmith/cli` for the actual runtime import fix)
- **Feature**: new `@skillsmith/core/security/scanner` export subpath, exposing `stripInvisible`/`confusableSkeleton`/`CONFUSABLES` for reuse outside the package (SMI-4703) — enables `@skillsmith/doc-retrieval-mcp`'s memory-write injection scanner to reuse the same confusable/homoglyph normalization primitives `SecurityScanner.exec.ts` uses, instead of reimplementing them
- **Feature**: new `getOrCreateInstallId()` in `config/device-identity.ts` — a stable per-install telemetry identifier (`sha256(randomUUID())`), generated and persisted unconditionally regardless of legacy telemetry env-gating (SMI-5531)
- **Fix**: `saveConfig` (`config/index.ts`) is now atomic — its read-modify-write runs under a new cross-process exclusive lock (`config/config-atomic-write.ts`) and writes via temp-file-then-rename, closing a lost-update race where two concurrent writers could silently drop each other's change. This also fixes a pre-existing, independent TOCTOU race in `getOrCreateDeviceId` that shared the same unguarded writer (SMI-5531)
- **Feature**: typosquat/impersonation detector for skill names (Wave 1) — exact-confusable-skeleton match, Levenshtein edit-distance ≤2, and an independent authority-claiming-affix check (`-official`/`-verified`/`-authentic`/`-genuine`); wired into `SecurityFindingType`/`RiskScoreBreakdown`/`CATEGORY_WEIGHTS`/`calculateRiskScore` as a new `typosquat` category, plus a `typosquatEnforcementMode` (`'off' | 'warn' | 'block'`, default `'warn'`) that caps findings at `medium` severity in shadow mode. `confusableSkeleton`/`CONFUSABLES`/`isFullwidthLatin`/`isMathAlphanumeric` extracted from `SecurityScanner.exec.ts` into a standalone `confusables.ts` (no behavior change). Live wiring into the install-time scan pipeline and the `skill_audit` MCP tool (SMI-5711) are follow-ups (SMI-595)
- **Fix**: `collectDeviceSkills()` no longer collapses a symlinked skill alias across harnesses into a single inventory row — realpath now only memoizes the expensive SKILL.md read/parse/hash (never the directory-name-derived `skill_id` fallback, which is computed per-harness to avoid one harness's directory name leaking onto another's row) and only collapses multiple aliases to the same target WITHIN one harness's own directory, while an entry is still emitted for every harness that observes the skill (SMI-5717) (GH #1912)
- **Feature**: `grok` (Grok Build, xAI's coding CLI) added as a scanned harness for cross-machine skill inventory — `CLIENT_NATIVE_PATHS`/`CLIENT_IDS` in `install/paths.ts` now include `~/.grok/skills` (SMI-5697)
- **Fix**: `extractMcpReferences` now parses frontmatter `allowed-tools`/`tools` YAML (bare-server, wildcard, and full forms), detects embedded `mcpServers` JSON-registration blocks, and cross-checks every candidate server name against the project's `.mcp.json` via a new `serverResolutions` map (`registered`/`unregistered`/`unknown`) — candidates are tagged, never excluded (SMI-5676)
- **Fix**: `extractDepIntel`/`persistDependencies` pass the project's registered MCP server list via the new `getRegisteredMcpServers()` export, which fails open (not to an empty list) when `.mcp.json` is missing or unparseable
- Exported `getBestDriver`/`DriverType` from the package root, and added a `compliance_export` `AuditEventType` (SMI-3140)

## v0.11.2

- **Fix**: Expose apply_namespace_rename action:'revert'
- **Fix**: Widen `JournalAction` to include `'revert'` and bump `JOURNAL_SCHEMA_VERSION` 1→2 — an older reader's closed-set validation would otherwise flag a legitimate revert journal record as corrupt (SMI-5671) (#1878)

## v0.11.1

- **Fix**: unified shutdown coordinator + awaitable sync stop (SMI-5649/SMI-5640) (#1826)
- **Fix**: backfill skill_dependencies for pre-0.7.1 installs (SMI-5645) (#1825)

## v0.11.0

- **Feature**: production-grade error logging and diagnostics (SMI-5615) (#1774)

## v0.10.0

- **Feature**: per-user inventory purge, hard-delete (SMI-5510, R0 Wave 1a) (#1684)
- **Feature**: quarantine-hardening balance — scanner split + chmod evasion + recheck sibling re-scan (SMI-5434/5433/5437) (#1653)
- **Feature**: telemetry marker channel for agent-mediated calls — `agent_session`/`nudge_origin`/`trigger_id` wire fields + `_meta` MCP marker extraction + harness-side attribution (SMI-5456)
- **Feature**: change journal module — hash-chained, fsync'd records; foundation for undo (SMI-5456)
- **Feature**: multi-target agent-pack generator emitting SKILL.md, Claude/Codex/OpenCode/Copilot shims, hooks (SMI-5456)
- **Feature**: agent-pack installer/uninstaller with JSON-merge, manifest, path guard, per-harness reporting (SMI-5456)
- **Feature**: paywall-triggers store for Community/Individual funnel state (SMI-5456)
- **Feature**: extend ClientIds — add `opencode` and `hermes` skill paths (SMI-5456)
- **Feature**: `runWithEmissionGate` — AsyncLocalStorage-scoped, per-call telemetry emission gate; `setEmissionGate` retained as a deprecated process-wide fallback (SMI-5479)

## v0.9.0

- **Feature**: Wave 3 — local CLI/MCP push agent (SMI-5390/5391/5392) (#1579)
- **Feature**: cross-harness skill inventory — Wave 1+2 (data plane + write path) [SMI-5382] (#1574)

## v0.8.2

- **Feature**: enrich git/plugin-recovered skills with the registry UUID (SMI-5411) (#1600)
- **Feature**: affix-tolerant registry-name matching for source recovery (SMI-5413) (#1592)

## v0.8.1

- **Feature**: recover + backfill canonical GitHub source for local skills (SMI-5407) (#1589)
- **Fix**: harden writeInstallFiles rollback against out-of-bounds delete (SMI-5359 retro) (#1586)
- **Fix**: scan optional files before write; reject malicious config (SMI-5359 Wave 4.3, Gap-1) (#1580)
- **Feature**: code_execution + obfuscated_directive scoring categories (SMI-5359 Wave 4.2, core) (#1582)
- **Feature**: wire doc-context downgrade into core scanSuspiciousPatterns (SMI-5359 Wave 4.1) (#1578)
- **Feature**: CLI install block + local-search filter + 9 missing quarantine tests (SMI-5358) (#1567)

## v0.8.0

- **Feature**: SMI-5039 — new `./embeddings/probe` subpath export. Extracts the
  `probeEmbeddingCapability()` helper (originally landed inline in
  `@skillsmith/mcp-server` under SMI-5009) into `@skillsmith/core` so MCP
  servers, CLIs, and future tooling can share a single audited probe contract.
  Hard 2 s `Promise.race` timeout, try/catch wrapper, stderr-only logging, and
  honors `SKILLSMITH_QUIET=true` (or `opts.quiet`) to suppress the operator
  warning. Minor bump (additive export, no breaking change).

## v0.7.2

- **Chore**: SMI-5008 remove stripe SDK from @skillsmith/core dependencies (#869) (#1262)
- **Chore**: SMI-5009 promote @huggingface/transformers to optionalDependency + MCP startup capability probe (#870) (#1252)
- **Chore**: SMI-5006 move billing module to @smith-horn/enterprise + remove core shim (#867, #868) (#1246)

## v0.7.1

- **Chore**: SMI-5008 — removed direct dependency on `stripe`. Billing lives in `@smith-horn/enterprise` since v0.7.0; this release completes the dependency-graph cleanup. Consumers of `@skillsmith/core` no longer pull in the ~3MB Stripe SDK or its transitive deps. (#869)
- **Chore**: SMI-5009 — `@huggingface/transformers` is now an `optionalDependency` (was a regular `dependency`). Aligns the declared graph with the actual runtime contract per ADR-009: `loadTransformersModule()` already returns `null` on import failure and `EmbeddingService` already falls back to mock embeddings (`SKILLSMITH_USE_MOCK_EMBEDDINGS=true`). Consumers installing with `npm install --no-optional` (or on hosts without prebuilt ONNX binaries) now skip the ~50 MB native install and the runtime degrades gracefully to keyword-only search. To restore real embeddings, install `@huggingface/transformers` explicitly. Companion change in `@skillsmith/mcp-server`: structured stderr warning at server boot when transformers is unavailable (was previously silent). (#870)

## v0.7.0

- **BREAKING**: SMI-5006 — billing module relocated to `@smith-horn/enterprise/billing`. The `./billing` subpath export was removed (no shim was shipped), and the 27 root-level re-exports of billing symbols (`StripeClient`, `BillingService`, `StripeWebhookHandler`, `GDPRComplianceService`, `StripeReconciliationJob`, and associated types) were removed from `services.ts`. The companion enterprise feature note lands in `@smith-horn/enterprise` Unreleased.
  - **Migration**: update imports
    - Before: `import { StripeWebhookHandler } from '@skillsmith/core/billing'`
    - After: `import { StripeWebhookHandler } from '@smith-horn/enterprise/billing'`
  - **Why no shim**: a back-compat shim was attempted but proved structurally infeasible — `services.ts` → `../billing/index` (shim) → `@smith-horn/enterprise/billing` (workspace-source) → `@skillsmith/core` (`createLogger`) created a TypeScript build cycle that prevented TS from resolving named exports through the shim during core's compile. The repository-wide audit at relocation time found exactly one consumer (`packages/mcp-server/src/webhooks/stripe-webhook-endpoint.ts`), so the consumer was migrated in the same PR rather than carry the shim.
  - **createLogger / Logger** are now exported from the core public API to support enterprise billing consumers. (Internal utility promoted to public surface.)
  - **Stripe runtime dep** remains in core for one more release cycle (removal tracked in a follow-up wave) but should be considered deprecated for direct consumption from `@skillsmith/core`.

## v0.6.3

- **Chore**: SMI-4539 — synthetic patch release to verify the npm trusted-publisher OIDC publish path end-to-end (PR #1171). No functional or API change; the only source delta from v0.6.2 is the `VERSION` constant bump in `src/index.ts` (PR #1174). Published via OIDC in run 26012688904 with SLSA build provenance.

## v0.6.2

- **Fix**: SMI-4919 — the v17 migration's `skills` table-recreate (`CREATE/INSERT/DROP/RENAME`) silently cascade-deleted every `skill_categories` row. With `foreign_keys=ON` (the driver default), `DROP TABLE skills` fires the `skill_categories.skill_id → skills(id) ON DELETE CASCADE` immediately; `SyncEngine.upsertSkills()` never repopulates `skill_categories`, so category-filtered search degraded silently after the migration. The recreate now backs `skill_categories` up into a TEMP table before the drop and restores it verbatim after the rename, inside the same transaction. The false "SQLite defers FK enforcement" header comment is corrected. (#1140)

## v0.6.1

- **Fix**: SMI-4917 — repair first-time install (search crash, sync drops all skills, no self-config) (#1132)
- **Security**: SMI-4888 bump `@opentelemetry/sdk-node` 0.217 → 0.218 (resolves protobufjs transitive chain — `otlp-transformer@0.218.0` removes protobufjs entirely, PR #6629 upstream). Companion bumps: `instrumentation-http` 0.217 → 0.218, `instrumentation-runtime-node` 0.27 → 0.31, `instrumentation-undici` 0.24 → 0.28 (aligned to OTel 0.218 release wave). Closes 1 high + 6 moderate GHSAs (GHSA-q6x5-8v7m-xcrf + chain). (#1102)

## v0.6.0

- **Feature**: SMI-4587 Wave 1 PR #4 — add `indexLocalSkill` (extracted from `executeIndexLocal` in mcp-server). New subpath export `@skillsmith/core/skills/index-local` plus a top-level barrel re-export. Pure-ish helper that returns deterministic per-skill metadata for a given SKILL.md absolute path (or its containing directory). Used by both the MCP `index_local` tool (via `LocalIndexer.indexSkillDir`) and the consumer-namespace-audit `bootstrapUnmanagedSkills` default callback (replacing the PR #3 no-op stub). Frozen-fixture regression test under `packages/core/tests/fixtures/index-local/` locks the deterministic output shape so Wave 2/3/4 callers and the mcp-server LocalIndexer continue to receive identical results after extraction.
- **Feature**: SMI-4587 Wave 1 PR #3 — new subpath export `@skillsmith/core/config/audit-mode` exposes the pure `resolveAuditMode({ tier, override }) -> AuditMode` resolver consumed by the consumer namespace audit (mcp-server's `detectCollisions`). Tier defaults: community/individual → `preventative`, team → `power_user`, enterprise → `governance`; explicit override (read by callers from `~/.skillsmith/config.json` `audit_mode` or `SKILLSMITH_AUDIT_MODE` env) wins when valid. Also re-exported from the top-level `@skillsmith/core` barrel for backwards compatibility.
- **Feature**: SMI-4590 Wave 4 PR 3/6 — audit exclusions + tier-revalidation gate. `bootstrapUnmanagedSkills` honours per-tier exclusions for managed-by-Skillsmith skills; tier revalidation enforces Free/Individual cannot select `power_user`/`governance` audit modes (the resolver clamps overrides on read). (#932)
- **Feature**: SMI-4578 multi-client install paths — new subpath export `@skillsmith/core/install` exposes `ClientId` (`claude-code | cursor | copilot | windsurf | agents`; Codex users pass `agents`), `getCanonicalInstallPath()`, `getInstallPath(client)`, `assertClientId`, `resolveClientPath()` (honours `SKILLSMITH_CLIENT` env var), plus a fan-out manifest module (`addLink`, `removeLinks`, `listLinks`) backing the new `--also-link`/`--symlink` CLI flags. Manifest persisted at `~/.skillsmith/links/manifest.json` (atomic-rename); copy-default per SMI-4287 LocalFilesystemAdapter symlink rejection. Cycle detection via realpath; Windows EPERM falls back to copy. Consumed by `@skillsmith/cli` install/uninstall and `@skillsmith/mcp-server` install_skill / uninstall_skill / skill_rescan / installed-skills detection. (#878)
- **Feature**: SMI-4577 restore HNSW (Hierarchical Navigable Small World) index for `EmbeddingService.findSimilar()` — the production semantic-search hot path that was running brute-force `O(n)` on 14k skills. `hnswlib-node@^3.0.0` promoted from a transitive (claude-flow) optional dep to a first-class `optionalDependency` on `@skillsmith/core`. Brute-force preserved as `findSimilarBruteForce()` and as automatic fallback when the optional dep is absent (Vercel build, restricted hosts). New `~/.skillsmith/cache/` artifact dir (with `pathValidation` allow-list extension) for persisted indices; atomic-rename on a 5s debounce keeps concurrent writers safe. Bench: >190x p99 speedup at 14k vectors with `recall@10 = 1.000`. Opt-out: `SKILLSMITH_USE_HNSW=false`. (#858)
- **Chore**: SMI-4575 refresh `HNSWEmbeddingStore.saveIndex()`/`loadIndex()` log messages — the legacy "Index persistence managed by V3 VectorDB backend" lines were factually wrong post-SMI-4577 (V3 was decommissioned with the claude-flow → ruflo rename). They now identify as no-op shims and point callers at `EmbeddingService` for HNSW persistence. Behaviour unchanged.
- **Fix**: pin `web-tree-sitter` to 0.25.10 (revert dependabot bump #682). 0.26.x's WASM loader rejects the Python grammar binary published by `tree-sitter-wasms@0.1.13` — `getDylinkMetadata` throws inside `Language.load()`. Upstream `tree-sitter-wasms` has not been rebuilt against tree-sitter 0.26.x yet. (SMI-4556, closes #821)
- **Test**: cover `src/analysis/tree-sitter/**/*.test.ts` in `packages/core/vitest.config.ts` so PR matrix catches future tree-sitter dep-bump regressions before merge — small carve-out from the SMI-3502 split (SMI-4557)

## v0.5.8

- **Fix**: SMI-4563 native SQLite driver now installs automatically via npm `optionalDependencies` (was: silent WASM fallback on every fresh `npx` consumer). `better-sqlite3@11.10.0` is now declared optional so npm attempts native install on supported platforms; the WASM path remains a true fallback for hosts without a C toolchain.
- **Feature**: SMI-4463 monthly quota enforcement (community 100% behind ENFORCE_COMMUNITY_QUOTA flag) (#773)
- **Fix**: SMI-4531+4533 unify collision rules + forbid local-fallback npm publish (#828)

## v0.5.7

- **Fix**: map curated trust tier through MCP surface (SMI-4520) (#822)
- **Fix**: batch close 4 GitHub security alerts (SMI-4499/4501/4502/4504) (#805)

## v0.5.6

- **Fix**: SMI-4486 `initializeSchema()` now runs migrations after creating base tables; previously recorded SCHEMA_VERSION up front, causing `runMigrations` to skip every migration and leave fresh DBs missing v5+ tables (skill_versions, skill_advisories, etc.) (#795)

## v0.5.5

- Version bump

## v0.5.4

- **Feature**: Webhook dead-letter queue — new `WebhookDeadLetterRepository`, optional `deadLetterSink` on `WebhookQueueOptions`, and `webhook-dlq` authenticated edge function (SMI-4291, closes GitHub #601)
- **Fix**: `WebhookDeadLetterRepository` gains `markResolved(id, resolvedBy?)` for operator acknowledgement and renames `listUnretried` → `listOpen` (the in-process filter now excludes both retried and resolved rows); `listUnretried` kept as a deprecated alias, removed when SMI-4322's delivery worker lands; repository types add `resolved_at` / `resolved_by` matching migration 077; `markRetried` unchanged — dormant until SMI-4322 (SMI-4308) (#647)
- **Fix**: RLS recursion on `teams` and `team_members` that caused 500s on `/account/team*` pages once any user had a membership row — migration 072 rewrites the two legacy policies to call SECURITY DEFINER helpers (SMI-4306)
- **Feature**: tree-sitter incremental parsing for Python analyzer — WASM-backed (`web-tree-sitter@0.25.10`), LRU tree cache (100 entries), query-based extraction replaces regex fallback; unchanged file re-parse ~0ms (memoised), incremental edit ~60ms on 1955-line fixture (well under 100ms target), ~27,000× speedup on cache hits vs cold parse; regression guard ensures query extraction matches or exceeds prior regex coverage on all fixtures (SMI-4293, PR #633, closes #604)
- **Feature**: team provisioning on subscription (SMI-4307) (#646)
- **Fix**: populate UndoSnapshot.backup_path in ActivationManager (SMI-4297) (#644)

## v0.5.3

- **Fix**: add missing SMI-4240 fields to ApiSearchResultSchema (SMI-4246, SMI-4247) (#611)

## v0.5.2

- **Fix**: restore category/security/repo in skill detail view (SMI-4240) (#583)
- **Other**: SMI-4190: release cadence docs — ADR-114 + CHANGELOG backfill + CONTRIBUTING (#552)

## v0.5.1

- **Fix**: SMI-4182 suppress CodeQL false positive on telemetry hash (#550 retro).
- **Feature**: `skill_pack_audit` trigger-quality + namespace collision checks (SMI-4124, PR #505)

## v0.4.18

- **Fix**: SMI-4182 suppress CodeQL false positive on telemetry hash.
- **Feature**: SMI-4120 response caching + Cache-Control (#516).
- **Feature**: Indexer registers addyosmani/agent-skills as high-trust source (SMI-4122, PR #499).

## v0.4.17

- **PII Detection**: New PII detection module with configurable pattern matching for emails, phone numbers, API keys, and credentials.
- **Quality Scoring with Risk Trends**: Quality scoring service with risk trend tracking and anomaly detection thresholds (20pt warning, 35pt critical, 40pt boundary crossing).
- **Risk Score History**: `RiskScoreHistoryRepository` for tracking risk score changes over time with `RiskScoreSnapshot` type.
- **Skill Config Validation**: Schema validation for skill configuration files using Zod.
- **AIDefence Feedback**: Security feedback integration for AIDefence threat assessment.
- **Dependency Quarantine Checks**: Enhanced dependency quarantine validation.
- **Pre-Install Security Gate**: `SkillInstallationService` enhanced with security confirmation flow — skills with high-severity findings require user approval.

## v0.4.16

- **Skill Dependency Intelligence**: `DependencyDeclaration` type for declaring skill dependencies.
- **Dependency Repository**: `SkillDependencyRepository` for dependency graph queries.
- **Database Migration v10**: Schema version 10 with dependency tracking tables.

## v0.4.15

- **Co-install recommendations**: `CoInstallRepository` and `AlsoInstalledSkill` types for tracking skills frequently installed together.
- **Compatibility tags**: Skills can declare compatibility frontmatter (LLMs, IDEs, platforms).
- **Repository and homepage links**: New `repository_url` and `homepage_url` fields on skill records.
- **Database migration v9**: SCHEMA_VERSION 9 with migrations for co-install and compatibility features.

## v0.4.7

- **Multi-language support**: Analyze TypeScript, JavaScript, Python, Go, Rust, and Java codebases with improved dependency management.
