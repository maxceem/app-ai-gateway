-- Accounts with split keys on by default. The gateway writes a row as it
-- creates an account. Every account that exists already gets none, so it
-- keeps split keys off until someone starts the move.
CREATE TABLE `account_split_keys_default` (
	`account_id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `mgmt_organization`(`id`) ON UPDATE no action ON DELETE no action
);
