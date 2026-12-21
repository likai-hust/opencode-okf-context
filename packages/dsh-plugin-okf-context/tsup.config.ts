import { defineConfig } from "tsup";

// The DSH bundle entry (src/dsh/index.ts) runs inside the DeepSeek Harness runtime
// (plain Node, ESM), which provides every @deepseek-ai/* package — they are
// peerDependencies of packages/dsh-plugin-okf-context and stay external here. The shared OKF
// core and `yaml` are bundled, exactly like the opencode entry in tsup.config.ts; and
// like the CLI entry it needs the createRequire banner, because the bundled `yaml` CJS
// code does require("process") and DSH imports the bundle as ESM (a live DSH run
// failed with "Dynamic require of "process" is not supported" without it).
// Run from the repo root:
//   bun run build:dsh      (tsup --config packages/dsh-plugin-okf-context/tsup.config.ts)
export default defineConfig({
  entry: ["src/dsh/index.ts"],
  format: ["esm"],
  target: "node24",
  platform: "node",
  outDir: "packages/dsh-plugin-okf-context/lib",
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
  banner: {
    js: "import { createRequire as __okfCreateRequire } from 'node:module'; const require = __okfCreateRequire(import.meta.url);",
  },
  noExternal: [/^yaml$/],
  external: [/^@deepseek-ai\//],
});
