import type { UserConfig } from 'tsdown'
import { defineConfig } from 'tsdown'

const config: UserConfig = defineConfig({
  entry: ['./src/{index,commands,detect,constants}.ts'],
  platform: 'node',
  clean: true,
  dts: true,
  attw: {
    level: 'error',
    profile: 'esm-only',
  },
  publint: true,
})

export default config
