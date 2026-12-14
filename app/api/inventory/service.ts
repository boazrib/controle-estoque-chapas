// Regras de gravação e leitura do estoque, separadas de route.ts (Fase 2B) para funcionar igual em
// SQLite e PostgreSQL e para poderem ser testadas sem o servidor Next.
// Proteção contra concorrência, portátil entre os dois bancos: cada operação que muda um estado
// faz um UPDATE com a condição completa no WHERE e exige .expect(1). Se outra operação chegou antes,
// o UPDATE não altera nenhuma linha e o lote inteiro é desfeito (nada fica gravado pela metade).
// O evento leva um operation_id único (cut:<reserva>, cancel:<reserva>, return:<devolução>, ship:<item>),
// que impede o mesmo desfecho de ser registrado duas vezes.
import {shape, DENSITY} from '../../core';
import {catalogMutation, resolveEntryCatalogs} from '../../catalog-service';
import {dateInSaoPaulo} from '../../edit-rules';
import {EDIT_ACTIONS, editMutation} from './edit-service';

export type InventoryUser = {userId: string; email: string};
// Relógio das operações. Só os testes automatizados o trocam (datas de corte em dias diferentes, virada do dia).
export const clock = {now: () => new Date()};
const uid = () => crypto.randomUUID().replaceAll('-', '').toUpperCase();
const text = (v: any) => String(v ?? '').trim().slice(0, 300);
function positive(v: any, name: string, whole = false) { const n = Number(v); if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw Error(name + ' inválida.'); return n; }

const TABLES = ['lots', 'items', 'reservations', 'returns', 'events', 'catalog_clients', 'catalog_materials', 'catalog_alloys', 'catalog_thicknesses'];
const PUBLIC_NAMES = ['lots', 'items', 'reservations', 'returns', 'events', 'clients', 'materials', 'alloys', 'thicknesses'];

export async function readInventory(d: any) {
  // Um único retrato do banco para as 9 tabelas (no PostgreSQL, consultas paralelas em conexões
  // diferentes podiam mostrar uma gravação pela metade).
  const data = await d.snapshot(TABLES.map(n => d.prepare('SELECT * FROM ' + n + ' ORDER BY created DESC')));
  return Object.fromEntries(TABLES.map((_, i) => [PUBLIC_NAMES[i], data[i].results]));
}

// Falhas do servidor PostgreSQL (não do dado): tempo limite (57014) e conexão perdida/recusada.
const DB_TIMEOUT = 'O banco de dados demorou a responder e a operação foi cancelada; nada foi gravado. Tente salvar novamente.';
const DB_CONNECTION = 'Falha de comunicação com o banco de dados. Atualize a tela e confira se a operação foi registrada antes de salvar novamente.';
function databaseFailure(e: any): string | null {
  const code = String(e?.code ?? ''), msg = String(e?.message ?? '');
  if (code === '57014') return DB_TIMEOUT;
  if (/^(08|57P)/.test(code) || /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND)$/.test(code)
    || /Connection terminated|connection timeout|terminating connection/i.test(msg)) return DB_CONNECTION;
  return null;
}

// Mensagem mostrada ao usuário quando a gravação é recusada.
export const AUDIT_UNAVAILABLE = 'O histórico de edições ainda não está disponível neste banco (atualização 0003 pendente). Nada foi gravado.';
export const isMissingAuditTable = (e: any) => /item_changes/.test(String(e?.message ?? '')) && (e?.code === '42P01' || /does not exist|no such table/i.test(String(e?.message ?? '')));
export function friendlyError(e: any) {
  const msg = String(e?.message ?? e), failure = databaseFailure(e);
  return failure ? failure
    : isMissingAuditTable(e) ? AUDIT_UNAVAILABLE
    : /catalog_.*(name_key|value)|UNIQUE constraint failed: catalog_/i.test(msg) ? 'Já existe um cadastro com esse nome ou medida. Confira também os inativos.'
    : msg.includes('CONSTRAINT') ? 'O registro mudou ou esta operação já foi concluída. Atualize e confira.' : msg;
}

export async function applyOperation(d: any, user: InventoryUser, raw: any): Promise<{ok: true; repeated?: true; itemId?: string}> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Dados inválidos.');
  const p = raw as Record<string, any>, time = clock.now().toISOString(), op = text(p.operationId), type = text(p.action);
  if (!op) throw Error('Identificador da operação ausente.');
  if (await d.prepare('SELECT id FROM events WHERE operation_id=?').bind(op).first()) return {ok: true, repeated: true};
  const actor = user.email || user.userId;
  const batch: any[] = [];
  let id = text(p.itemId), description = '', eventOp = op;

  if (type === 'catalog_save' || type === 'catalog_toggle') {
    const c = await catalogMutation(d, p, time); batch.push(...c.statements); description = c.description; id = '';
  } else if (type === 'entry') {
    Object.assign(p, await resolveEntryCatalogs(d, p)); p.kind = p.points?.length ? 'remnant' : 'sheet';
    for (const k of ['client', 'nf', 'nfItem', 'location', 'alloy', 'arrived']) if (!text(p[k])) throw Error('Preencha os campos obrigatórios.');
    if (!['company', 'client'].includes(p.owner) || !['store', 'return'].includes(p.destination)) throw Error('Material, proprietário ou destino inválido.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.arrived) || !Number.isFinite(Date.parse(p.arrived))) throw Error('Data de entrada inválida.');
    const g = shape(p.points || [], Number(p.width), Number(p.height)), qty = positive(p.quantity, 'Quantidade', true), th = positive(p.thickness, 'Espessura'), lot = uid(); id = uid();
    batch.push(d.prepare('INSERT INTO lots(id,client,owner,nf,nf_item,report,arrived,initial_qty,created) VALUES(?,?,?,?,?,?,?,?,?)').bind(lot, text(p.client), p.owner, text(p.nf), text(p.nfItem), text(p.report), p.arrived, qty, time));
    batch.push(d.prepare('INSERT INTO items(id,lot_id,kind,characteristic,usage_date,material,alloy,thickness,density,width,height,area,points,quantity,reserved,location,destination,status,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)').bind(id, lot, p.kind === 'remnant' ? 'remnant' : 'sheet', text(p.characteristic), null, p.material, text(p.alloy), th, p.density, g.width, g.height, g.area, JSON.stringify(p.points || []), qty, text(p.location), p.destination, 'stored', time));
    description = `Entrada de ${qty} chapa(s) · ${text(p.client)} · NF ${text(p.nf)}`;
  } else if (type === 'reserve') {
    const it: any = await d.prepare('SELECT * FROM items WHERE id=?').bind(id).first(), q = positive(p.quantity, 'Quantidade', true);
    if (!it || it.status !== 'stored' || it.destination !== 'store' || it.quantity - it.reserved < q) throw Error('Saldo indisponível. Atualize o estoque.');
    if (!text(p.plan) || !['store', 'return'].includes(p.destination)) throw Error('Informe o plano e o destino da sobra.');
    // O saldo é conferido de novo no próprio UPDATE (vale mesmo se outra reserva entrou depois da leitura acima).
    batch.push(d.prepare("UPDATE items SET reserved=reserved+? WHERE id=? AND status='stored' AND destination='store' AND quantity-reserved>=?").bind(q, id, q).expect(1));
    batch.push(d.prepare('INSERT INTO reservations(id,item_id,plan,production_orders,quantity,expected,destination,status,created) VALUES(?,?,?,?,?,?,?,?,?)').bind(uid(), id, text(p.plan), text(p.productionOrders), q, p.expected ? 1 : 0, p.destination, 'reserved', time));
    description = `Reserva de ${q} chapa(s) · plano ${text(p.plan)}`;
  } else if (type === 'edit_reservation') {
    const reservationId = text(p.reservationId);
    const r: any = await d.prepare('SELECT * FROM reservations WHERE id=?').bind(reservationId).first();
    if (!r || r.status !== 'reserved') throw Error('Reserva não encontrada ou corte já confirmado.');
    id = r.item_id;
    batch.push(d.prepare("UPDATE reservations SET production_orders=? WHERE id=? AND status='reserved'").bind(text(p.productionOrders), reservationId).expect(1));
    description = `OPs atualizadas no plano ${r.plan}`;
  } else if (type === 'cancel_reservation') {
    const reservationId = text(p.reservationId);
    const r: any = await d.prepare('SELECT * FROM reservations WHERE id=?').bind(reservationId).first();
    if (!r || r.status !== 'reserved') throw Error('Reserva não encontrada ou plano já finalizado.');
    id = r.item_id; eventOp = 'cancel:' + reservationId;
    description = `Plano ${r.plan} cancelado - ${r.quantity} chapa(s) liberada(s)`;
    // Ordem fixa de bloqueio em todas as operações: reserva, depois item.
    batch.push(d.prepare("UPDATE reservations SET status='cancelled' WHERE id=? AND item_id=? AND status='reserved'").bind(reservationId, id).expect(1));
    batch.push(d.prepare("UPDATE items SET reserved=reserved-? WHERE id=? AND status='stored' AND reserved>=?").bind(r.quantity, id, r.quantity).expect(1));
  } else if (type === 'cut') {
    const r: any = await d.prepare('SELECT * FROM reservations WHERE id=?').bind(text(p.reservationId)).first();
    if (!r || r.status !== 'reserved') throw Error('Plano já confirmado ou não reservado.');
    if (!text(p.confirmedBy)) throw Error('Informe quem conferiu o corte.');
    id = r.item_id; eventOp = 'cut:' + r.id;
    description = `Corte confirmado - ${r.plan} - conferido por ${text(p.confirmedBy)}`;
    batch.push(d.prepare("UPDATE reservations SET status='cut', cut_at=?, confirmed_by=? WHERE id=? AND item_id=? AND status='reserved'").bind(time, text(p.confirmedBy), r.id, id).expect(1));
    // Data de utilização (N): a data real desta confirmação (Brasília); com vários cortes, fica a do mais recente.
    batch.push(d.prepare("UPDATE items SET quantity=quantity-?, reserved=reserved-?, usage_date=? WHERE id=? AND status='stored' AND quantity>=? AND reserved>=?").bind(r.quantity, r.quantity, dateInSaoPaulo(time), id, r.quantity, r.quantity).expect(1));
    batch.push(d.prepare('INSERT INTO returns(id,reservation_id,item_id,destination,due,status,created) VALUES(?,?,?,?,?,?,?)').bind(r.id, r.id, id, r.destination, new Date(Date.now() + 86400000).toISOString(), r.expected ? 'pending' : 'not_expected', time));
  } else if (type === 'receive_return' || type === 'no_return') {
    const r: any = await d.prepare('SELECT * FROM returns WHERE id=?').bind(text(p.returnId)).first();
    if (!r || !['pending', 'not_expected'].includes(r.status)) throw Error('Conferência já concluída.');
    const parent: any = await d.prepare('SELECT * FROM items WHERE id=?').bind(r.item_id).first(); id = parent.id; eventOp = 'return:' + text(p.returnId);
    batch.push(d.prepare("UPDATE returns SET status=?,resolved=?,note=? WHERE id=? AND status IN ('pending','not_expected')").bind(type === 'receive_return' ? 'received' : 'none', time, text(p.note), r.id).expect(1));
    if (type === 'receive_return') {
      const g = shape(p.points || [], Number(p.width), Number(p.height)), q = positive(p.quantity, 'Quantidade', true);
      if (!text(p.location) || !['store', 'return'].includes(p.destination)) throw Error('Informe localização e destino.');
      const reservation: any = await d.prepare('SELECT quantity FROM reservations WHERE id=?').bind(r.reservation_id).first();
      if (g.area * q > parent.area * reservation.quantity + 0.001) throw Error('A área total da sobra não pode superar a área das chapas cortadas.');
      id = uid();
      batch.push(d.prepare('INSERT INTO items(id,lot_id,parent_id,return_id,kind,characteristic,usage_date,material,alloy,thickness,density,width,height,area,points,quantity,reserved,location,destination,status,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)').bind(id, parent.lot_id, parent.id, r.id, 'remnant', parent.characteristic || '', null, parent.material, parent.alloy, parent.thickness, parent.density ?? DENSITY[parent.material], g.width, g.height, g.area, JSON.stringify(p.points || []), q, text(p.location), p.destination, 'stored', time));
      description = 'Sobra conferida · vínculo com chapa e NF preservado';
    } else { if (!text(p.note)) throw Error('Informe a justificativa.'); description = 'Sem sobra aproveitável · ' + text(p.note); }
  } else if (type === 'ship') {
    const it: any = await d.prepare('SELECT * FROM items WHERE id=?').bind(id).first();
    if (!it || it.status !== 'stored' || it.destination !== 'return' || it.reserved > 0 || it.quantity <= 0) throw Error('Material não liberado para devolução.');
    if (!text(p.delivery)) throw Error('Informe a entrega.');
    eventOp = 'ship:' + id;
    batch.push(d.prepare("UPDATE items SET status='returned' WHERE id=? AND status='stored' AND destination='return' AND reserved=0 AND quantity>0").bind(id).expect(1));
    description = 'Devolução física · entrega ' + text(p.delivery) + ' · sem emissão fiscal';
  } else if (EDIT_ACTIONS.has(type)) {
    // Planilha do estoque: edição de células, ajuste de inventário, correção administrativa e troca de etiqueta.
    const m = await editMutation(d, type, p, time, actor, op);
    batch.push(...m.statements); description = m.description; id = m.itemId;
  } else throw Error('Operação inválida.');

  batch.push(d.prepare('INSERT INTO events(id,operation_id,item_id,type,description,actor,created) VALUES(?,?,?,?,?,?,?)').bind(uid(), eventOp, id, type, description, actor, time));
  await d.batch(batch);
  return {ok: true, itemId: id};
}
