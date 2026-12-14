// Auditoria de integridade do banco PostgreSQL do Estoque de Chapas — SOMENTE LEITURA.
// Roda tudo numa única transação READ ONLY (um só retrato do banco; o servidor recusa qualquer gravação).
// Pode ser usada no servidor a qualquer momento: antes/depois da migração e na rotina.
// Uso: $env:DATABASE_URL = 'postgresql://<usuário>:<senha>@127.0.0.1:5432/estoque_chapas'
//      npm.cmd run pg:auditoria [-- --relatorio C:\caminho\auditoria.json]
// Saída: 0 = nenhuma violação; 2 = há violações (listadas com até 20 exemplos cada). Nada é corrigido.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { abrirPg, destinoSeguro } from './conexao.mjs';

// Cada verificação devolve as linhas que VIOLAM a regra (esperado: nenhuma).
export const VERIFICACOES = [
  ['quantidades', 'físico ≥ reservado ≥ 0',
    `SELECT id FROM items WHERE NOT (quantity >= reserved AND reserved >= 0)`],
  ['reservado_x_reservas', 'items.reserved = soma das reservas ativas do item',
    `SELECT i.id, i.reserved, COALESCE(sum(r.quantity), 0) AS ativas FROM items i
       LEFT JOIN reservations r ON r.item_id = i.id AND r.status = 'reserved'
      GROUP BY i.id, i.reserved HAVING i.reserved <> COALESCE(sum(r.quantity), 0)`],
  ['reserva_em_item_indisponivel', 'só item guardado, para estoque, recebe reserva ativa',
    `SELECT r.id FROM reservations r JOIN items i ON i.id = r.item_id
      WHERE r.status = 'reserved' AND (i.status <> 'stored' OR i.destination <> 'store')`],
  ['reserva_cortada', 'reserva cortada: data, conferente, 1 devolução e 1 evento cut:<id>, sem cancelamento',
    `SELECT r.id FROM reservations r WHERE r.status = 'cut' AND (r.cut_at IS NULL OR COALESCE(r.confirmed_by, '') = ''
        OR (SELECT count(*) FROM returns t WHERE t.reservation_id = r.id) <> 1
        OR (SELECT count(*) FROM events e WHERE e.operation_id = 'cut:' || r.id) <> 1
        OR EXISTS (SELECT 1 FROM events e WHERE e.operation_id = 'cancel:' || r.id))`],
  ['reserva_cancelada', 'reserva cancelada: 1 evento cancel:<id>, sem corte e sem devolução',
    `SELECT r.id FROM reservations r WHERE r.status = 'cancelled' AND (r.cut_at IS NOT NULL
        OR (SELECT count(*) FROM events e WHERE e.operation_id = 'cancel:' || r.id) <> 1
        OR EXISTS (SELECT 1 FROM events e WHERE e.operation_id = 'cut:' || r.id)
        OR EXISTS (SELECT 1 FROM returns t WHERE t.reservation_id = r.id))`],
  ['reserva_ativa_com_desfecho', 'reserva ativa não tem corte, cancelamento nem devolução registrados',
    `SELECT r.id FROM reservations r WHERE r.status = 'reserved' AND (r.cut_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM events e WHERE e.operation_id IN ('cut:' || r.id, 'cancel:' || r.id))
        OR EXISTS (SELECT 1 FROM returns t WHERE t.reservation_id = r.id))`],
  ['reserva_sem_plano', 'toda reserva tem plano de corte',
    `SELECT id FROM reservations WHERE btrim(plan) = ''`],
  ['devolucao_x_retalho', 'devolução recebida tem exatamente 1 retalho; as demais, nenhum',
    `SELECT t.id, t.status, (SELECT count(*) FROM items i WHERE i.return_id = t.id) AS retalhos FROM returns t
      WHERE (SELECT count(*) FROM items i WHERE i.return_id = t.id) <> CASE WHEN t.status = 'received' THEN 1 ELSE 0 END`],
  ['devolucao_conferida_sem_evento', 'devolução conferida (received/none) tem 1 evento return:<id>; pendente, nenhum',
    `SELECT t.id FROM returns t WHERE (SELECT count(*) FROM events e WHERE e.operation_id = 'return:' || t.id)
        <> CASE WHEN t.status IN ('received', 'none') THEN 1 ELSE 0 END`],
  ['retalho_rastreio', 'retalho: chapa-mãe existe, mesmo lote (NF), mesma matéria-prima e espessura',
    `SELECT s.id FROM items s LEFT JOIN items m ON m.id = s.parent_id
      WHERE s.parent_id IS NOT NULL AND (m.id IS NULL OR s.lot_id <> m.lot_id OR s.material <> m.material OR s.thickness <> m.thickness)`],
  ['retalho_area', 'área total do retalho ≤ área das chapas cortadas na reserva',
    `SELECT s.id FROM items s JOIN returns t ON t.id = s.return_id JOIN reservations r ON r.id = t.reservation_id JOIN items m ON m.id = s.parent_id
      WHERE s.area * (s.quantity + COALESCE((SELECT sum(x.quantity) FROM reservations x WHERE x.item_id = s.id AND x.status = 'cut'), 0))
            > m.area * r.quantity + 0.001`],
  ['conciliacao_entrada', 'chapa de entrada: físico atual + total cortado = quantidade inicial do lote',
    `SELECT i.id, l.initial_qty, i.quantity, COALESCE(sum(r.quantity), 0) AS cortado FROM items i JOIN lots l ON l.id = i.lot_id
       LEFT JOIN reservations r ON r.item_id = i.id AND r.status = 'cut'
      WHERE i.parent_id IS NULL GROUP BY i.id, l.initial_qty, i.quantity
     HAVING i.quantity + COALESCE(sum(r.quantity), 0) <> l.initial_qty`],
  ['devolvido_fisicamente', 'item devolvido: destino devolução, sem reserva e com 1 evento ship:<id>',
    `SELECT i.id FROM items i WHERE i.status = 'returned' AND (i.destination <> 'return' OR i.reserved <> 0
        OR (SELECT count(*) FROM events e WHERE e.operation_id = 'ship:' || i.id) <> 1)`],
  ['evento_ship_sem_devolucao', 'evento ship:<id> só para item devolvido',
    `SELECT e.operation_id FROM events e LEFT JOIN items i ON 'ship:' || i.id = e.operation_id
      WHERE e.operation_id LIKE 'ship:%' AND (i.id IS NULL OR i.status <> 'returned')`],
  ['operation_id_repetido', 'operation_id único (nenhuma movimentação registrada duas vezes)',
    `SELECT operation_id, count(*) AS n FROM events GROUP BY operation_id HAVING count(*) > 1`],
  ['evento_item_inexistente', 'evento de movimentação aponta para item existente (cadastros usam item vazio)',
    `SELECT e.id FROM events e WHERE COALESCE(e.item_id, '') <> '' AND NOT EXISTS (SELECT 1 FROM items i WHERE i.id = e.item_id)`],
  ['catalogo_active_valido', 'cadastros com active = 0 ou 1',
    `SELECT id FROM catalog_clients WHERE active NOT IN (0,1) UNION ALL SELECT id FROM catalog_materials WHERE active NOT IN (0,1)
     UNION ALL SELECT id FROM catalog_alloys WHERE active NOT IN (0,1) UNION ALL SELECT id FROM catalog_thicknesses WHERE active NOT IN (0,1)`],
];

// Histórico de edições da planilha (migração 0003): só verificado quando a tabela existe no banco.
export const VERIFICACOES_EDICOES = [
  ['edicao_lote_coerente', 'edição registrada com o lote do próprio item',
    `SELECT c.id FROM item_changes c JOIN items i ON i.id = c.item_id WHERE c.lot_id <> i.lot_id`],
  ['edicao_com_movimentacao', 'toda edição registrada tem a movimentação correspondente (mesmo operation_id)',
    `SELECT c.id FROM item_changes c WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.operation_id = c.operation_id)`],
  ['ajuste_valores_validos', 'ajuste de inventário: quantidades anterior e nova inteiras, nova ≥ 1',
    `SELECT c.id FROM item_changes c WHERE c.field = 'quantity'
      AND NOT (c.kind = 'ajuste_quantidade' AND c.old_value ~ '^[0-9]+$' AND c.new_value ~ '^[1-9][0-9]*$')`],
];
// Com ajustes de inventário (0003), a conciliação da chapa de entrada passa a ser:
//   físico atual + total cortado − soma dos ajustes auditados (novo − anterior) = quantidade inicial do lote.
// Só ajustes registrados entram: mudança de quantidade sem registro, ou registro sem a mudança, continua sendo violação.
const CONCILIACAO_COM_AJUSTES = ['conciliacao_entrada', 'chapa de entrada: físico atual + total cortado − ajustes de inventário auditados = quantidade inicial do lote',
  `SELECT i.id, l.initial_qty, i.quantity, COALESCE(sum(r.quantity), 0) AS cortado, a.ajustado FROM items i JOIN lots l ON l.id = i.lot_id
     LEFT JOIN reservations r ON r.item_id = i.id AND r.status = 'cut'
     CROSS JOIN LATERAL (SELECT COALESCE(sum(c.new_value::int - c.old_value::int), 0) AS ajustado FROM item_changes c
       WHERE c.item_id = i.id AND c.field = 'quantity' AND c.kind = 'ajuste_quantidade'
         AND c.old_value ~ '^[0-9]+$' AND c.new_value ~ '^[0-9]+$') a
    WHERE i.parent_id IS NULL GROUP BY i.id, l.initial_qty, i.quantity, a.ajustado
   HAVING i.quantity + COALESCE(sum(r.quantity), 0) - a.ajustado <> l.initial_qty`];

export async function auditar(q) {
  return q.transaction(async (t) => {
    await t.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const resultado = { destino: destinoSeguro(), quando: new Date().toISOString(), verificacoes: [], violacoes: 0 };
    resultado.contagens = (await t.query(`SELECT (SELECT count(*) FROM lots)::int lots, (SELECT count(*) FROM items)::int items,
      (SELECT count(*) FROM reservations)::int reservations, (SELECT count(*) FROM returns)::int "returns", (SELECT count(*) FROM events)::int events`)).rows[0];
    const comEdicoes = (await t.query(`SELECT to_regclass('item_changes') IS NOT NULL AS existe`)).rows[0].existe;
    const base = comEdicoes ? VERIFICACOES.map(v => (v[0] === 'conciliacao_entrada' ? CONCILIACAO_COM_AJUSTES : v)) : VERIFICACOES;
    for (const [id, regra, sql] of [...base, ...(comEdicoes ? VERIFICACOES_EDICOES : [])]) {
      const linhas = (await t.query(sql)).rows;
      resultado.verificacoes.push({ id, regra, violacoes: linhas.length, exemplos: linhas.slice(0, 20) });
      resultado.violacoes += linhas.length;
    }
    return resultado;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const a = process.argv.slice(2), rel = a.includes('--relatorio') ? a[a.indexOf('--relatorio') + 1] : null;
  const { q, fechar } = await abrirPg();
  try {
    const r = await auditar(q);
    console.log('destino:', r.destino, '| contagens:', JSON.stringify(r.contagens));
    for (const v of r.verificacoes) console.log(`${v.violacoes ? 'VIOLAÇÃO' : 'ok      '} ${v.id}: ${v.regra}${v.violacoes ? ` — ${v.violacoes} (ex.: ${JSON.stringify(v.exemplos.slice(0, 3))})` : ''}`);
    console.log(r.violacoes ? `\n${r.violacoes} violação(ões). Nada foi alterado.` : '\nNenhuma violação. Nada foi alterado.');
    if (rel) writeFileSync(rel, JSON.stringify(r, null, 2));
    process.exitCode = r.violacoes ? 2 : 0;
  } finally { await fechar(); }
}
