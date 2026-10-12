// Bundles the CLI into one file, dist/rkito.js, with the shebang that makes it the `rkito` command. `--watch`
// rebuilds on change. @napi-rs/keyring (the OS keychain) is a native, optional dependency: it stays external and is
// loaded when present.
import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

const ctx = await esbuild.context({
  entryPoints: ["src/bin.ts"],
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  outfile: "dist/rkito.js",
  external: ["@napi-rs/keyring"],
  banner: { js: "#!/usr/bin/env node" },
  sourcemap: false,
  logLevel: "info",
});

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
