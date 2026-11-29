-- Step 8j (split keys, phase 4): moving an account to split keys. While it
-- moves, each provider key and Cloudflare token sealed to the new root waits
-- here until Finish puts it in place, and each App Attest app counts the token
-- exchanges that sent its share. Both are emptied at Finish and at turn-off.
CREATE TABLE `split_key_move_app` (
	`account_id` text NOT NULL,
	`app_id` text NOT NULL,
	`with_share` integer DEFAULT 0 NOT NULL,
	`without_share` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`account_id`, `app_id`),
	FOREIGN KEY (`account_id`) REFERENCES `mgmt_organization`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `split_key_move_secret` (
	`account_id` text NOT NULL,
	`connection_id` text NOT NULL,
	`kind` text NOT NULL,
	`source_digest` text NOT NULL,
	`blob` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`connection_id`, `kind`),
	FOREIGN KEY (`account_id`) REFERENCES `mgmt_organization`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "split_key_move_secret_kind" CHECK("split_key_move_secret"."kind" IN ('providerKey', 'cloudflareGatewayToken'))
);
--> statement-breakpoint
CREATE INDEX `split_key_move_secret_account` ON `split_key_move_secret` (`account_id`);