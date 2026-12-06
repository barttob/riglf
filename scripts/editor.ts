import { context } from 'esbuild';

export interface EditorServer { readonly url: string; close(): Promise<void> }
export async function startEditorServer(port = 0): Promise<EditorServer> {
  const build = await context({entryPoints:{editor:'src/editor/main.ts','export-worker':'src/editor/export-worker.ts'},
    bundle:true,format:'esm',target:'es2023',outdir:'.proof',sourcemap:true,logLevel:'warning'});
  try {
    const server = await build.serve({host:'127.0.0.1',port,servedir:'.'});
    return {url:`http://127.0.0.1:${server.port}/editor/`,close:() => build.dispose()};
  } catch (error) { await build.dispose(); throw error; }
}
if (import.meta.main) {
  const server = await startEditorServer(2137);
  console.log('Riglf editor: '+server.url);
  const close = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
