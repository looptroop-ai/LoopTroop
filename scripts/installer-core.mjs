#!/usr/bin/env node
/**
 * Installs LoopTroop from a GitHub release, verifying the bytes first.
 *
 *   node installer-core.mjs [--version X.Y.Z] [--tarball PATH] [--dry-run]
 *   node installer-core.mjs --binary [--prefix DIR]
 *
 * This is the whole installer. `scripts/install.sh` and `scripts/install.ps1` are
 * repository wrappers that publish as `install.sh` and `install.ps1`; they find
 * Node, write this file to a temporary directory and run it — everything
 * that could get a decision wrong lives here, once, where it can be tested,
 * rather than twice in two shell dialects. `scripts/sync-installers.mjs`
 * copies this file into both wrappers and CI fails if a copy has drifted.
 *
 * Node is a hard prerequisite either way, so using it for JSON, semver, HTTPS
 * and hashing costs nothing and avoids depending on curl, jq, shasum or
 * certutil being present and behaving the same on three platforms.
 *
 * By default it installs an npm tarball, with npm (D2a): `npm uninstall -g
 * looptroop` and `npm install -g looptroop@latest` keep working afterwards,
 * which would not be true of an installer that unpacked files itself.
 *
 * `--binary` installs the standalone executable instead — one file carrying its
 * own Node — into a directory this installer owns. That mode unpacks files
 * itself, so it has to do by hand everything npm was doing for us: see
 * `installBinary` for why each step is there.
 *
 * Note that `--binary` still needs Node *to install*, because these wrappers are
 * Node programs. What it removes is Node as a requirement to **run** LoopTroop
 * afterwards. Somebody with no Node at all downloads the archive from the
 * releases page and unpacks it; there is nothing this script can do for them.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = process.env.LOOPTROOP_INSTALL_REPO || 'looptroop-ai/LoopTroop'
// Overridable so the tests can serve a fixture release index from localhost.
const API = process.env.LOOPTROOP_INSTALL_API || 'https://api.github.com'
// Overridable so the rollback tests do not sit out the real wait.
const DAEMON_WAIT_OVERRIDE_MS = Number(process.env.LOOPTROOP_INSTALL_DAEMON_WAIT_MS)
// Anything else (negative, Infinity, not a number) would roll back at once or wait forever.
const DAEMON_START_WAIT_MS = Number.isFinite(DAEMON_WAIT_OVERRIDE_MS) && DAEMON_WAIT_OVERRIDE_MS > 0 ? DAEMON_WAIT_OVERRIDE_MS : 30_000
const MANIFEST_ASSET = 'release-manifest.json'
const TARBALL_PATTERN = /^looptroop-.+\.tgz$/

/**
 * How long a transfer may make no progress before it is abandoned.
 *
 * Two numbers rather than one, because the two kinds of request fail
 * differently. Release metadata is a few hundred kilobytes: it either answers
 * promptly or something is wrong. An asset is up to ~110 MB and may legitimately
 * take many minutes on a domestic link, so what is bounded there is *silence*,
 * not duration — a deadline that restarts on every chunk refuses a connection
 * that died without putting a ceiling on a slow one that is working.
 *
 * Before these existed the installer had no timeout at all, so a stalled
 * connection was indistinguishable from an install in progress, forever.
 */
const METADATA_STALL_MS = 30_000
const DOWNLOAD_STALL_MS = 60_000

/**
 * How much of a response is read before it is refused.
 *
 * The largest thing a release publishes is a standalone archive of about
 * 110 MB, so 512 MiB is four times the largest legitimate payload — big enough
 * that no real release approaches it, small enough that a wrong URL cannot fill
 * this machine's disk or memory before the checksum gets a chance to object.
 */
const MAX_METADATA_BYTES = 32 * 1024 * 1024
const MAX_ASSET_BYTES = 512 * 1024 * 1024

/**
 * How to get a supported Node.
 *
 * The macOS line names the unversioned formula on purpose. `brew install
 * node@24` is keg-only — Homebrew installs it and deliberately does not link it
 * onto PATH, which is why LoopTroop's own tap has to wrap it — so a reader who
 * ran the versioned command would come back to the same "Node is not on your
 * PATH" message with Node installed. `brew install node` is linked, and is
 * always at or above a floor that names a released major.
 */
function nodeHelp(platform, floor) {
  if (platform === 'darwin') return 'brew install node   (or download from https://nodejs.org/)'
  if (platform === 'win32') return 'winget install OpenJS.NodeJS.LTS   (or download from https://nodejs.org/)'
  // The major the release's own floor names, not one written here: after the
  // floor moved to a new major, a literal would send readers to install a Node
  // the release then refuses. `--lts` only if the floor cannot be read at all.
  const major = /^\s*(?:>=\s*)?v?(\d+)\./.exec(String(floor))?.[1]
  return `nvm install ${major ?? '--lts'}   (https://github.com/nvm-sh/nvm)`
}

/**
 * Refuses to go on, and says why.
 *
 * Thrown rather than `process.exit`ed. Calling `process.exit()` while a fetch
 * connection is still open crashes Node on Windows with 0xC0000409 instead of
 * exiting 1 — so a user who gave a bad checksum, or an old Node, saw a crash
 * where a message belonged. Unwinding to the top and letting the process end on
 * its own gets the message out and the exit code right on every platform.
 */
class InstallError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'InstallError'
    this.detail = detail
  }
}

function fail(message, ...detail) {
  throw new InstallError(message, detail.filter(Boolean))
}

function say(message) {
  process.stdout.write(`${message}\n`)
}

// --- pure decisions -------------------------------------------------------

/**
 * Every option this installer accepts, in both spellings.
 *
 * One table rather than a list per file. The core parses `--version`, the
 * PowerShell wrapper's `param` block declares `-Version`, its forwarding block
 * maps one to the other, and the usage text prints whichever the reader typed.
 * Four places that have to agree about the same set, and they did not: the
 * wrapper forwarded four of the six, so `--dry-run` and `--help` were reachable
 * on macOS and Linux and silently absent on Windows. `tests/installer.test.ts`
 * reads this table and requires the wrapper to carry every row.
 */
export const INSTALL_OPTIONS = [
  {
    sh: '--version',
    ps: '-Version',
    value: 'X.Y.Z',
    help: 'install exactly this release, prereleases included',
  },
  {
    sh: '--tarball',
    ps: '-Tarball',
    value: 'PATH',
    help: 'install an already-downloaded tarball, skipping the network',
  },
  {
    sh: '--binary',
    ps: '-Binary',
    value: null,
    help: 'install the standalone executable instead of the npm package',
  },
  {
    sh: '--prefix',
    ps: '-Prefix',
    value: 'DIR',
    help: () => `where the standalone executable installs (default ${defaultPrefix()})`,
  },
  {
    sh: '--dry-run',
    ps: '-DryRun',
    value: null,
    help: 'say what would be downloaded and installed, then stop',
  },
  {
    sh: '--help',
    ps: '-Help',
    value: null,
    help: 'show this',
  },
]

/**
 * The usage text, in the dialect the reader actually typed.
 *
 * The wrappers take different spellings of one set of options, so a hardcoded
 * `Usage: install.sh` was wrong for everybody who reached this through
 * `install.ps1` — and wrong about every flag with it, since PowerShell does not
 * accept `--version`. The wrapper says which it is through the environment;
 * running the core directly gets the flags the core itself parses.
 */
export function usageLines(style = process.env.LOOPTROOP_INSTALL_STYLE === 'ps1' ? 'ps1' : 'sh') {
  const ps1 = style === 'ps1'
  const program = ps1 ? 'install.ps1' : 'install.sh'
  const spell = (option) => `${ps1 ? option.ps : option.sh}${option.value === null ? '' : ` ${option.value}`}`
  const find = (sh) => INSTALL_OPTIONS.find((option) => option.sh === sh)

  return [
    `Usage: ${program} [${spell(find('--version'))}] [${spell(find('--tarball'))}]`,
    `       ${program} ${spell(find('--binary'))} [${spell(find('--version'))}] [${spell(find('--prefix'))}]`,
    '',
    ...INSTALL_OPTIONS.map((option) => {
      const text = typeof option.help === 'function' ? option.help() : option.help
      return `  ${spell(option).padEnd(17)}${text}`
    }),
  ]
}

export function parseArgs(argv) {
  const options = { version: null, tarball: null, dryRun: false, binary: false, prefix: null }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    // The same three rules `scripts/cli-args.ts` applies to the release
    // scripts, because they are the same three mistakes. This parser had only
    // the first, and the other two were reachable from a shell:
    //
    //   `--prefix ""` — what `--prefix "$DIR"` produces with `DIR` unset — took
    //   the empty string, which `resolve('')` turns into the *current working
    //   directory*, so the standalone executable was installed into whatever
    //   directory the user happened to be in.
    //
    //   `--version -h` took `-h` as the version and asked GitHub for a release
    //   called `v-h`.
    const takeValue = () => {
      const value = argv[index + 1]
      if (value === undefined) fail(`${arg} needs a value, and is the last argument.`)
      if (value === '') fail(`${arg} needs a value, and was given an empty one.`)
      if (value.startsWith('-') && value !== '-') fail(`${arg} needs a value, but is followed by ${value}.`)
      index += 1
      return value
    }

    switch (arg) {
      case '--version': options.version = takeValue().replace(/^v/, ''); break
      case '--tarball': options.tarball = takeValue(); break
      case '--dry-run': options.dryRun = true; break
      case '--binary': options.binary = true; break
      case '--prefix': options.prefix = takeValue(); break
      case '--help':
      case '-h':
        for (const line of usageLines()) say(line)
        process.exit(0)
        break
      default:
        fail(`Unknown option ${arg}.`, 'Run with --help to see what is accepted.')
    }
  }

  // Two different installers, and `--tarball` names an npm tarball. Silently
  // preferring one would install something other than what was asked for.
  if (options.binary && options.tarball !== null) {
    fail('--binary and --tarball cannot be combined.', '--tarball installs an npm tarball; --binary installs the standalone executable.')
  }
  if (options.prefix !== null && !options.binary) {
    fail('--prefix applies only to --binary.', 'The npm install goes wherever npm\'s global prefix points; change it with `npm config set prefix`.')
  }

  return options
}

/**
 * The build of the standalone executable that runs here, or why there is none.
 *
 * Refusing is a first-class outcome rather than an error path. Every one of
 * these platforms has a working LoopTroop through some other channel, so the
 * answer a user needs is which one — not that this failed.
 *
 * `libc` is passed in rather than probed so the refusal can be tested from any
 * machine; `detectLibc` supplies it in real use.
 */
export function binaryTarget(platform, arch, libc = 'glibc') {
  const elsewhere = [
    'LoopTroop still installs here through npm:',
    '  npm install -g looptroop',
  ]

  if (platform === 'darwin' && arch === 'x64') {
    return {
      refusal: [
        'There is no standalone executable for Intel Macs.',
        'Node cannot build a single-file executable for darwin-x64 at all. The feature',
        'supports arm64 only, so this is a gap in the runtime, not a build we skipped.',
        '',
        'On an Intel Mac, use Homebrew or npm:',
        '  brew install looptroop-ai/tap/looptroop',
        '  npm install -g looptroop',
      ],
    }
  }

  if (platform === 'linux' && libc === 'musl') {
    return {
      refusal: [
        'There is no standalone executable for musl systems such as Alpine.',
        'Node\'s single-file executables are built against glibc and will not run here.',
        '',
        ...elsewhere,
        '',
        'Or run the container image, which carries everything it needs:',
        '  docker run looptroopai/looptroop:latest',
      ],
    }
  }

  const known = {
    'linux-x64': 'linux-x64',
    'linux-arm64': 'linux-arm64',
    'darwin-arm64': 'darwin-arm64',
    'win32-x64': 'win-x64',
  }
  const target = known[`${platform}-${arch}`]
  if (target !== undefined) return { target }

  return {
    refusal: [
      `There is no standalone executable for ${platform}-${arch}.`,
      'The executables are built for linux-x64, linux-arm64, darwin-arm64 and win-x64.',
      '',
      ...elsewhere,
    ],
  }
}

/**
 * glibc or musl.
 *
 * Node's own report carries the runtime glibc version on a glibc system and
 * omits the field entirely on musl, which is the only detection that does not
 * involve running `ldd` and parsing its output — and `ldd` is itself absent from
 * a minimal musl image.
 */
export function detectLibc(report = process.report?.getReport?.()) {
  if (process.platform !== 'linux') return 'glibc'
  return report?.header?.glibcVersionRuntime ? 'glibc' : 'musl'
}

/** What a release calls the standalone archive for a target. */
export function binaryAssetName(version, target) {
  return `looptroop-${version}-${target}${target.startsWith('win') ? '.zip' : '.tar.gz'}`
}

/**
 * The assets a `--binary` install needs, or null.
 *
 * The manifest is as necessary here as for the npm path: it is what carries the
 * checksum, and an archive installed without one is an archive taken on trust
 * from a URL. Releases published before the executables existed carry neither,
 * and are simply not candidates.
 */
export function binaryAssets(release, target) {
  const assets = Array.isArray(release.assets) ? release.assets : []
  const manifest = assets.find((asset) => asset.name === MANIFEST_ASSET)
  const wanted = binaryAssetName(versionOf(release), target)
  const archive = assets.find((asset) => asset.name === wanted)
  return manifest && archive ? { manifest, archive } : null
}

/**
 * Where `--binary` installs when nobody says otherwise.
 *
 * Its own directory rather than somewhere already on PATH, because this mode
 * writes a program *and* the licences that must travel with it — redistributing
 * Node obliges us to ship Node's — and scattering those through `~/.local/bin`
 * would be litter. The same shape `rustup`, `deno` and `bun` use.
 */
export function defaultPrefix(env = process.env, home = homedir()) {
  return env.LOOPTROOP_INSTALL_DIR || join(home, '.looptroop')
}

/** True when `dir` is already on this PATH, so the closing advice can be honest. */
export function onPath(dir, pathValue = process.env.PATH || '') {
  const normalise = (value) => (process.platform === 'win32' ? value.toLowerCase() : value).replace(/[\\/]+$/, '')
  return pathValue.split(delimiter).filter(Boolean).map(normalise).includes(normalise(dir))
}

/**
 * Semver ordering, prereleases below the release they precede.
 *
 * Only what release tags actually use: numeric core plus a dot-separated
 * prerelease, compared numerically where both parts are numeric and
 * lexically otherwise, as the spec requires.
 */
export function compareVersions(left, right) {
  const split = (value) => {
    const [core, pre = null] = String(value).replace(/^v/, '').split('-', 2)
    return { core: core.split('.').map((part) => Number.parseInt(part, 10) || 0), pre }
  }

  const a = split(left)
  const b = split(right)

  for (let index = 0; index < Math.max(a.core.length, b.core.length); index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference < 0 ? -1 : 1
  }

  if (a.pre === b.pre) return 0
  if (a.pre === null) return 1
  if (b.pre === null) return -1

  const aParts = a.pre.split('.')
  const bParts = b.pre.split('.')
  for (let index = 0; index < Math.max(aParts.length, bParts.length); index += 1) {
    const x = aParts[index]
    const y = bParts[index]
    if (x === y) continue
    if (x === undefined) return -1
    if (y === undefined) return 1
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
    if (numeric) return Number(x) - Number(y) < 0 ? -1 : 1
    return x < y ? -1 : 1
  }

  return 0
}

export function versionOf(release) {
  return String(release.tag_name ?? '').replace(/^v/, '')
}

/** The assets an install needs; a release without both is not installable. */
export function installableAssets(release) {
  const assets = Array.isArray(release.assets) ? release.assets : []
  const manifest = assets.find((asset) => asset.name === MANIFEST_ASSET)
  const tarball = assets.find((asset) => TARBALL_PATTERN.test(String(asset.name)))
  return manifest && tarball ? { manifest, tarball } : null
}

/**
 * The release to install: the pinned one, or the newest stable that can
 * actually be installed.
 *
 * "That can actually be installed" is not pedantry. An early release was
 * published with no assets at all, so a walk that stopped at the newest stable
 * tag would resolve to a release with nothing to download — and would do so
 * again for any future release whose asset upload failed halfway.
 *
 * `installable` is a parameter because "installable" means something different
 * per mode: every release since the first carries an npm tarball, but only
 * releases since the executables existed carry an archive for this target, and
 * `--binary` must walk past the ones that do not rather than resolve to a
 * release it cannot install from.
 */
export function selectRelease(releases, pinned = null, installable = installableAssets) {
  const candidates = releases
    .filter((release) => release && release.draft !== true)
    .filter((release) => (pinned === null ? release.prerelease !== true : versionOf(release) === pinned))
    .filter((release) => installable(release) !== null)

  candidates.sort((a, b) => compareVersions(versionOf(b), versionOf(a)))
  return candidates[0] ?? null
}

/**
 * True when `have` satisfies a `>=x.y.z` style floor.
 *
 * An unreadable floor is not "no floor": stripping `not-a-range` down to
 * leftover text and treating that as a zero version accepts every runtime.
 * Same grammar as `parseNodeFloor` — three numeric components, no prerelease
 * suffix — so a malformed manifest fails the install rather than skipping it.
 */
export function satisfiesFloor(have, floor) {
  const match = /^\s*(?:>=\s*)?v?(\d+)\.(\d+)\.(\d+)\s*$/.exec(String(floor))
  if (!match) return false
  return compareVersions(have, `${match[1]}.${match[2]}.${match[3]}`) >= 0
}

// --- effects --------------------------------------------------------------

/**
 * A deadline that restarts every time bytes arrive.
 *
 * `AbortSignal.timeout` would bound the whole request instead, which for a
 * 110 MB archive means choosing between a limit long enough that a dead
 * connection hangs for minutes and one short enough to abandon a slow but
 * working download. What actually goes wrong is a transfer that stops
 * progressing, and that is what this measures.
 */
export function stallGuard(idleMs, what) {
  const controller = new AbortController()
  let timer = null

  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      controller.abort(new Error(`${what} made no progress for ${Math.round(idleMs / 1000)}s.`))
    }, idleMs)
    // Nothing should stay alive merely because this timer is pending.
    timer.unref?.()
  }

  arm()
  return {
    signal: controller.signal,
    touch: arm,
    release: () => clearTimeout(timer),
    /** The abort reason if this guard fired, so the message says "stalled" rather than "aborted". */
    reason: () => (controller.signal.aborted ? String(controller.signal.reason?.message ?? controller.signal.reason) : null),
  }
}

/**
 * Every byte of a response, up to `limit`, handed to `write` as it arrives.
 *
 * `arrayBuffer()` is shorter and is what this used to do, but it buffers
 * whatever the other end sends before anything can object — so the checksum
 * that exists to catch a wrong file only ran once the wrong file was entirely
 * in memory. The declared length is refused up front when there is one, and the
 * running total is checked either way, because a chunked response declares no
 * length at all.
 */
export async function streamBody(response, limit, what, write, touch) {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) {
    fail(`${what} declares ${declared} bytes, and this installer reads at most ${limit}.`, 'Nothing was installed.')
  }

  const reader = response.body?.getReader()
  if (reader === undefined) fail(`${what} arrived with no body.`, 'Nothing was installed.')

  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    touch()
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      fail(`${what} is larger than the ${limit} bytes this installer reads.`, 'Nothing was installed.')
    }
    write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
  }
  return total
}

/** Fetches installer metadata or bytes without sending any request over an insecure redirect. */
export async function fetchInstallerUrl(url, { headers, signal } = {}) {
  let current = new URL(url)
  const fixture = process.env.LOOPTROOP_INSTALL_API ? new URL(process.env.LOOPTROOP_INSTALL_API) : null
  const fixtureOrigin = fixture?.protocol === 'http:'
    && (fixture.hostname === 'localhost' || fixture.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(fixture.hostname))
    ? fixture.origin : null
  const requestHeaders = new Headers(headers)
  let usedHttps = false
  for (let redirects = 0; ; redirects++) {
    if (current.protocol !== 'https:' && (usedHttps || current.protocol !== 'http:' || current.origin !== fixtureOrigin)) {
      throw new Error('Installer downloads require HTTPS; insecure URLs and redirects are refused.')
    }
    usedHttps ||= current.protocol === 'https:'
    // The HTTP loopback exception is for fixtures, never for credentials.
    if (current.protocol === 'http:') requestHeaders.delete('authorization')
    const response = await fetch(current, { headers: requestHeaders, signal, redirect: 'manual' })
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    const location = response.headers.get('location')
    if (location === null) return response
    await response.body?.cancel()
    if (redirects === 20) throw new Error('Installer download exceeded 20 redirects.')
    const next = new URL(location, current)
    if (next.origin !== current.origin) requestHeaders.delete('authorization')
    current = next
  }
}

async function getJson(url) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'looptroop-installer' }
  // Only to lift the 60-per-hour anonymous rate limit when one happens to be
  // present, as in CI. Never required, never printed.
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (token) headers.authorization = `Bearer ${token}`

  const guard = stallGuard(METADATA_STALL_MS, 'The request to GitHub')
  try {
    let response
    try {
      response = await fetchInstallerUrl(url, { headers, signal: guard.signal })
    } catch (error) {
      fail('Could not reach GitHub.', guard.reason() ?? String(error.message ?? error), 'Check your network and try again.')
    }
    if (!response.ok) {
      fail(
        `GitHub answered ${response.status} for the release list.`,
        response.status === 403 ? 'That is usually the anonymous rate limit; try again in a few minutes.' : '',
      )
    }

    const chunks = []
    try {
      await streamBody(response, MAX_METADATA_BYTES, 'The release list', (chunk) => chunks.push(chunk), guard.touch)
    } catch (error) {
      if (error instanceof InstallError) throw error
      fail('Could not read GitHub\'s answer.', guard.reason() ?? String(error.message ?? error))
    }

    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      fail('GitHub answered with something that is not JSON.', 'Try again in a few minutes.')
    }
  } finally {
    guard.release()
  }
}

async function download(url, destination) {
  const guard = stallGuard(DOWNLOAD_STALL_MS, `Downloading ${basename(destination)}`)
  let handle = null

  try {
    let response
    try {
      response = await fetchInstallerUrl(url, {
        headers: { 'user-agent': 'looptroop-installer' },
        signal: guard.signal,
      })
    } catch (error) {
      fail(`Downloading ${basename(destination)} failed.`, guard.reason() ?? String(error.message ?? error))
    }
    if (!response.ok) fail(`Downloading ${basename(destination)} failed with ${response.status}.`)

    handle = openSync(destination, 'w')
    try {
      await streamBody(response, MAX_ASSET_BYTES, basename(destination), (chunk) => writeSync(handle, chunk), guard.touch)
    } catch (error) {
      if (error instanceof InstallError) throw error
      fail(`Downloading ${basename(destination)} failed.`, guard.reason() ?? String(error.message ?? error))
    }
  } catch (error) {
    // A half-written file is worse than none: the next run would hash it,
    // reject it against the release's checksum, and report a corrupt release
    // rather than an interrupted download.
    if (handle !== null) {
      closeSync(handle)
      handle = null
    }
    discard(destination)
    throw error
  } finally {
    if (handle !== null) closeSync(handle)
    guard.release()
  }
}

/**
 * Where a tool actually lives, rather than whichever `PATH` entry answered first.
 *
 * The body below is **generated** from `server/lib/executablePath.ts` by
 * `scripts/sync-installers.mjs`, with its TypeScript types stripped. This file
 * is embedded verbatim into `scripts/install.sh` and `scripts/install.ps1`, which run with no
 * repository present and so cannot import anything — and the previous answer to
 * that, a hand-written second copy, is exactly what drifted: the installer
 * searched `PATH` only and ignored the operator override, so the daemon and the
 * installer could resolve different binaries in the same environment. Generating
 * it makes drift impossible to introduce by hand and `npm run installers:check`
 * makes it impossible to merge.
 *
 * Edit `server/lib/executablePath.ts` and run `npm run installers:sync`.
 */
// --- BEGIN executable-path (generated by scripts/sync-installers.mjs; do not edit) ---
/**
 * Where an external tool actually lives, decided here rather than by `PATH`.
 *
 * `spawn('git', …)` names a tool and lets the operating system pick the file.
 * `shell: false` stops the *arguments* being re-parsed; it says nothing about
 * which binary runs. The first directory on `PATH` decides that, and this
 * daemon spawns `git`, `gh` and `opencode` inside a repository whose contents
 * it does not control — so "whatever answered to the name" is a decision worth
 * taking away from the environment.
 *
 * **What this does and does not promise.** The *file* is chosen once, here,
 * and `PATH` never gets to choose at spawn time; the current directory never
 * wins. On POSIX there is one further check: the directory a tool was found in,
 * the real file behind it, and every directory above both, must belong to root,
 * to this user, or to whoever owns the Node binary running LoopTroop — so a
 * directory somebody else controls cannot supply the tool.
 *
 * What gets *spawned* is the `PATH` entry, not the real file behind it. The
 * real file is what is judged; the entry is what runs. A tool that works out
 * where it lives from how it was invoked breaks otherwise: Homebrew takes its
 * prefix from `$0`, so `brew` run by its real path decided it lived in
 * `.linuxbrew/Homebrew`, found no bottles, and compiled Node from source for
 * forty minutes. Rustup's `cargo`, mise and Volta shims and busybox all dispatch
 * on the name they were started by, for the same reason.
 *
 * For ordinary external tools on PATH, this resolver deliberately does not
 * judge permission bits. That rule was here and it was wrong in practice:
 * GitHub's Ubuntu runners ship a world-writable `/usr/local/bin`, so LoopTroop
 * refused its own `npm` inside a container, and every hosted Windows runner
 * keeps npm in `C:\hostedtoolcache`, which no location list was going to
 * predict. A control that refuses the standard layout of the platforms we ship
 * on is not a control, it is an outage.
 *
 * For OpenCode in canonical directories (`~/.opencode/bin`, `OPENCODE_INSTALL_DIR`,
 * `OPENCODE_DIR`), an exception allows a known foreign UID (such as the runner UID
 * 1001 preserved when GNU tar extracts official release archives as root). In this
 * specific exception, permission bits are strictly judged: the binary and its
 * directory chain must not be writable by group or others, and the binary must be
 * protected inside a private directory (denying group and other traversal, like
 * `/root` or `~` with mode `0700`) so foreign users cannot reach or rewrite it.
 * Traversable or sticky/shared directories (like `/tmp`) are refused. A Linux
 * kernel overflow UID is not a known owner, even in this canonical location; it
 * needs an explicit `LOOPTROOP_TRUSTED_EXECUTABLE_DIRS` entry. An `opencode`
 * owned by root, this user or the Node binary's owner needs no exception, so
 * its bits are not judged either: a stock Ubuntu or Fedora desktop creates
 * `~/.opencode/bin` group-writable.
 *
 * On Windows there is no ownership check either: `fs.stat` reports mode `0777`
 * and uid `0` for everything on NTFS, so neither means anything. Windows gets
 * `PATHEXT` handling, system directories before ordinary `PATH` entries, and
 * the structural rules. OpenCode's canonical directories precede the system
 * directories too. The override adds directories to
 * search; it cannot narrow the search, on Windows or anywhere else.
 *
 * The policy inputs — the override, OpenCode directory hints and home,
 * the Windows system root, `PATHEXT` and `ComSpec` — come from this process's
 * environment (`policyEnv`), never from the one a child is being given.
 * A command that could set its own
 * `LOOPTROOP_TRUSTED_EXECUTABLE_DIRS` could vouch for any directory it liked.
 *
 * `scripts/trusted-tool.ts` answers the same question with a *stricter* policy,
 * and the two are separate on purpose: it guards release jobs that hold
 * publishing credentials, where a hosted runner's `gh` genuinely does live in
 * `/usr/bin` and anything else is a reason to stop. This one guards a developer
 * machine and a container, where it is not.
 *
 * What it does not promise: resolution is followed by a spawn, and the file can
 * change in between. Spawning the entry rather than the real file widens that a
 * little: a link in the entry's path can be pointed somewhere else after the
 * check, and the operating system follows it again at spawn time. Whoever can do
 * that owns a directory on the way, which the ownership rule has already
 * refused — it walks the path as written as well as the real one — so the
 * window is open to root, this user and the Node binary's owner, who could
 * replace the tool outright anyway. `LOOPTROOP_TRUSTED_EXECUTABLE_DIRS` is an
 * operator telling the daemon where its tools are — it is not a defence against
 * an attacker who can already set this process's environment, and nothing here
 * pretends otherwise.
 *
 * Nor does it choose the Node that runs it. `looptroop` starts through
 * `#!/usr/bin/env node`, the bundle's wrappers call `node`, and the install
 * scripts look `node` up before any of this code exists — the one lookup this
 * module cannot make, because its answer is what runs the module. The install
 * scripts drop empty and relative `PATH` entries before theirs; beyond that, the
 * interpreter is whichever one the user's shell finds, and it is the root every
 * later decision here trusts.
 *
 * Erasable TypeScript only, and `node:` imports only. `scripts` modules import
 * this file under Node's type stripping, which rejects `enum`, `namespace` and
 * parameter properties, and `scripts/sync-installers.mjs` strips it into
 * `scripts/installer-core.mjs`, which runs with no repository around it.
 * `installers:check` refuses a violation of either.
 */
import * as trustedFs from 'node:fs'
import * as trustedOs from 'node:os'
import * as trustedPath from 'node:path'

/** Directories to search ahead of `PATH`, delimiter-separated, absolute. */
export const TRUSTED_EXECUTABLE_DIRS_ENV = 'LOOPTROOP_TRUSTED_EXECUTABLE_DIRS'

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

/**
 * A resolution, or the reason there is not one. Never both.
 *
 * `path` is what to spawn: the entry `PATH` offered, or the absolute path the
 * caller named. `target` is the real file behind it — the one that was judged,
 * and the one to check containment against.
 *
 * `refusedAt` separates the two failures that must not be treated alike: a tool
 * that is *not installed*, and a tool that *is* there somewhere this machine
 * will not run it from. Falling back to the bare name after a refusal would
 * spawn the very file this module exists to refuse.
 */
































/** The fields that tell one file apart from another at the same path. */






/**
 * A resolution, and enough about how it was reached to notice it moved.
 *
 * The file's identity catches an in-place upgrade. The candidate's own lstat
 * identity catches a link retargeted while the old version stayed on disk. The
 * directory and extension let a hit prove that nothing earlier in the search
 * now answers first, and let the ownership rule be re-run. A handful of `stat`s
 * is noise beside the `spawn` they precede.
 */











/**
 * Lives as long as the process does, and starts empty, so there is nothing to
 * clear on daemon start. Keyed per name, platform, extensions, override and
 * search list — and every project's `pathPrepend` is a different search list —
 * so it is bounded, dropping the oldest entry once it holds this many. A miss
 * costs one fresh resolution, never a wrong answer.
 */
const processCache = new Map                          ()
const CACHE_LIMIT = 256

function remember(cache                               , key        , entry                  )       {
  cache.delete(key)
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, entry)
}

/** `node:path` for the platform being *described*, not the one running. */
function pathFor(platform                 )                           {
  return platform === 'win32' ? trustedPath.win32 : trustedPath.posix
}

/**
 * The directories a tool may be resolved from, in search order.
 *
 * The override is *prepended*, not used to filter `PATH`: an operator naming a
 * directory is telling the daemon where a tool is, and a tool that is not on
 * `PATH` at all is exactly the case they are answering.
 *
 * OpenCode searches the first absolute `OPENCODE_INSTALL_DIR` or `OPENCODE_DIR`,
 * then `~/.opencode/bin`, ahead of system `PATH`. Matching PATH aliases keep
 * their spelling within each canonical directory's priority. Missing candidates
 * fall back to the rest of `PATH`; a candidate that fails the trust policy
 * stops resolution.
 *
 * Relative entries are dropped rather than resolved. `PATH` conventionally
 * carries `.` and empty segments, both of which mean the current directory, and
 * for a daemon whose current directory is a checkout that is the one location
 * that must never win.
 *
 * @param name OpenCode names, including Windows executable extensions, enable
 * canonical-directory priority. Omit it for the ordinary tool search order.
 */
export function trustedSearchDirectories(options                           = {}, name         )           {
  const env = options.env ?? process.env
  const policyEnv = options.policyEnv ?? process.env
  const platform = options.platform ?? process.platform
  const p = pathFor(platform)
  const pathValue = env.PATH ?? env.Path ?? ''
  const isOpencode = name !== undefined && isExactOpencode(name, platform)
  const canonicalDirs = isOpencode ? canonicalTrustedDirectories(platform, policyEnv) : []
  const pathEntries = pathValue.split(p.delimiter)
  const canonicalEntries = canonicalDirs.flatMap(directory => {
    const aliases = trustedDirectorySet([directory], platform)
    const matchingEntries = pathEntries.filter(entry => {
      const dir = asSearchDirectory(entry, platform)
      return dir !== '' && p.isAbsolute(dir) && directoryMatches(dir, aliases, platform)
    })
    return [...matchingEntries, directory]
  })

  return searchEntries([
    ...(policyEnv[TRUSTED_EXECUTABLE_DIRS_ENV] ?? '').split(p.delimiter),
    ...canonicalEntries,
    ...windowsSystemDirectories(platform, policyEnv),
    ...pathEntries,
  ], platform)
}

/**
 * Whether spawning a *bare name* would let the operating system look in the
 * current directory — so whether a caller may fall back to one after the
 * resolver found nothing.
 *
 * The resolver never searches the working directory. The operating system's own
 * search, which a bare-name spawn hands the choice to, sometimes does:
 *
 * - **POSIX** searches `PATH` exactly as written, and an empty or relative entry
 *   is the working directory: `PATH=/usr/bin:` — a trailing colon, the everyday
 *   result of `PATH=$PATH:` — ran `./tool`.
 * - **Windows** looks in the current directory *before* `PATH`, whatever `PATH`
 *   says. Both `CreateProcess` and libuv's own search (`src/win/process.c`,
 *   "look in cwd first, then scan path") do it, and so does cmd.exe. The one
 *   off switch is `NoDefaultCurrentDirectoryInExePath` in the environment of the
 *   process doing the spawning — this one, which is why `callerEnv` is
 *   `process.env` and not the child's.
 */
export function bareNameSearchReachesWorkingDirectory(
  env                    = process.env,
  platform                  = process.platform,
  callerEnv                    = process.env,
)          {
  if (platform === 'win32' && callerEnv.NoDefaultCurrentDirectoryInExePath === undefined) return true
  const p = pathFor(platform)
  const pathValue = env.PATH ?? env.Path ?? ''
  return pathValue.split(p.delimiter).some((entry) => {
    const directory = asSearchDirectory(entry, platform)
    return directory === '' || !p.isAbsolute(directory)
  })
}

/**
 * One raw `PATH` entry as a directory name.
 *
 * On Windows, trimmed and unquoted: `PATH` there is edited by hand in a dialog,
 * and `"C:\Program Files\x"` is how Windows itself tolerates a space. On POSIX,
 * exactly as written. An entry there is a directory name, byte for byte, and
 * ` /usr/bin` with a leading space is a *relative* directory — one in the
 * working directory. Trimming it made the resolver search `/usr/bin` while
 * `execvp` searched the checkout.
 */
function asSearchDirectory(entry        , platform                 )         {
  return platform === 'win32' ? entry.trim().replace(/^"(.*)"$/, '$1') : entry
}

/**
 * Raw search-list entries to directories, by the rules of `platform`.
 *
 * Parsing follows the platform being described — its separator, what counts as
 * absolute, whether case matters when deciding two entries are the same — but
 * the value is never rewritten beyond that: `path.win32.normalize` turns
 * `/tmp/x` into `\tmp\x`, which is correct for Windows and names nothing on the
 * Linux host the Windows rules are tested from. The file lookup is always the
 * host's.
 */
function searchEntries(entries                   , platform                 )           {
  const p = pathFor(platform)
  const seen = new Set        ()
  const directories           = []
  for (const entry of entries) {
    let directory = asSearchDirectory(entry, platform)
    if (directory === '' || !p.isAbsolute(directory)) continue
    const root = p.parse(directory).root
    while (directory.length > root.length && /[\\/]$/.test(directory)) directory = directory.slice(0, -1)
    // Windows treats `/` and `\` alike, so `C:/Tools` and `C:\Tools` are one
    // directory there and should be searched once.
    const key = platform === 'win32' ? directory.toLowerCase().replace(/\//g, '\\') : directory
    if (seen.has(key)) continue
    seen.add(key)
    directories.push(directory)
  }
  return directories
}

/**
 * Canonical tool directories trusted by default in addition to the operator override.
 *
 * LoopTroop orchestrates OpenCode, whose official installer unpacks into
 * `~/.opencode/bin`. On Linux, release archives built on GitHub Actions runners
 * are packed with `runner:runner` (uid 1001), and when extracted as root by GNU
 * `tar` (which defaults to `--same-owner`), the resulting binary retains that
 * known foreign uid while its parent directory is owned by root. A kernel
 * overflow UID is different: it means the real owner is not mapped into this
 * namespace, so the canonical directory is not enough to vouch for it.
 */
export function canonicalTrustedDirectories(platform                 , policyEnv                   )           {
  let home
  if (platform === 'win32') {
    home = policyEnv.USERPROFILE ?? policyEnv.HOME
  } else {
    home = policyEnv.HOME
  }
  if (!home) {
    try {
      home = trustedOs.homedir?.()
    } catch {
      // Ignore homedir errors
    }
  }
  const p = pathFor(platform)
  const dirs           = []
  for (const custom of [policyEnv.OPENCODE_INSTALL_DIR, policyEnv.OPENCODE_DIR]) {
    if (custom && p.isAbsolute(custom)) {
      dirs.push(custom)
      break
    }
  }
  if (home && p.isAbsolute(home)) {
    dirs.push(p.join(home, '.opencode', 'bin'))
  }
  return dirs
}

function trustedDirectorySet(dirs                   , platform                 )              {
  const set = new Set        ()
  for (const dir of dirs) {
    set.add(dir)
    set.add(trustedPath.normalize(dir))
    set.add(trustedPath.resolve(dir))
    const real = realpathOrNull(dir)
    if (real !== null) set.add(real)
  }
  // realpath preserves case on Windows; comparison keys must not replace the
  // original search entries used for file lookup and invocation.
  return platform === 'win32'
    ? new Set([...set].map(dir => trustedPath.win32.resolve(dir).toLowerCase()))
    : set
}

export function canonicalTrustedDirectorySet(platform                 , policyEnv                   )              {
  return trustedDirectorySet(canonicalTrustedDirectories(platform, policyEnv), platform)
}

export function trustedOperatorDirectories(policyEnv                   , platform                 )              {
  const p = pathFor(platform)
  const override = policyEnv[TRUSTED_EXECUTABLE_DIRS_ENV] ?? ''
  const entries = searchEntries(override.split(p.delimiter), platform)
  return trustedDirectorySet(entries, platform)
}

function directoryMatches(directory        , trustedDirs             , platform                 )          {
  const key = platform === 'win32' ? trustedPath.win32.resolve(directory).toLowerCase() : directory
  if (trustedDirs.has(key)) return true
  if (trustedDirs.has(trustedPath.normalize(directory))) return true
  if (trustedDirs.has(trustedPath.resolve(directory))) return true
  const real = realpathOrNull(directory)
  return real !== null && trustedDirs.has(platform === 'win32' ? trustedPath.win32.resolve(real).toLowerCase() : real)
}

/**
 * The directories Windows itself searches before `PATH`.
 *
 * `CreateProcess` looks in the system directories first, which is why
 * `taskkill`, `explorer.exe`, `rundll32.exe` and `powershell.exe` work from a
 * shell whose `PATH` never mentions them. Read from the policy environment: a
 * child that could set `SystemRoot` could point the "system directories" at
 * anything. Empty on every other platform.
 */
function windowsSystemDirectories(platform                 , env                   )           {
  if (platform !== 'win32') return []
  const systemRoot = env.SystemRoot?.trim() || env.windir?.trim() || 'C:\\Windows'
  if (!trustedPath.win32.isAbsolute(systemRoot)) return []
  return [
    trustedPath.win32.join(systemRoot, 'System32'),
    systemRoot,
    trustedPath.win32.join(systemRoot, 'System32', 'Wbem'),
    trustedPath.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ]
}

/**
 * `statSync` that answers `null` for every reason a path cannot be inspected.
 *
 * `throwIfNoEntry: false` suppresses ENOENT and ENOTDIR and nothing else. An
 * unreadable `PATH` entry — EACCES, ELOOP, a dead network mount — threw out of a
 * function whose contract is to return a resolution or a reason.
 */
function statOrNull(path        )                         {
  try {
    return trustedFs.statSync(path, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

/** `lstatSync` with the same contract, for identifying the link itself. */
function lstatOrNull(path        )                         {
  try {
    return trustedFs.lstatSync(path, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

function realpathOrNull(path        )                {
  try {
    return trustedFs.realpathSync(path)
  } catch {
    return null
  }
}

/**
 * The extensions to try for `name`, on this platform.
 *
 * Windows has no execute bit; `PATHEXT` is what decides that a file is a
 * program, and `CreateProcess` never reads it — which is why a bare `npm`, an
 * `npm.cmd`, is invisible to a direct spawn. A name that already carries an
 * extension is taken as given.
 *
 * Read from the policy environment: which extensions make a file a program is
 * part of deciding which file runs, and a child's `PATHEXT` putting `.JS` or
 * `.PS1` ahead of `.EXE` would otherwise choose it.
 */
function candidateExtensions(name        , platform                 , env                   )           {
  if (platform !== 'win32') return ['']
  if (windowsNameHasExtension(name)) return ['']
  // An empty PATHEXT falls back to the standard Windows extension set.
  return windowsPathExtensions(env)
}

function windowsNameHasExtension(name        )          {
  return /\.[^\\/.]+$/.test(name)
}

function windowsPathExtensions(env                   )           {
  return (env.PATHEXT || DEFAULT_PATHEXT)
    .split(';')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => value.startsWith('.') ? value : `.${value}`)
    // Other PATHEXT scripts require interpreters that our launch plan does not provide.
    .filter((value) => /^\.(?:exe|com|cmd|bat)$/i.test(value))
}

/**
 * Whether `path` is a Windows App Execution Alias — `winget.exe`, or the Store's
 * `python.exe` — in `%LOCALAPPDATA%\Microsoft\WindowsApps`.
 *
 * Store and App Installer packages put these reparse points on `PATH`, and
 * `CreateProcess` runs one by its path, but Node cannot follow one: `fs.stat`
 * throws EACCES, and so does `fs.realpath`, which stats on the way
 * (nodejs/node#36790; the libuv fix, libuv#4663, is still open). `lstat` sees the
 * reparse point. So an alias is a path `lstat` reports and `stat` refuses with
 * EACCES in particular; a dangling link fails with ENOENT and is not one.
 *
 * It is taken as the program at its own path rather than followed: the package
 * behind it lives under `C:\Program Files\WindowsApps`, which is locked down,
 * and Windows has no ownership rule here to apply to it anyway. Running that
 * path is what the operating system's own search did before LoopTroop resolved
 * names — until it did, `winget` on a hosted runner was "not installed".
 */
function isWindowsAppAlias(path        , platform                 )          {
  if (platform !== 'win32') return false
  try {
    trustedFs.statSync(path, { throwIfNoEntry: false })
    return false
  } catch (error) {
    return isAppAliasFailure(error, path)
  }
}

/** Whether `stat` failing on `path` with `error` is the signature of an App Execution Alias. */
function isAppAliasFailure(error         , path        )          {
  if ((error                         ).code !== 'EACCES') return false
  const link = lstatOrNull(path)
  return link !== null && !link.isDirectory()
}

function isExecutableFile(path        , platform                 )          {
  let stats
  try {
    // One `stat` per candidate. Most candidates do not exist — every `PATH`
    // directory is tried with every `PATHEXT` extension, and again on a cache
    // hit — so a missing one must cost one quiet lookup, and only a lookup that
    // failed is asked whether it failed the way an App Execution Alias does.
    stats = trustedFs.statSync(path, { throwIfNoEntry: false })
  } catch (error) {
    return platform === 'win32' && isAppAliasFailure(error, path)
  }
  if (!stats?.isFile()) return false
  // Windows has no execute bit and PATHEXT has already chosen the extension by
  // the time this runs.
  if (platform === 'win32') return true
  try {
    trustedFs.accessSync(path, trustedFs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Whether `path` sits on a Windows drive mounted into WSL.
 *
 * DrvFs invents its ownership: every file shows the uid the mount was made
 * with — this user by default, root for an elevated mount, anything for a
 * custom `uid=`. The owner there describes a mount option, not a person, so the
 * ownership check is skipped on these mounts and only on these.
 *
 * Positively identified, not guessed from the filesystem type. `drvfs` is
 * unambiguous. WSL2 has also shown the same drives as `9p` and `virtiofs`, but
 * those types are QEMU shares and Docker Desktop volumes too — so for them the
 * mount must also say it is a Windows drive: a source like `C:\`, or the
 * `aname=drvfs` option WSL gives its 9p drive mounts. A `virtiofs` root that is
 * not a Windows drive is not exempt.
 *
 * Decided from the mount table rather than by matching `/mnt/`, and the longest
 * matching mount point wins, as the kernel would resolve it.
 */
function isWindowsDriveMount(path        , mountTable        )          {
  const decode = (value        )         => value.replace(/\\(\d{3})/g, (_, code        ) => String.fromCharCode(Number.parseInt(code, 8)))
  let best                                                                          = null
  for (const line of mountTable.split('\n')) {
    const [source, point, type, options] = line.split(' ')
    if (source === undefined || point === undefined || type === undefined) continue
    const decoded = decode(point)
    const covers = decoded === '/' || path === decoded || path.startsWith(`${decoded}/`)
    if (!covers || (best !== null && decoded.length < best.point.length)) continue
    best = { point: decoded, source: decode(source), type, options: options ?? '' }
  }
  if (best === null) return false
  if (best.type === 'drvfs') return true
  if (best.type !== '9p' && best.type !== 'virtiofs') return false
  // WSL writes the 9p option as `aname=drvfs;path=C:\;uid=1000;…` — one
  // comma-separated field with its own semicolons — so it is matched as a prefix.
  return /^[A-Za-z]:/.test(best.source)
    || best.options.split(',').some((option) => option === 'aname=drvfs' || option.startsWith('aname=drvfs;'))
}

function readMountTableFromProc()         {
  try {
    return trustedFs.readFileSync('/proc/mounts', 'utf8')
  } catch {
    // No mount table is not WSL. Falling back to "trust it" here would make an
    // unreadable file the way past the check.
    return ''
  }
}

function readUidMapFromProc()                {
  try {
    return trustedFs.readFileSync('/proc/self/uid_map', 'utf8')
  } catch {
    return null
  }
}

function readOverflowUidFromProc()                {
  try {
    return trustedFs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8')
  } catch {
    return null
  }
}














/** Parses the namespace UID ranges needed to keep the overflow exception narrow. */
function parseUidMap(value               )                       {
  if (value === null) return null
  const ranges = value.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 3 || fields.some((field) => !/^\d+$/.test(field))) return null
    const inside = Number(fields[0])
    const outside = Number(fields[1])
    const length = Number(fields[2])
    if (!Number.isSafeInteger(inside) || !Number.isSafeInteger(outside) || !Number.isSafeInteger(length) || length <= 0) return null
    return { inside, outside, length }
  })
  return ranges.length > 0 && ranges.every((range)                       => range !== null) ? ranges : null
}

function uidIsMapped(uid        , ranges               )          {
  return ranges.some(({ inside, length }) => uid >= inside && uid - inside < length)
}

/** Whether Linux ownership may be the namespace-wide unmapped-owner value. */
function overflowOwnership(
  readUidMap                     ,
  readOverflowUid                     ,
)                    {
  const ranges = parseUidMap(readUidMap())
  const isMapped = ranges === null ? undefined : (uid        ) => uidIsMapped(uid, ranges)
  if (ranges === null) return { unverifiable: true }

  const identity = ranges.length === 1
    && ranges[0] .inside === 0
    && ranges[0] .outside === 0
    && ranges[0] .length === 4_294_967_295
  if (identity) return { unverifiable: false, isMapped }

  const overflowText = readOverflowUid()?.trim()
  const overflow = overflowText !== undefined && /^\d+$/.test(overflowText) ? Number(overflowText) : Number.NaN
  if (!Number.isSafeInteger(overflow) || overflow < 0) return { unverifiable: true, isMapped }
  // `from_kuid_munged` returns overflowuid whenever the original uid is not
  // mapped. The placeholder can itself be inside this namespace's numeric map,
  // so mapping the number does not prove that it identifies the file owner.
  return { uid: overflow, unverifiable: true, isMapped }
}

function uidIsUnverifiable(uid                    , ownership                   )          {
  return uid !== undefined
    && ownership.unverifiable
    && (ownership.uid === undefined || ownership.uid === uid)
}

function ownerIsTrusted(uid                    , ownership                   )          {
  return uid !== undefined
    && (ownership.isMapped === undefined || ownership.isMapped(uid))
    && !uidIsUnverifiable(uid, ownership)
}

/**
 * The uids whose files LoopTroop may run: root, this process, and whoever owns
 * the Node binary running it.
 *
 * The third is what makes `sudo "$(which node)" …` work with a toolchain that
 * belongs to the invoking user — under sudo this process is root, and root
 * refusing the user's `/opt/hostedtoolcache/.../npm` refused the Node it was
 * itself running from. Trusting that owner widens nothing that matters: whoever
 * can replace the interpreter already controls every line this process runs.
 * In a user namespace, the UID map must also prove that each owner is mapped;
 * a numeric root or interpreter UID that is only an overflow placeholder is not
 * an identity this process can safely trust.
 */
function trustedOwners(ownership                   , stat                                          )              {
  const owners = new Set        ()
  const add = (uid                    )       => {
    if (uid === undefined || !ownerIsTrusted(uid, ownership)) return
    owners.add(uid)
  }
  add(0)
  const uid = process.getuid?.()
  add(uid)
  const interpreter = realpathOrNull(process.execPath)
  const interpreterOwner = interpreter === null ? undefined : stat(interpreter)?.uid
  add(interpreterOwner)
  return owners
}

/** What the ownership rule needs to know about the call it is judging. */

















/**
 * Why `path` or a directory above it fails the ownership rule, or `null`.
 *
 * Every directory up to the root, not only the last one: ownership is the only
 * control now that mode bits are not read, and a directory can be renamed out
 * from under a tool by whoever owns its *parent*. A root-owned `bin/tool` inside
 * somebody else's directory is theirs to replace.
 *
 * Walked twice — along the path as written, and along the real path behind it.
 * The spawned path is the one written, so its own parents decide who can
 * retarget a link in it: a trusted `/usr/bin/git` reached through
 * `/home/other/link -> /usr/bin` passed a walk of the real path alone, and
 * `/home/other` could point the link anywhere between the check and the spawn.
 *
 * Windows answers `null` because NTFS ownership is invisible to `fs.stat`. A
 * directory the operator named is excused, with everything above it — the
 * override is exactly how someone says "this belongs to a service account and
 * that is deliberate".
 */
function ownershipRefusal(path        , what        , context              )                {
  if (context.platform === 'win32' || context.namedByOperator) return null
  const real = realpathOrNull(path)
  if (real === null) return `its ${what} could not be inspected`
  return ancestorRefusal(trustedPath.resolve(path), what, context) ?? ancestorRefusal(real, what, context)
}

function ancestorRefusal(start        , what        , context              )                {
  let current = start
  let enclosed = false
  for (;;) {
    const stats = context.stat(current)
    if (stats === null) return `its ${what} could not be inspected`
    if (!context.owners.has(stats.uid) && !isWindowsDriveMount(current, context.readMountTable())) {
      const whose = current === start ? `its ${what}` : `${current}, above its ${what},`
      return `${whose} is owned by uid ${stats.uid}, which is neither root, you, nor the owner of the Node running LoopTroop`
    }
    if (context.isOpencode && context.canonicalOpenCodeDir && !enclosed) {
      if ((stats.mode & 0o022) !== 0) {
        const whose = current === start ? `its ${what}` : `${current}, in its ${what} chain,`
        return `${whose} is writable by group or others`
      }
      if ((stats.mode & 0o011) === 0) {
        enclosed = true
      }
    }
    const parent = trustedPath.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Returns true if an ancestor directory owned by a trusted owner denies
 * traversal to non-owners (both group and other cannot execute, and not writable).
 */
function isEnclosedInPrivateDirectory(path        , context              )          {
  let current = trustedPath.dirname(path)
  for (;;) {
    const stats = context.stat(current)
    if (!stats || !context.owners.has(stats.uid)) return false
    if ((stats.mode & 0o022) !== 0) return false
    if ((stats.mode & 0o011) === 0) {
      return true
    }
    const parent = trustedPath.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

function isExactOpencode(filePath        , platform                 )          {
  const p = pathFor(platform)
  if (platform === 'win32') {
    const ext = p.extname(filePath)
    const base = ext ? p.basename(filePath, ext) : p.basename(filePath)
    return base.toLowerCase() === 'opencode'
  }
  return p.basename(filePath) === 'opencode'
}

function foreignFileRefusal(
  filePath        ,
  stats                 ,
  isTrusted         ,
  label        ,
  context              ,
)                {
  if (isTrusted) return null

  if (ownerIsTrusted(stats.uid, context.overflowOwnership)
    && context.isOpencode && context.canonicalOpenCodeDir && isExactOpencode(filePath, context.platform)) {
    if (!isEnclosedInPrivateDirectory(filePath, context)) {
      return `its ${label} is owned by uid ${stats.uid} and is writable by its foreign owner`
    }
    return null
  }

  return `its ${label} is owned by uid ${stats.uid}, which is neither root, you, nor the owner of the Node running LoopTroop`
}

/**
 * Validates the binary file itself.
 *
 * An explicit operator override excuses file ownership. A foreign-owned
 * `opencode` binary in a trusted canonical OpenCode directory is also excused
 * (its release tarball retains runner uid 1001 when unpacked by root), provided
 * its file and directory chain are not writable by group or others and are
 * enclosed in a private directory. Sibling binaries (like `git` or `gh`) and any
 * binary in a directory owned by an untrusted user are never excused.
 */
function fileRefusal(candidate        , target        , context              )                {
  if (context.platform === 'win32' || context.namedByOperator) return null

  const candidateStats = context.stat(candidate)
  const targetStats = context.stat(target)
  if (candidateStats === null) return 'its file could not be inspected'
  if (targetStats === null) return 'its target file could not be inspected'

  if (context.isOpencode && context.canonicalOpenCodeDir) {
    const candidateDirStats = context.stat(trustedPath.dirname(candidate))
    const targetDirStats = context.stat(trustedPath.dirname(target))
    if (candidateDirStats && (candidateDirStats.mode & 0o022) !== 0) {
      return 'its directory is writable by group or others'
    }
    if (targetDirStats && (targetDirStats.mode & 0o022) !== 0) {
      return 'its target directory is writable by group or others'
    }
    if ((candidateStats.mode & 0o022) !== 0) {
      return 'its file is writable by group or others'
    }
    if ((targetStats.mode & 0o022) !== 0) {
      return 'its target file is writable by group or others'
    }
  }

  const mountTable = context.readMountTable()
  const candidateTrusted = context.owners.has(candidateStats.uid) || isWindowsDriveMount(candidate, mountTable)
  const targetTrusted = context.owners.has(targetStats.uid) || isWindowsDriveMount(target, mountTable)

  if (candidateTrusted && targetTrusted) return null

  return foreignFileRefusal(candidate, candidateStats, candidateTrusted, 'file', context)
    ?? foreignFileRefusal(target, targetStats, targetTrusted, 'target file', context)
}

/**
 * Why `candidate` — and `target`, the real file behind it — may not be run, or
 * `null` when it may.
 *
 * Judged on both sides of the link: the search directory, which is what `PATH`
 * offered, the path that will be spawned, and the real file with its own
 * directory. Checking only the first was a gap — a link in a trusted directory
 * could point into a tree someone else owns. Homebrew and Nix still pass,
 * because their stores belong to the user who installed them or to root.
 */
function candidateRefusal(directory        , candidate        , target        , context              )                {
  if (!context.stat(directory)?.isDirectory()) return 'its directory is not a directory'
  const judged = context.canonicalOpenCodeDir && !hasForeignOwner([candidate, target], context)
    ? { ...context, canonicalOpenCodeDir: false }
    : context
  return ownershipRefusal(directory, 'directory', judged)
    ?? ownershipRefusal(trustedPath.dirname(target), 'target directory', judged)
    ?? fileRefusal(candidate, target, judged)
}

/**
 * Whether the canonical OpenCode exception is what would let one of `files`
 * run: it belongs to an owner the ordinary rule refuses. Permission bits exist
 * to make that exception safe, so they are judged only then. An `opencode` that
 * belongs to root, this user or the Node binary's owner meets the same rule as
 * every other tool — Ubuntu and Fedora give each user a private group and a
 * `002` umask, so judging bits there refused the `~/.opencode/bin` that the
 * OpenCode installer creates on every stock desktop. A file that cannot be
 * inspected is left to `fileRefusal`, which says so.
 */
function hasForeignOwner(files                   , context              )          {
  const mountTable = context.readMountTable()
  return files.some((file) => {
    const owner = context.stat(file)?.uid
    return owner !== undefined && !context.owners.has(owner) && !isWindowsDriveMount(file, mountTable)
  })
}

function identityMatches(stats                        , entry                                  )          {
  return stats !== null
    && stats.dev === entry.dev
    && stats.ino === entry.ino
    && stats.mtimeMs === entry.mtimeMs
    && (entry.size === undefined || stats.size === entry.size)
}

/**
 * Whether a cached answer still describes what `PATH` would pick, now.
 *
 * Everything that can move under a long-lived daemon is checked, because each
 * of these was a way the first versions of this cache kept serving a stale
 * answer:
 *
 * - **Something earlier now answers first.** A newer `git` installed into
 *   `~/.local/bin`, ahead of `/usr/bin`, or a `tool.EXE` appearing beside a
 *   cached `tool.CMD`. Every earlier directory and extension is checked for a
 *   candidate before the hit is served.
 * - **The link.** Retargeted from `store/1.0` to `store/2.0` with the old
 *   version kept on disk. Compared with `lstat` and resolved again.
 * - **The file.** Replaced in place, or no longer executable.
 * - **The trust.** A directory that changed owner. The rule is re-run.
 */
function cachedResolutionHolds(
  entry                  ,
  name        ,
  directories                   ,
  extensions                   ,
  platform                 ,
  context              ,
)          {
  const position = directories.indexOf(entry.directory)
  if (position === -1) return false
  for (const directory of directories.slice(0, position + 1)) {
    for (const extension of extensions) {
      // Everything before the cached candidate, in search order, and nothing
      // after it.
      if (directory === entry.directory && extension === entry.extension) return entryStillHolds(entry, platform, context)
      if (isExecutableFile(trustedPath.join(directory, `${name}${extension}`), platform)) return false
    }
  }
  return false
}

function entryStillHolds(entry                  , platform                 , context              )          {
  if (!identityMatches(context.lstat(entry.candidate), entry.candidateIdentity)) return false
  if (!isExecutableFile(entry.candidate, platform)) return false
  const alias = isWindowsAppAlias(entry.candidate, platform)
  if ((alias ? entry.candidate : realpathOrNull(entry.candidate)) !== entry.path) return false
  const stats = alias ? context.lstat(entry.path) : context.stat(entry.path)
  if (stats === null || !(alias || stats.isFile()) || !identityMatches(stats, entry)) return false
  return candidateRefusal(entry.directory, entry.candidate, entry.path, context) === null
}

/**
 * The file `name` would run as, if it is one this daemon is willing to spawn.
 *
 * A hit that fails the ownership rule is refused rather than skipped. Carrying
 * on down the search list would silently replace the selected installation.
 * OpenCode deliberately promotes canonical installations ahead of ordinary
 * `PATH`; the same refusal rule applies to those promoted candidates.
 */
export function resolveTrustedExecutable(
  name        ,
  options                           = {},
)                              {
  const env = options.env ?? process.env
  const policyEnv = options.policyEnv ?? process.env
  const platform = options.platform ?? process.platform
  const p = pathFor(platform)
  const readMountTable = options.readMountTable ?? readMountTableFromProc
  const stat = options.stat ?? statOrNull
  const lstat = options.lstat ?? lstatOrNull
  const overflow = platform === 'linux'
    ? overflowOwnership(options.readUidMap ?? readUidMapFromProc, options.readOverflowUid ?? readOverflowUidFromProc)
    : { unverifiable: false }
  const owners = trustedOwners(overflow, stat)

  if (name === '') return { reason: 'An empty program name cannot be resolved.' }
  if (/[\\/]/.test(name) || p.isAbsolute(name)) {
    return { reason: `'${name}' is a path, not a program name; resolve it against its intended root instead.` }
  }

  const override = policyEnv[TRUSTED_EXECUTABLE_DIRS_ENV] ?? ''
  const isOpencode = isExactOpencode(name, platform)
  const directories = trustedSearchDirectories({ env, policyEnv, platform }, name)
  const namedByOperator = trustedOperatorDirectories(policyEnv, platform)
  const canonicalDirs = canonicalTrustedDirectorySet(platform, policyEnv)
  const extensions = candidateExtensions(name, platform, policyEnv)
  const cache = options.cache === undefined ? processCache : options.cache
  // Operator-trusted directories (the explicit override) and canonical tool
  // directories are included in the cache key.
  const cacheKey = [
    platform,
    name,
    extensions.join(';'),
    override,
    [...namedByOperator].sort((a, b) => a.localeCompare(b)).join(';'),
    [...canonicalDirs].sort((a, b) => a.localeCompare(b)).join(';'),
    directories.join(p.delimiter),
  ].join('\u0000')

  const cached = cache?.get(cacheKey)
  if (cached) {
    const inCanonicalDir = directoryMatches(cached.directory, canonicalDirs, platform)
      || directoryMatches(trustedPath.dirname(cached.path), canonicalDirs, platform)
    const context               = {
      platform,
      readMountTable,
      stat,
      lstat,
      namedByOperator: directoryMatches(cached.directory, namedByOperator, platform),
      canonicalOpenCodeDir: isOpencode && inCanonicalDir,
      isOpencode,
      owners,
      overflowOwnership: overflow,
    }
    if (cachedResolutionHolds(cached, name, directories, extensions, platform, context)) {
      return { path: cached.candidate, target: cached.path }
    }
    cache?.delete(cacheKey)
  }

  for (const directory of directories) {
    for (const extension of extensions) {
      // The host's `join`: whatever the platform being described, the file is
      // looked up on the filesystem this process is running on.
      const candidate = trustedPath.join(directory, `${name}${extension}`)
      if (!isExecutableFile(candidate, platform)) continue
      // An App Execution Alias is the program at its own path; see isWindowsAppAlias.
      const alias = isWindowsAppAlias(candidate, platform)
      const target = alias ? candidate : realpathOrNull(candidate)
      const inCanonicalDir = directoryMatches(directory, canonicalDirs, platform)
        || (target !== null && directoryMatches(trustedPath.dirname(target), canonicalDirs, platform))
      const context               = {
        platform,
        readMountTable,
        stat,
        lstat,
        namedByOperator: directoryMatches(directory, namedByOperator, platform),
        canonicalOpenCodeDir: isOpencode && inCanonicalDir,
        isOpencode,
        owners,
        overflowOwnership: overflow,
      }
      const refusal = target === null
        ? 'it could not be resolved to a real file'
        : candidateRefusal(directory, candidate, target, context)
      if (target === null || refusal !== null) {
        return {
          reason: `${name} resolves to ${candidate}, which this daemon will not run: ${refusal}.`
            + ` Set ${TRUSTED_EXECUTABLE_DIRS_ENV} to the directory holding it if that location is deliberate.`,
          refusedAt: candidate,
        }
      }
      const stats = alias ? context.lstat(target) : context.stat(target)
      const candidateStats = context.lstat(candidate)
      if (stats === null || !(alias || stats.isFile()) || candidateStats === null) continue
      if (cache) remember(cache, cacheKey, {
        path: target,
        dev: stats.dev,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        candidate,
        candidateIdentity: { dev: candidateStats.dev, ino: candidateStats.ino, mtimeMs: candidateStats.mtimeMs },
        directory,
        extension,
      })
      return { path: candidate, target }
    }
  }

  return {
    reason: `${name} was not found in any trusted directory${isOpencode ? ' searched for OpenCode' : ' on PATH'}.`
      + ` Install it, or set ${TRUSTED_EXECUTABLE_DIRS_ENV} to the directory holding it.`,
  }
}

/**
 * The path to `name`, or `null` if there is not a trusted one.
 *
 * A `null` means the tool is unavailable — the same condition as it not being
 * installed, reported through whatever the caller already does about that.
 */
export function findTrustedExecutablePath(name        , options                           = {})                {
  return resolveTrustedExecutable(name, options).path ?? null
}

/**
 * As `resolveTrustedExecutable`, but accepting a program a caller named by
 * absolute path.
 *
 * The trust question is mostly about `PATH` choosing the file. An absolute path
 * is the caller choosing it — `process.execPath`, a plan that names a tool
 * outright — so there is no search to hijack, but the ownership rule still
 * applies to the file and where it really lives, and so does the override.
 * The path is returned as named, for the same reason a `PATH` entry is: a tool
 * may work out where it lives from how it was started.
 *
 * On Windows, an extensionless absolute path is resolved by trying its
 * `PATHEXT` siblings in policy order; the extensionless file itself is never
 * run.
 *
 * A *relative* path is refused rather than resolved. Which directory it is
 * relative to is the caller's decision and differs per call site: the daemon's
 * working directory is a checkout, and quietly picking that would be the
 * current-directory hole in a different shape.
 */
export function resolveTrustedProgram(
  program        ,
  options                           = {},
)                              {
  const platform = options.platform ?? process.platform
  const p = pathFor(platform)
  if (!p.isAbsolute(program)) return resolveTrustedExecutable(program, options)
  const policyEnv = options.policyEnv ?? process.env
  if (platform === 'win32' && !windowsNameHasExtension(program)) {
    for (const extension of windowsPathExtensions(policyEnv)) {
      const candidate = `${program}${extension}`
      if (isExecutableFile(candidate, platform)) return resolveTrustedProgram(candidate, options)
    }
    return { reason: `${program} has no executable sibling listed in PATHEXT.`, refusedAt: program }
  }
  if (!isExecutableFile(program, platform)) return { reason: `${program} is not an executable file.` }
  const target = isWindowsAppAlias(program, platform) ? program : realpathOrNull(program)
  if (target === null) return { reason: `${program} could not be resolved to a real path.` }
  const stat = options.stat ?? statOrNull
  const lstat = options.lstat ?? lstatOrNull
  const named = trustedOperatorDirectories(policyEnv, platform)
  const canonicalDirs = canonicalTrustedDirectorySet(platform, policyEnv)
  const directory = p.dirname(program)
  const isOpencode = isExactOpencode(program, platform)
  const inCanonicalDir = directoryMatches(directory, canonicalDirs, platform)
    || directoryMatches(p.dirname(target), canonicalDirs, platform)
  const overflow = platform === 'linux'
    ? overflowOwnership(options.readUidMap ?? readUidMapFromProc, options.readOverflowUid ?? readOverflowUidFromProc)
    : { unverifiable: false }
  const context               = {
    platform,
    readMountTable: options.readMountTable ?? readMountTableFromProc,
    stat,
    lstat,
    namedByOperator: directoryMatches(directory, named, platform),
    canonicalOpenCodeDir: isOpencode && inCanonicalDir,
    isOpencode,
    owners: trustedOwners(overflow, stat),
    overflowOwnership: overflow,
  }
  // The path as named is judged as well as the real one: it is what gets
  // spawned, so a link on the way to it is followed again at spawn time.
  const refusal = candidateRefusal(directory, program, target, context)
  if (refusal !== null) {
    return {
      reason: `${program} will not be run: ${refusal}. Set ${TRUSTED_EXECUTABLE_DIRS_ENV} to its directory if that location is deliberate.`,
      refusedAt: program,
    }
  }
  return { path: program, target }
}

/** The path to `name`, or an error saying why there is not one. */
export function requireTrustedExecutablePath(name        , options                           = {})         {
  const resolution = resolveTrustedExecutable(name, options)
  if (resolution.path === undefined) throw new Error(resolution.reason)
  return resolution.path
}

/** Windows PowerShell must rebuild its module paths after a PowerShell 7 parent. */
export function programChildEnvironment(
  program        ,
  env                    = process.env,
  platform                  = process.platform,
)                    {
  const name = trustedPath.win32.basename(program).toLowerCase()
  if (name !== 'powershell.exe' && !(platform === 'win32' && name === 'powershell')) return env
  const childEnv = { ...env }
  for (const key of Object.keys(childEnv)) {
    if (key.toLowerCase() === 'psmodulepath') delete childEnv[key]
  }
  return childEnv
}

/**
 * How to start a resolved program: the file to spawn, its arguments, and whether
 * Node must pass those arguments through untouched.
 */






/** A launch, or the reason a program cannot be started faithfully. Never both. */




/**
 * Whether `program` can only be started through cmd.exe.
 *
 * Windows starts `.exe` and `.com` images itself. A `.cmd` or `.bat` is a script
 * for cmd.exe, and Node has refused to spawn one directly since the BatBadBut
 * fix (CVE-2024-27980) — which is how a correctly resolved `npm.cmd` failed to
 * start with EINVAL. Only those two go through cmd.exe. cross-spawn sends every
 * non-image there, but cmd.exe given a name without an extension looks for it
 * with each `PATHEXT` extension added, and would run a sibling `tool.cmd`
 * rather than the `tool` that was resolved.
 */
export function needsCommandInterpreter(program        , platform                  = process.platform)          {
  return platform === 'win32' && /\.(?:bat|cmd)$/i.test(program)
}

/**
 * cmd.exe, found the way any other program is.
 *
 * `ComSpec` names it when Windows set it — read from the policy environment, so
 * a child's cannot choose it — and is held to the rules for a program named by
 * path. Otherwise `cmd.exe` is found through the system directories, which are
 * searched first. There is no bare-name fallback: `shell: true` would have Node
 * look `cmd.exe` up itself, and that is the lookup this module exists to remove.
 */
export function resolveCommandInterpreter(options                           = {})                              {
  const policyEnv = options.policyEnv ?? process.env
  const named = policyEnv.ComSpec?.trim() || policyEnv.COMSPEC?.trim()
  return named ? resolveTrustedProgram(named, options) : resolveTrustedExecutable('cmd.exe', options)
}

/** cmd.exe's metacharacters, the set qntm.org/cmd and cross-spawn escape. */
const CMD_METACHARACTERS = /[()\][%!^"`<>&|;, *?]/g

/**
 * An argument that reaches the program unchanged with no quoting at all: not
 * empty, and holding nothing either parser acts on — no whitespace, no quote, no
 * cmd.exe metacharacter, and none of the `=`, `,` or `;` a batch file's own `%1`
 * splits on.
 *
 * Left bare, where cross-spawn quotes every argument: a quoted `--version`
 * arrives in a batch file as `"--version"`, quotes included, and a script
 * comparing `if "%1"=="--version"` stops matching.
 */
const PLAIN_ARGUMENT = /^[^\s"()[\]%!^`<>&|;,*?=\u00ff]+$/

function escapeForCmd(value        )         {
  return value.replace(CMD_METACHARACTERS, '^$&')
}

/**
 * `value` wrapped for `CommandLineToArgvW`, which the program splits its command
 * line with: in quotes, with backslashes literal except in a run that ends at a
 * quote, and such a run doubled.
 *
 * The backslashes are counted in a loop. cross-spawn 7.0.6 does this step with a
 * regular expression rewritten to avoid backtracking, which keeps only one
 * backslash of a run: `x\\` arrived as `x\"`.
 */
function quoteForArgv(value        )         {
  let quoted = ''
  let backslashes = 0
  for (const character of value) {
    if (character === '\\') {
      backslashes += 1
      continue
    }
    quoted += '\\'.repeat(character === '"' ? backslashes * 2 + 1 : backslashes) + character
    backslashes = 0
  }
  return `"${quoted}${'\\'.repeat(backslashes * 2)}"`
}

/**
 * One argument, written so the program started through cmd.exe receives it
 * unchanged.
 *
 * Two parsers read it, and each gets its own layer (qntm.org/cmd): the quoting
 * `CommandLineToArgvW` needs, then a `^` before every cmd.exe metacharacter,
 * the quotes included, so cmd.exe never enters a quoted section and never reads
 * `&` or `|` as anything but text. `%` is escaped too, which covers every case
 * but two — `planProgramLaunch` refuses those.
 *
 * A `node_modules\.bin` shim reads its line through cmd.exe a second time — the
 * `%*` in npm's shims — so its arguments are escaped twice, as cross-spawn does.
 */
function quoteArgumentForCmd(value        , escapeTwice         )         {
  if (PLAIN_ARGUMENT.test(value)) return value
  const escaped = escapeForCmd(quoteForArgv(value))
  return escapeTwice ? escapeForCmd(escaped) : escaped
}

/** Whether `script` reads its own command line again, and gets its arguments escaped twice. */
function readsItsLineAgain(script        )          {
  return /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(script)
}

/** What goes inside `cmd.exe /c "…"`: the script's path, then its arguments. */
function commandLineParts(program        , args                   )           {
  const script = trustedPath.win32.normalize(program)
  const escapeTwice = readsItsLineAgain(script)
  return [escapeForCmd(script), ...args.map((arg) => quoteArgumentForCmd(arg, escapeTwice))]
}

function commandLineForCmd(program        , args                   )         {
  return commandLineParts(program, args).join(' ')
}

/**
 * The spawn that runs the command script `program` through `interpreter`.
 *
 * `/d` skips the AutoRun commands the registry can attach to every cmd.exe, and
 * `/v:off` the delayed expansion it can switch on for all of them, which would
 * expand `!NAME!` after the carets are gone. `/s /c` with the whole line in one
 * pair of quotes has cmd.exe strip exactly that pair and run what is inside, and
 * `windowsVerbatimArguments` stops Node quoting the line a second time. The
 * script's own path gets the metacharacter escape only: cmd.exe reads it as the
 * command, not as an argument, and the space in `C:\Program Files` would
 * otherwise end it.
 *
 * Builds the line and nothing more. `planProgramLaunch` is what refuses an
 * argument this cannot carry.
 */
export function launchThroughInterpreter(interpreter        , program        , args                   )                {
  return {
    file: interpreter,
    args: ['/d', '/v:off', '/s', '/c', `"${commandLineForCmd(program, args)}"`],
    windowsVerbatimArguments: true,
  }
}

/**
 * A `%…%` reference cmd.exe would still expand in `line`, or `null`.
 *
 * The caret before every `%` works by moving the name cmd.exe looks up:
 * `%PATH%` becomes a lookup of `PATH^`, which is not defined, and on a command
 * line cmd.exe leaves an undefined reference alone. Two things defeat that, and
 * there is no escape for either:
 *
 * - The name is defined after all. Windows allows `^` in a variable's name, and
 *   a plan chooses its command's environment.
 * - The edit forms, `%PATH:a=b%` and `%PATH:~0,4%`, look the name up before the
 *   colon, where no caret lands — and `CD`, `DATE` and the other dynamic names
 *   exist without being in any environment.
 *
 * Every pair of neighbouring `%` is checked, because which pairs cmd.exe forms
 * depends on which names it found.
 */
function expandableReference(line        , env                   )                {
  const defined = new Set(Object.keys(env).map((name) => name.toLowerCase()))
  let opening = line.indexOf('%')
  while (opening !== -1) {
    const closing = line.indexOf('%', opening + 1)
    if (closing === -1) return null
    const content = line.slice(opening + 1, closing)
    const colon = content.indexOf(':')
    const name = colon === -1 ? content : content.slice(0, colon)
    if ((colon !== -1 && !name.endsWith('^')) || defined.has(name.toLowerCase())) return `%${content.replace(/\^/g, '')}%`
    opening = closing
  }
  return null
}

/** Checks only a percent pair that crosses an actual command-line part boundary. */
function expandableReferenceAcrossParts(parts                   , env                   )                {
  const defined = new Set(Object.keys(env).map((name) => name.toLowerCase()))

  for (let openingPart = 0; openingPart < parts.length; openingPart += 1) {
    const part = parts[openingPart]
    const opening = part.lastIndexOf('%')
    if (opening === -1) continue

    let closingPart = openingPart + 1
    while (closingPart < parts.length && !parts[closingPart] .includes('%')) closingPart += 1
    if (closingPart === parts.length) continue

    const closing = parts[closingPart] .indexOf('%')
    const suffix = part.slice(opening + 1)
    const content = [suffix, ...parts.slice(openingPart + 1, closingPart), parts[closingPart] .slice(0, closing)].join(' ')
    const colon = content.indexOf(':')
    // A colon in a later quoted argument is ordinary text for an undefined
    // name; an explicitly defined name can still include that text.
    const colonInOpeningPart = colon >= 0 && colon < suffix.length
    const name = colon === -1 ? content : content.slice(0, colon)
    if ((colonInOpeningPart && !name.endsWith('^')) || defined.has(name.toLowerCase())) {
      return `%${content.replace(/\^/g, '')}%`
    }
  }

  return null
}

/**
 * Whether cmd.exe, reading `quoted` a second time, would find a metacharacter
 * outside quotes.
 *
 * A command script that passes its arguments on with `%*` — npm's global shims
 * and `npm.cmd` itself do — has cmd.exe read them again. The first read removed
 * the carets, and the second tracks quotes without knowing that `\"` is an
 * escaped one, so the text after an embedded quote is outside quotes to it and
 * a `&` there runs a second command. A `node_modules\.bin` shim is escaped twice
 * instead, as cross-spawn does; anything else cannot be told apart, so such an
 * argument is refused. One with a quote and nothing else to act on is left
 * alone.
 */
function exposedOnSecondRead(values                   )                {
  let inQuotes = false
  for (const value of values) {
    for (const character of quoteForArgv(value)) {
      if (character === '"') inQuotes = !inQuotes
      else if (!inQuotes && '&|<>^()'.includes(character)) return value
    }
  }
  return null
}

/** Why cmd.exe cannot be trusted to pass `args` to `program` unchanged, or `null`. */
function commandLineRefusal(program        , args                   , env                   )                {
  // A line break ends a cmd.exe command line and would drop every argument
  // after it without a word.
  if (args.some((arg) => /[\r\n]/.test(arg))) return 'cannot pass it an argument that contains a line break'
  if (!readsItsLineAgain(trustedPath.win32.normalize(program))) {
    const exposed = exposedOnSecondRead(args)
    if (exposed !== null) {
      return `would read ${JSON.stringify(exposed)} a second time with part of it outside quotes, where \`&\`, \`|\`, \`<\`, \`>\`, \`^\` and parentheses act`
    }
  }
  const parts = commandLineParts(program, args)
  // Check each argument independently first. A percent in one quoted argument
  // must not pair with a percent in another quoted argument merely because the
  // full command line joins them with spaces. The final check handles a pair
  // crossing a part boundary: an undefined edit colon must be in the opening
  // part, while an explicitly defined name is checked wherever the colon is.
  const expanded = parts.map((part) => expandableReference(part, env)).find((value) => value !== null)
    ?? expandableReferenceAcrossParts(parts, env)
  return expanded === null ? null : `would expand ${expanded} in its arguments, and no escaping prevents that`
}






/**
 * How to start `program`, already resolved, with `args`: directly, or for a
 * Windows command script through a resolved cmd.exe. Every launcher in the
 * daemon, the scripts and the installer goes through here, so cmd.exe is quoted
 * one way.
 *
 * A reason instead of a launch when the program cannot be started as asked:
 * cmd.exe cannot be used, or it would not pass an argument through unchanged —
 * a line break, a `%…%` it would expand whatever the escaping, or a quote that
 * leaves a metacharacter exposed to a script that reads its line again. `env`
 * is the environment cmd.exe will run with, which decides what it can expand.
 */
export function planProgramLaunch(program        , args                   , options                       = {})                    {
  if (!needsCommandInterpreter(program, options.platform ?? process.platform)) {
    return { file: program, args: [...args], windowsVerbatimArguments: false }
  }
  const refusal = commandLineRefusal(program, args, options.env ?? process.env)
  if (refusal !== null) return { reason: `${program} is a command script, and cmd.exe ${refusal}.` }
  const interpreter = options.resolveInterpreter?.() ?? resolveCommandInterpreter(options)
  if (interpreter.path === undefined) {
    return { reason: `${program} is a command script, which needs cmd.exe to run, and cmd.exe could not be used: ${interpreter.reason}` }
  }
  return launchThroughInterpreter(interpreter.path, program, args)
}
// --- END executable-path ---

/**
 * Runs a command without a shell re-reading its arguments.
 *
 * `shell: true` on Windows was the previous answer and it is wrong in a way
 * that bites ordinary machines. Node joins the file and arguments with spaces
 * and quotes none of them, so `npm install -g C:\Users\Ada Lovelace\AppData\
 * Local\Temp\looptroop-install-x\looptroop-1.2.3.tgz` reached npm as four
 * arguments — every account whose name contains a space, which is most of them.
 * The same re-parsing is what lets a path be read as a shell operator.
 *
 * cmd.exe is needed on Windows for one reason only: `npm` and `looptroop` are
 * `.cmd` shims there, batch files rather than executable images, and Node has
 * refused to spawn one without a shell since the BatBadBut fix. So it is used
 * only when the resolver actually finds a shim, through `planProgramLaunch` —
 * the launcher generated above from `server/lib/executablePath.ts`, the same
 * one the daemon and the repository scripts use. It resolves cmd.exe rather
 * than handing its name to a bare-name spawn, and escapes the shim's path and
 * every argument for it.
 *
 * The name is resolved on *every* platform, not only Windows. `PATH` deciding
 * which `tar` unpacks a downloaded archive, or which `npm` installs it, is the
 * same hole on Linux — it just had no shim problem to make it visible.
 */
export function runTool(command, args, options = {}) {
  // Against the environment the child gets, with the trust policy read from
  // this process's own — the installer's caller is the operator.
  const env = options.env ?? process.env
  const resolution = resolveTrustedExecutable(command, { env })
  // Found and refused stops here, with the reason. Falling through to a bare
  // name made the child search the same PATH and run the exact file the
  // resolver had just refused.
  if (resolution.refusedAt !== undefined) {
    fail(resolution.reason, `Set ${TRUSTED_EXECUTABLE_DIRS_ENV} to that directory if the tool is meant to be there.`)
  }
  // Not installed at all fails as ENOENT, the way a missing tool always has —
  // every caller has its own message for that — but it is *reported*, not
  // produced by spawning the bare name. The operating system's search reaches
  // the working directory where the resolver never looks: through a relative or
  // empty PATH entry on POSIX, and before PATH on Windows, so a bare `npm` ran
  // `./npm` from wherever the installer was started — a Downloads folder,
  // typically.
  if (resolution.path === undefined) {
    const error = Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawnSync ${command}`, path: command })
    return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: null, signal: null, error }
  }

  const launch = planProgramLaunch(resolution.path, args, { env })
  if (launch.reason !== undefined) fail(launch.reason)
  return spawnSync(launch.file, launch.args, {
    ...options,
    env: programChildEnvironment(launch.file, env),
    shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  })
}

function npmVersion() {
  const probe = runTool('npm', ['--version'], { encoding: 'utf8' })
  return probe.status === 0 ? String(probe.stdout).trim() : null
}

/**
 * Checked against the floor the release itself records, not one baked in here:
 * an installer that hardcodes the requirement is wrong for every release but
 * the one it shipped with. Manifests written before `engines` existed simply
 * carry no floor, and are not treated as failing one.
 */
function checkRuntime(engines) {
  if (!engines) return

  if (engines.node && !satisfiesFloor(process.versions.node, engines.node)) {
    fail(
      `LoopTroop needs Node ${engines.node}; this is ${process.versions.node}.`,
      nodeHelp(process.platform, engines.node),
      'LoopTroop will not install Node for you.',
    )
  }

  // Only the Node floor. An `engines.npm` the manifest records is read past,
  // not enforced: this file is downloaded fresh for every install, so the copy
  // a user runs also installs the releases made before the field was dropped,
  // every one of which records an npm floor no Node release has ever bundled.
  // Comparing against it refused every machine with a stock Node, and because
  // those manifests are published and cannot be edited, removing the field
  // from `package.json` alone would have left them uninstallable for good.
  //
  // Presence is still required. The install itself is `npm install -g`.
  if (npmVersion() === null) fail('npm is not on PATH, and installing needs it.', 'It ships with Node; reinstall Node.')
}

/**
 * The file on disk against what the release says it should be.
 *
 * Read in chunks rather than with `readFileSync`. The download streams to disk
 * precisely so a 110 MB archive is never held in memory, and hashing it by
 * reading the whole thing back put it there anyway — undoing the bound a few
 * lines after establishing it, at the moment the machine is least likely to
 * have the headroom.
 */
function verifyBytes(file, manifest) {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  let size = 0
  const handle = openSync(file, 'r')
  try {
    for (;;) {
      const read = readSync(handle, chunk, 0, chunk.length, null)
      if (read === 0) break
      hash.update(chunk.subarray(0, read))
      size += read
    }
  } finally {
    closeSync(handle)
  }
  const sha256 = hash.digest('hex')

  if (typeof manifest.bytes === 'number' && size !== manifest.bytes) {
    fail(`${basename(file)} is ${size} bytes; the release records ${manifest.bytes}.`, 'Nothing was installed.')
  }
  if (sha256 !== manifest.sha256) {
    fail(
      `${basename(file)} does not match the checksum this release published.`,
      `computed ${sha256}`,
      `expected ${manifest.sha256}`,
      'Nothing was installed.',
    )
  }

  say(`Verified sha256 ${sha256}`)
}

function installGlobally(tarball) {
  say(`Installing with npm...`)
  const result = runTool('npm', ['install', '-g', tarball, '--no-audit', '--no-fund'], {
    stdio: 'inherit',
  })

  if (result.status !== 0) {
    // "npm could not be started" and "npm ran and refused" are different
    // problems with different remedies, and this reported both as the second.
    // The Windows resolver regression surfaced as "If that was a permissions
    // error, point npm at a directory you own" when npm had never launched at
    // all, which sent the reader looking in the wrong place entirely.
    if (result.error) {
      fail(
        'npm could not be started.',
        String(result.error.message ?? result.error),
        result.error.code === 'ENOENT'
          ? 'It was not found on your PATH. It ships with Node; reinstall Node.'
          : '',
        'Nothing was installed.',
      )
    }

    fail(
      'npm could not install LoopTroop globally.',
      process.platform === 'win32'
        ? 'If that was a permissions error, point npm at a directory you own:'
        : 'If that was a permissions error, point npm at a directory you own rather than using sudo:',
      '  npm config set prefix ' + (process.platform === 'win32' ? '%USERPROFILE%\\.npm-global' : '~/.npm-global'),
      process.platform === 'win32'
        ? '  then add %USERPROFILE%\\.npm-global to your PATH and open a new terminal'
        : '  export PATH="$HOME/.npm-global/bin:$PATH"',
    )
  }
}

// --- the standalone executable ---------------------------------------------
//
// Everything below exists because this mode unpacks files itself. The npm path
// hands the hard parts to npm; this one owns them, and each of these steps is
// here because skipping it breaks an *upgrade* rather than a first install —
// which is the case that matters, since it lands on somebody already using the
// program.

const EXE = process.platform === 'win32' ? '.exe' : ''
const FILE_RETRY_OPTIONS = { maxRetries: 10, retryDelay: 100 }

/** Waits out Windows sharing locks, using the same bounded budget as cleanup. */
export function renameWithRetry(from, to, {
  platform = process.platform,
  rename = renameSync,
  wait = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) },
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return rename(from, to)
    } catch (error) {
      if (platform !== 'win32'
        || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)
        || attempt >= FILE_RETRY_OPTIONS.maxRetries) throw error
      // Repeat only this atomic rename of the same paths, never the transaction.
      wait(FILE_RETRY_OPTIONS.retryDelay * (attempt + 1))
    }
  }
}

/**
 * Removes something if it can, and never throws. A leftover is not a failure.
 *
 * Retried, because most of what this removes is an executable that was running
 * moments ago and Windows does not release a handle the instant a process
 * exits. `force` swallows ENOENT and nothing else, so without the retries a
 * successful install could end by reporting EPERM.
 */
function discard(path) {
  try {
    rmSync(path, { recursive: true, force: true, ...FILE_RETRY_OPTIONS })
    return true
  } catch {
    return false
  }
}

/**
 * Unpacks the release archive.
 *
 * `tar` reads both formats on all three platforms — GNU tar on Linux, bsdtar on
 * macOS, and bsdtar shipped with Windows since 1803, which reads zip too — and
 * all of them detect the compression from the file rather than the flags.
 * PowerShell is the fallback for a Windows old enough to lack it.
 */
function extractArchive(archive, into) {
  mkdirSync(into, { recursive: true })

  // Through `runTool`, so the tool that unpacks a downloaded archive is one this
  // machine trusts rather than whichever `PATH` entry answered first. An
  // unresolvable `tar` falls through to the same fallback a failing one does.
  const tar = runTool('tar', ['-xf', archive, '-C', into], { encoding: 'utf8' })
  if (tar.status === 0) return

  if (process.platform === 'win32') {
    const quote = (value) => `'${value.replace(/'/g, "''")}'`
    const powershell = runTool('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(into)} -Force`,
    ], { encoding: 'utf8' })
    if (powershell.status === 0) return
  }

  fail(
    `Could not unpack ${basename(archive)}.`,
    String(tar.stderr || tar.error?.message || '').trim(),
    'Nothing was installed.',
  )
}

/** Releases install state before re-raising an interrupt signal. */
export function installSignalHandlers(workDir) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      discard(workDir)
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    })
  }
}

/** Runs a synchronous install while holding its directory lock. */
export function withInstallLock(dir, action) {
  const lock = join(dir, '.install.lock')
  const claim = `${lock}.claim`
  const token = `${process.pid}-${randomUUID()}`
  const take = () => {
    writeFileSync(lock, `${token} ${new Date().toISOString()}\n`, { flag: 'wx' })
  }
  const holdsOurs = () => {
    try {
      return readFileSync(lock, 'utf8').startsWith(`${token} `)
    } catch {
      return false
    }
  }

  const clearStaleLock = () => {
    let observed
    let owner
    try {
      observed = statSync(lock)
      owner = readFileSync(lock, 'utf8')
    } catch (error) {
      // The previous install may have finished while we were acquiring.
      if (error.code === 'ENOENT') return
      throw error
    }
    const age = Date.now() - observed.mtimeMs
    const pid = Number(/^([1-9]\d*)-/.exec(owner)?.[1])
    let alive = true
    if (Number.isSafeInteger(pid)) {
      try {
        // A PID proves only that a process exists, not that it is the owner:
        // reuse stays blocked. Recovery assumes one host and PID namespace.
        process.kill(pid, 0)
      } catch (error) {
        // Permission errors and unknown failures cannot prove the owner died.
        alive = error.code !== 'ESRCH'
      }
    }
    if (alive) {
      fail(
        'Another install is already running in this directory, or its owner cannot be checked (the recorded PID may have been reused).',
        `Its lock is at ${lock}.`,
        'Wait for it to finish, or delete that file if you are sure nothing is running.',
      )
    }
    // Age is diagnostic only. An ESRCH result is the sole proof this process
    // has that the recorded owner is gone; every other result stays blocked.
    say(`Clearing a stale install lock (${Math.round(age / 60000)} minutes old).`)
    rmSync(lock, { force: true })
  }

  // Every acquisition holds this claim while inspecting/removing the old lock
  // and creating its replacement. Renaming a stale lock let another contender
  // rename a *new* owner's lock and briefly admit a third installer.
  // ponytail: a crash during acquisition leaves the claim for manual cleanup;
  // automatic claim recovery needs an OS lock, not another age-based takeover.
  try {
    writeFileSync(claim, `${token}\n`, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    fail(
      'Another installer is acquiring or recovering the install lock.',
      `Its recovery lock is at ${claim}.`,
      'Wait and retry. If it persists, confirm no installer is running before deleting that file.',
    )
  }
  try {
    try {
      take()
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      clearStaleLock()
      take()
    }
  } finally {
    discard(claim)
  }

  try {
    return action()
  } finally {
    if (holdsOurs()) discard(lock)
  }
}

/**
 * What `status --json` says, or null if the copy cannot say it.
 *
 * Two questions are asked of this, and they are not the same question — which
 * is the mistake that made a live-but-unresponsive daemon read as stopped, and
 * then, in fixing that, made an unresponsive one read as successfully started.
 * The document is parsed once here and the two questions are asked separately
 * below.
 */
function daemonStatus(binary) {
  // The exit code is not the answer — `status` reports a stopped daemon by
  // saying so, and how it scores that is its business — so this reads the
  // document and ignores the code.
  const probe = spawnSync(binary, ['status', '--json'], { encoding: 'utf8', timeout: 30_000 })
  try {
    const status = JSON.parse(probe.stdout)
    return {
      answering: status.running === true,
      // A process that is alive and not talking. `status --json` reports it as
      // `running: false` with the pid here, deliberately: the CLI's own comment
      // says the split exists because "every installer reads `running` as
      // answering, and it must keep meaning exactly that".
      present: status.running === true || (status.notAnswering ?? null) !== null,
    }
  } catch {
    return null
  }
}

/**
 * Is there a LoopTroop process at all — answering or not? Null if it cannot say.
 *
 * This is the question the *stop* decision asks. Reading only `running` called
 * a live process holding the port "stopped": nothing was stopped, nothing was
 * restarted, the executable was replaced underneath it, and the daemon started
 * afterwards could not bind.
 */
function daemonPresent(binary) {
  return daemonStatus(binary)?.present ?? null
}

/**
 * Is the daemon up and answering? Null if it cannot say.
 *
 * This is the question the *start* decision asks, and it is deliberately
 * stricter than `daemonPresent`. A process that came up and never answered is
 * exactly the failure the restart check exists to catch, so counting it as
 * started would report a broken upgrade as a successful one and skip the
 * rollback.
 */
function daemonAnswering(binary) {
  return daemonStatus(binary)?.answering ?? null
}

/** True when the executable at `binary` runs at all. */
function executableRuns(binary) {
  return spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 60_000 }).status === 0
}

function configDirectory(env = process.env) {
  const configured = env.LOOPTROOP_CONFIG_DIR?.trim()
  if (configured) return resolve(configured)
  if (process.platform === 'win32') {
    return resolve(env.APPDATA?.trim() || resolve(homedir(), 'AppData', 'Roaming'), 'looptroop')
  }
  return resolve(env.XDG_CONFIG_HOME?.trim() || resolve(homedir(), '.config'), 'looptroop')
}

function validPort(value) {
  const port = typeof value === 'number' ? value : Number(String(value).trim())
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : null
}

/** Reads only a complete live-daemon record; a partial one is uncertainty. */
function daemonRecord(configDir) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(join(configDir, 'daemon.json'), 'utf8'))
  } catch (error) {
    return error?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unknown' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'unknown' }
  const candidate = parsed
  if (typeof candidate.instanceId !== 'string' || candidate.instanceId.length === 0
    || !Number.isSafeInteger(candidate.pid) || candidate.pid <= 0
    || !Number.isSafeInteger(candidate.port) || validPort(candidate.port) === null
    || typeof candidate.host !== 'string' || candidate.host.trim().length === 0
    || typeof candidate.apiToken !== 'string' || candidate.apiToken.length === 0) {
    return { kind: 'unknown' }
  }
  return { kind: 'state', state: candidate }
}

/** Local loopback endpoints that can reach a wildcard listener. */
function probeHosts(host) {
  const normalized = host.trim().replace(/^\[|\]$/g, '')
  if (normalized === '0.0.0.0') return ['127.0.0.1']
  if (normalized === '::') return ['::1', '127.0.0.1']
  return [normalized]
}

/**
 * Checks a daemon port in a short-lived Node child. ECONNREFUSED proves that
 * endpoint is closed; routing, DNS and timeout errors remain inconclusive.
 */
export function probePort(host, port) {
  const script = `const net=require('node:net');const [host,port]=process.argv.slice(1);const socket=net.createConnection({host,port:Number(port)});const done=(code)=>{socket.destroy();process.exit(code)};socket.once('connect',()=>done(0));socket.once('error',(error)=>done(error.code==='ECONNREFUSED'?1:2));setTimeout(()=>done(2),2500)`
  let uncertain = false
  for (const endpoint of probeHosts(host)) {
    const result = spawnSync(process.execPath, ['-e', script, endpoint, String(port)], { encoding: 'utf8', timeout: 3_000 })
    if (result.error || result.signal !== null || result.status === null || (result.status !== 0 && result.status !== 1)) {
      uncertain = true
      continue
    }
    if (result.status === 0) return true
  }
  return uncertain ? null : false
}

/**
 * Establishes daemon absence without invoking the installed executable.
 *
 * A complete daemon record supplies the exact endpoint and PID. Without one,
 * there is no authoritative endpoint to probe: CLI and environment settings
 * can override the config file, and the untouched default may relocate to an
 * OS-assigned port, so a closed 3000 (or any guessed port) is not proof of
 * absence.
 */
function independentDaemonState() {
  const directory = configDirectory()
  const record = daemonRecord(directory)
  if (record.kind !== 'state') return { kind: 'unknown' }

  const { state } = record
  const occupied = probePort(state.host, state.port)
  let alive = null
  try {
    process.kill(state.pid, 0)
    alive = true
  } catch (error) {
    alive = error?.code === 'ESRCH' ? false : null
  }
  if (alive === true || occupied === true) return { kind: 'present', pid: state.pid, port: state.port }
  if (alive === false && occupied === false) return { kind: 'absent', port: state.port }
  return { kind: 'unknown', pid: state.pid, port: state.port }
}

/**
 * Stops the daemon and waits for it to actually be gone.
 *
 * "Confirm exit" rather than "ask it to stop": on Windows the file cannot be
 * replaced while a process holds it open, and on every platform an upgrade that
 * swaps the executable under a live daemon leaves a running old version that
 * `--version` will cheerfully misreport as the new one.
 *
 * Confirmed *stopped*, not merely "not confirmed running". `daemonPresent` has
 * three answers and this used to accept two of them, so a probe that could not
 * say anything counted as success and the swap went ahead under a daemon nobody
 * had established was down.
 */
function stopDaemon(binary) {
  say('Stopping the running daemon...')
  spawnSync(binary, ['stop'], { stdio: 'inherit', timeout: 60_000 })

  return waitFor(() => daemonPresent(binary) === false, 30_000)
}

/**
 * Brings the installed copy to a state where replacing it is safe, and says
 * whether its daemon has to be running again afterwards.
 *
 * The three answers of `daemonPresent` need three branches, and treating the
 * third as "stopped" was the bug: an upgrade could swap the executable under a
 * live daemon and then not restart it, leaving the old version serving while
 * `looptroop --version` reported the new one.
 *
 * The unknown case has two safe paths. A damaged executable cannot establish
 * whether a daemon from that executable is still serving, so an independent
 * closed endpoint plus dead recorded PID may authorize replacement; missing,
 * malformed or inconclusive evidence leaves it alone. A runnable copy can be
 * asked to stop and must then confirm that it did; if it may have been serving,
 * it is started again afterwards.
 */
function settleDaemon(installed) {
  const state = daemonPresent(installed)

  if (state === true) {
    if (!stopDaemon(installed)) {
      fail(
        'The LoopTroop daemon did not stop, so the executable was left alone.',
        'Stop it yourself and run this again:',
        `  ${installed} stop`,
        'Nothing was installed.',
      )
    }
    return { wasRunning: true }
  }

  if (state === false) return { wasRunning: false }

  if (!executableRuns(installed)) {
    const independent = independentDaemonState()
    if (independent.kind === 'absent') {
      say(`The installed copy is damaged, but no daemon is using port ${independent.port}; replacing it.`)
      return { wasRunning: false }
    }
    const pidAdvice = independent.pid === undefined
      ? 'No usable daemon PID was recorded.'
      : `If PID ${independent.pid} is still the daemon, terminate that PID before retrying.`
    fail(
      'The installed copy will not say whether its daemon is running, so the executable was left alone.',
      'It may be damaged, but a live daemon could still be serving it.',
      pidAdvice,
      `Remove the damaged executable at ${installed} (or its install directory) after confirming no daemon is running, then retry.`,
      'Nothing was installed.',
    )
  }

  say('The installed copy would not report whether its daemon is running; stopping it to be sure...')
  const stopped = spawnSync(installed, ['stop'], { stdio: 'inherit', timeout: 60_000 })

  // Not `stopDaemon`, which requires a *confirmed* stopped state from the
  // status probe. A copy whose `status` output cannot be read will never
  // confirm anything, so demanding it here would wedge the upgrade forever
  // rather than once — the state it refuses over is the state this branch
  // started in.
  //
  // But "the probe did not say `true`" is not evidence either: an unreadable
  // probe returns null, which satisfies that on the first poll, so the wait
  // proved nothing and the swap went ahead on no information at all. `stop`'s
  // own exit code is the evidence that was being thrown away. Exit 0 is the
  // program stating that it stopped, which is as affirmative as this branch can
  // get; anything else, with a probe that still cannot answer, means nothing was
  // established and the executable is left alone.
  // A daemon that says outright it is still running gets the same grace a
  // confirmed-running one does. An unreadable probe satisfies this on the first
  // poll, which is why it cannot be the only check.
  if (!waitFor(() => daemonPresent(installed) !== true, 30_000)) {
    fail(
      'The LoopTroop daemon is still running after being asked to stop.',
      'Replacing the executable now would leave the old version serving and reporting the new one\'s version.',
      'Stop it yourself and run this again:',
      `  ${installed} stop`,
      'Nothing was installed.',
    )
  }

  // Neither source of evidence produced anything: the probe still cannot say,
  // and `stop` reported that it failed. Refuse rather than swap on nothing.
  if (stopped.status !== 0 && daemonPresent(installed) !== false) {
    fail(
      'The installed copy will not say whether its daemon is running, and `stop` did not succeed.',
      `\`${basename(installed)} stop\` exited ${String(stopped.status ?? stopped.signal ?? 'without a status')}.`,
      'Replacing the executable now could leave the old version serving and reporting the new one\'s version.',
      'Stop it yourself and run this again, or remove the install directory and install afresh:',
      `  ${installed} stop`,
      'Nothing was installed.',
    )
  }

  // It was asked to stop from an unknown state and said it stopped, so it may
  // well have been serving. Starting it again is the outcome that cannot leave
  // an outage behind.
  return { wasRunning: true }

}

/**
 * Starts the daemon and waits until it is actually answering.
 *
 * The exit code of `start` is not the answer. It detaches, so it can report
 * success and then die a second later — and this is called at the point where
 * the difference decides whether an upgrade rolls back.
 */
function startDaemon(binary) {
  spawnSync(binary, ['start'], { stdio: 'inherit', timeout: 120_000 })

  // 30s: a daemon that is coming up answers in about two, so this is already
  // an order of magnitude of headroom. Waiting longer would not rescue a build
  // that is going to fail — it would only make every rollback slower to reach.
  return waitFor(() => daemonAnswering(binary) === true, DAEMON_START_WAIT_MS)
}

/** Polls until `condition` holds, or gives up. */
function waitFor(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (condition()) return true
    if (Date.now() >= deadline) return false
    // No timers: this is a synchronous stretch, and `Atomics.wait` is the one
    // sleep that does not need the event loop to turn.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
}

/**
 * Puts `staged` at `installed`, keeping whatever was there until the new one
 * has proved it runs.
 *
 * Two renames rather than a copy over the top. `rename` within a directory is
 * atomic, so no reader ever sees a half-written file. The daemon is already
 * confirmed stopped; Windows sharing handles can still need time to release.
 */
function swapIntoPlace(staged, installed, backup) {
  const incoming = `${installed}.incoming-${process.pid}`

  // Copied into the destination directory first so the rename that matters is
  // same-filesystem. Across devices `rename` is EXDEV, and the fallback for
  // that is a copy — which is exactly the non-atomic write being avoided.
  copyFileSync(staged, incoming)
  chmodSync(incoming, 0o755)

  const had = existsSync(installed)
  if (had) renameWithRetry(installed, backup)

  try {
    renameWithRetry(incoming, installed)
  } catch (error) {
    discard(incoming)
    if (had) renameWithRetry(backup, installed)
    throw error
  }

  return had
}

/**
 * Installs the standalone executable, transactionally.
 *
 * Transactional meaning: at every moment during this, `looptroop` on the user's
 * PATH is either the old working version or the new working version. There is
 * no window where it is a half-written file, and no outcome where a failure
 * partway leaves nothing installed.
 */
function installBinary(archive, { version, prefix }) {
  const bin = join(prefix, 'bin')
  mkdirSync(bin, { recursive: true })

  return withInstallLock(prefix, () => {
    const installed = join(bin, `looptroop${EXE}`)
    const backup = join(bin, `.looptroop-previous-${process.pid}${EXE}`)

    // Anything an earlier run left behind: a backup or a staging copy from one
    // that was killed, and the rejected executable from one that rolled back.
    // Sweeping at the start rather than the end is what bounds this to a single
    // leftover — the most recent failure stays inspectable, which is the one
    // anybody would want, and the ~110 MB before it does not accumulate.
    //
    // Not fatal if something will not go. A leftover is inert, and refusing an
    // install over one would be worse than leaving it.
    //
    // With one exception. A backup is only spare when there is a working
    // executable beside it; with `installed` missing, that backup *is* the
    // user's copy of LoopTroop. A rollback whose restore failed leaves exactly
    // that state and tells them where the backup is — and re-running the
    // installer, which is what anyone would do next, used to delete it here
    // before the fresh install had proved anything. Staging and rejected copies
    // are still swept: neither is anybody's only copy.
    const nothingInstalled = !existsSync(installed)
    for (const entry of readdirSync(bin)) {
      const isBackup = /^\.looptroop-previous-\d+/.test(entry)
      if (isBackup && nothingInstalled) continue
      if (isBackup || /\.(incoming|rejected)-\d+$/.test(entry)) {
        discard(join(bin, entry))
      }
    }

    const unpacked = join(dirname(archive), 'unpacked')
    extractArchive(archive, unpacked)

    const root = join(unpacked, basename(archive).replace(/\.(tar\.gz|zip)$/, ''))
    const staged = join(root, `looptroop${EXE}`)
    if (!statSync(staged, { throwIfNoEntry: false })?.isFile()) {
      fail(`${basename(archive)} does not contain looptroop${EXE} where it should.`, 'Nothing was installed.')
    }

    const { wasRunning } = existsSync(installed) ? settleDaemon(installed) : { wasRunning: false }

    let replaced
    try {
      replaced = swapIntoPlace(staged, installed, backup)
    } catch (error) {
      // `swapIntoPlace` already put the old executable back, but the daemon was
      // stopped before it ran — so leaving here without starting it again is the
      // same outage the rollback path exists to prevent, reached by a different
      // route. Windows makes this the *likeliest* route, not a remote one: it is
      // where a locked file lands.
      const restored = wasRunning ? startDaemon(installed) : null

      fail(
        `Could not replace ${installed}.`,
        String(error.message ?? error),
        process.platform === 'win32'
          ? 'On Windows a running program cannot be replaced; check nothing else is using it.'
          : '',
        'Nothing was installed; the previous version is untouched.',
        restored === true ? 'Its daemon is running again.' : '',
        restored === false
          ? `Its daemon did not start again. Start it with: ${installed} start`
          : '',
      )
    }

    // The install is not finished until the thing that was installed runs. A
    // truncated download is caught by the checksum, but an executable that is
    // whole and still cannot start here — wrong architecture, a macOS signature
    // the kernel refuses, a missing glibc symbol — passes every earlier check
    // and fails at the only moment the user is watching.
    /**
     * Undoes the swap and puts the user back where they started — *including*
     * the daemon.
     *
     * Restoring the executable is only half of it. This ran `stop` on a service
     * that was up, so a rollback that restores the file and returns leaves the
     * old version installed and not running, which is an outage caused by an
     * upgrade that reported failure — the worst of both. The restart is
     * therefore part of the rollback, and whether it worked is reported rather
     * than assumed.
     */
    const rollBack = (reason, ...detail) => {
      const quarantine = `${installed}.rejected-${process.pid}`
      discard(quarantine)
      renameWithRetry(installed, quarantine)

      // Two renames, and the second one can fail — a Windows lock, a permission
      // change, a full disk. Unguarded, that left the good executable sitting in
      // quarantine with nothing at `installed`: no version installed at all,
      // from the path whose entire purpose is to put the previous one back. If
      // the restore will not go, the rejected file goes back where it was, so
      // the user is left with *something* rather than nothing.
      if (replaced) {
        try {
          renameWithRetry(backup, installed)
        } catch (restoreError) {
          // Put the rejected file back rather than leave nothing installed. It
          // does not work — that is why this path was reached — but a program
          // that fails is recoverable, and an absent one is not.
          let putBack = false
          try {
            renameWithRetry(quarantine, installed)
            putBack = true
          } catch {
            // Nothing left to try; the message says where each copy ended up.
          }

          fail(
            reason,
            ...detail,
            `Your previous version could not be put back: ${String(restoreError.message ?? restoreError)}`,
            `It is at ${backup}.`,
            // Named where it actually is. Saying "at <quarantine>" after a
            // successful put-back sends the reader to a path with nothing at it.
            putBack
              ? `The version that failed is back at ${installed}, so the command runs but does not work.`
              : `The version that failed is at ${quarantine}, and nothing is installed at ${installed}.`,
            `Move ${backup} to ${installed} to recover.`,
          )
        }
      }

      const restored = replaced && wasRunning ? startDaemon(installed) : null

      fail(
        reason,
        ...detail,
        replaced ? 'Your previous version is back in place.' : '',
        restored === true ? 'It is running again.' : '',
        restored === false
          ? `It did not start again. Start it yourself with: ${installed} start`
          : '',
        `The rejected file is at ${quarantine} if you want to look at it.`,
      )
    }

    const probe = spawnSync(installed, ['--version'], { encoding: 'utf8', timeout: 60_000 })
    const reported = probe.status === 0 ? String(probe.stdout).trim() : null

    if (reported !== version) {
      rollBack(
        replaced
          ? `The new executable did not run, so ${version} was rolled back.`
          : 'The downloaded executable does not run here.',
        reported === null
          ? `\`looptroop --version\` exited ${String(probe.status ?? probe.signal)}: ${String(probe.stderr || probe.error?.message || '').trim().slice(0, 400)}`
          : `\`looptroop --version\` reported ${reported}, expected ${version}.`,
      )
    }

    // Restarted here rather than after this function returns, because here the
    // backup still exists and the lock is still held. `--version` succeeding
    // proves the file runs; it does not prove the daemon comes up, and those
    // are different failures — a build that starts and immediately exits passes
    // the first and fails the second. Confirming it before discarding the only
    // copy of the working version is what makes this an upgrade you can undo.
    if (wasRunning) {
      say('Starting it again...')
      if (!startDaemon(installed)) {
        rollBack(
          `${version} installed but its daemon would not start, so it was rolled back.`,
          'The executable runs and reports the right version; it does not stay up.',
        )
      }
    }

    // Node's licence travels with Node, and this archive carries a copy of Node.
    // It goes beside the program because that is where it has to be for the
    // install to be a lawful redistribution, not because anyone will read it.
    //
    // Copied here, after the executable transaction has committed, rather than
    // before it. Copied first, every one of these files landed in the prefix
    // ahead of the daemon check, the swap, the version probe and the restart —
    // so a rollback restored the executable and said "your previous version is
    // back in place" beside the *new* version's licences and notices. The
    // executable is the only thing with a rollback, so it is the only thing
    // that may be written before the install is known to have worked.
    const strays = []
    for (const file of readdirSync(root)) {
      if (file === `looptroop${EXE}`) continue
      try {
        copyFileSync(join(root, file), join(prefix, file))
      } catch {
        strays.push(file)
      }
    }
    if (strays.length > 0) {
      // Not a rollback. The program is installed, verified and running; what
      // failed is documentation that travels beside it, and undoing a working
      // upgrade over that would be the worse outcome. Said out loud so it is
      // not a silent omission.
      say(`Note: could not update ${strays.join(', ')} in ${prefix}.`)
    }

    discard(backup)
    return { installed, wasRunning }
  })
}

async function main(argv) {
  const options = parseArgs(argv)
  const workDir = mkdtempSync(resolve(tmpdir(), 'looptroop-install-'))

  // A signal is not an error this can unwind through: the process ends where it
  // stands, so the `finally` below never runs and an interrupted install leaves
  // its downloads behind. Every one of these leaks a directory that may hold a
  // 110 MB archive, and Ctrl+C during a download is the ordinary way somebody
  // changes their mind.
  //
  // Re-raised rather than exited, with the listener removed first so the second
  // delivery takes the default action. A caller that sent a signal expects the
  // 128+signal status back, not an ordinary exit code chosen here.
  installSignalHandlers(workDir)
  // What we resolved and installed, so the closing message can be checked
  // against it. Stays null for `--tarball`, where a local file is taken on
  // trust and there is no release to name a version.
  let intended = null
  // How to get `looptroop` on PATH, which is a different answer per mode: npm
  // has a global bin directory it can be asked about, and `--binary` has one we
  // chose. Filled in by whichever branch runs.
  let pathAdvice = [
    'Open a new terminal, or add npm\'s global bin directory to PATH: npm prefix -g',
  ]
  // Where this run put the program, when it chose. Null for the npm path, where
  // npm chose and the honest answer is `npm prefix -g`.
  let installedPath = null

  try {
    if (options.binary) {
      const decision = binaryTarget(process.platform, process.arch, detectLibc())
      if (decision.refusal) fail('There is no standalone executable for this platform.', ...decision.refusal)

      const prefix = resolve(options.prefix ?? defaultPrefix())
      const url = options.version === null
        ? `${API}/repos/${REPO}/releases?per_page=100`
        : `${API}/repos/${REPO}/releases/tags/v${options.version}`
      const payload = await getJson(url)
      const releases = Array.isArray(payload) ? payload : [payload]

      const release = selectRelease(releases, options.version, (candidate) => binaryAssets(candidate, decision.target))
      if (release === null) {
        fail(
          options.version === null
            ? `No published release carries a ${decision.target} executable yet.`
            : `Release v${options.version} carries no ${decision.target} executable.`,
          `Looked at ${releases.length} release(s) of ${REPO}.`,
          'Releases from before the standalone executables existed carry only the npm package.',
        )
      }

      const { manifest: manifestAsset, archive: archiveAsset } = binaryAssets(release, decision.target)
      intended = versionOf(release)
      say(`Installing LoopTroop ${intended} (${decision.target}) into ${prefix}`)

      // No `checkRuntime` here, deliberately. The floor a release records is the
      // Node it needs to *run*, and this executable carries its own — so
      // enforcing it would refuse to install, on the grounds of a missing Node,
      // the one build that does not need one.
      const manifestPath = resolve(workDir, MANIFEST_ASSET)
      await download(manifestAsset.browser_download_url, manifestPath)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

      const digest = manifest.assets?.[archiveAsset.name]
      if (!digest) {
        fail(
          `The release manifest for ${intended} records no checksum for ${archiveAsset.name}.`,
          'Installing it would mean trusting a download with nothing to check it against.',
        )
      }

      const archivePath = resolve(workDir, archiveAsset.name)
      if (options.dryRun) {
        say(`would download ${archiveAsset.browser_download_url}`)
        say(`would verify sha256 ${digest.sha256}`)
        say(`would install ${archiveAsset.name} into ${join(prefix, 'bin')}`)
        return
      }

      say(`Downloading ${archiveAsset.name}...`)
      await download(archiveAsset.browser_download_url, archivePath)
      verifyBytes(archivePath, digest)

      // The daemon, if there was one, is already back up: `installBinary`
      // restarts it before letting go of the backup, so that a daemon which
      // will not start is a rollback rather than an outage.
      const { installed, wasRunning } = installBinary(archivePath, { version: intended, prefix })
      installedPath = installed
      say(`Installed ${installed}${wasRunning ? ', and the daemon is running again' : ''}`)

      const bin = join(prefix, 'bin')
      pathAdvice = onPath(bin)
        ? [`It is installed at ${installed}, and ${bin} is already on your PATH.`]
        : process.platform === 'win32'
          ? [
            `Add ${bin} to your PATH, then open a new terminal:`,
            `  [Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path', 'User') + ';${bin}', 'User')`,
          ]
          : [
            `Add ${bin} to your PATH, then open a new terminal:`,
            `  echo 'export PATH="${bin}:$PATH"' >> ~/.profile`,
          ]
    } else if (options.tarball !== null) {
      const local = resolve(options.tarball)
      if (!statSync(local, { throwIfNoEntry: false })?.isFile()) fail(`No such tarball: ${local}`)
      say(`Installing from ${local} (local file: no checksum to compare against).`)
      if (options.dryRun) return say(`would install ${local}`)
      installGlobally(local)
    } else {
      // 100 is the API's maximum page size, and this deliberately reads one
      // page rather than paginating. The endpoint returns newest first and the
      // answer is normally the first entry, so paging further would only matter
      // if the hundred most recent releases in a row carried no installable
      // assets — which would mean something far more wrong than a lookup.
      //
      // The failure is loud either way: an unfound release is an error naming
      // how many were examined, never a quiet fallback to something older.
      const url = options.version === null
        ? `${API}/repos/${REPO}/releases?per_page=100`
        : `${API}/repos/${REPO}/releases/tags/v${options.version}`
      const payload = await getJson(url)
      const releases = Array.isArray(payload) ? payload : [payload]

      const release = selectRelease(releases, options.version)
      if (release === null) {
        fail(
          options.version === null
            ? 'No published release carries installable assets yet.'
            : `Release v${options.version} has no installable assets.`,
          `Looked at ${releases.length} release(s) of ${REPO}.`,
        )
      }

      const { manifest: manifestAsset, tarball: tarballAsset } = installableAssets(release)
      intended = versionOf(release)
      say(`Installing LoopTroop ${intended}`)

      const manifestPath = resolve(workDir, MANIFEST_ASSET)
      await download(manifestAsset.browser_download_url, manifestPath)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

      checkRuntime(manifest.engines)

      const tarballPath = resolve(workDir, tarballAsset.name)
      if (options.dryRun) {
        say(`would download ${tarballAsset.browser_download_url}`)
        say(`would verify sha256 ${manifest.sha256}`)
        say(`would install ${tarballAsset.name}`)
        return
      }

      say(`Downloading ${tarballAsset.name}...`)
      await download(tarballAsset.browser_download_url, tarballPath)
      verifyBytes(tarballPath, manifest)
      installGlobally(tarballPath)
    }
  } finally {
    // Through `discard`, which retries and never throws. Failing to remove a
    // temporary directory must not turn an install that worked into one that
    // reports an error — and on Windows, after unpacking and running an
    // executable, that is a real possibility rather than a theoretical one.
    discard(workDir)
  }

  // Advisory only. `doctor` exits non-zero until OpenCode is set up, which is
  // the normal state seconds after installing, so a failing check here would
  // report a broken install that is not broken.
  //
  // This runs the bare command, deliberately: the question it answers is what
  // the user's shell will do when they type `looptroop`, not whether files
  // landed on disk. But that means the answer can come from a different copy
  // earlier in PATH, so it is checked against what was actually installed
  // rather than reported as though it must be the same thing. Reporting it
  // blindly claimed a successful install of whatever version happened to
  // answer — including, when npm's global bin is not on PATH at all, an older
  // copy that the install never touched.
  const probe = runTool('looptroop', ['--version'], { encoding: 'utf8' })
  const reported = probe.status === 0 ? String(probe.stdout).trim() : null
  say('')
  if (reported === null) {
    say('Installed, but `looptroop` is not on your PATH yet.')
    for (const line of pathAdvice) say(line)
  } else if (intended === null || reported === intended) {
    say(`Installed: looptroop ${reported}`)
  } else {
    say(`Installed: looptroop ${intended}`)
    say('')
    say(`But \`looptroop\` on your PATH is ${reported}, so another copy comes first.`)
    if (installedPath !== null) say(`This install is at ${installedPath}.`)
    say(`Find it with: ${process.platform === 'win32' ? 'where looptroop' : 'command -v looptroop'}`)
  }
  say('')
  // `open` rather than `setup`: LoopTroop is used through its interface, and
  // `open` starts the daemon itself and lands the user in it. `setup` attaches a
  // project from the terminal, which is a thing you may never need to do.
  say('Next: run `looptroop doctor` to check this machine, then `looptroop open`.')
}

/**
 * Is this file the program being run, rather than something imported?
 *
 * Through `realpath` on both sides, which is not pedantry. The wrappers write
 * this file into the system temporary directory and run it from there, and on
 * macOS that directory is reached through `/var`, a symlink to `/private/var`.
 * Node resolves symlinks when it records `import.meta.url` and does not when it
 * records `argv[1]`, so a naive comparison is false on exactly one platform —
 * and a false answer here is not an error, it is a program that does nothing at
 * all and exits 0. The installer "succeeded" and installed nothing.
 */
function isMainModule() {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked)
  } catch {
    // Either path may not exist under an unusual loader; fall back to comparing
    // them unresolved rather than refusing to run.
    return import.meta.url === pathToFileURL(invoked).href
  }
}

if (isMainModule()) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof InstallError)) throw error
    process.stderr.write(`\nlooptroop install: ${error.message}\n`)
    for (const line of error.detail) process.stderr.write(`  ${line}\n`)
    process.stderr.write('\n')
    // Not `process.exit`: see InstallError. The process ends once the last
    // handle closes, which for a finished fetch is immediately.
    process.exitCode = 1
  }
}
