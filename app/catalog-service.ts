const tables:Record<string,string>={client:'catalog_clients',material:'catalog_materials',alloy:'catalog_alloys',thickness:'catalog_thicknesses'};
const clean=(v:any)=>String(v??'').trim().replace(/\s+/g,' ').slice(0,120);
const key=(s:string)=>s.toLocaleLowerCase('pt-BR');
export async function catalogMutation(d:any,p:any,time:string){
 const table=tables[p.entity];if(!table)throw Error('Cadastro inválido.');
 const id=clean(p.id)||crypto.randomUUID().replaceAll('-','').toUpperCase();
 const existing=p.id?await d.prepare(`SELECT * FROM ${table} WHERE id=?`).bind(id).first():null;
 if(p.id&&!existing)throw Error('Cadastro não encontrado. Atualize a lista.');
 if(p.action==='catalog_toggle'){
  if(!existing)throw Error('Cadastro não encontrado.');
  if(typeof p.active!=='boolean')throw Error('Situação inválida.');
  return {statements:[d.prepare(`UPDATE ${table} SET active=? WHERE id=?`).bind(p.active?1:0,id)],description:`Cadastro ${p.active?'ativado':'inativado'} · ${existing.name||existing.value+' mm'}`};
 }
 if(p.action!=='catalog_save')throw Error('Operação de cadastro inválida.');
 const active=existing?.active??1,created=existing?.created||time;
 let statement,description;
 if(p.entity==='thickness'){
  const value=Number(String(p.value??'').replace(',','.'));
  if(!Number.isFinite(value)||value<=0||value>1000||Math.abs(value*1000-Math.round(value*1000))>1e-6)throw Error('Informe uma espessura positiva com até três casas decimais, em milímetros.');
  statement=d.prepare('INSERT INTO catalog_thicknesses(id,value,active,created) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').bind(id,value,active,created);description=value+' mm';
 }else{
  const name=clean(p.name);if(!name)throw Error('Informe o nome do cadastro.');
  if(p.entity==='client'){
   if(!['company','client'].includes(p.owner))throw Error('Informe se este proprietário é a própria empresa ou um cliente.');
   statement=d.prepare('INSERT INTO catalog_clients(id,name,name_key,owner,active,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,name_key=excluded.name_key,owner=excluded.owner').bind(id,name,key(name),p.owner,active,created);
  }else if(p.entity==='material'){
   const density=Number(String(p.density??'').replace(',','.'));if(!Number.isFinite(density)||density<=0||density>30)throw Error('Informe a densidade correta em g/cm³.');
   statement=d.prepare('INSERT INTO catalog_materials(id,name,name_key,density,active,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,name_key=excluded.name_key,density=excluded.density').bind(id,name,key(name),density,active,created);
  }else{
   const material=await d.prepare('SELECT id FROM catalog_materials WHERE id=? AND active=1').bind(clean(p.materialId)).first();if(!material)throw Error('Selecione um material ativo para a liga.');
   statement=d.prepare('INSERT INTO catalog_alloys(id,material_id,name,name_key,active,created) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET material_id=excluded.material_id,name=excluded.name,name_key=excluded.name_key').bind(id,material.id,name,key(name),active,created);
  }description=name;
 }
 return {statements:[statement],description:`Cadastro ${existing?'atualizado':'criado'} · ${description}`};
}
export async function resolveEntryCatalogs(d:any,p:any){
 const client=await d.prepare('SELECT * FROM catalog_clients WHERE id=? AND active=1').bind(clean(p.clientId)).first();
 const material=await d.prepare('SELECT * FROM catalog_materials WHERE id=? AND active=1').bind(clean(p.materialId)).first();
 const alloy=await d.prepare('SELECT * FROM catalog_alloys WHERE id=? AND active=1').bind(clean(p.alloyId)).first();
 const thickness=await d.prepare('SELECT * FROM catalog_thicknesses WHERE id=? AND active=1').bind(clean(p.thicknessId)).first();
 if(!client)throw Error('Selecione um cliente / proprietário ativo no cadastro.');
 if(!material)throw Error('Selecione um material ativo no cadastro.');
 if(!alloy||alloy.material_id!==material.id)throw Error('Selecione uma liga ativa vinculada ao material escolhido.');
 if(!thickness)throw Error('Selecione uma espessura nominal ativa no cadastro.');
 return {client:client.name,owner:client.owner,material:material.name,alloy:alloy.name,thickness:thickness.value,density:material.density};
}
