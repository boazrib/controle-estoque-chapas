// Regras de edição da planilha do estoque — fonte única para o servidor (edit-service.ts, que as aplica de novo no
// WHERE de cada gravação) e para a tela (que só antecipa os cadeados e avisos). Sem acesso a banco.

// Campos do LOTE: valem para a chapa original e todos os retalhos do mesmo lote.
export const LOT_EDIT_FIELDS = ['arrived', 'client', 'nf', 'report'];
// Editáveis na planilha (edição direta ou controlada). Quantidade só por ajuste; data de utilização só pelo corte.
export const EDITABLE_FIELDS = ['arrived', 'client', 'nf', 'report', 'thickness', 'width', 'height', 'material', 'alloy', 'characteristic', 'location'];
// Características físicas: com vínculo (plano, corte, retalhos ou retalho), só por correção administrativa.
export const PHYSICAL_FIELDS = ['thickness', 'width', 'height', 'material', 'alloy'];
// Corrigidos na chapa-mãe são aplicados também a todos os retalhos derivados (mesma operação).
export const PROPAGATED_FIELDS = ['thickness', 'material', 'alloy'];
// Dados impressos na etiqueta (a quantidade não é impressa).
export const LABEL_FIELDS = ['client', 'owner', 'material', 'alloy', 'thickness', 'width', 'height', 'area', 'density', 'nf', 'location'];
export const REASON_MIN = 15;

export const FIELD_NAMES: Record<string, string> = {
  arrived: 'Data de entrada', client: 'Cliente / Dono', owner: 'Proprietário', nf: 'Nota', report: 'Nº relatório',
  thickness: 'Espessura', width: 'Comprimento', height: 'Largura', area: 'Área', quantity: 'Qtd', material: 'Material',
  density: 'Densidade', alloy: 'Liga', characteristic: 'Característica', location: 'Gaveta', usage_date: 'Data de utilização',
};

// Vínculos do item e do lote, calculados pelo servidor (consultas) ou pela tela (dados já carregados).
export type EditContext = {
  activeReservations: number; cutReservations: number; children: number;
  lotHasReturnFlow: boolean;   // lote com material a devolver, devolvido ou com conferência de sobra em aberto
  lotHasReturned: boolean;     // lote com material já devolvido fisicamente (a devolução levou esta NF)
};

export const isStoredWithBalance = (item: any) => item?.status === 'stored' && Number(item?.quantity) > 0;
export function hasContour(item: any) {
  try { return JSON.parse(item?.points || '[]').length > 0; } catch { return true; }
}

// Motivo do bloqueio da edição na planilha, ou null se a célula pode ser editada.
export function editLock(item: any, field: string, ctx: EditContext): string | null {
  if (field === 'quantity') return 'A quantidade só muda por ajuste de inventário, com justificativa.';
  if (field === 'usage_date') return 'A data de utilização é preenchida somente pela confirmação do corte.';
  if (!EDITABLE_FIELDS.includes(field)) return 'Somente consulta.';
  if (!isStoredWithBalance(item)) return 'Material consumido ou devolvido: somente consulta.';
  if (field === 'client' && ctx.lotHasReturnFlow) return 'O lote tem material a devolver, devolvido ou com sobra em conferência: o cliente não pode ser alterado.';
  if (field === 'nf' && ctx.lotHasReturned) return 'O lote já tem material devolvido com esta nota: a nota não pode ser alterada.';
  if (!PHYSICAL_FIELDS.includes(field)) return null;
  if ((field === 'width' || field === 'height') && hasContour(item)) return 'Retalho com contorno desenhado: as medidas vêm do desenho e não podem ser alteradas.';
  if (item.parent_id) return 'Retalho: as características físicas acompanham a chapa-mãe. Use a correção administrativa.';
  if (ctx.activeReservations > 0) return 'Chapa com plano de corte ativo. Use a correção administrativa.';
  if (ctx.cutReservations > 0) return 'Chapa com corte confirmado. Use a correção administrativa.';
  if (ctx.children > 0) return 'Chapa com retalhos derivados. Use a correção administrativa.';
  return null;
}

// Motivo do bloqueio da correção administrativa, ou null se ela é permitida.
export function correctionLock(item: any, field: string): string | null {
  if (!PHYSICAL_FIELDS.includes(field)) return 'A correção administrativa vale só para espessura, comprimento, largura, material e liga.';
  if (item?.status !== 'stored') return 'Material devolvido: somente consulta.';
  if ((field === 'width' || field === 'height') && hasContour(item)) return 'Retalho com contorno desenhado: as medidas vêm do desenho e não podem ser alteradas.';
  if (PROPAGATED_FIELDS.includes(field) && item.parent_id) return 'Retalho: corrija pela chapa-mãe; a correção é aplicada a todos os retalhos vinculados.';
  return null;
}

// Data de utilização mostrada na planilha. Gravada pela confirmação do corte (desde a Etapa 2); para cortes antigos,
// sem gravar nada, é a data da confirmação mais recente registrada nas reservas cortadas (cut_at, gravado no momento
// real da confirmação). Sem corte registrado: em branco — nada é estimado.
export function usageDateFor(item: any, reservations: any[]): {date: string | null; source: 'registrada' | 'cortes registrados' | null} {
  if (item?.usage_date) return {date: item.usage_date, source: 'registrada'};
  const cuts = reservations.filter(r => r.item_id === item?.id && r.status === 'cut' && r.cut_at).map(r => String(r.cut_at)).sort();
  return cuts.length ? {date: dateInSaoPaulo(cuts[cuts.length - 1]), source: 'cortes registrados'} : {date: null, source: null};
}

// Data (America/Sao_Paulo) de um instante ISO — usada na data de utilização e no limite da data de entrada.
export const dateInSaoPaulo = (iso: string) => new Date(iso).toLocaleDateString('en-CA', {timeZone: 'America/Sao_Paulo'});
export function isCalendarDate(s: unknown) {
  const v = String(s ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
