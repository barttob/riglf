import { context } from 'esbuild';

export async function startProofServer(port = 0) {
  const build = await context({entryPoints:['src/proof/main.ts'],bundle:true,format:'esm',target:'es2023',
    outfile:'.proof/main.js',sourcemap:true,logLevel:'warning'});
  try {
    const server = await build.serve({host:'127.0.0.1',port,servedir:'.'});
    return {url:`http://127.0.0.1:${server.port}/proof/`,close:() => build.dispose()};
  } catch (error) {
    await build.dispose();
    throw error;
  }
}
if (import.meta.main) {
  const server = await startProofServer(4173);
  console.log('Geometry proof: '+server.url);
  const close = () => { void server.close().then(() => process.exit(0)); };
  process.once('SIGINT',close);
  process.once('SIGTERM',close);
}
