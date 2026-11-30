import type { Agent, AgentName, DetectOptions, DetectResult, DetectStrategy, StrategyContext } from './types'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { AGENTS, INSTALL_METADATA, LOCKS } from './constants'

async function pathExists(path: string, type: 'file' | 'dir'): Promise<boolean> {
  try {
    const stat = await fs.stat(path)
    return type === 'file'
      ? stat.isFile()
      : stat.isDirectory()
  }
  catch {
    return false
  }
}

/**
 * Detects the package manager used in the running process.
 *
 * This method will check for `process.env.npm_config_user_agent`.
 * Returns an `Agent` suitable for `resolveCommand` (e.g. `yarn@berry` for Yarn ≥ 2,
 * `pnpm@6` for pnpm < 7), not only the bare `AgentName`.
 */
export function getUserAgent(): Agent | null {
  const userAgent = process.env.npm_config_user_agent
  if (!userAgent) {
    return null
  }

  // Format: `<name>/<version> ...` (e.g. `yarn/4.13.0 npm/? node/v24.13.0 darwin arm64`)
  const [name, ver] = userAgent.split(' ')[0]!.split('/')
  return resolveAgent(name as AgentName, normalizeAgentVersion(ver))?.agent ?? null
}

function* lookup(cwd: string = process.cwd()): Generator<string, undefined, void> {
  let directory = path.resolve(cwd)
  const { root } = path.parse(directory)

  while (directory && directory !== root) {
    yield directory

    directory = path.dirname(directory)
  }
}

async function readPackageJson(
  filepath: string,
  options: DetectOptions,
): Promise<Record<string, any> | null> {
  if (!(await pathExists(filepath, 'file'))) {
    return null
  }

  try {
    const content = await fs.readFile(filepath, 'utf8')
    return options.packageJsonParser
      ? await options.packageJsonParser(content, filepath)
      : JSON.parse(content)
  }
  catch {
    return null
  }
}

function resolvePackageManagerField(
  pkg: Record<string, any>,
  options: DetectOptions,
): DetectResult | null {
  const raw = pkg.packageManager
  if (typeof raw !== 'string')
    return null

  const [name, ver] = raw.replace(/^\^/, '').split('@')
  return resolveOrUnknown(name, ver, raw, options)
}

function resolveDevEnginesField(
  pkg: Record<string, any>,
  options: DetectOptions,
): DetectResult | null {
  const devEngines = pkg.devEngines?.packageManager
  if (typeof devEngines?.name !== 'string')
    return null

  return resolveOrUnknown(devEngines.name, devEngines.version, devEngines.name, options)
}

// What `lockfile` uses to resolve the version: `packageManager` when it is
// set, otherwise `devEngines.packageManager`.
function resolvePackageJsonFields(
  pkg: Record<string, any>,
  options: DetectOptions,
): DetectResult | null {
  return typeof pkg.packageManager === 'string'
    ? resolvePackageManagerField(pkg, options)
    : resolveDevEnginesField(pkg, options)
}

function isRush(directory: string): Promise<boolean> {
  return pathExists(path.join(directory, 'rush.json'), 'file')
}

// Like before the strategies were split: a malformed field (e.g. a numeric
// `devEngines.packageManager.version`) or a throwing `onUnknown` must not abort
// detection, so later strategies and parent directories still run.
function resolveOrUnknown(
  name: string,
  ver: unknown,
  raw: string,
  options: DetectOptions,
): DetectResult | null {
  try {
    return resolveAgent(name as AgentName, normalizeAgentVersion(ver as string | undefined))
      ?? options.onUnknown?.(raw)
      ?? null
  }
  catch {
    return null
  }
}

/**
 * The default detection strategies, in the order they run for every directory.
 */
export const DEFAULT_STRATEGIES: readonly DetectStrategy[] = Object.freeze([
  'lockfile',
  'packageManager-field',
  'devEngines-field',
])

/**
 * Detects the package manager used in the project.
 * @param options {DetectOptions} The options to use when detecting the package manager.
 * @returns {Promise<DetectResult | null>} The detected package manager or `null` if not found.
 */
export async function detect(options: DetectOptions = {}): Promise<DetectResult | null> {
  const {
    cwd,
    strategies = DEFAULT_STRATEGIES,
  } = options

  const startDir = path.resolve(cwd ?? process.cwd())

  let stopDir: ((dir: string) => boolean) | undefined
  if (typeof options.stopDir === 'string') {
    const resolved = path.resolve(options.stopDir)
    stopDir = dir => dir === resolved
  }
  else {
    stopDir = options.stopDir
  }

  for (const directory of lookup(startDir)) {
    // The `package.json`-based strategies share one read per directory.
    let packageJson: Promise<Record<string, any> | null> | undefined
    const readPackageJsonAtDirectory = () =>
      (packageJson ??= readPackageJson(path.join(directory, 'package.json'), options))

    let stopRequested = false
    const context: StrategyContext = {
      directory,
      cwd: startDir,
      options,
      pathExists,
      stop: () => {
        stopRequested = true
      },
    }

    for (const strategy of strategies) {
      if (typeof strategy === 'function') {
        const result = await strategy(context)
        if (result)
          return result
        continue
      }

      switch (strategy) {
        case 'rush': {
          if (await isRush(directory))
            return { name: 'pnpm', agent: 'pnpm-rush' }
          break
        }
        case 'packageManager-field': {
          const pkg = await readPackageJsonAtDirectory()
          if (pkg) {
            const result = resolvePackageManagerField(pkg, options)
            if (result)
              return result
          }
          break
        }
        case 'devEngines-field': {
          const pkg = await readPackageJsonAtDirectory()
          if (pkg) {
            const result = resolveDevEnginesField(pkg, options)
            if (result)
              return result
          }
          break
        }
        case 'lockfile': {
          // Rush monorepos wrap pnpm with `rush-pnpm`; detect them before
          // the regular lock file lookup.
          if (await isRush(directory))
            return { name: 'pnpm', agent: 'pnpm-rush' }
          // Look up for lock files
          for (const lock of Object.keys(LOCKS)) {
            if (await pathExists(path.join(directory, lock), 'file')) {
              const name = LOCKS[lock]
              // `package.json` carries the version a lock file lacks,
              // e.g. to tell `yarn@berry` from classic yarn.
              const pkg = await readPackageJsonAtDirectory()
              const result = pkg && resolvePackageJsonFields(pkg, options)
              return result || { name, agent: name }
            }
          }
          break
        }
        case 'install-metadata': {
          // Look up for installation metadata files
          for (const metadata of Object.keys(INSTALL_METADATA)) {
            const fileOrDir = metadata.endsWith('/')
              ? 'dir'
              : 'file'
            if (await pathExists(path.join(directory, metadata), fileOrDir)) {
              const name = INSTALL_METADATA[metadata]
              const agent = name === 'yarn'
                ? isMetadataYarnClassic(metadata)
                  ? 'yarn'
                  : 'yarn@berry'
                : name
              return { name, agent }
            }
          }
          break
        }
      }
    }

    // Stop the traversing if a strategy asked for it or the stop directory is reached
    if (stopRequested || stopDir?.(directory)) {
      break
    }
  }

  return null
}

/**
 * Extracts the `major[.minor[.patch]]` part of a version string, e.g. `^9.12.1+sha512.abc` becomes `9.12.1`.
 * @param version The raw version, as found in `packageManager` or `devEngines.packageManager.version`.
 * @returns The extracted version, or the input unchanged if it contains no numeric version.
 */
export function normalizeAgentVersion(version: string | undefined): string | undefined {
  return version?.match(/\d+(\.\d+){0,2}/)?.[0] ?? version
}

/**
 * Resolves the agent for a package manager name and version, e.g. to pass to `resolveCommand` without running `detect`.
 *
 * Yarn above v1 resolves to `yarn@berry` (with version `berry`) and pnpm below v7 to `pnpm@6`.
 * @param name The package manager name.
 * @param ver The package manager version, see `normalizeAgentVersion`.
 * @returns The resolved name, agent and version, or `undefined` if the name is not a known agent.
 */
export function resolveAgent(
  name: AgentName,
  ver?: string,
): DetectResult | undefined {
  let agent: Agent | undefined
  let version = ver
  if (name === 'yarn' && ver && Number.parseInt(ver) > 1) {
    agent = 'yarn@berry'
    // the version in packageManager isn't the actual yarn package version
    version = 'berry'
    return { name, agent, version }
  }
  else if (name === 'pnpm' && ver && Number.parseInt(ver) < 7) {
    agent = 'pnpm@6'
    return { name, agent, version }
  }
  else if (AGENTS.includes(name)) {
    agent = name as Agent
    return { name, agent, version }
  }
}

function isMetadataYarnClassic(metadataPath: string): boolean {
  return metadataPath.endsWith('.yarn_integrity')
}
