import type {Point} from './core';
export function dimensions(points:Point[],closed=true){
 if(points.length<2)return [];
 const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]);const scale=Math.max(Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys),100);
 const area=points.reduce((s,a,i)=>{const b=points[(i+1)%points.length];return s+a[0]*b[1]-b[0]*a[1];},0);const side=closed&&area<0?-1:1;
 return points.slice(0,closed?points.length:points.length-1).flatMap((a,i)=>{const b=points[(i+1)%points.length],dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy);if(!length)return [];const offset=Math.max(scale*.0425,Math.min(scale*.075,length*.25)),nx=side*dy/length,ny=-side*dx/length;return[{a,b,length,da:[a[0]+nx*offset,a[1]+ny*offset] as Point,db:[b[0]+nx*offset,b[1]+ny*offset] as Point}];});
}
export default function ShapeView({points,closed=true}: {points:Point[],closed?:boolean}){
 if(!points.length)return null;
 const xs=points.map(p=>p[0]),ys=points.map(p=>p[1]),minX=Math.min(...xs),minY=Math.min(...ys),w=Math.max(...xs)-minX||100,h=Math.max(...ys)-minY||100,s=Math.max(w,h),pad=s*.19,font=s/20,stroke=s/420;
 const screen=(p:Point):Point=>[p[0],2*minY+h-p[1]];const screenPoints=points.map(screen).map(p=>p.join(',')).join(' ');const dims=dimensions(points,closed);
 return <svg className="shape-svg dimensioned" viewBox={`${minX-pad} ${minY-pad} ${w+pad*2} ${h+pad*2}`} role="img" aria-label="Contorno do retalho com cotas em milímetros">
 {closed?<polygon points={screenPoints} fill="#d8eaa8" stroke="#345735" strokeWidth={s/180}/>:<polyline points={screenPoints} fill="none" stroke="#345735" strokeWidth={s/180}/>}
 {dims.map((d,i)=>{const a=screen(d.a),b=screen(d.b),da=screen(d.da),db=screen(d.db),dx=db[0]-da[0],dy=db[1]-da[1],len=Math.hypot(dx,dy),ux=dx/len,uy=dy/len,tick=s*.012,cx=(da[0]+db[0])/2,cy=(da[1]+db[1])/2,angle=Math.abs(dy)>Math.abs(dx)?-90:0,label=d.length.toLocaleString('pt-BR',{maximumFractionDigits:2}),textWidth=label.length*font*.62+font*.5;
 return <g key={i} className="dimension"><title>{`Trecho ${i+1}: ${label} mm`}</title><g stroke="#62715e" strokeWidth={stroke} fill="none"><line x1={a[0]} y1={a[1]} x2={da[0]} y2={da[1]}/><line x1={b[0]} y1={b[1]} x2={db[0]} y2={db[1]}/><line x1={da[0]} y1={da[1]} x2={db[0]} y2={db[1]}/>{[da,db].map((p,j)=><line key={j} x1={p[0]-(ux-uy)*tick} y1={p[1]-(uy+ux)*tick} x2={p[0]+(ux-uy)*tick} y2={p[1]+(uy+ux)*tick}/>)}</g><g transform={`translate(${cx} ${cy}) rotate(${angle})`}><rect x={-textWidth/2} y={-font*.64} width={textWidth} height={font*1.28} rx={font*.15} fill="#f6f8f0"/><text textAnchor="middle" dominantBaseline="central" fontSize={font} fontFamily="Arial, sans-serif" fill="#29402d">{label}</text></g></g>})}
 <circle cx={screen(points[0])[0]} cy={screen(points[0])[1]} r={s/70} fill="#d8812e"/>
 </svg>;
}
