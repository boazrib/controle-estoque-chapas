'use client';
import {useState,useEffect,useRef} from 'react';
import {PackagePlus,Layers,Scissors,Undo2,Truck,History,Settings,Plus,ArrowUpRight,ChevronRight,Printer,X,Check,AlertCircle,Box,RefreshCw,ArrowRight,ArrowLeft,ArrowUp,ArrowDown,FileCode2,Maximize,Minimize,TriangleAlert} from 'lucide-react';
import {shape,unitWeight,EXAMPLE,Point,parseDrawer,drawerKey,DRAWER_LIMIT_KG,showsPlan} from './core';
import Catalogs from './catalog-ui';
import ShapeView from './shape-view';
import StockDesktop from './stock-desktop';
import {LabelStatus} from './label-status';
import {HistoryDialog} from './stock-dialogs';
import {usageDateFor} from './edit-rules';

type Data={lots:any[],items:any[],reservations:any[],returns:any[],events:any[],clients:any[],materials:any[],alloys:any[],thicknesses:any[]};
const empty:Data={lots:[],items:[],reservations:[],returns:[],events:[],clients:[],materials:[],alloys:[],thicknesses:[]};
const format=(n:number,d=2)=>Number(n||0).toLocaleString('pt-BR',{maximumFractionDigits:d,minimumFractionDigits:d});
const short=(s:string)=>s?.slice(0,8)||'—';
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'});
const date=(s:string)=>s?new Date(s).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short',timeZone:'America/Sao_Paulo'}):'—';
const nav=[
  ['receiving','Recebimento',PackagePlus],
  ['stock','Estoque de materiais',Layers],
  ['cuts','Planos e cortes',Scissors],
  ['returns','Retorno de sobras',Undo2],
  ['shipping','Expedição',Truck],
  ['history','Movimentações',History],
  ['catalogs','Cadastros',Settings],
  ['settings','Configuração',Settings]
] as const;
const initial={clientId:'',materialId:'',alloyId:'',thicknessId:'',client:'',owner:'client',nf:'',nfItem:'1',report:'',arrived:today(),kind:'sheet',material:'Aço carbono',alloy:'SAE 1020',thickness:3,width:3000,height:1500,quantity:1,location:'',destination:'store',isReentry:false,returnId:'',characteristic:'',usageDate:'',points:[] as Point[]};
export default function App(){
 const[page,setPage]=useState('receiving'),[data,setData]=useState<Data>(empty),[loading,setLoading]=useState(true),[error,setError]=useState(''),[notice,setNotice]=useState(''),[query,setQuery]=useState(''),[material,setMaterial]=useState(''),[modal,setModal]=useState<any>(null),[form,setForm]=useState<any>(initial),[busy,setBusy]=useState(false),[shapeMode,setShapeMode]=useState(false),[points,setPoints]=useState<Point[]>([[0,0]]),[distance,setDistance]=useState(''),[closed,setClosed]=useState(false),[label,setLabel]=useState<any>(null),[xml,setXml]=useState<any>(null);
 const lots=Object.fromEntries(data.lots.map(l=>[l.id,l]));const items=Object.fromEntries(data.items.map(i=>[i.id,i]));
 const current=data.items.filter(i=>i.status==='stored'&&i.quantity>0);
 const pending=data.returns.filter(r=>r.status==='pending');const late=pending.filter(r=>new Date(r.due).getTime()<Date.now());
 const openReturns=data.returns.filter(r=>['pending','not_expected'].includes(r.status));const held=data.reservations.filter(r=>r.status==='reserved');
 const selectableReturns=openReturns.map(r=>({...r,reservation:data.reservations.find(x=>x.id===r.reservation_id),parent:items[r.item_id]})).filter(r=>r.reservation?.plan&&r.parent);
 const selectedReturn=selectableReturns.find(r=>r.id===form.returnId);
 const total=current.reduce((a,i)=>a+unitWeight(i)*i.quantity,0),reserved=current.reduce((a,i)=>a+unitWeight(i)*i.reserved,0);
 // Peso físico por gaveta (inclui reservados; consumidos e devolvidos ficam fora de "current").
 const drawerKg=current.reduce((acc:Record<string,number>,i)=>{const k=drawerKey(i.location);acc[k]=(acc[k]||0)+unitWeight(i)*i.quantity;return acc;},{});
 const overweight=Object.entries(drawerKg).map(([local,kg])=>({local,kg:Math.round(kg*100)/100})).filter(d=>d.kg>DRAWER_LIMIT_KG).map(d=>({...d,excess:d.kg-DRAWER_LIMIT_KG})).sort((a,b)=>b.excess-a.excess);
 const[weightOpen,setWeightOpen]=useState(false);
 const available=current.filter(i=>i.destination==='store').reduce((a,i)=>a+unitWeight(i)*(i.quantity-i.reserved),0);async function load(){setLoading(true);setError('');try{const r=await fetch('/api/inventory',{cache:'no-store'}),v:any=await r.json();if(!r.ok)throw Error(v.error||'Falha ao carregar.');setData(v);}catch(e:any){setError(e.message);}finally{setLoading(false);}}
 // Quem está identificado (Windows/AD em produção). Só exibição: as permissões são conferidas no servidor.
 const[sessao,setSessao]=useState<{login:string}|null>(null);
 async function loadSessao(){try{const r=await fetch('/api/sessao',{cache:'no-store'});if(r.ok)setSessao(await r.json());}catch{}}
 useEffect(()=>{load();loadSessao();},[]);
 const [isFullscreen, setIsFullscreen] = useState(false);

useEffect(() => {
  const updateFullscreen = () => {
    setIsFullscreen(Boolean(document.fullscreenElement));
  };

  document.addEventListener('fullscreenchange', updateFullscreen);

  return () => {
    document.removeEventListener('fullscreenchange', updateFullscreen);
  };
}, []);

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
    setNotice('O navegador não permitiu ativar a tela cheia.');
  }
}
 const change=(k:string,v:any)=>setForm((f:any)=>{
 if(k==='clientId'){const c=data.clients.find(c=>c.id===v);return {...f,clientId:v,client:c?.name||'',owner:c?.owner||'client'};}
 if(k==='materialId'){const m=data.materials.find(m=>m.id===v);return {...f,materialId:v,material:m?.name||'',density:m?.density,alloyId:'',alloy:''};}
 if(k==='alloyId'){const a=data.alloys.find(a=>a.id===v);return {...f,alloyId:v,alloy:a?.name||''};}
 if(k==='thicknessId'){const t=data.thicknesses.find(t=>t.id===v);return {...f,thicknessId:v,thickness:t?.value||''};}
 if(k==='isReentry')return {...f,isReentry:v,returnId:'',width:v?1000:3000,height:v?500:1500,quantity:1,location:'',destination:'store'};
 if(k==='returnId'){const ret=data.returns.find(r=>r.id===v);return {...f,returnId:v,destination:ret?.destination||'store'};}
 return {...f,[k]:v};});
 function open(type:string,item?:any){setError('');setShapeMode(false);setClosed(false);setPoints([[0,0]]);setDistance('');setModal({type,item,operationId:crypto.randomUUID()});setForm(type==='entry'?{...initial,arrived:today(),material:'',alloy:'',thickness:''}:type==='reserve'?{quantity:1,plan:xml?.plan||'',expected:true,destination:item.destination}:type==='edit_reservation'?{
  reservationId:item.id,
  plan:item.plan,
  productionOrders:item.production_orders||''
}:type==='cut'?{confirmedBy:sessao?.login||''}:type==='return'?{width:1000,height:500,quantity:1,location:'',destination:item.destination,note:''}:type==='none'?{note:''}:type==='ship'?{delivery:''}:{});}
 async function save(e:any){e.preventDefault();if(busy)return;setBusy(true);setError('');try{let payload:any={...form,operationId:modal.operationId};if(shapeMode&&['entry','return'].includes(modal.type)){if(!closed)throw Error('Feche o contorno antes de salvar.');const g=shape(points,0,0);payload={...payload,points,width:g.width,height:g.height};}else payload.points=[];
 const type=modal.type;const isReentry=type==='entry'&&form.isReentry;if(type==='entry'||type==='return'){const d=parseDrawer(form.location);if('error' in d)throw Error(d.error);payload.location=d.code;}if(type==='entry'&&!isReentry&&![form.clientId,form.materialId,form.alloyId,form.thicknessId].every(Boolean))throw Error('Selecione cliente, material, liga e espessura nos cadastros.');if(isReentry&&!selectedReturn)throw Error('Selecione o número de um plano de corte com reentrada pendente.');payload.action=isReentry?'receive_return':({entry:'entry',reserve:'reserve',edit_reservation:'edit_reservation',cut:'cut',return:'receive_return',none:'no_return',ship:'ship'} as Record<string,string>)[type];if(type==='reserve'||type==='ship')payload.itemId=modal.item.id;if(type==='cut'||type==='edit_reservation')payload.reservationId=modal.item.id;if(type==='return'||type==='none')payload.returnId=modal.item.id;if(isReentry)payload.returnId=selectedReturn.id;
 const r=await fetch('/api/inventory',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),v:any=await r.json();if(!r.ok)throw Error(v.error||'Não foi possível salvar.');setModal(null);setNotice(isReentry?'Reentrada vinculada ao plano de corte e pendência de sobra encerrada.':type==='entry'?'Entrada registrada. Você já pode imprimir a etiqueta.':type==='cut'?'Corte confirmado. Confira o retorno das sobras.':'Movimentação registrada.');await load();if(type==='entry')setPage('stock');if(type==='cut')setPage('returns');if(type==='return')setPage('stock');}catch(e:any){setError(e.message);}finally{setBusy(false);}}
 function step(dx:number,dy:number){try{const n=Number(distance.replace(',','.'));if(!Number.isFinite(n)||n<=0)throw Error('Informe a distância em milímetros.');if(closed)throw Error('Desfaça o fechamento para adicionar trechos.');const last=points.at(-1)!;setPoints([...points,[last[0]+dx*n,last[1]+dy*n]]);setDistance('');setError('');}catch(e:any){setError(e.message);}}
 function closeContour(){try{let ps=points;if(ps.length>1&&ps.at(-1)![0]===ps[0][0]&&ps.at(-1)![1]===ps[0][1])ps=ps.slice(0,-1);shape(ps,0,0);setPoints(ps);setClosed(true);setError('');}catch(e:any){setError(e.message);}}
 function matches(i:any){const l=lots[i.lot_id]||{};return(!material||i.material===material)&&(!query||[i.id,i.material,i.alloy,i.location,l.client,l.nf].join(' ').toLocaleLowerCase('pt-BR').includes(query.toLocaleLowerCase('pt-BR')));}
 function csv(){const rows=[['ID','Cliente','Proprietário','NF','Item NF','Material','Liga','Espessura mm','Comprimento mm','Largura mm','Quantidade','Reservado','Local','Destino'],...current.map(i=>{const l=lots[i.lot_id];return[i.id,l.client,l.owner,l.nf,l.nf_item,i.material,i.alloy,i.thickness,i.width,i.height,i.quantity,i.reserved,i.location,i.destination];})];const safe=(v:any)=>/^[=+@\-\t\r]/.test(String(v??''))?"'"+String(v):String(v??'');const content='\uFEFF'+rows.map(r=>r.map(v=>'"'+safe(v).replace(/"/g,'""')+'"').join(';')).join('\r\n');const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([content],{type:'text/csv;charset=utf-8'}));a.download='estoque-estoque-chapas.csv';a.click();URL.revokeObjectURL(a.href);}
 async function cancelPlan(r:any) {
  if (busy) return;

  const confirmado = window.confirm(
    `Deseja cancelar o plano ${r.plan}?\n\n` +
    `Serão liberadas ${r.quantity} chapa(s) reservada(s).\n` +
    `O estoque físico não será alterado.\n\n` +
    `Esta ação ficará registrada no histórico.`
  );

  if (!confirmado) return;

  setBusy(true);
  setError('');
  setNotice('');

  try {
    const resposta = await fetch('/api/inventory', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        action: 'cancel_reservation',
        reservationId: r.id,
        operationId: crypto.randomUUID()
      })
    });

    const resultado: any = await resposta.json();

    if (!resposta.ok) {
      throw new Error(
        resultado.error || 'Não foi possível cancelar o plano.'
      );
    }

    await load();
    setNotice(`Plano ${r.plan} cancelado. Chapas liberadas para nova programação.`);

  } catch (erro:any) {
    setError(erro.message || 'Erro ao cancelar o plano.');
  } finally {
    setBusy(false);
  }
}
 async function readXml(file:File){try{if(file.size>2e6)throw Error('Use um XML de até 2 MB.');const doc=new DOMParser().parseFromString(await file.text(),'application/xml');if(doc.querySelector('parsererror'))throw Error('XML inválido.');const root=doc.documentElement;if(root.tagName!=='ProductionPackage')throw Error('Formato de plano não reconhecido.');const val=(s:string)=>doc.querySelector(s)?.textContent||'';setXml({plan:root.getAttribute('JobName'),material:val('BasicMaterial'),thickness:val('RawMaterialThickness'),client:val('CustomerName'),waste:val('Waste'),sheet:val('RequiredSheets SheetIdentNo')||doc.querySelector('RequiredSheets Sheet')?.getAttribute('SheetIdentNo'),runs:val('NoOfRuns')});setNotice('XML lido para conferência. Selecione o material no estoque para reservar.');}catch(e:any){setError(e.message);}}
 // Formulários: clicar fora não fecha; Esc, X e Cancelar pedem confirmação se houver dados não salvos (o retrato do
 // formulário é tirado quando a janela abre). Salvar só fecha depois da gravação confirmada; erro mantém o preenchido.
 const formSnapshot=useRef('');
 const formState=()=>JSON.stringify({form,points,shapeMode,distance});
 useEffect(()=>{if(modal)formSnapshot.current=formState();},[modal?.operationId]); // eslint-disable-line react-hooks/exhaustive-deps
 function requestClose(){
  if(!modal||busy)return;
  if(modal.type!=='detail'&&formState()!==formSnapshot.current&&!window.confirm('Há dados não salvos neste formulário. Deseja fechar e descartar o que foi preenchido?'))return;
  setModal(null);
 }
 const currentNav=nav.find(n=>n[0]===page)!;
 const titles:Record<string,[string,string]>={receiving:['Toda chapa começa com uma entrada.','Identifique a origem, confira as medidas e mantenha o material rastreável.'],stock:['Seu material, no lugar certo.','Consulte o saldo físico e o que está disponível para os próximos planos.'],
  cuts:['Do plano ao corte confirmado.','Reserve o material e registre a conferência da qualidade após o corte.'],returns:['O corte terminou. A conferência continua.','Acompanhe as sobras previstas até o recebimento físico ou uma justificativa.'],shipping:['Nenhum retalho fica esquecido.','Confira os materiais que devem acompanhar a entrega ao cliente.'],history:['Cada movimento deixa um registro.','Histórico de entradas, reservas, cortes, sobras e devoluções.'],catalogs:['Escolher certo começa no cadastro.','Padronize proprietários, materiais, ligas e espessuras antes do recebimento.'],settings:['Preparado para o próximo passo.','Valide o fluxo antes de conectar impressoras, ERP e o estoque de operação.']};
 const renderStock=(list:any[])=><div className="table-wrap"><table><thead><tr><th>Material / identificação</th><th>Cliente / origem</th><th>Medidas · mm</th><th>Peso unit.</th><th>Saldo</th><th>Local / destino</th><th></th></tr></thead><tbody>{list.map(i=>{const l=lots[i.lot_id];return <tr key={i.id}><td><button className="item-link" onClick={()=>open('detail',i)}>{i.material} · {i.alloy}</button><small>{i.kind==='remnant'?'Retalho':'Chapa'} · {short(i.id)}</small></td><td>{l?.client}<small>NF {l?.nf} · item {l?.nf_item}</small></td><td>{format(i.thickness,2)} × {format(i.width,0)} × {format(i.height,0)}</td><td>{format(unitWeight(i))} kg</td><td><strong>{i.destination==='store'?i.quantity-i.reserved:0}</strong> disponíveis<small>{i.reserved} reservadas / {i.quantity} físicas</small></td><td>{i.location}<small className={i.destination==='return'?'amber':''}>{i.destination==='return'?'Devolver ao cliente':'Guardar'}</small></td><td><button className="icon" aria-label={'Abrir material '+short(i.id)} onClick={()=>open('detail',i)}><ArrowUpRight size={18}/></button></td></tr>})}</tbody></table>{!list.length&&<Empty icon={Layers} title="Nenhum material encontrado" text="Cadastre uma entrada ou ajuste os filtros." action={()=>open('entry')} actionText="Registrar entrada"/>}</div>;
 return <div className="app"><aside className="sidebar"><a className="brand" href="/"><span className="brand-mark">EC<span/></span><div>ESTOQUE DE CHAPAS<small>CONTROLE DE MATERIAIS</small></div></a><div className="workspace"><span className="dot"/> Unidade de produção <span>01</span></div><p className="nav-label">OPERAÇÃO</p><nav>{nav.map(([key,name,Icon])=><button key={key} className={page===key?'active':''} onClick={()=>{setPage(key);setQuery('');setError('');}}><Icon size={19}/>{name}{key==='returns'&&pending.length>0&&<b>{pending.length}</b>}</button>)}</nav><div className="sidebar-bottom"><div className="connected"><span className="dot"/> Ambiente de validação</div><p>Dados separados da planilha.<br/>Ainda sem integração com ERP.</p><div className="avatar-row"><span className="avatar">EC</span><div>Estoque de Chapas<small>Primeira versão · v0.1</small></div></div></div></aside>
 <main><header className="topbar"><div><span>Operação</span><ChevronRight size={14}/><strong>{currentNav[1]}</strong></div><div className="top-actions"><span className="private" data-usuario={sessao?.login??''} title={sessao?`Identificado como ${sessao.login}`:undefined}><span className="dot"/> {sessao?sessao.login:'Acesso privado'}</span><div className="weight-alert-wrap"><button type="button" className={`icon weight-alert${overweight.length?' over':''}`} onClick={()=>setWeightOpen(o=>!o)} aria-expanded={weightOpen} aria-label={overweight.length?`${overweight.length} gaveta(s) acima de ${format(DRAWER_LIMIT_KG,0)} kg`:'Peso das gavetas dentro do limite'} title={overweight.length?`${overweight.length} gaveta(s) acima de ${format(DRAWER_LIMIT_KG,0)} kg`:`Gavetas dentro do limite de ${format(DRAWER_LIMIT_KG,0)} kg`}><TriangleAlert size={17}/>{overweight.length>0&&<b>{overweight.length}</b>}</button>{weightOpen&&<div className="weight-alert-panel" role="dialog" aria-label="Gavetas acima do limite de peso"><strong>Gavetas acima de {format(DRAWER_LIMIT_KG,0)} kg</strong>{overweight.length?<ul>{overweight.map(d=><li key={d.local}><span>Gaveta {d.local}</span><span>{format(d.kg)} kg armazenados</span><em>{format(d.excess)} kg acima do limite</em></li>)}</ul>:<p>Nenhuma gaveta acima do limite.</p>}</div>}</div><button
  type="button"
  className="icon"
  onClick={toggleFullscreen}
  aria-label={isFullscreen ? 'Sair da tela cheia' : 'Entrar em tela cheia'}
  title={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
>
  {isFullscreen ? <Minimize size={17}/> : <Maximize size={17}/>}
</button><button className="icon" onClick={load} aria-label="Atualizar dados"><RefreshCw size={17} className={loading?'spin':''}/></button><span className="avatar">EC</span></div></header>
 <div className="content"><div className="heading"><div><p className="eyebrow">MATÉRIA-PRIMA · ESTOQUE DE CHAPAS</p><h1>{titles[page][0]}</h1><p>{titles[page][1]}</p></div><button className="primary" onClick={()=>open('entry')}><Plus size={18}/> Nova entrada</button></div>
 {error&&!modal&&<div className="alert danger"><AlertCircle size={18}/>{error}<button onClick={()=>setError('')} aria-label="Fechar aviso"><X size={15}/></button></div>}{notice&&<div className="alert success"><Check size={18}/>{notice}<button onClick={()=>setNotice('')} aria-label="Fechar aviso"><X size={15}/></button></div>}
 <section className="stats"><Metric label="Material em estoque" value={format(total)} unit="kg" icon={Layers} note="Inclui materiais reservados"/><Metric label="Disponível para novos planos" value={format(available)} unit="kg" icon={Box} note={`${current.filter(i=>i.destination==='store').reduce((a,i)=>a+i.quantity-i.reserved,0)} chapas e retalhos disponíveis`}/><Metric label="Reservado para corte" value={format(reserved)} unit="kg" icon={Scissors} note={`${held.length} planos aguardando confirmação`}/><Metric label="Retornos a conferir" value={String(pending.length)} icon={Undo2} note={late.length?`${late.length} fora do prazo de 24 horas`:'Prazo inicial: 24 h após o corte'} warning={late.length>0}/></section>
 {page==='receiving'&&<><section className="welcome"><div className="welcome-copy"><span className="tag">COMECE PELO RECEBIMENTO</span><h2>Da chegada da chapa<br/>à identificação no estoque.</h2><p>Registre o cliente, a nota fiscal e o material. Cada entrada recebe um lote para acompanhar o que foi cortado, guardado ou devolvido.</p><button className="primary" onClick={()=>open('entry')}>Registrar recebimento <ArrowRight size={18}/></button><div className="welcome-steps"><span>01 · Conferir</span><ChevronRight size={13}/><span>02 · Registrar</span><ChevronRight size={13}/><span>03 · Etiquetar</span></div></div><div className="sheet-art" aria-hidden="true"><div className="metal m3"/><div className="metal m2"/><div className="metal m1"><span>ESTOQUE DE CHAPAS<br/><b>MATÉRIA-PRIMA</b><i>|||| ||| || |||| ||| ||</i><em>IDENTIFICADO · RASTREÁVEL</em></span></div><div className="art-chip"><Check size={15}/> Origem preservada</div></div></section><section className="panel"><div className="panel-head"><div><h2>Últimas entradas</h2><p>Materiais recebidos e registrados neste ambiente.</p></div><button className="text-button" onClick={()=>setPage('stock')}>Ver estoque <ArrowUpRight size={16}/></button></div>{renderStock(current.slice(0,6))}</section></>}
 {page==='stock'&&<StockDesktop items={data.items} lots={lots} reservations={data.reservations} returns={data.returns} catalogs={{clients:data.clients,materials:data.materials,alloys:data.alloys,thicknesses:data.thicknesses}} onOpen={(item:any)=>open('detail',item)} onEntry={()=>open('entry')} onChanged={load}/>}

 {page==='cuts'&&<><section className="panel"><div className="panel-head"><div><h2>Importar informações do plano</h2><p>O XML ajuda na conferência. O percentual de resíduo não comprova um retalho aproveitável.</p></div><label className="secondary file-button"><FileCode2 size={17}/> Ler XML<input type="file" accept=".xml" onChange={e=>e.target.files?.[0]&&readXml(e.target.files[0])}/></label></div>{xml&&<div className="xml-summary"><strong>{xml.plan}</strong><span>{xml.client}</span><span>Material: {xml.material}</span><span>{xml.thickness} mm</span><span>Resíduo informado: {xml.waste}%</span><button className="text-button" onClick={()=>setPage('stock')}>Escolher material para reservar <ArrowRight size={15}/></button></div>}</section><section className="panel"><div className="panel-head"><div><h2>Planos reservados</h2><p>O corte é confirmado somente depois de executado.</p></div></div>{!held.length?<Empty icon={Scissors} title="Nenhum plano aguardando corte" text="Abra um material no estoque para reservar a quantidade de um plano." action={()=>setPage('stock')} actionText="Selecionar material"/>:<div className="card-list">{held.map(r=><div className="operation" key={r.id}><span className="round-icon"><Scissors size={21}/></span><div><h3>{r.plan}</h3><p>{lots[items[r.item_id]?.lot_id]?.client} · {r.quantity} chapa(s) · {items[r.item_id]?.material}</p><small>{r.expected?'Sobra prevista':'Sem sobra prevista'} · {r.destination==='return'?'Devolver':'Guardar'}</small></div><span className="badge amber-bg">Reservado</span>
<button
  type="button"
  className="secondary"
  disabled={busy}
  onClick={()=>cancelPlan(r)}
  style={{ color: '#b42318' }}
>
  Cancelar plano
</button>

<button
  className="secondary"
  onClick={()=>open('edit_reservation',r)}
>
  Editar OPs
</button>

<button
  className="primary"
  onClick={()=>open('cut',r)}
>
  Confirmar corte
</button>
</div>)}</div>}</section></>}
 {page==='returns'&&<section className="panel"><div className="panel-head"><div><h2>Sobras aguardando conferência</h2><p>O material só fica disponível depois da confirmação física. Prazo inicial: 24 horas corridas.</p></div></div>{!openReturns.length?<Empty icon={Check} title="Conferências em dia" text="Quando um corte com sobra prevista for confirmado, a pendência aparecerá aqui."/>:<div className="card-list">{openReturns.map(r=>{const it=items[r.item_id],res=data.reservations.find(x=>x.id===r.reservation_id);return <div className="operation" key={r.id}><span className="round-icon"><Undo2 size={21}/></span><div><h3>{res?.plan}</h3><p>{lots[it?.lot_id]?.client} · {it?.material} · {it?.thickness} mm</p><small>Conferir até {date(r.due)} · {r.destination==='return'?'DEVOLVER AO CLIENTE':'GUARDAR'}</small></div><span className={'badge '+(new Date(r.due).getTime()<Date.now()?'red-bg':'amber-bg')}>{r.status==='not_expected'?'Sem previsão':new Date(r.due).getTime()<Date.now()?'Atrasado':'A conferir'}</span><button className="secondary" onClick={()=>open('none',r)}>Sem sobra</button><button className="primary" onClick={()=>open('return',r)}>Receber sobra</button></div>})}</div>}</section>}
 {page==='shipping'&&<section className="panel"><div className="panel-head"><div><h2>Materiais para devolver ao cliente</h2><p>A devolução física fica registrada; emissão de NF depende da integração futura com o ERP.</p></div></div>{renderStock(current.filter(i=>i.destination==='return'))}</section>}
 {page==='history'&&<section className="panel"><div className="panel-head"><div><h2>Histórico de movimentações</h2><p>Usuário, data e vínculo com o material registrados a cada operação.</p></div></div>{!data.events.length?<Empty icon={History} title="Seu histórico começa na primeira entrada" text="As movimentações aparecerão aqui automaticamente."/>:<div className="timeline">{data.events.map(e=><div key={e.id}><span className="timeline-dot"/><div><strong>{e.description}</strong><p>{date(e.created)} · {e.actor}</p><small>Material {short(e.item_id)}</small></div></div>)}</div>}</section>}
 {page==='catalogs'&&<Catalogs data={data} onSaved={load}/>}
 {page==='settings'&&<section className="settings-grid"><Info title="Ambiente de validação" text="Esta versão tem um banco separado para testar o fluxo. Não sincroniza nem substitui a planilha em uso. Use dados de teste até a implantação com a TI."/><Info title="Banco de dados: PostgreSQL" text="O sistema grava em PostgreSQL. A integração com o ERP (por exemplo, via ODBC) e as regras de troca de dados ainda serão definidas e homologadas com a TI. Este ambiente não tem integração com o ERP."/><Info title="Etiquetas e impressora" text="A ficha gera uma etiqueta para impressão pelo navegador. Impressão direta, tamanho da etiqueta e comandos da impressora de etiquetas dependem da configuração da impressora. Reimprimir não cria outro registro."/><Info title="Retorno e conferência" text="Prazo inicial de 24 horas corridas após a confirmação do corte. O responsável confirma o retorno real ou justifica a ausência de sobra. Antes da operação real, validar prazo, perfis de acesso e rotina de expedição."/></section>}
 <footer>Estoque de Chapas · Controle de matéria-prima <span>Entrada → Reserva → Corte → Conferência → Destino</span></footer></div></main>
 {modal&&<div className="overlay" onClick={()=>{if(modal.type==='detail'&&!busy)setModal(null);}}><section className={'modal '+(['entry','return'].includes(modal.type)?'wide':'')} role="dialog" aria-modal="true" aria-labelledby="modal-title" onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();requestClose();}}}><div className="modal-head"><div><p className="eyebrow">CONTROLE DE MATERIAIS</p><h2 id="modal-title">{({entry:'Registrar entrada de material',reserve:'Reservar para um plano',edit_reservation:'Editar OPs do plano',cut:'Confirmar corte executado',return:'Receber sobra do corte',none:'Encerrar sem sobra aproveitável',ship:'Conferir devolução física',detail:'Ficha do material'} as Record<string,string>)[modal.type]}</h2></div><button type="button" className="icon" disabled={busy} onClick={requestClose} aria-label="Fechar"><X/></button></div>
 {error&&<div className="alert danger"><AlertCircle size={17}/>{error}</div>}
 {modal.type==='detail'?<Detail item={modal.item} lot={lots[modal.item.lot_id]} data={data} onReserve={()=>open('reserve',modal.item)} onShip={()=>open('ship',modal.item)} onPrint={()=>{setLabel({...modal.item,lot:lots[modal.item.lot_id]});setModal(null);}}/>:<form onSubmit={save}>
 {modal.type==='entry'&&<div className="reentry-panel"><label className="reentry-check"><input type="checkbox" checked={Boolean(form.isReentry)} onChange={e=>change('isReentry',e.target.checked)}/><span><strong>É uma reentrada de material?</strong><small>Marque quando esta chapa ou retalho for uma sobra de um plano já cortado.</small></span></label>{form.isReentry&&<div className="reentry-details"><Select label="Número do plano de corte" required value={form.returnId||''} onChange={(v:string)=>change('returnId',v)} options={[["","Selecione um plano com sobra pendente"],...selectableReturns.map(r=>[r.id,`${r.reservation.plan} · ${lots[r.parent.lot_id]?.client||'Cliente'} · ${r.parent.material} · ${r.parent.thickness} mm`])]}/>{selectedReturn?<div className="reentry-summary"><strong>Origem identificada</strong><p>Plano {selectedReturn.reservation.plan} · {lots[selectedReturn.parent.lot_id]?.client} · {selectedReturn.parent.material} / {selectedReturn.parent.alloy} · {format(selectedReturn.parent.thickness)} mm</p><small>NF {lots[selectedReturn.parent.lot_id]?.nf} · Sobra aguardando conferência. O sistema mantém o vínculo com a chapa original e encerra esta pendência quando a reentrada for salva.</small></div>:<p className="muted">{selectableReturns.length?'Selecione o plano de corte. Somente planos já cortados e com conferência pendente aparecem aqui.':'Nenhuma sobra pendente. Primeiro reserve um plano, confirme o corte e indique que há sobra.'}</p>}</div>}</div>}
 {modal.type==='entry'&&!form.isReentry&&<><h3 className="section-title">01 · Origem e documento</h3><div className="form-grid"><Select label="Cliente / proprietário" required value={form.clientId} onChange={(v:string)=>change('clientId',v)} options={[["","Selecione o proprietário"],...data.clients.filter(c=>c.active).sort((a,b)=>a.name.localeCompare(b.name,'pt-BR')).map(c=>[c.id,c.name])]}/><Field label="Número da NF" required value={form.nf} onChange={(v:string)=>change('nf',v)}/><Field label="Item da NF" required value={form.nfItem} onChange={(v:string)=>change('nfItem',v)}/><Field label="Data de entrada" type="date" required value={form.arrived} onChange={(v:string)=>change('arrived',v)}/><Field label="Relatório de entrada" value={form.report} onChange={(v:string)=>change('report',v)}/></div><h3 className="section-title">02 · Identificação do material</h3><div className="form-grid"><Select label="Material" required value={form.materialId} onChange={(v:string)=>change('materialId',v)} options={[["","Selecione o material"],...data.materials.filter(m=>m.active).map(m=>[m.id,m.name])]}/><Select label="Liga" required disabled={!form.materialId} value={form.alloyId} onChange={(v:string)=>change('alloyId',v)} options={[["",form.materialId?"Selecione a liga":"Escolha o material primeiro"],...data.alloys.filter(a=>a.active&&a.material_id===form.materialId).map(a=>[a.id,a.name])]}/><Select label="Espessura nominal · mm" required value={form.thicknessId} onChange={(v:string)=>change('thicknessId',v)} options={[["","Selecione a espessura"],...data.thicknesses.filter(t=>t.active).sort((a,b)=>a.value-b.value).map(t=>[t.id,Number(t.value).toLocaleString('pt-BR',{maximumFractionDigits:3})])]}/><p className="muted">Falta uma opção? Inclua em Cadastros. A espessura é a medida nominal padronizada.</p><Field label="Característica / acabamento" value={form.characteristic} onChange={(v:string)=>change('characteristic',v)} placeholder="Ex.: laminada a frio, decapada"/></div></>}
 {['entry','return'].includes(modal.type)&&<><h3 className="section-title">{modal.type==='entry'?(form.isReentry?'02':'03'):'01'} · Quantidade, formato e destino</h3><div className="form-grid"><Field label="Quantidade de peças iguais" type="number" required value={form.quantity} onChange={(v:string)=>change('quantity',v)} step="1"/><Field label="Localização física" required value={form.location} onChange={(v:string)=>change('location',v)} placeholder="Gaveta, ex.: A-03"/><Select label="Destino" value={form.destination} onChange={(v:string)=>change('destination',v)} options={[["store","GUARDAR"],["return","DEVOLVER AO CLIENTE"]]}/><div className="field"><span>Formato</span><div className="segmented"><button type="button" className={!shapeMode?'selected':''} onClick={()=>setShapeMode(false)}>Retangular</button><button type="button" className={shapeMode?'selected':''} onClick={()=>setShapeMode(true)}>Desenhar</button></div></div></div>{!shapeMode?<div className="form-grid"><Field label="Comprimento · mm" type="number" required value={form.width} onChange={(v:string)=>change('width',v)}/><Field label="Largura · mm" type="number" required value={form.height} onChange={(v:string)=>change('height',v)}/></div>:<div className="drawing"><div><ShapeView points={points} closed={closed}/><small>Origem (0, 0) · cotas em mm · deslocamentos relativos</small></div><div><Field label="Distância do próximo trecho · mm" value={distance} onChange={setDistance} placeholder="Ex.: 780"/><div className="arrows"><button type="button" onClick={()=>step(0,1)} aria-label="Subir"><ArrowUp/></button><button type="button" onClick={()=>step(-1,0)} aria-label="Esquerda"><ArrowLeft/></button><button type="button" onClick={()=>step(1,0)} aria-label="Direita"><ArrowRight/></button><button type="button" onClick={()=>step(0,-1)} aria-label="Descer"><ArrowDown/></button></div><button className="secondary full" type="button" onClick={closeContour}><Check size={16}/> Fechar contorno</button><button className="text-button" type="button" onClick={()=>closed?setClosed(false):setPoints(points.length>1?points.slice(0,-1):points)}><Undo2 size={15}/> Desfazer</button><button className="text-button" type="button" onClick={()=>{setPoints(EXAMPLE);setClosed(true);}}>Carregar exemplo 780 × 1200</button><small>{points.length} pontos · {closed?'Contorno fechado':'Em desenho'}</small></div></div>}<WeightPreview drawing={shapeMode} closed={closed} form={form} parent={modal.type==='return'?items[modal.item.item_id]:modal.type==='entry'&&form.isReentry?selectedReturn?.parent:null} points={shapeMode&&closed?points:[]}/></>}
 {modal.type==='reserve'&&<>
  <p className="muted">
    A quantidade fica indisponível para outros planos, mas permanece no estoque físico até o corte.
  </p>
  <div className="form-grid">
    <Field
      label="Plano de corte"
      required
      value={form.plan}
      onChange={(v:string)=>change('plan',v)}
      placeholder="CORTE_25_7144"
    />
    <Field
      label="Ordens de Produção (OPs)"
      value={form.productionOrders || ''}
      onChange={(v:string)=>change('productionOrders',v)}
      placeholder="Ex.: OP 1234, OP 1235, OP 1236"
    />
    <Field
      label="Quantidade de chapas"
      type="number"
      step="1"
      required
      value={form.quantity}
      onChange={(v:string)=>change('quantity',v)}
    />
    <Select
      label="Haverá sobra aproveitável?"
      value={form.expected?'yes':'no'}
      onChange={(v:string)=>change('expected',v==='yes')}
      options={[["yes","Sim, sobra prevista"],["no","Não prevista"]]}
    />
    <Select
      label="Destino da sobra"
      value={form.destination}
      onChange={(v:string)=>change('destination',v)}
      options={[["store","GUARDAR"],["return","DEVOLVER AO CLIENTE"]]}
    />
  </div>
</>}
{modal.type==='edit_reservation'&&<>
  <p className="muted">
    Atualize as Ordens de Produção deste plano sem alterar
    a quantidade de chapas empenhadas.
  </p>

  <div className="form-grid">
    <Field
      label="Plano de corte"
      value={form.plan || ''}
      onChange={()=>{}}
    />

    <Field
      label="Ordens de Produção (OPs)"
      value={form.productionOrders || ''}
      onChange={(v:string)=>change('productionOrders',v)}
      placeholder="Ex.: OP 1234, OP 1235"
    />
  </div>
</>}
 {modal.type==='cut'&&<><div className="callout"><Scissors/><div><strong>{modal.item.plan}</strong><p>Dar baixa em {modal.item.quantity} chapa(s) efetivamente cortadas. {modal.item.expected?'Uma pendência de sobra será aberta.':'Não há sobra prevista neste plano.'}</p></div></div><Field label="Conferido por" required value={form.confirmedBy} onChange={(v:string)=>change('confirmedBy',v)}/><p className="muted">Preenchido com o usuário identificado{sessao?.login?` (${sessao.login})`:''}; altere se outra pessoa conferiu. O histórico registra também quem confirmou nesta tela.</p><p className="muted">O horário registrado será o da confirmação, não o horário de término da máquina.</p></>}
 {modal.type==='none'&&<><p className="muted">Registre a justificativa para distinguir uma previsão incorreta de um retorno esquecido.</p><Field label="Justificativa" required value={form.note} onChange={(v:string)=>change('note',v)} placeholder="Ex.: sobra sem dimensão aproveitável"/></>}
 {modal.type==='ship'&&<><p className="muted">Esta ação registra a entrega física do material ao cliente. Não emite nem baixa documentos fiscais.</p><Field label="Referência da entrega / romaneio" required value={form.delivery} onChange={(v:string)=>change('delivery',v)}/></>}
 <div className="modal-footer"><button type="button" className="secondary" disabled={busy} onClick={requestClose}>Cancelar</button><button className="primary" disabled={busy} type="submit">{busy?'Registrando…':modal.type==='entry'?(form.isReentry?'Confirmar reentrada':'Salvar entrada'):modal.type==='reserve'?'Confirmar reserva':modal.type==='cut'?'Confirmar corte e baixa':modal.type==='return'?'Confirmar recebimento':'Confirmar'}</button></div></form>}
 </section></div>}
 {label&&<div className="overlay"><section className="modal label-modal" role="dialog" aria-modal="true"><div className="modal-head no-print"><h2>Etiqueta do material</h2><button className="icon" onClick={()=>setLabel(null)} aria-label="Fechar"><X/></button></div><div className="print-label"><strong>ESTOQUE DE CHAPAS · MATÉRIA-PRIMA</strong><div className="label-destination">{label.destination==='return'?'DEVOLVER AO CLIENTE':'GUARDAR'}</div><h3>{label.lot.client}</h3><p>{label.material} · {label.alloy} · {format(label.thickness)} mm</p><p>{format(label.width,0)} × {format(label.height,0)} mm · {format(unitWeight(label))} kg/un.</p><p>NF {label.lot.nf} · item {label.lot.nf_item} · Local: {label.location}</p><Barcode value={label.id}/><small>{label.id}</small><p>Lote de origem: {short(label.lot_id)}</p><LabelStatus key={label.id} itemId={label.id} onReplaced={load}/></div><p className="muted no-print">Etiqueta de validação pelo navegador. Ajuste a impressora de etiquetas e o tamanho antes do uso na operação. O código identifica este registro de material.</p><button className="primary no-print" onClick={()=>window.print()}><Printer size={17}/> Imprimir etiqueta</button></section></div>}
 </div>;
}
function Field({label,value,onChange,type='text',required=false,placeholder='',step='any'}:any){return <label className="field"><span>{label}{required&&<b> *</b>}</span><input type={type} value={value??''} required={required} step={step} min={type==='number'?(step==='1'?'1':'0.001'):undefined} placeholder={placeholder} onChange={e=>onChange(e.target.value)}/></label>;}
function Select({label,value,onChange,options,required=false,disabled=false}:any){return <label className="field"><span>{label}{required&&<b> *</b>}</span><select required={required} disabled={disabled} value={value} onChange={e=>onChange(e.target.value)}>{options.map(([v,l]:any)=><option key={v} value={v}>{l}</option>)}</select></label>;}
function Metric({label,value,unit,icon:Icon,note,warning}:any){return <article className={'metric '+(warning?'warn':'')}><div><span>{label}</span><Icon size={19}/></div><strong>{value}<em>{unit}</em></strong><p>{note}</p></article>;}
function Empty({icon:Icon,title,text,action,actionText}:any){return <div className="empty"><span className="empty-icon"><Icon size={27}/></span><h3>{title}</h3><p>{text}</p>{action&&<button className="secondary" onClick={action}>{actionText}<ArrowRight size={15}/></button>}</div>;}
function Info({title,text}:any){return <article className="panel info"><h2>{title}</h2><p>{text}</p></article>;}
function WeightPreview({form,parent,points,drawing,closed}:any){if(drawing&&!closed)return <p className="muted">Feche o contorno para calcular a área e o peso do retalho.</p>;try{const g=shape(points,Number(form.width),Number(form.height)),kg=unitWeight({...form,...parent,area:g.area});return <div className="weight-preview"><span>Área real <strong>{format(g.area/1e6,4)} m²</strong></span><span>Peso calculado por peça <strong>{format(kg)} kg</strong></span><span>Total da entrada <strong>{format(kg*Number(form.quantity))} kg</strong></span></div>;}catch{return <p className="muted">Complete as medidas para calcular o peso.</p>;}}
function Detail({item:i,lot:l,data,onReserve,onShip,onPrint}:any){
 let ps=[];try{ps=JSON.parse(i.points);}catch{}
 // Mesma regra da tabela do estoque: canceladas ficam só no histórico de eventos (abaixo).
 const rvs=data.reservations.filter((r:any)=>r.item_id===i.id&&showsPlan(r));
 const origin=i.parent_id?data.items.find((x:any)=>x.id===i.parent_id):null;
 const linkedReturn=i.return_id?data.returns.find((r:any)=>r.id===i.return_id):null;
 const originPlan=linkedReturn?data.reservations.find((r:any)=>r.id===linkedReturn.reservation_id):null;
 const children=data.items.filter((x:any)=>x.parent_id===i.id);
 const events=data.events.filter((e:any)=>e.item_id===i.id||e.item_id===i.parent_id).sort((a:any,b:any)=>String(b.created).localeCompare(String(a.created)));
 const statusName=(r:any)=>r.status==='reserved'?'Reservado':r.status==='cut'?'Corte confirmado':r.status;
 const usage=usageDateFor(i,data.reservations);
 const[hist,setHist]=useState(false);
 return <>
 <div className="detail-hero"><ShapeView points={ps.length?ps:[[0,0],[i.width,0],[i.width,i.height],[0,i.height]]}/><div><span className="tag">{i.kind==='remnant'?'RETALHO':'CHAPA'} · {short(i.id)}</span><h3>{i.material} · {i.alloy}</h3><p>{format(i.thickness)} × {format(i.width,0)} × {format(i.height,0)} mm</p><p>{format(unitWeight(i))} kg por peça · {i.quantity} físicas</p><strong>{i.quantity-i.reserved} disponíveis · {i.reserved} reservadas</strong></div></div>
 <dl className="details"><div><dt>Proprietário</dt><dd>{l?.client} · {l?.owner==='client'?'Cliente':'Empresa'}</dd></div><div><dt>Documento de origem</dt><dd>NF {l?.nf} · item {l?.nf_item}</dd></div><div><dt>Relatório de entrada</dt><dd>{l?.report||'Não informado'}</dd></div><div><dt>Data do recebimento</dt><dd>{l?.arrived||'—'}</dd></div><div><dt>Característica</dt><dd>{i.characteristic||'Não informada'}</dd></div><div><dt>Data de utilização (N)</dt><dd>{usage.date?usage.date.split('-').reverse().join('/')+(usage.source==='registrada'?'':' (pelo registro do corte)'):'Sem corte registrado'}</dd></div><div><dt>ID completo da chapa</dt><dd className="trace-id">{i.id}</dd></div><div><dt>ID do lote</dt><dd className="trace-id">{i.lot_id}</dd></div><div><dt>Localização / destino</dt><dd>{i.location} · {i.destination==='return'?'DEVOLVER AO CLIENTE':'GUARDAR'}</dd></div><div><dt>Quantidade original do lote</dt><dd>{l?.initial_qty} peça(s)</dd></div>{origin&&<div><dt>Chapa de origem</dt><dd className="trace-id">{origin.id}</dd></div>}{originPlan&&<div><dt>Plano que originou a reentrada</dt><dd>{originPlan.plan}</dd></div>}</dl>
 <div className="traceability-section"><h3>Rastreabilidade do material</h3><p>Vínculos disponíveis no histórico local: planos, cortes, reentradas e movimentações.</p>
 {rvs.length>0&&<div className="trace-row"><strong>Planos associados</strong>{rvs.map((r:any)=><span key={r.id}>{r.plan} · {statusName(r)} · {r.quantity} peça(s) {r.cut_at?'· Corte '+date(r.cut_at):''}</span>)}</div>}
 {children.length>0&&<div className="trace-row"><strong>Retalhos derivados desta chapa</strong>{children.map((x:any)=><span key={x.id}>{x.id} · {x.location} · {format(unitWeight(x)*x.quantity)} kg</span>)}</div>}
 {events.length>0?<div className="trace-events">{events.map((e:any)=><div key={e.id}><strong>{e.description}</strong><small>{date(e.created)} · {e.actor} · {e.type}</small></div>)}</div>:<p className="trace-muted">Não há movimentações detalhadas disponíveis para este registro.</p>}
 </div>
 <LabelStatus key={i.id} itemId={i.id} printLine={false}/>
 {hist&&<HistoryDialog item={i} column={null} onClose={()=>setHist(false)}/>}
 <div className="modal-footer"><button className="secondary" onClick={()=>setHist(true)}><History size={17}/> Histórico de edições</button><button className="secondary" onClick={onPrint}><Printer size={17}/> Etiqueta</button>{i.destination==='return'&&i.status==='stored'&&<button className="secondary" disabled={i.reserved>0} onClick={onShip}>Registrar devolução</button>}<button className="primary" disabled={i.status!=='stored'||i.quantity-i.reserved<1||i.destination!=='store'} onClick={onReserve}>Reservar para corte</button></div></>;
}
function Barcode({value}:any){const map:Record<string,string>={'0':'nnnwwnwnn','1':'wnnwnnnnw','2':'nnwwnnnnw','3':'wnwwnnnnn','4':'nnnwwnnnw','5':'wnnwwnnnn','6':'nnwwwnnnn','7':'nnnwnnwnw','8':'wnnwnnwnn','9':'nnwwnnwnn',A:'wnnnnwnnw',B:'nnwnnwnnw',C:'wnwnnwnnn',D:'nnnnwwnnw',E:'wnnnwwnnn',F:'nnwnwwnnn','*':'nwnnwnwnn'};let x=10;const bars:any[]=[];for(const c of '*'+value+'*'){const p=map[c];if(!p)return null;[...p].forEach((v,j)=>{const w=v==='w'?3:1;if(j%2===0)bars.push(<rect key={x} x={x} y="0" width={w} height="48"/>);x+=w;});x+=1;}return <svg className="barcode" viewBox={`0 0 ${x+10} 48`} role="img" aria-label={'Código de barras '+value}>{bars}</svg>;}
