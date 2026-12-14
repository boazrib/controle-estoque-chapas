-- Estoque de Chapas — esquema PostgreSQL (Fase 2B).
-- Espelha o esquema SQLite/D1 real (lido de dados-teste\linha-base em 2026-10-25), com os mesmos nomes de
-- tabelas, colunas, índices e restrições. Acréscimos, todos já garantidos pelo código e conferidos na
-- migração de dados antes de gravar:
--   * CHECKs de domínio (status, tipo, proprietário, destino, 0/1) e de quantidades positivas;
--   * FKs que o SQLite não tinha: items.parent_id -> items, items.return_id -> returns
--     (DEFERRABLE, para a migração poder inserir em qualquer ordem dentro da transação).
-- events.item_id continua sem FK: eventos de cadastro gravam item_id = '' (comportamento existente).
-- Datas continuam em TEXT ISO-8601 (o app compara e ordena texto); COLLATE "C" garante a ordem
-- byte a byte, independente da collation do servidor.

CREATE TABLE catalog_clients (
  id text PRIMARY KEY,
  name text NOT NULL,
  name_key text NOT NULL,
  owner text NOT NULL,
  active integer NOT NULL DEFAULT 1,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT catalog_clients_name_key_unique UNIQUE (name_key),
  CONSTRAINT catalog_clients_owner_valid CHECK (owner IN ('company', 'client')),
  CONSTRAINT catalog_clients_active_valid CHECK (active IN (0, 1))
);

CREATE TABLE catalog_materials (
  id text PRIMARY KEY,
  name text NOT NULL,
  name_key text NOT NULL,
  density double precision NOT NULL,
  active integer NOT NULL DEFAULT 1,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT catalog_materials_name_key_unique UNIQUE (name_key),
  CONSTRAINT positive_density CHECK (density > 0),
  CONSTRAINT catalog_materials_active_valid CHECK (active IN (0, 1))
);

CREATE TABLE catalog_alloys (
  id text PRIMARY KEY,
  material_id text NOT NULL REFERENCES catalog_materials(id),
  name text NOT NULL,
  name_key text NOT NULL,
  active integer NOT NULL DEFAULT 1,
  created text COLLATE "C" NOT NULL,
  -- O nome contém "catalog_" e "name_key" para route.ts reconhecer a duplicidade (mensagem amigável).
  CONSTRAINT catalog_alloys_material_name_key_unique UNIQUE (material_id, name_key),
  CONSTRAINT catalog_alloys_active_valid CHECK (active IN (0, 1))
);

CREATE TABLE catalog_thicknesses (
  id text PRIMARY KEY,
  value double precision NOT NULL,
  active integer NOT NULL DEFAULT 1,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT catalog_thicknesses_value_unique UNIQUE (value),
  CONSTRAINT positive_thickness CHECK (value > 0),
  CONSTRAINT catalog_thicknesses_active_valid CHECK (active IN (0, 1))
);

CREATE TABLE lots (
  id text PRIMARY KEY,
  client text NOT NULL,
  owner text NOT NULL,
  nf text NOT NULL,
  nf_item text NOT NULL,
  report text NOT NULL,
  arrived text COLLATE "C" NOT NULL,
  initial_qty integer NOT NULL,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT lots_owner_valid CHECK (owner IN ('company', 'client')),
  CONSTRAINT lots_initial_qty_positive CHECK (initial_qty > 0)
);
CREATE INDEX idx_lots_client ON lots(client);
CREATE INDEX idx_lots_nf ON lots(nf);

CREATE TABLE items (
  id text PRIMARY KEY,
  lot_id text NOT NULL REFERENCES lots(id),
  parent_id text,
  return_id text,
  kind text NOT NULL,
  material text NOT NULL,
  alloy text NOT NULL,
  thickness double precision NOT NULL,
  width double precision NOT NULL,
  height double precision NOT NULL,
  area double precision NOT NULL,
  points text NOT NULL DEFAULT '[]',
  quantity integer NOT NULL,
  reserved integer NOT NULL DEFAULT 0,
  location text NOT NULL,
  destination text NOT NULL,
  status text NOT NULL DEFAULT 'stored',
  created text COLLATE "C" NOT NULL,
  density double precision,
  characteristic text NOT NULL DEFAULT '',
  usage_date text COLLATE "C",
  CONSTRAINT valid_quantities CHECK (quantity >= reserved AND reserved >= 0),
  CONSTRAINT only_stored_can_be_reserved CHECK (status = 'stored' OR reserved = 0),
  CONSTRAINT items_kind_valid CHECK (kind IN ('sheet', 'remnant')),
  CONSTRAINT items_destination_valid CHECK (destination IN ('store', 'return')),
  CONSTRAINT items_status_valid CHECK (status IN ('stored', 'returned')),
  CONSTRAINT one_item_per_return UNIQUE (return_id)
);
CREATE INDEX idx_items_lot_id ON items(lot_id);
CREATE INDEX idx_items_location ON items(location);
CREATE INDEX idx_items_material_alloy ON items(material, alloy);
CREATE INDEX idx_items_parent_id ON items(parent_id);

CREATE TABLE reservations (
  id text PRIMARY KEY,
  item_id text NOT NULL REFERENCES items(id),
  plan text NOT NULL,
  quantity integer NOT NULL,
  expected integer NOT NULL,
  destination text NOT NULL,
  status text NOT NULL DEFAULT 'reserved',
  created text COLLATE "C" NOT NULL,
  cut_at text COLLATE "C",
  confirmed_by text,
  production_orders text,
  CONSTRAINT reservations_quantity_positive CHECK (quantity > 0),
  CONSTRAINT reservations_expected_valid CHECK (expected IN (0, 1)),
  CONSTRAINT reservations_destination_valid CHECK (destination IN ('store', 'return')),
  CONSTRAINT reservations_status_valid CHECK (status IN ('reserved', 'cut', 'cancelled'))
);
CREATE INDEX idx_reservations_plan ON reservations(plan);
CREATE INDEX idx_reservations_item_id ON reservations(item_id);

CREATE TABLE returns (
  id text PRIMARY KEY,
  reservation_id text NOT NULL REFERENCES reservations(id),
  item_id text NOT NULL REFERENCES items(id),
  destination text NOT NULL,
  due text COLLATE "C" NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  created text COLLATE "C" NOT NULL,
  resolved text COLLATE "C",
  note text,
  CONSTRAINT return_per_reservation UNIQUE (reservation_id),
  CONSTRAINT returns_destination_valid CHECK (destination IN ('store', 'return')),
  CONSTRAINT returns_status_valid CHECK (status IN ('pending', 'not_expected', 'received', 'none'))
);

-- FKs novas (o SQLite não tinha). DEFERRABLE: a migração de dados adia a checagem até o COMMIT.
ALTER TABLE items ADD CONSTRAINT items_parent_id_fkey
  FOREIGN KEY (parent_id) REFERENCES items(id) DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE items ADD CONSTRAINT items_return_id_fkey
  FOREIGN KEY (return_id) REFERENCES returns(id) DEFERRABLE INITIALLY IMMEDIATE;

CREATE TABLE events (
  id text PRIMARY KEY,
  operation_id text NOT NULL,
  item_id text,
  type text NOT NULL,
  description text NOT NULL,
  actor text NOT NULL,
  created text COLLATE "C" NOT NULL,
  CONSTRAINT events_operation_id_unique UNIQUE (operation_id)
);
CREATE INDEX idx_events_item_id ON events(item_id);
