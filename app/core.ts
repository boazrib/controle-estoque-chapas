export type Point=[number,number];
export const DENSITY:Record<string,number>={'Aço carbono':7.88,'Aço inox':8,'Alumínio':2.7,'Cobre':8.96,'Latão':8.73};
export function shape(points:Point[],width:number,height:number){
 if(!points.length){if(!(Number.isFinite(width)&&Number.isFinite(height)&&width>0&&height>0))throw Error('Informe as duas medidas.');return{area:width*height,width,height};}
 if(points.length<3||points.length>200||points.some(p=>p.length!==2||p.some(n=>!Number.isFinite(n))))throw Error('Contorno inválido.');
 const cross=(a:Point,b:Point,c:Point)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
 const on=(a:Point,b:Point,c:Point)=>Math.min(a[0],b[0])<=c[0]&&c[0]<=Math.max(a[0],b[0])&&Math.min(a[1],b[1])<=c[1]&&c[1]<=Math.max(a[1],b[1]);
 let sum=0;for(let i=0;i<points.length;i++){const a=points[i],b=points[(i+1)%points.length];if(a[0]===b[0]&&a[1]===b[1])throw Error('Há um trecho com comprimento zero.');sum+=a[0]*b[1]-b[0]*a[1];for(let j=i+1;j<points.length;j++){if(j===i+1||(i===0&&j===points.length-1))continue;const c=points[j],d=points[(j+1)%points.length],x=cross(a,b,c),y=cross(a,b,d),z=cross(c,d,a),t=cross(c,d,b);if((x*y<0&&z*t<0)||(x===0&&on(a,b,c))||(y===0&&on(a,b,d))||(z===0&&on(c,d,a))||(t===0&&on(c,d,b)))throw Error('O contorno se cruza. Confira as medidas.');}}
 const area=Math.abs(sum)/2;if(area<=0)throw Error('O contorno não possui área.');return {area,width:Math.max(...points.map(p=>p[0]))-Math.min(...points.map(p=>p[0])),height:Math.max(...points.map(p=>p[1]))-Math.min(...points.map(p=>p[1]))};
}
export function unitWeight(item:any){return item.area*item.thickness*(item.density??DENSITY[item.material]??0)/1e6;}
// Planos mostrados nas telas (tabela do estoque e ficha da chapa): reservas ativas e cortadas. Canceladas ficam só no
// histórico de eventos.
export const showsPlan=(reservation:any)=>reservation?.status==='reserved'||reservation?.status==='cut';
// Gavetas existentes: A-01 a A-20, B-01 a B-12, C-01 a C-04 (padrão letra-hífen-dois dígitos).
export const DRAWERS:Record<string,number>={A:20,B:12,C:4};
export const DRAWER_LIMIT_KG=2000;
const pad2=(n:number)=>String(n).padStart(2,'0');
export function parseDrawer(raw:unknown):{code:string}|{error:string}{
 const text=String(raw??'').trim(),m=/^([A-Z])\s*-?\s*0*(\d{1,3})$/.exec(text.toUpperCase());
 if(!m)return{error:`Localização "${text}" fora do padrão de gaveta. Use, por exemplo, A-03.`};
 const letter=m[1],n=Number(m[2]),max=DRAWERS[letter];
 if(!max)return{error:`Não existe gaveta com a letra ${letter}. Use A-01 a A-20, B-01 a B-12 ou C-01 a C-04.`};
 if(n<1||n>max)return{error:`A gaveta ${letter}-${pad2(n)} não existe. A letra ${letter} vai de ${letter}-01 a ${letter}-${pad2(max)}.`};
 return{code:`${letter}-${pad2(n)}`};
}
// Chave de agrupamento por gaveta; locais fora do padrão só têm espaços e caixa padronizados.
export function drawerKey(raw:unknown){const p=parseDrawer(raw);return 'code' in p?p.code:String(raw??'').trim().replace(/\s+/g,' ').toUpperCase();}
export const EXAMPLE:Point[]=[[0,0],[780,0],[780,250],[580,250],[580,600],[230,600],[230,1200],[0,1200]];
