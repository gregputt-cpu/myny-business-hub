CREATE TABLE `class_attendance` (
	`id` text PRIMARY KEY NOT NULL,
	`class_id` text NOT NULL,
	`client_id` text NOT NULL,
	`attended` integer DEFAULT true NOT NULL,
	`payment_mode` text NOT NULL,
	`charged_pence` integer NOT NULL,
	`weekly_bundle_id` text,
	`linked_payment_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`class_id`) REFERENCES `group_classes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`weekly_bundle_id`) REFERENCES `weekly_class_bundles`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`linked_payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `class_attendance_class_client_uniq` ON `class_attendance` (`class_id`,`client_id`);--> statement-breakpoint
CREATE INDEX `class_attendance_class_idx` ON `class_attendance` (`class_id`);--> statement-breakpoint
CREATE INDEX `class_attendance_client_idx` ON `class_attendance` (`client_id`);--> statement-breakpoint
CREATE TABLE `clients` (
	`id` text PRIMARY KEY NOT NULL,
	`full_name` text NOT NULL,
	`status` text DEFAULT 'Active' NOT NULL,
	`service_type` text DEFAULT 'BOTH' NOT NULL,
	`address` text,
	`phone` text,
	`email` text,
	`secondary_phone` text,
	`secondary_email` text,
	`pt_rate_pence` integer DEFAULT 3000 NOT NULL,
	`default_payment_method` text DEFAULT 'MONZO_TRANSFER' NOT NULL,
	`drive_folder_id` text,
	`drive_folder_url` text,
	`monzo_payee_aliases` text DEFAULT '[]',
	`opening_balance_pence` integer DEFAULT 0 NOT NULL,
	`notes` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE INDEX `clients_status_idx` ON `clients` (`status`);--> statement-breakpoint
CREATE INDEX `clients_service_type_idx` ON `clients` (`service_type`);--> statement-breakpoint
CREATE TABLE `group_classes` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`start_datetime` text NOT NULL,
	`end_datetime` text NOT NULL,
	`iso_week_key` text NOT NULL,
	`single_class_price_pence` integer DEFAULT 750 NOT NULL,
	`status` text DEFAULT 'SCHEDULED' NOT NULL,
	`google_event_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `group_classes_google_event_id_unique` ON `group_classes` (`google_event_id`);--> statement-breakpoint
CREATE INDEX `group_classes_iso_week_idx` ON `group_classes` (`iso_week_key`);--> statement-breakpoint
CREATE INDEX `group_classes_start_datetime_idx` ON `group_classes` (`start_datetime`);--> statement-breakpoint
CREATE TABLE `payments` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text,
	`amount_pence` integer NOT NULL,
	`method` text NOT NULL,
	`allocation_category` text DEFAULT 'UNASSIGNED' NOT NULL,
	`monzo_transaction_id` text,
	`monzo_counterparty_name` text,
	`monzo_description` text,
	`paid_at` text NOT NULL,
	`reconciled_at` text,
	`notes` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `payments_monzo_transaction_id_unique` ON `payments` (`monzo_transaction_id`);--> statement-breakpoint
CREATE INDEX `payments_client_idx` ON `payments` (`client_id`);--> statement-breakpoint
CREATE INDEX `payments_allocation_idx` ON `payments` (`allocation_category`);--> statement-breakpoint
CREATE INDEX `payments_paid_at_idx` ON `payments` (`paid_at`);--> statement-breakpoint
CREATE TABLE `pt_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`recurring_rule_id` text,
	`start_datetime` text NOT NULL,
	`end_datetime` text NOT NULL,
	`status` text DEFAULT 'SCHEDULED' NOT NULL,
	`charged_rate_pence` integer NOT NULL,
	`google_event_id` text,
	`last_synced_at` text,
	`notes` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recurring_rule_id`) REFERENCES `recurring_pt_rules`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pt_sessions_google_event_id_unique` ON `pt_sessions` (`google_event_id`);--> statement-breakpoint
CREATE INDEX `pt_sessions_client_status_idx` ON `pt_sessions` (`client_id`,`status`);--> statement-breakpoint
CREATE INDEX `pt_sessions_start_datetime_idx` ON `pt_sessions` (`start_datetime`);--> statement-breakpoint
CREATE TABLE `recurring_pt_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`frequency` text NOT NULL,
	`days_of_week` text NOT NULL,
	`start_time` text NOT NULL,
	`duration_minutes` integer DEFAULT 60 NOT NULL,
	`anchor_date` text NOT NULL,
	`google_recurring_event_id` text,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `recurring_pt_rules_client_idx` ON `recurring_pt_rules` (`client_id`);--> statement-breakpoint
CREATE INDEX `recurring_pt_rules_active_idx` ON `recurring_pt_rules` (`active`);--> statement-breakpoint
CREATE TABLE `weekly_class_bundles` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`iso_week_key` text NOT NULL,
	`bundle_price_pence` integer NOT NULL,
	`payment_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `weekly_bundles_client_iso_week_uniq` ON `weekly_class_bundles` (`client_id`,`iso_week_key`);