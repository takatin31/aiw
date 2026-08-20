ALTER TABLE `projects` ADD `commands` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `protected_paths` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `write_scope` text DEFAULT '{}' NOT NULL;