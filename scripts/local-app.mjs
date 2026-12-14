import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
process.chdir(root);
const {createServer}=await import('vite');
const port=Number(process.env.EC_LOCAL_PORT||5180);
const server=await createServer({root,configFile:path.join(root,'vite.config.ts'),server:{host:'127.0.0.1',port,strictPort:true}});
await server.listen();
console.log('\nCONTROLE DE MATÉRIA-PRIMA — VERSÃO DE TESTES');
console.log(`Abra http://127.0.0.1:${port}/signin-with-chatgpt?return_to=/`);
console.log('Mantenha esta janela aberta enquanto usar o programa. Ctrl+C encerra.');
console.log('Use apenas dados de teste. A planilha continua sendo o controle operacional.\n');
async function close(){await server.close();process.exit();}
process.on('SIGINT',close);process.on('SIGTERM',close);
