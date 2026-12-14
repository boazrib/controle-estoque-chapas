-- Estoque de Chapas — auditoria das edições feitas na planilha do estoque (item_changes). SÓ ACRÉSCIMOS:
-- cria uma tabela nova, seus índices e gatilhos. Não altera nem apaga nenhuma tabela, coluna ou linha existente.
--
-- Uma linha por CAMPO alterado em cada item, com o valor exatamente como estava e como ficou no banco.
-- O histórico por célula é a consulta (item_id, field) em ordem de created; uma correção de lote grava uma
-- linha para cada item do lote com o mesmo operation_id, o que identifica as chapas/retalhos afetados juntos.
-- A movimentação legível continua em events (mesmo operation_id), como nas demais operações.
--
-- Privilégios: não há GRANT aqui de propósito. As tabelas criadas pelo dono nascem com SELECT/INSERT/UPDATE
-- para o papel do app (ALTER DEFAULT PRIVILEGES em criar-banco-e-usuarios.sql), o mesmo modelo de events e
-- o que scripts/pg/conferir-privilegios.mjs exige. UPDATE, DELETE e TRUNCATE são recusados pelos gatilhos
-- abaixo para qualquer papel; só o dono do esquema pode desligá-los, de propósito e registrado.

CREATE TABLE item_changes (
  id text PRIMARY KEY,
  operation_id text NOT NULL,
  item_id text NOT NULL REFERENCES items(id),
  lot_id text NOT NULL REFERENCES lots(id),
  field text NOT NULL,
  scope text NOT NULL,
  old_value text,
  new_value text,
  kind text NOT NULL,
  affects_label integer NOT NULL,
  reason text,
  actor text NOT NULL,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT item_changes_field_valid CHECK (field IN (
    'arrived', 'client', 'owner', 'nf', 'report',
    'thickness', 'width', 'height', 'area', 'quantity', 'material', 'density', 'alloy', 'characteristic', 'location')),
  CONSTRAINT item_changes_scope_valid CHECK (scope IN ('item', 'lote')
    AND (scope = 'lote') = (field IN ('arrived', 'client', 'owner', 'nf', 'report'))),
  CONSTRAINT item_changes_kind_valid CHECK (kind IN ('edicao', 'ajuste_quantidade', 'correcao_administrativa')),
  -- Quantidade só muda por ajuste de inventário, e o ajuste só muda a quantidade.
  CONSTRAINT item_changes_quantity_only_by_adjustment CHECK ((field = 'quantity') = (kind = 'ajuste_quantidade')),
  CONSTRAINT item_changes_reason_required CHECK (kind = 'edicao' OR char_length(btrim(COALESCE(reason, ''))) >= 15),
  CONSTRAINT item_changes_value_changed CHECK (old_value IS DISTINCT FROM new_value),
  CONSTRAINT item_changes_affects_label_valid CHECK (affects_label IN (0, 1)),
  CONSTRAINT item_changes_actor_present CHECK (btrim(actor) <> '' AND btrim(operation_id) <> ''),
  CONSTRAINT item_changes_once_per_operation UNIQUE (operation_id, item_id, field)
);

-- Histórico de uma célula (chapa + campo) e da chapa inteira; campos do lote; vínculo com a movimentação.
CREATE INDEX idx_item_changes_item_field ON item_changes(item_id, field, created);
CREATE INDEX idx_item_changes_lot_field ON item_changes(lot_id, field, created);
CREATE INDEX idx_item_changes_operation ON item_changes(operation_id);

-- Mesma proteção do histórico de movimentações (função criada na migração 0002).
CREATE TRIGGER item_changes_somente_inclusao BEFORE UPDATE OR DELETE ON item_changes
  FOR EACH ROW EXECUTE FUNCTION estoque_chapas_historico_imutavel();
CREATE TRIGGER item_changes_sem_truncate BEFORE TRUNCATE ON item_changes
  FOR EACH STATEMENT EXECUTE FUNCTION estoque_chapas_historico_imutavel();
