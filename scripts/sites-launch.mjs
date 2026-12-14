// Use the installed runtime without requiring global npm/cmd shims.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
process.env.SITES_PNPM_BIN=path.resolve(path.dirname(process.execPath),'../node_modules/pnpm/bin/pnpm.mjs');
const mode=process.argv[2],root=process.argv[3];
if(mode==='build'&&root){const helper=path.join(root,'scripts/build-site.mjs');process.argv=[process.execPath,helper];await import('node:url').then(({pathToFileURL})=>import(pathToFileURL(helper).href));}
else throw Error('Modo inválido.');
