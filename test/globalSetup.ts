import { build } from 'tsdown'
import config from '../tsdown.config.mts'

// tsnapi's snapshotApiPerEntry reads the built dist entries, so make sure
// the package is built before the exports snapshot tests run.
export async function setup(): Promise<void> {
  await build({
    ...config,
    attw: false,
    publint: false,
  })
}
