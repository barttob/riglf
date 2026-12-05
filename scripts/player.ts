import { context } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { armAssetJson } from './arm-asset.ts';

export interface PlayerServer { readonly url: string; close(): Promise<void> }
/** Serves the standalone player page; writes the example arm asset to .proof/arm.riglf.json. */
export async function startPlayerServer(port = 0): Promise<PlayerServer> {
  await mkdir('.proof', { recursive: true });
  await writeFile('.proof/arm.riglf.json', armAssetJson());
  const build = await context({entryPoints:['src/player/demo.ts'],bundle:true,format:'esm',target:'es2023',
    outfile:'.proof/player.js',sourcemap:true,logLevel:'warning'});
  try {
    const server = await build.serve({host:'127.0.0.1',port,servedir:'.'});
    return {url:`http://127.0.0.1:${server.port}/player/`,close:() => build.dispose()};
  } catch (error) { await build.dispose(); throw error; }
}
if (import.meta.main) {
  const server = await startPlayerServer(2138);
  console.log('Riglf player: '+server.url);
  const close = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
