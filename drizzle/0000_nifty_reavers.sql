CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_id` text NOT NULL,
	`item_id` text,
	`type` text NOT NULL,
	`description` text NOT NULL,
	`actor` text NOT NULL,
	`created` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_operation_id_unique` ON `events` (`operation_id`);--> statement-breakpoint
CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`lot_id` text NOT NULL,
	`parent_id` text,
	`return_id` text,
	`kind` text NOT NULL,
	`material` text NOT NULL,
	`alloy` text NOT NULL,
	`thickness` real NOT NULL,
	`width` real NOT NULL,
	`height` real NOT NULL,
	`area` real NOT NULL,
	`points` text DEFAULT '[]' NOT NULL,
	`quantity` integer NOT NULL,
	`reserved` integer DEFAULT 0 NOT NULL,
	`location` text NOT NULL,
	`destination` text NOT NULL,
	`status` text DEFAULT 'stored' NOT NULL,
	`created` text NOT NULL,
	FOREIGN KEY (`lot_id`) REFERENCES `lots`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "valid_quantities" CHECK("items"."quantity" >= "items"."reserved" AND "items"."reserved" >= 0),
	CONSTRAINT "only_stored_can_be_reserved" CHECK("items"."status" = 'stored' OR "items"."reserved" = 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `one_item_per_return` ON `items` (`return_id`);--> statement-breakpoint
CREATE TABLE `lots` (
	`id` text PRIMARY KEY NOT NULL,
	`client` text NOT NULL,
	`owner` text NOT NULL,
	`nf` text NOT NULL,
	`nf_item` text NOT NULL,
	`report` text NOT NULL,
	`arrived` text NOT NULL,
	`initial_qty` integer NOT NULL,
	`created` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`item_id` text NOT NULL,
	`plan` text NOT NULL,
	`quantity` integer NOT NULL,
	`expected` integer NOT NULL,
	`destination` text NOT NULL,
	`status` text DEFAULT 'reserved' NOT NULL,
	`created` text NOT NULL,
	`cut_at` text,
	`confirmed_by` text,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `returns` (
	`id` text PRIMARY KEY NOT NULL,
	`reservation_id` text NOT NULL,
	`item_id` text NOT NULL,
	`destination` text NOT NULL,
	`due` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created` text NOT NULL,
	`resolved` text,
	`note` text,
	FOREIGN KEY (`reservation_id`) REFERENCES `reservations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`item_id`) REFERENCES `items`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `return_per_reservation` ON `returns` (`reservation_id`);