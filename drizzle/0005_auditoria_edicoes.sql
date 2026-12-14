-- Equivalente SQLite de db/postgres/migrations/0003_auditoria_edicoes.sql (modo SQLite dos testes automatizados).
-- Só acréscimos: tabela nova, índices e gatilhos. Mesmas colunas e regras; os gatilhos recusam UPDATE e DELETE
-- (no SQLite não há TRUNCATE: DELETE sem WHERE também passa pelo gatilho de cada linha).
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
  created text NOT NULL,
  CONSTRAINT item_changes_field_valid CHECK (field IN (
    'arrived', 'client', 'owner', 'nf', 'report',
    'thickness', 'width', 'height', 'area', 'quantity', 'material', 'density', 'alloy', 'characteristic', 'location')),
  CONSTRAINT item_changes_scope_valid CHECK (scope IN ('item', 'lote')
    AND (scope = 'lote') = (field IN ('arrived', 'client', 'owner', 'nf', 'report'))),
  CONSTRAINT item_changes_kind_valid CHECK (kind IN ('edicao', 'ajuste_quantidade', 'correcao_administrativa')),
  CONSTRAINT item_changes_quantity_only_by_adjustment CHECK ((field = 'quantity') = (kind = 'ajuste_quantidade')),
  CONSTRAINT item_changes_reason_required CHECK (kind = 'edicao' OR length(trim(COALESCE(reason, ''))) >= 15),
  CONSTRAINT item_changes_value_changed CHECK (old_value IS NOT new_value),
  CONSTRAINT item_changes_affects_label_valid CHECK (affects_label IN (0, 1)),
  CONSTRAINT item_changes_actor_present CHECK (trim(actor) <> '' AND trim(operation_id) <> ''),
  CONSTRAINT item_changes_once_per_operation UNIQUE (operation_id, item_id, field)
);
CREATE INDEX idx_item_changes_item_field ON item_changes(item_id, field, created);
CREATE INDEX idx_item_changes_lot_field ON item_changes(lot_id, field, created);
CREATE INDEX idx_item_changes_operation ON item_changes(operation_id);
CREATE TRIGGER item_changes_somente_inclusao_update BEFORE UPDATE ON item_changes
BEGIN SELECT RAISE(ABORT, 'O histórico de edições não pode ser alterado nem apagado (UPDATE).'); END;
CREATE TRIGGER item_changes_somente_inclusao_delete BEFORE DELETE ON item_changes
BEGIN SELECT RAISE(ABORT, 'O histórico de edições não pode ser alterado nem apagado (DELETE).'); END;
