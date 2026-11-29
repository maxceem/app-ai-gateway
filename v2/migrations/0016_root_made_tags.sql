-- Step 8j (split keys, phase 5): root-made tags. The root gives a signing key
-- whose public key is stored next to the root's; each keyslot keeps a tag
-- signed with it, so root rotation re-seals only to credentials a root holder
-- made. A passkey keeps its public key, so a pending one (no keyslot yet) can
-- be approved. Nothing reads these columns unless an account has split keys on.
ALTER TABLE `account_key_root` ADD `signing_public_key` text;--> statement-breakpoint
ALTER TABLE `account_passkey` ADD `public_key` text;--> statement-breakpoint
ALTER TABLE `key_slot` ADD `tag` text;