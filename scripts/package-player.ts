import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

/** Builds packages/player: minified ESM (shared chunk, React external) plus declarations. */
export async function packagePlayer(): Promise<{ readonly bytes: number; readonly gzip: number }> {
  await rm('packages/player/dist', { recursive: true, force: true });
  await rm('packages/player/types', { recursive: true, force: true });
  await build({ entryPoints: { index: 'src/player/index.ts', react: 'src/player/react.ts' }, bundle: true, splitting: true,
    format: 'esm', target: 'es2023', minify: true, sourcemap: true, external: ['react'], outdir: 'packages/player/dist',
    chunkNames: 'chunks/[name]-[hash]', logLevel: 'warning', legalComments: 'none' });
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.player.json'], { stdio: 'inherit' });
  // The examples consume the built package exactly as an app would (no .ts-extension imports).
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'examples'], { stdio: 'inherit' });
  // Size of everything a plain-HTML page loads: index.js plus its shared chunk.
  const meta = await build({ entryPoints: ['src/player/index.ts'], bundle: true, format: 'esm', target: 'es2023', minify: true, write: false, legalComments: 'none' });
  const code = meta.outputFiles[0]!.contents;
  return { bytes: code.byteLength, gzip: gzipSync(code).byteLength };
}
if (import.meta.main) {
  const size = await packagePlayer();
  console.log(`@riglf/player built: ${size.bytes} bytes minified, ${size.gzip} bytes gzip (core, without React wrapper)`);
}
