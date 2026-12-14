import fs from 'node:fs';
let s=fs.readFileSync('app/ui.tsx','utf8');
s=s.replace("min={type==='number'?'0.001':undefined}","min={type==='number'?(step==='1'?'1':'0.001'):undefined}");
s=s.replace("{new Date(r.due).getTime()<Date.now()?'Atrasado':'A conferir'}","{r.status==='not_expected'?'Sem previsão':new Date(r.due).getTime()<Date.now()?'Atrasado':'A conferir'}");
fs.writeFileSync('app/ui.tsx',s);
