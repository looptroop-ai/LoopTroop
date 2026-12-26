import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { launchTool } from '../scripts/tool-path.ts'
import { isSupportedOpenCodeVersion } from '../server/opencode/connection'
import { makeTempDir, removeTempDir } from '../server/test/tempDir'

const repo = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as {
  packageManager: string
  allowScripts: Record<string, boolean>
}
const workflowDir = join(repo, '.github/workflows')
const workflows = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file)).map((file) => ({
  file,
  document: yaml.load(readFileSync(join(workflowDir, file), 'utf8')) as {
    jobs: Record<string, {
      strategy?: { matrix?: { manager?: string[]; include?: { manager: string; package: string }[] } }
      steps?: { name?: string; if?: string; run?: string; env?: Record<string, string> }[]
    }>
  },
}))

const isPreferredNativePackage = (packageName: string): boolean =>
  process.arch !== 'x64' || packageName.endsWith('-baseline') || packageName.startsWith('@oven/bun-')

const isRunnerNativePackage = (
  packageName: string,
  metadata: { os?: string[]; cpu?: string[] } | undefined,
): boolean => metadata?.os?.includes(process.platform) === true
    && metadata?.cpu?.includes(process.arch) === true
    && !packageName.includes('musl')
    && isPreferredNativePackage(packageName)

const expectedNativeBinPath = (tool: string, packageRoot: string, directory: string): string =>
  tool === 'bun' && process.platform === 'win32'
    ? join(packageRoot, 'bin')
    : join(directory, 'node_modules/.bin')

const nativeToolFixtures: Record<string, { command: string; targets: Record<string, string> }> = {
  bun: { command: 'bun', targets: { bun: 'bin/bun.exe', bunx: 'bin/bunx.exe' } },
  opencode: { command: 'opencode', targets: { opencode: 'bin/opencode.exe', opencode2: 'bin/opencode.exe' } },
}

describe('dependency install script policy', () => {
  it('approves exactly the locked esbuild scripts, with no production install hooks', () => {
    const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; hasInstallScript?: boolean; dev?: boolean }>
    }
    const policy: Record<string, boolean> = {}
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!entry.hasInstallScript) continue
      const name = path.split('node_modules/').at(-1)
      expect(entry.dev, path).toBe(true)
      if (name !== 'esbuild') {
        expect(name, path).toBe('fsevents')
        policy[`${name}@${entry.version}`] = false
        continue
      }
      policy[`${name}@${entry.version}`] = true
    }
    expect(Object.values(policy)).toContain(true)
    expect(manifest.allowScripts).toEqual(policy)
  })

  /**
   * The shared install action pins npm before its own `npm ci`, so a job that
   * uses it has checked the policy for every install after it, too.
   */
  it('checks npm policy before every workflow dependency install', () => {
    const action = yaml.load(readFileSync(join(repo, '.github/actions/npm-ci/action.yml'), 'utf8')) as {
      runs: { using: string; steps: Array<{ run?: string }> }
    }
    const actionRuns = action.runs.steps.map(({ run = '' }) => run.trim())
    expect(action.runs.using).toBe('composite')
    expect(actionRuns.indexOf('node scripts/pin-npm.mjs')).toBeGreaterThan(-1)
    expect(actionRuns.indexOf('node scripts/pin-npm.mjs')).toBeLessThan(actionRuns.indexOf('npm ci'))

    let installs = 0
    for (const { file, document } of workflows) {
      for (const [job, { steps = [] }] of Object.entries(document.jobs)) {
        let checked = false
        for (const { run = '', uses = '' } of steps as Array<{ run?: string; uses?: string }>) {
          if (uses === './.github/actions/npm-ci') {
            checked = true
            installs++
          }
          for (const line of run.split('\n')) {
            if (/^\s*node scripts\/pin-npm\.mjs(?: --prefer-bundled)?\s*$/.test(line)) {
              expect(line.trim()).toBe(`node scripts/pin-npm.mjs${file === 'ci.yml' && job === 'early-warning' ? ' --prefer-bundled' : ''}`)
              checked = true
            }
            if (!/^\s*npm (?:ci|install|i)(?:\s|$)/.test(line) || /(?:^|\s)(?:-g|--global)(?:\s|$)/.test(line)) continue
            installs++
            expect(checked, `${file}: ${job} installs dependencies before checking npm policy`).toBe(true)
          }
        }
      }
    }
    expect(installs).toBeGreaterThan(0)
  })

  it('pins a supported OpenCode release in the CI lane', () => {
    const { dependencies } = JSON.parse(readFileSync(join(repo, 'scripts/ci-tools/opencode/package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(isSupportedOpenCodeVersion(dependencies['@opencode/cli'] ?? '')).toBe(true)
  })

  it.each(['bun', 'pnpm', 'yarn', 'opencode'])('locks %s to registry integrity hashes', (tool) => {
    const directory = join(repo, 'scripts/ci-tools', tool)
    const toolManifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>; scripts?: Record<string, string>
    }
    const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8')) as {
      lockfileVersion: number
      packages: Record<string, { dependencies?: Record<string, string>; integrity?: string; link?: boolean }>
    }
    expect(lock.lockfileVersion).toBe(3)
    expect(lock.packages['']?.dependencies).toEqual(toolManifest.dependencies)
    expect(toolManifest.scripts).toBeUndefined()
    for (const [name, version] of Object.entries(toolManifest.dependencies)) {
      expect(version, name).toMatch(/^\d+\.\d+\.\d+$/)
    }
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path) continue
      // Local/workspace links would bypass the registry integrity contract.
      expect(entry.link, `${tool}: ${path}`).not.toBe(true)
      expect(entry.integrity, `${tool}: ${path}`).toMatch(/^sha512-/)
    }
  })

  it('installs CI tools without global installs, approvals or executable trust overrides', () => {
    const commands = workflows.flatMap(({ document }) => Object.values(document.jobs)
      .flatMap(({ steps = [] }) => steps.map(({ run = '' }) => run)))
    for (const command of commands) {
      expect(command).not.toMatch(/--allow-scripts=/)
      expect(command).not.toMatch(/npm (?:i|install)\b[^\n]*(?:bun|pnpm|yarn|opencode-ai|@opencode\/cli)(?:@|\s|$)/)
    }
    const setup = readFileSync(join(repo, 'scripts/setup-ci-tool.cjs'), 'utf8')
    expect(setup).not.toContain('LOOPTROOP_TRUSTED_EXECUTABLE_DIRS')
    expect(setup).not.toContain('GITHUB_ENV')
  })

  it.each([
    ['ci.yml', 'smoke-install', 'Install bun', 'scripts', 'bun'],
    ['ci.yml', 'smoke-install', 'Install pnpm', 'scripts', 'pnpm'],
    ['ci.yml', 'smoke-install', 'Install yarn', 'scripts', 'yarn'],
    ['published-smoke.yml', 'smoke', 'Install the node manager', '.ci-tools-source/scripts', '"${CHANNEL}"'],
    ['published-smoke.yml', 'smoke', 'Install OpenCode', '.ci-tools-source/scripts', 'opencode'],
  ])('installs then prepares the locked tool in %s / %s / %s', (file, job, name, scripts, tool) => {
    const step = workflows.find((workflow) => workflow.file === file)?.document.jobs[job]?.steps
      ?.find((step) => step.name === name)
    expect(step).toBeDefined()
    const installLines = step?.run?.split('\n').map((line) => line.trim())
      .filter((line) => /^(?:npm |node .*setup-ci-tool)/.test(line))
    expect(installLines).toEqual([
      `npm ci --ignore-scripts --prefix ${scripts}/ci-tools/${tool}`,
      `node ${scripts}/setup-ci-tool.cjs ${tool}`,
    ])
  })

  it('pins the Renovate validator and centralizes script-free npm bootstraps', () => {
    const commands = workflows.flatMap(({ document }) => Object.values(document.jobs)
      .flatMap(({ steps = [] }) => steps.map(({ run = '' }) => run)))
    const validators = commands.filter((run) => run.includes('renovate-config-validator'))
    expect(validators).toHaveLength(1)
    expect(validators[0]).toMatch(/^docker run --rm --mount "type=bind,src=\$PWD,dst=\/repo,readonly" --workdir \/repo ghcr\.io\/renovatebot\/renovate:\d+\.\d+\.\d+@sha256:[a-f0-9]{64} renovate-config-validator --strict$/)
    const lines = commands.flatMap((run) => run.split('\n').map((line) => line.trim()))
    expect(lines.filter((line) => /^npm install --global .*npm@/.test(line))).toHaveLength(0)
    expect(lines.filter((line) => /^node scripts\/pin-npm\.mjs(?: --prefer-bundled)?$/.test(line)).length).toBeGreaterThan(0)
    const pinScript = readFileSync(join(repo, 'scripts/pin-npm.mjs'), 'utf8')
    expect(pinScript).toContain("npm(['install', '--global', '--ignore-scripts', `npm@${declared}`])")
    expect(pinScript).not.toContain("npm(['install', '--global', `npm@${declared}`])")
  })

  it.each(Object.keys(nativeToolFixtures))('verifies the %s native binary before publishing PATH', (tool) => {
    const root = makeTempDir('looptroop-ci-tool-')
    try {
      const original = join(repo, 'scripts/ci-tools', tool)
      const toolManifest = JSON.parse(readFileSync(join(original, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>
      }
      const [name] = Object.keys(toolManifest.dependencies)
      assert(name, `Missing dependency for ${tool}`)
      const lock = JSON.parse(readFileSync(join(original, 'package-lock.json'), 'utf8')) as {
        packages: Record<string, { os?: string[]; cpu?: string[]; optionalDependencies?: Record<string, string> }>
      }
      // Select from published package metadata, independently of the helper's
      // aarch64/arm64 naming conversion and package-scope suffix construction.
      const installed = lock.packages[`node_modules/${name}`]
      const native = Object.keys(installed?.optionalDependencies ?? {}).find((packageName) => {
        const entry = lock.packages[`node_modules/${packageName}`]
        return isRunnerNativePackage(packageName, entry)
      })
      assert(native, `Missing fixture package for ${tool}`)
      const fixture = nativeToolFixtures[tool]
      assert(fixture, `Missing native test fixture for ${tool}`)
      const { command, targets } = fixture
      const directory = join(root, 'ci-tools', tool)
      const packageRoot = join(directory, 'node_modules', name)
      const nativeBin = join(directory, 'node_modules', native, 'bin')
      mkdirSync(join(packageRoot, 'bin'), { recursive: true })
      mkdirSync(nativeBin, { recursive: true })
      copyFileSync(join(repo, 'scripts/setup-ci-tool.cjs'), join(root, 'setup-ci-tool.cjs'))
      writeFileSync(join(directory, 'package.json'), JSON.stringify(toolManifest))
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({
        version: toolManifest.dependencies[name], optionalDependencies: { [native]: toolManifest.dependencies[name] },
        bin: targets,
      }))
      const env = { ...process.env, GITHUB_PATH: join(root, 'path'), GITHUB_ENV: join(root, 'env') }
      const run = () => spawnSync(process.execPath, [join(root, 'setup-ci-tool.cjs'), tool], { env, encoding: 'utf8' })
      const absent = run()
      expect(absent.status).not.toBe(0)
      expect(absent.stderr).toContain('ENOENT')
      expect(existsSync(env.GITHUB_PATH)).toBe(false)
      const source = join(nativeBin, `${command}${process.platform === 'win32' ? '.exe' : ''}`)
      writeFileSync(source, 'invalid executable')
      const invalid = run()
      expect(invalid.status).not.toBe(0)
      expect(invalid.stderr).toContain(`${name} --version failed:`)
      expect(existsSync(env.GITHUB_PATH)).toBe(false)
      copyFileSync(process.execPath, source)
      const result = run()
      expect(result.status, result.stderr).toBe(0)
      new Set(Object.values(targets)).forEach((target) => {
        expect(statSync(join(packageRoot, target)).size).toBe(statSync(process.execPath).size)
      })
      const expectedBin = expectedNativeBinPath(tool, packageRoot, directory)
      expect(readFileSync(env.GITHUB_PATH, 'utf8')).toBe(`${expectedBin}\n`)
      expect(existsSync(env.GITHUB_ENV)).toBe(false)
    } finally {
      removeTempDir(root)
    }
  })

  it('executes an approved registry hook and blocks an unapproved one offline', async () => {
    const root = makeTempDir('looptroop-install-policy-')
    const packages = new Map<string, { name: string; version: string; scripts: { postinstall: string } }>()
    let registry = ''
    const server = createServer((request, response) => {
      const name = request.url?.split('/')[1] ?? ''
      const packageJson = packages.get(name)
      if (!packageJson) {
        response.writeHead(404).end()
      } else if (request.url === `/${name}/-/${name}-1.0.0.tgz`) {
        response.end(readFileSync(join(root, `${name}-1.0.0.tgz`)))
      } else {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({
          name, 'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { ...packageJson, dist: { tarball: `${registry}/${name}/-/${name}-1.0.0.tgz` } } },
        }))
      }
    })
    const npm = async (args: string[], cwd: string) => {
      const launch = launchTool('npm', ['--cache', join(root, 'cache'), '--userconfig', join(root, 'npmrc'), ...args])
      const result = await promisify(execFile)(launch.file, launch.args, {
        cwd,
        encoding: 'utf8',
        timeout: 30_000,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      })
      return `${result.stdout}\n${result.stderr}`.trim()
    }
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Fixture registry did not bind a TCP port')
      registry = `http://127.0.0.1:${address.port}`
      writeFileSync(join(root, 'npmrc'), `registry=${registry}\n`)
      expect(await npm(['--version'], root)).toMatch(/^12\./)
      const dependencies: Record<string, string> = {}
      for (const name of ['approved-hook', 'unapproved-hook']) {
        const directory = join(root, name)
        mkdirSync(directory)
        const packageJson = { name, version: '1.0.0', scripts: { postinstall: 'node postinstall.cjs' } }
        packages.set(name, packageJson)
        writeFileSync(join(directory, 'package.json'), JSON.stringify(packageJson))
        writeFileSync(join(directory, 'postinstall.cjs'), "require('node:fs').writeFileSync('ran', 'yes')\n")
        await npm(['pack', '--offline', '--ignore-scripts', '--pack-destination', root], directory)
        dependencies[name] = '1.0.0'
      }
      writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: 'install-policy-fixture', version: '1.0.0', private: true, dependencies,
        allowScripts: { 'approved-hook@1.0.0': true },
      }))
      // Prime only the local cache. The policy checks then run offline, using the
      // same registry identities as the repository instead of Windows file paths.
      await npm(['install', `--registry=${registry}`, '--ignore-scripts', '--no-audit', '--no-fund'], root)
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      const output = await npm(['ci', '--offline', '--no-audit', '--no-fund'], root)
      expect(existsSync(join(root, 'node_modules/approved-hook/ran')), output).toBe(true)
      expect(existsSync(join(root, 'node_modules/unapproved-hook/package.json'))).toBe(true)
      expect(existsSync(join(root, 'node_modules/unapproved-hook/ran'))).toBe(false)
      expect(output).toContain('unapproved-hook@1.0.0')
      await npm(['install-scripts', 'deny', 'unapproved-hook', '--allow-scripts-pin', '--offline'], root)
      const denied = await npm(['ci', '--offline', '--no-audit', '--no-fund'], root)
      expect(existsSync(join(root, 'node_modules/unapproved-hook/ran'))).toBe(false)
      expect(denied).not.toContain('install-scripts')
    } finally {
      server.close()
      server.closeAllConnections()
      removeTempDir(root)
    }
  }, 60_000)
})
