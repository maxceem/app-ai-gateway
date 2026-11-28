-- Step 8j (split keys, phase 2): challenges sealed to an account's root. The
-- answer proves the caller holds the root before a passkey is added or
-- removed. Only the answer's SHA-256 is stored; each is used once.
CREATE TABLE `split_key_challenge` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`purpose` text NOT NULL,
	`answer_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `mgmt_organization`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `split_key_challenge_account` ON `split_key_challenge` (`account_id`);