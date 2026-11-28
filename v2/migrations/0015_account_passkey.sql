-- Step 8j (split keys, phase 2): passkeys that unlock an account's split keys
-- in the console. Each has a keyslot (key_slot, kind passkey) holding the
-- account's root sealed to a key the browser derives from the passkey's PRF
-- output. Nothing reads this table unless an account has split keys on.
CREATE TABLE `account_passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`account_id`) REFERENCES `mgmt_organization`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_passkey_credential` ON `account_passkey` (`account_id`,`credential_id`);