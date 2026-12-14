CREATE TABLE `catalog_alloys` (
	`id` text PRIMARY KEY NOT NULL,
	`material_id` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`active` integer DEFAULT 1 NOT NULL,
	`created` text NOT NULL,
	FOREIGN KEY (`material_id`) REFERENCES `catalog_materials`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `alloy_name_per_material` ON `catalog_alloys` (`material_id`,`name_key`);--> statement-breakpoint
CREATE TABLE `catalog_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`owner` text NOT NULL,
	`active` integer DEFAULT 1 NOT NULL,
	`created` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_clients_name_key_unique` ON `catalog_clients` (`name_key`);--> statement-breakpoint
CREATE TABLE `catalog_materials` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`density` real NOT NULL,
	`active` integer DEFAULT 1 NOT NULL,
	`created` text NOT NULL,
	CONSTRAINT "positive_density" CHECK("catalog_materials"."density" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_materials_name_key_unique` ON `catalog_materials` (`name_key`);--> statement-breakpoint
CREATE TABLE `catalog_thicknesses` (
	`id` text PRIMARY KEY NOT NULL,
	`value` real NOT NULL,
	`active` integer DEFAULT 1 NOT NULL,
	`created` text NOT NULL,
	CONSTRAINT "positive_thickness" CHECK("catalog_thicknesses"."value" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `catalog_thicknesses_value_unique` ON `catalog_thicknesses` (`value`);
--> statement-breakpoint
INSERT INTO catalog_clients(id,name,name_key,owner,active,created) VALUES('CLIENT_EMPRESA','Empresa (material próprio)','empresa (material próprio)','company',1,'2026-10-20T00:00:00Z');
--> statement-breakpoint
INSERT INTO catalog_materials(id,name,name_key,density,active,created) VALUES
('MAT_CARBON','Aço carbono','aço carbono',7.88,1,'2026-10-20T00:00:00Z'),
('MAT_INOX','Aço inox','aço inox',8,1,'2026-10-20T00:00:00Z'),
('MAT_ALUMINUM','Alumínio','alumínio',2.7,1,'2026-10-20T00:00:00Z'),
('MAT_COPPER','Cobre','cobre',8.96,1,'2026-10-20T00:00:00Z'),
('MAT_BRASS','Latão','latão',8.73,1,'2026-10-20T00:00:00Z');
--> statement-breakpoint
INSERT INTO catalog_alloys(id,material_id,name,name_key,active,created) VALUES('ALLOY_1020','MAT_CARBON','SAE 1020','sae 1020',1,'2026-10-20T00:00:00Z');
--> statement-breakpoint
INSERT INTO catalog_thicknesses(id,value,active,created) VALUES('THICKNESS_3',3,1,'2026-10-20T00:00:00Z');
