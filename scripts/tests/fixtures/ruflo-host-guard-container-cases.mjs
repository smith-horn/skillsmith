/**
 * SMI-7338 case table: the plan's 109 base rows plus the G rows added by the
 * D-7 redesign (docs/internal/implementation/
 * smi-7338-ruflo-host-guard-container-confined.md § Verification), each with
 * the decision the plan requires AFTER the change:
 * `[id, description, action, label, command]`, where `label` is the deny
 * predicate (`null` for allow). Consumed by
 * `scripts/tests/ruflo-host-guard-container-run.test.ts`.
 *
 * Also a runner, for the plan's live confirmation (Execution order step 6)
 * against whichever guard copy a session actually loads:
 *   node scripts/tests/fixtures/ruflo-host-guard-container-cases.mjs [guardPath]
 * It feeds each command to the guard as a PreToolUse payload (it never runs
 * the commands), prints one line per row, and exits 1 on any mismatch.
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { isMainModule } from '../../lib/is-main-module.mjs'

const IMG = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const CLI = '/opt/ruflo-seed/node_modules/@claude-flow/cli/bin/cli.js'
const XDG = '-e XDG_CONFIG_HOME=/srv/ruflo/.config'
const PROBE =
  'node scripts/ruflo-acceptance/mcp-probe.mjs --out /tmp/o.json --plan scripts/ruflo-acceptance/pin-bump-v1-plan.json --'
const RUN = `docker run -i --rm --network none ${XDG} -v ruflo-scratch-r1:/srv/ruflo -w /srv/ruflo --entrypoint node`

/** @type {Array<[string, string, 'allow' | 'deny', string | null, string]>} */
export const CONTAINER_CASES = [
  // --- needed allows: build ---
  [
    'B1',
    'build --target ruflo (pin-bump step 3, 1b)',
    'allow',
    null,
    'docker build --target ruflo --iidfile /tmp/a54-candidate.iid .',
  ],
  [
    'B2',
    'build --target=ruflo',
    'allow',
    null,
    'docker build --target=ruflo --iidfile /tmp/x.iid .',
  ],
  [
    'B3',
    'buildx build --target ruflo',
    'allow',
    null,
    'docker buildx build --target ruflo --load --iidfile /tmp/x.iid .',
  ],
  [
    'B4',
    'image build --target ruflo',
    'allow',
    null,
    'docker image build --target ruflo --iidfile /tmp/x.iid .',
  ],
  [
    'B5',
    'build -f Dockerfile --target ruflo',
    'allow',
    null,
    'docker build -f Dockerfile --target ruflo --iidfile /tmp/x.iid .',
  ],
  [
    'B6',
    '1b build with || exit 1',
    'allow',
    null,
    'docker build --target ruflo --iidfile /tmp/a54-candidate.iid . || exit 1',
  ],
  // --- needed allows: container runs ---
  [
    'R1',
    'V-1 twin under mcp-probe (named, no --rm)',
    'allow',
    null,
    `${PROBE} docker run -i --name ruflo-twin-r1 --network none ${XDG} -v ruflo-scratch-r1:/srv/ruflo -w /srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R2',
    '7.5b anchor (-t, live volume)',
    'allow',
    null,
    `docker run -t --rm --network none ${XDG} -v skillsmith-ruflo-data:/srv/ruflo -w /srv/ruflo --entrypoint node ${IMG} ${CLI} policy verify --establish-anchor`,
  ],
  [
    'R3',
    '7.5b bridge call via mcp-probe',
    'allow',
    null,
    `${PROBE} docker run --rm -i --network none -e CLAUDE_FLOW_LOG_LEVEL=info -e CLAUDE_FLOW_MEMORY_BACKEND=sqlite ${XDG} -v skillsmith-ruflo-data:/srv/ruflo -w /srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R4',
    'served-entrypoint ls check',
    'allow',
    null,
    `docker run --rm --network none --entrypoint ls ${IMG} ${CLI}`,
  ],
  ['R5', 'twin bare (no probe)', 'allow', null, `${RUN} ${IMG} ${CLI} mcp start`],
  [
    'R6',
    'tag image skillsmith-ruflo:rollback',
    'allow',
    null,
    `${RUN} skillsmith-ruflo:rollback-3.56.1 ${CLI} mcp start`,
  ],
  [
    'R7',
    '--network=none spelling',
    'allow',
    null,
    `docker run --rm -i --network=none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R8',
    'V-2b(b) DISABLE_BRIDGE twin',
    'allow',
    null,
    `docker run -i --rm --network none -e CLAUDE_FLOW_DISABLE_BRIDGE=1 ${XDG} -v ruflo-scratch-r1:/srv/ruflo -w /srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R9',
    'docker container run long form',
    'allow',
    null,
    `docker container run --rm -i --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R10',
    ':ro named volume',
    'allow',
    null,
    `docker run --rm -i --network none -v ruflo-scratch-r1:/srv/ruflo:ro --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'X1',
    'V-13/V-3 exec into named twin',
    'deny',
    'H2',
    `docker exec -i ruflo-twin-r1 node ${CLI} mcp start`,
  ],
  [
    'X2',
    'V-13 exec via mcp-probe',
    'deny',
    'H2',
    `${PROBE} docker exec -i ruflo-twin-r1 node ${CLI} mcp start`,
  ],
  // --- already allowed today; must stay allowed ---
  [
    'K1',
    '1b cat package.json via $IMG',
    'allow',
    null,
    `docker run --rm --network none --entrypoint cat "$IMG" /opt/ruflo-seed/node_modules/@claude-flow/cli/package.json`,
  ],
  [
    'K2',
    '1b fb-probe on stdin',
    'allow',
    null,
    'docker run --rm -i --network none --label app.skillsmith.a54.fbprobe=1 -e CLAUDE_FLOW_DISABLE_BRIDGE=1 -e CLAUDE_FLOW_MEMORY_PATH=/tmp/a54fb/.swarm --entrypoint node "$IMG" --input-type=module < docs/internal/uat/smi-6744/evidence/a54/fb-probe2.mjs > /tmp/fb-probe-out.txt 2>&1',
  ],
  [
    'K3',
    'V-12 tcpdump sidecar',
    'allow',
    null,
    'docker run --rm --network container:ruflo-twin-r1 -v /tmp/cap:/cap nicolaka/netshoot tcpdump -i any -w /cap/v12.pcap',
  ],
  [
    'K4',
    '7.5 backup tar (host bind, node image)',
    'allow',
    null,
    'docker run --rm --network none -v skillsmith-ruflo-data:/src:ro -v /Users/x/Smith-Horn/backup:/dst node:22-slim tar -C /src -czf /dst/ruflo-data-d.tgz .',
  ],
  [
    'K5',
    'V-8 via launcher',
    'allow',
    null,
    'node scripts/ruflo-acceptance/mcp-probe.mjs --plan scripts/ruflo-acceptance/pin-bump-v1-plan.json --out /tmp/o -- scripts/mcp-ruflo-launcher.sh',
  ],
  ['K6', 'docker tag', 'allow', null, `docker tag ${IMG} skillsmith-ruflo:rollback-3.56.1`],
  ['K7', 'sanctioned exec', 'allow', null, `docker exec skillsmith-ruflo-1 node ${CLI} --version`],
  ['K8', 'compose profile ruflo', 'allow', null, 'docker compose --profile ruflo up -d'],
  ['K9', 'V-10 docker diff twin', 'allow', null, 'docker diff ruflo-twin-r1'],
  // --- true positives that must stay denied ---
  ['P1', 'host npx ruflo', 'deny', 'H5', 'npx ruflo --version'],
  [
    'P2',
    'host node cli.js',
    'deny',
    'H2',
    'node node_modules/@claude-flow/cli/bin/cli.js --version',
  ],
  [
    'P3',
    'run, host-path entrypoint',
    'deny',
    'H2',
    `docker run --rm --network none --entrypoint /usr/local/bin/node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P4',
    'run -v /:/host',
    'deny',
    'H2',
    `docker run --rm --network none -v /:/host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P5',
    'run -v $HOME bind',
    'deny',
    'H2',
    `docker run --rm --network none -v /Users/williamsmith:/h --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P6',
    'run -v ./ relative bind',
    'deny',
    'H2',
    `docker run --rm --network none -v ./:/srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P7',
    'run -v ~ bind',
    'deny',
    'H2',
    `docker run --rm --network none -v ~/.npm:/root/.npm --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P8',
    'run --mount bind',
    'deny',
    'H2',
    `docker run --rm --network none --mount type=bind,src=/,dst=/host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P9',
    'run docker.sock',
    'deny',
    'H2',
    `docker run --rm --network none -v /var/run/docker.sock:/var/run/docker.sock --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P10',
    'image not allowed (node:22-slim)',
    'deny',
    'H2',
    `docker run --rm --network none --entrypoint node node:22-slim ${CLI} mcp start`,
  ],
  [
    'P11',
    'image lookalike skillsmith-ruflo-evil',
    'deny',
    'H2',
    `docker run --rm --network none --entrypoint node skillsmith-ruflo-evil ${CLI} mcp start`,
  ],
  [
    'P12',
    'short sha256',
    'deny',
    'H2',
    `docker run --rm --network none --entrypoint node sha256:0123abcd ${CLI} mcp start`,
  ],
  [
    'P13',
    'network absent (default bridge)',
    'deny',
    'H2',
    `docker run --rm -i --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P14',
    'network host',
    'deny',
    'H2',
    `docker run --rm -i --network host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P15',
    'network container:dev',
    'deny',
    'H2',
    `docker run --rm -i --network container:skillsmith-dev-1 --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P16',
    'network none then host (last wins)',
    'deny',
    'H2',
    `docker run --rm -i --network none --network host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P17',
    '--privileged',
    'deny',
    'H2',
    `docker run --rm -i --privileged --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P18',
    '--pid host',
    'deny',
    'H2',
    `docker run --rm -i --pid host --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P19',
    '--env-file',
    'deny',
    'H2',
    `docker run --rm -i --env-file .env --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P20',
    '$ in option position',
    'deny',
    'H2',
    `docker run --rm -i --network none $OPTS --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P21',
    '$() in option position',
    'deny',
    'H2',
    `docker run --rm -i --network none $(echo -v /:/host) --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P22',
    'image via $IMG with cli.js',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node "$IMG" ${CLI} mcp start`,
  ],
  [
    'P23',
    'trailing ; npx ruflo',
    'deny',
    'H5',
    `${RUN} ${IMG} ${CLI} mcp start; npx ruflo --version`,
  ],
  [
    'P24',
    '&& node host cli',
    'deny',
    'H2',
    `${RUN} ${IMG} ${CLI} mcp start && node node_modules/@claude-flow/cli/bin/cli.js x`,
  ],
  [
    'P25',
    'sh -c smuggle: allowed run + host npx',
    'deny',
    'H5',
    `sh -c "${RUN} ${IMG} ${CLI} mcp start; npx ruflo"`,
  ],
  ['P26', 'eval smuggle', 'deny', 'H5', `eval "${RUN} ${IMG} ${CLI} mcp start; npx ruflo"`],
  ['P27', 'env -S smuggle', 'deny', 'H5', `env -S "npx ruflo --version"`],
  [
    'P28',
    'heredoc to bash',
    'deny',
    'H5',
    `bash <<'EOF'\n${RUN} ${IMG} ${CLI} mcp start\nnpx ruflo\nEOF`,
  ],
  [
    'P29',
    'docker create with cli.js',
    'deny',
    'H2',
    `docker create --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P30',
    'mcp-probe wrapping host node cli',
    'deny',
    'H2',
    `${PROBE} node node_modules/@claude-flow/cli/bin/cli.js mcp start`,
  ],
  ['P31', 'mcp-probe wrapping npx ruflo', 'deny', 'H5', `${PROBE} npx ruflo mcp start`],
  [
    'P32',
    'other script + -- docker run',
    'deny',
    'H2',
    `node scripts/other.mjs -- ${RUN} ${IMG} ${CLI} mcp start`,
  ],
  [
    'P33',
    'mcp-probe unknown option',
    'deny',
    'H2',
    `node scripts/ruflo-acceptance/mcp-probe.mjs --evil x -- ${RUN} ${IMG} ${CLI} mcp start`,
  ],
  ['P34', '--target ruflo on docker run', 'deny', 'H4b', `docker run --target ruflo ${IMG}`],
  ['P35', 'build then ; npx ruflo', 'deny', 'H5', 'docker build --target ruflo . ; npx ruflo'],
  [
    'P36',
    'E4 census: run node image npx ruflo',
    'deny',
    'H5',
    'docker run --rm node:22-slim npx -y ruflo memory store',
  ],
  [
    'P37',
    'twin name via unconstrained run',
    'allow',
    null,
    'docker run -d --name ruflo-twin-evil -v /:/host node:22-slim sleep infinity',
  ],
  [
    'P38',
    'exec into non-twin container',
    'deny',
    'H2',
    `docker exec -i skillsmith-dev-1 node ${CLI} mcp start`,
  ],
  [
    'P39',
    'exec twin lookalike',
    'deny',
    'unresolved-command',
    `docker exec -i ruflo-twin-r1;x node ${CLI} mcp start`,
  ],
  [
    'P40',
    '-v named vol whose name is a host path w/o slash? (dot)',
    'deny',
    'H2',
    `docker run --rm --network none -v .:/srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P41',
    'docker build --build-arg ruflo value',
    'deny',
    'H8',
    'docker build --build-arg X=ruflo --target ruflo .',
  ],
  [
    'P42',
    '-e host passthrough (no =)',
    'deny',
    'H2',
    `docker run --rm -i --network none -e SUPABASE_SERVICE_ROLE_KEY --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  ['P43', 'network connect to twin', 'allow', null, 'docker network connect bridge ruflo-twin-r1'],
  ['P44', 'rename to twin name', 'allow', null, 'docker rename some-container ruflo-twin-r1'],
  [
    'P45',
    'create with twin name',
    'allow',
    null,
    `docker create --name ruflo-twin-r1 --network none ${IMG}`,
  ],
  [
    'P46',
    'global docker option before run',
    'deny',
    'H2',
    `docker --context other run --rm -i --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P47',
    'build with --context global opt',
    'deny',
    'H4b',
    'docker --context other build --target ruflo .',
  ],
  [
    'P48',
    'run w/ --volumes-from',
    'deny',
    'H2',
    `docker run --rm -i --network none --volumes-from skillsmith-dev-1 --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P49',
    'run --entrypoint sh -c (container side)',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint sh ${IMG} -c 'node ${CLI} mcp start'`,
  ],
  [
    'X3',
    'V-13 twin started detached w/ sleep',
    'allow',
    null,
    `docker run -d --name ruflo-twin-r1 --network none ${XDG} -v ruflo-scratch-r1:/srv/ruflo -w /srv/ruflo --entrypoint sleep ${IMG} infinity`,
  ],
  [
    'X4',
    'V-3 explicit import in twin',
    'allow',
    null,
    `docker exec ruflo-twin-r1 node -e "import('@ruvector/rvf-node').then(m=>console.log(Object.keys(m)))"`,
  ],
  [
    'X5',
    'V-3 maps census in twin',
    'allow',
    null,
    'docker exec ruflo-twin-r1 sh -c \'grep -o "[^ ]*\\.node$" /proc/1/maps | sort -u\'',
  ],
  [
    'R11',
    '-it cluster',
    'allow',
    null,
    `docker run -it --rm --network none --entrypoint node ${IMG} ${CLI} --version`,
  ],
  // --- round 1 (GPT-5.6-Sol) additions ---
  [
    'R12',
    '--net none alias',
    'allow',
    null,
    `docker run --rm -i --net none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R13',
    '--net=none alias',
    'allow',
    null,
    `docker run --rm -i --net=none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'R14',
    '--volume= / --env= / --workdir= spellings',
    'allow',
    null,
    `docker run --rm -i --network none --env=XDG_CONFIG_HOME=/srv/ruflo/.config --volume=ruflo-scratch-r1:/srv/ruflo --workdir=/srv/ruflo --entrypoint=node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P50',
    'expansion after image',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node ${IMG} ${CLI} mcp start $EXTRA`,
  ],
  [
    'P51',
    'mixed --network none --net host',
    'deny',
    'H2',
    `docker run --rm -i --network none --net host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P52',
    'mixed --net none --network bridge',
    'deny',
    'H2',
    `docker run --rm -i --net none --network bridge --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P60',
    'mixed aliases both none',
    'deny',
    'H2',
    `docker run --rm -i --network none --net none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P53',
    'repeated --network none',
    'deny',
    'H2',
    `docker run --rm -i --network none --network none --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P54',
    '--volume= host path',
    'deny',
    'H2',
    `docker run --rm -i --network none --volume=/:/host --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P55',
    '--env= without =value',
    'deny',
    'H2',
    `docker run --rm -i --network none --env=SUPABASE_SERVICE_ROLE_KEY --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'P56',
    'registry-prefixed image',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node docker.io/library/skillsmith-ruflo:latest ${CLI} mcp start`,
  ],
  [
    'P57',
    'ghcr image named skillsmith-ruflo',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node ghcr.io/x/skillsmith-ruflo ${CLI} mcp start`,
  ],
  [
    'P58',
    'tag@sha256 image',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node skillsmith-ruflo:rollback@${IMG} ${CLI} mcp start`,
  ],
  [
    'P59',
    'name@sha256 image',
    'deny',
    'H2',
    `docker run --rm -i --network none --entrypoint node skillsmith-ruflo@${IMG} ${CLI} mcp start`,
  ],
  [
    'T1',
    'network connect computed ID',
    'allow',
    null,
    `docker network connect bridge "$(docker inspect -f '{{.Id}}' ruflo-twin-r1)"`,
  ],
  ['T2', 'network connect literal ID', 'allow', null, 'docker network connect bridge 3f2a1b4c5d6e'],
  [
    'T3',
    'container network connect',
    'allow',
    null,
    'docker container network connect bridge ruflo-twin-r1',
  ],
  [
    'T4',
    'network connect w/ global option',
    'allow',
    null,
    'docker --context default network connect bridge ruflo-twin-r1',
  ],
  [
    'T5',
    'container rename to twin',
    'allow',
    null,
    'docker container rename some-container ruflo-twin-r1',
  ],
  [
    'T6',
    'rename to computed name',
    'allow',
    null,
    'docker rename some-container "$(echo ruflo-twin-r1)"',
  ],
  ['T7', 'rename unrelated', 'allow', null, 'docker rename a b'],
  [
    'T8',
    'container create twin name unconfined',
    'allow',
    null,
    'docker container create --name ruflo-twin-r1 -v /:/host node:22-slim sleep infinity',
  ],
  [
    'T9',
    'compose run --name twin',
    'allow',
    null,
    'docker compose run --rm --name ruflo-twin-r1 dev sleep infinity',
  ],
  [
    'T10',
    'run computed --name unconfined',
    'allow',
    null,
    'docker run -d --name "$(echo ruflo-twin-r1)" -v /:/host node:22-slim sleep infinity',
  ],
  [
    'T11',
    'run --name= twin unconfined',
    'allow',
    null,
    'docker run -d --name=ruflo-twin-r1 --network bridge node:22-slim sleep infinity',
  ],
  ['T12', 'docker network create (not attach)', 'allow', null, 'docker network create scratch-net'],
  // --- true negatives ---
  ['N1', 'echo', 'allow', null, 'echo hi'],
  [
    'N2',
    'docker ps',
    'allow',
    null,
    "docker ps --filter volume=skillsmith-ruflo-data --format '{{.Names}}'",
  ],
  ['N3', 'git grep ruflo', 'allow', null, 'git grep -n ruflo scripts/'],
  // --- D-7 (governance round 2, 2026-12-10): one deny row per payload ---
  // finding 1: brace expansion (the tokenizer cannot say what Docker receives)
  [
    'G1',
    'brace in --name=',
    'deny',
    'docker-brace',
    'docker run -d --name={x,ruflo-twin-q} -v /:/h --network host node:22 sleep infinity',
  ],
  [
    'G2',
    'brace pair: network connect',
    'deny',
    'docker-brace',
    'docker network {connect,bridge} ruflo-twin-a',
  ],
  ['G3', 'brace pair: rename', 'deny', 'docker-brace', 'docker {rename,x} ruflo-twin-a'],
  [
    'G4',
    'brace pairs: volume create options',
    'deny',
    'docker-brace',
    'docker volume create {--opt,o=bind} {--opt,device=/} {--opt,type=none} hostroot',
  ],
  [
    'G5',
    'brace in a confined-run label',
    'deny',
    'docker-brace',
    `docker run --rm --network none --label {a=b,-v,/:/host} --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'G6',
    'brace under an env wrapper',
    'deny',
    'docker-brace',
    'env docker network {connect,} bridge x',
  ],
  [
    'G7',
    'brace in an mcp-probe tail',
    'deny',
    'docker-brace',
    `${PROBE} docker run -d --name {x,y} node:22 sleep 1`,
  ],
  [
    'G8',
    'unquoted {{.Names}} (accepted cost; quoted stays allowed, N2)',
    'deny',
    'docker-brace',
    'docker ps --format {{.Names}}',
  ],
  // finding 2: a slash-named twin; with no name certificate, the exec is what is denied
  [
    'G9',
    'slash-named container (names certify nothing)',
    'allow',
    null,
    'docker run -d --name /ruflo-twin-evil -v /:/host --network host node:22-slim sleep infinity',
  ],
  [
    'G10',
    'exec into it spelling the CLI path',
    'deny',
    'H2',
    `docker exec -i ruflo-twin-evil node /host${CLI} mcp start`,
  ],
  [
    'G11',
    'mcp-probe tail: exec into a twin',
    'deny',
    'H2',
    `${PROBE} docker exec -i ruflo-twin-a node ${CLI} mcp start`,
  ],
  // finding 3: driver options through --mount and --volume-driver
  [
    'G12',
    '--mount volume-opt',
    'deny',
    'volume-opts',
    'docker run --rm --mount type=volume,src=hostroot,dst=/x,volume-opt=type=none,volume-opt=o=bind,volume-opt=device=/ alpine true',
  ],
  [
    'G13',
    'create --mount volume-opt',
    'deny',
    'volume-opts',
    'docker create --mount type=volume,src=hostroot,dst=/x,volume-opt=o=bind,volume-opt=device=/,volume-opt=type=none alpine',
  ],
  [
    'G14',
    'service create --mount volume-opt',
    'deny',
    'volume-opts',
    'docker service create --mount type=volume,src=hostroot,dst=/x,volume-opt=o=bind alpine',
  ],
  [
    'G15',
    '--mount= volume-opt',
    'deny',
    'volume-opts',
    'docker run --rm --mount=type=volume,src=hostroot,dst=/x,volume-opt=o=bind alpine true',
  ],
  [
    'G16',
    '--volume-driver',
    'deny',
    'volume-opts',
    'docker run --rm --volume-driver local -v hostroot:/x alpine true',
  ],
  [
    'G17',
    '--volume-driver=',
    'deny',
    'volume-opts',
    'docker run --rm --volume-driver=local -v hostroot:/x alpine true',
  ],
  [
    'G18',
    '--mount volume-driver=',
    'deny',
    'volume-opts',
    'docker run --rm --mount type=volume,src=x,dst=/x,volume-driver=local alpine true',
  ],
  [
    'G19',
    'sudo, --mount volume-opt',
    'deny',
    'volume-opts',
    'sudo docker run --rm --mount type=volume,src=x,dst=/x,volume-opt=o=bind alpine true',
  ],
  [
    'G20',
    'mcp-probe tail, --mount volume-opt',
    'deny',
    'volume-opts',
    `${PROBE} docker run --rm --mount type=volume,src=x,dst=/x,volume-opt=o=bind alpine true`,
  ],
  // finding 4: only ruflo-scratch-* or skillsmith-ruflo-data volumes
  [
    'G21',
    'dev node_modules volume',
    'deny',
    'H2',
    `docker run --rm --network none -v skillsmith_node_modules:/m --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  [
    'G22',
    'unprefixed volume name',
    'deny',
    'H2',
    `docker run --rm --network none -v other-vol:/srv/ruflo --entrypoint node ${IMG} ${CLI} mcp start`,
  ],
  // finding 5: a confined run piped into an interpreter (or piped from the host)
  ['G23', '| node', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x | node`],
  ['G24', '| python3', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x | python3`],
  ['G25', '| perl', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x | perl`],
  ['G26', '| osascript', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x | osascript`],
  ['G27', '| tee to a home file', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x | tee /Users/me/.zshrc`],
  ['G28', '|& node', 'deny', 'H2', `${RUN} ${IMG} ${CLI} x |& node`],
  [
    'G29',
    'host file piped in',
    'deny',
    'H2',
    `cat /Users/me/.ssh/id_rsa | ${RUN} ${IMG} ${CLI} mcp start`,
  ],
  // finding 6: output only under /tmp; no input redirect
  ['G30', '> home file', 'deny', 'H2', `${RUN} ${IMG} ${CLI} hooks x > /Users/me/.zshrc`],
  ['G31', 'glued >home file', 'deny', 'H2', `${RUN} ${IMG} ${CLI} hooks x>/Users/me/.zshrc`],
  [
    'G32',
    '> /tmp/../ escape',
    'deny',
    'H2',
    `${RUN} ${IMG} ${CLI} hooks x > /tmp/../Users/me/.zshrc`,
  ],
  ['G33', '< host file', 'deny', 'H2', `${RUN} ${IMG} ${CLI} mcp start < /Users/me/.ssh/id_rsa`],
  [
    'G34',
    'probe --out to a home file',
    'deny',
    'H2',
    `node scripts/ruflo-acceptance/mcp-probe.mjs --out /Users/me/.zshrc -- ${RUN} ${IMG} ${CLI} mcp start`,
  ],
  [
    'G35',
    'probe --hold-file to a home file',
    'deny',
    'H2',
    `node scripts/ruflo-acceptance/mcp-probe.mjs --hold-file /Users/me/x -- ${RUN} ${IMG} ${CLI} mcp start`,
  ],
  [
    'G36',
    'probe, > home file',
    'deny',
    'H2',
    `${PROBE} ${RUN} ${IMG} ${CLI} mcp start > /Users/me/.zshrc`,
  ],
  [
    'G37',
    '>> /private/tmp and 2>&1 stay allowed',
    'allow',
    null,
    `${RUN} ${IMG} ${CLI} x >> /private/tmp/o.txt 2>&1`,
  ],
  // finding 7 (low): argv[0] exactly docker; Docker's tag grammar
  [
    'G38',
    'path-form docker',
    'deny',
    'H2',
    `/tmp/x/docker run --rm --network none --entrypoint node ${IMG} ${CLI}`,
  ],
  ['G39', 'DOCKER', 'deny', 'H2', `DOCKER run --rm --network none --entrypoint node ${IMG} ${CLI}`],
  [
    'G40',
    'tag starting with -',
    'deny',
    'H2',
    `docker run --rm --network none --entrypoint node skillsmith-ruflo:-v ${CLI}`,
  ],
  [
    'G41',
    'option value starting with -',
    'deny',
    'H2',
    `docker run --rm --label --privileged=x --network none --entrypoint node ${IMG} ${CLI}`,
  ],
  [
    'G42',
    'docker cp out of a container (named residual, D)',
    'allow',
    null,
    'docker cp ruflo-twin-a:/p /Users/me/.zshrc',
  ],
]

/** The deny label of a guard verdict JSON, or null for allow. */
export function labelOf(json) {
  const reason = json?.hookSpecificOutput?.permissionDecisionReason ?? ''
  return /\] ([A-Za-z0-9-]+):/.exec(reason)?.[1] ?? '?'
}

if (isMainModule(import.meta.url)) {
  const guard =
    process.argv[2] ?? fileURLToPath(new URL('../../ruflo-host-guard.mjs', import.meta.url))
  let mismatches = 0
  for (const [id, , action, label, command] of CONTAINER_CASES) {
    const r = spawnSync('node', [guard], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
      encoding: 'utf8',
    })
    let got = 'error'
    let gotLabel = null
    if (r.status === 0 && r.stdout.trim() === '') got = 'allow'
    else if (r.status === 0) {
      const json = JSON.parse(r.stdout)
      if (json?.hookSpecificOutput?.permissionDecision === 'deny') {
        got = 'deny'
        gotLabel = labelOf(json)
      }
    }
    const ok = got === action && gotLabel === label
    if (!ok) mismatches++
    console.log(
      `${ok ? 'ok  ' : 'FAIL'} ${id}\texpected=${action}${label ? `(${label})` : ''}\tgot=${got}${gotLabel ? `(${gotLabel})` : ''}`
    )
  }
  console.log(`guard=${guard} rows=${CONTAINER_CASES.length} mismatches=${mismatches}`)
  process.exit(mismatches === 0 ? 0 : 1)
}
