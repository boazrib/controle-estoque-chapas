ALTER TABLE items ADD COLUMN characteristic TEXT NOT NULL DEFAULT '';
ALTER TABLE items ADD COLUMN usage_date TEXT;
CREATE INDEX IF NOT EXISTS idx_items_lot_id ON items(lot_id);
CREATE INDEX IF NOT EXISTS idx_items_location ON items(location);
CREATE INDEX IF NOT EXISTS idx_items_material_alloy ON items(material, alloy);
CREATE INDEX IF NOT EXISTS idx_lots_client ON lots(client);
CREATE INDEX IF NOT EXISTS idx_lots_nf ON lots(nf);
CREATE INDEX IF NOT EXISTS idx_reservations_plan ON reservations(plan);
