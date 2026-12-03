/**
 * Why a report line exists, as a fixed name with a plain explanation.
 *
 * The printed report (a dry run, and the summary at the end of a run) shows
 * only these explanations, with ids and counts: never a setting, a path, a
 * URL, a model name or a key. The detailed report in the run's private
 * folder (`report.md`) adds what each line is about.
 */
export const REPORT_CODES = {
  // Accounts, people and sign-ins.
  account_unclaimed: "An unclaimed account (a temporary CLI account) has no owner in v2. It is not moved, nor its apps and connections.",
  people_unnamed: "People and service identities that belong to no moved account are not moved.",
  invitations_closed: "Invitations already answered or ended are not moved.",
  google_tokens: "Google sign-ins move without Google's own tokens, which v2 does not use.",
  sessions_ended: "Console sign-ins that have ended, or whose person is not moved, are not moved.",
  sign_ins: "CLI sign-ins and MCP connections are not moved: each signs in to v2 once more.",
  accounts_unverified: "v1 refused these accounts while email verification was on. v2 has no activation step, so they serve in v2.",
  split_keys_off: "Every moved account starts with split keys off, as a new account does.",
  attest_environment: "App Attest keys of an environment v2 does not know are not moved. Those installs attest again.",

  // Connections.
  connection_type_unknown: "The connection's provider type does not exist in v2, so the connection is not moved.",
  secret_unopened: "The connection's key or gateway token does not open with v1's vault, so the connection is not moved.",
  key_missing: "The connection holds no key, so it is not moved.",
  gateway_missing: "The connection went through a provider gateway v1 no longer holds, so it is not moved.",
  gateway_other_account: "The connection names another account's provider gateway, so it is not moved.",
  gateway_revoked: "The connection went through a revoked provider gateway, so it is not moved.",
  gateway_type_unknown: "The connection went through a kind of gateway v2 does not have, so it is not moved.",
  cloudflare_route_unserved: "v1 could not send this provider type through Cloudflare AI Gateway, so the connection served nothing and is not moved.",
  cloudflare_unoffered: "v2 does not offer Cloudflare AI Gateway for this provider type, so the connection is not moved.",
  cloudflare_ids_missing: "The Cloudflare AI Gateway names no account and gateway ids, so the connection is not moved.",
  cloudflare_refused: "v2 refuses the Cloudflare AI Gateway this connection names, so the connection is not moved.",
  cloudflare_base_url_unplain: "The base URL goes to Cloudflare AI Gateway with parts v2's Cloudflare setting cannot carry, so the connection is not moved.",
  cloudflare_endpoint_other: "The base URL goes to another Cloudflare AI Gateway endpoint than the one v2 reaches for this type, so the connection is not moved.",
  cloudflare_token_missing: "The base URL goes through Cloudflare AI Gateway, and the account holds no token for that gateway, so the connection is not moved.",
  cloudflare_setting: "The Cloudflare AI Gateway is now the connection's own Cloudflare setting, with a copy of the gateway's token.",
  cloudflare_base_url: "A base URL through Cloudflare AI Gateway now uses the connection's Cloudflare setting, with the account's token for that gateway.",
  vercel_route_unserved: "v1 could not send this provider type through Vercel AI Gateway, so the connection served nothing and is not moved.",
  vercel_missing: "v2 has no Vercel AI Gateway type, so the connection is not moved.",
  vercel_connection: "A connection through Vercel AI Gateway is now a Vercel AI Gateway connection. Apps must send the full model name.",
  base_url_invalid: "The base URL is not a URL, so the connection is not moved.",
  base_url_other_provider: "The base URL is on another provider's host. Its key is never sent there, so the connection is not moved.",
  base_url_refused: "v2 refuses the base URL, so the connection is not moved and its key goes nowhere else.",
  base_url_moved: "v2 would send none of the connection's requests to the URL v1 sent them to, so the connection is not moved.",
  base_url_plain: "The base URL is now the plain address of the same host, which v2 takes in its place.",
  route_unreadable: "The connection's gateway route settings could not be read, and are dropped.",
  route_ignored: "The connection's gateway route settings applied only through a provider gateway, and are dropped.",
  prices_unreadable: "The connection's own prices could not be read. The price list applies.",
  prices_collide: "Two of the connection's own prices name one model in v2, so neither is kept.",
  price_refused: "One of the connection's own prices does not fit v2 and is dropped. The price list applies to that model.",

  // Apps.
  app_unreadable: "The app's settings could not be read, so the app is not moved. Its app keys stop working.",
  app_unfit: "The app's settings do not fit v2, so the app is not moved. Its app keys stop working.",
  app_save_refused: "The app moved as it was, but the console would refuse to save it unchanged. Fix it before its next edit.",
  spelling_check: "v2 spells a model name or rewrite of this app differently from v1. Check its model lists and rewrites.",
  conversations_unreadable: "The app's conversation storage settings could not be read, so v2 does not store its conversations.",
  all_mode: "The app reached every connection of its account. v2 keeps that (all_providers) when it can reach each one as v1 did; otherwise it names each connection it allows, as v1's defaults reached them.",
  all_mode_lost: "The app reached connections that were not moved.",
  connection_dropped: "The app's access to a connection that was not moved is dropped.",
  provider_unknown: "The app allowed a connection its account does not have. That entry is dropped.",
  default_reach: "With no paths listed, v2 allows the operations v1's defaults reached, and no passthrough path.",
  default_url_moved: "Some operations v1's defaults reached would go to another URL in v2, so they are not allowed.",
  style_lost: "v1 sent other providers' API styles to the connection's base URL. v2 does not serve them on this connection type.",
  default_path_lost: "v2 does not serve some paths v1 allowed by default.",
  called_path_lost: "v1's usage shows the app called paths v2 does not serve for it at the same URL.",
  route_empty: "Nothing v1 allowed on a connection can be served in v2, so the app no longer reaches it.",
  model_spelling: "A model list v2 would spell differently is not moved, with its route.",
  vercel_without_models: "A Vercel AI Gateway route with no model list is not moved: v1's prefix limited it in a way v2 cannot hold.",
  models_narrowed: "v2 has one model list per connection, so some operations now take fewer models than in v1.",
  operation_models_widen: "An operation the shared model list would widen is not moved.",
  model_rewrite_moves: "A listed model whose rewrite would reach another model in v2 is dropped from the list.",
  rewrite_spelling: "A rewrite v2 would spell differently is not moved, with the routes that could carry it.",
  rewrite_prefixed: "A rewrite only Vercel AI Gateway carries now names the full model.",
  rewrite_mixed: "A rewrite carried by Vercel AI Gateway and other connections keeps the short name, which Vercel now refuses.",

  // Listed paths and passthrough (plan 9.1).
  path_spelling: "A listed path v2 would read differently (spaces, or . and .. parts) is not moved.",
  path_slashes: "A listed path with repeated slashes is not moved: v2 reads them as one.",
  path_slash_twin: "A listed path v2 cannot tell apart from another of the app's paths is not moved.",
  path_literal_part: "A listed path with a {…} part v1 matched as literal text is not moved: v2 would read it as any value.",
  path_partial_model: "A listed path whose {model} covers only part of the model name is not moved.",
  path_url_moved: "A listed path v2 would send to another URL than v1 is not moved.",
  path_rewrite_moves: "A listed path whose model the app rewrites would go to another URL in v2, so it is not moved.",
  path_other_provider: "A listed path that is another provider's API on this connection is not moved.",
  path_vercel_passthrough: "A listed path Vercel AI Gateway serves no operation for is not moved: v2 lists no passthrough path through it.",
  path_template: "A passthrough path with a {…} part is not moved: v2 decodes and encodes again what it captures.",
  passthrough_refused: "A passthrough path the console's save rules refuse, or that v2 would send elsewhere, is not moved.",
  passthrough_set_other: "v2 lists passthrough paths per connection. The app's set differs from the one the connection now lists, so its paths are not moved.",
  passthrough_widened: "A passthrough path one app listed can now be reached by other apps on the same connection.",
  safe_defaults: "A listed path that mints a short-lived secret gets the safe defaults a new listing gets.",
  fixed_model: "v1 used a fixed model for requests to a path that named none. v2 refuses a request that names no model.",
  clamp: "v1 capped output in another field than v2 does for this operation.",

  // Custom Endpoints.
  endpoint_style: "A Custom Endpoint of an API style v2 Custom Endpoints do not speak is not moved.",
  endpoint_target: "A Custom Endpoint v2 cannot send where v1 sent it is not moved.",
  fallback_dropped: "A Custom Endpoint's fallback v2 cannot send where v1 sent it is dropped.",

  // History.
  history_account_missing: "History of an account that is not in v2 has no owner there, and is not moved.",
  history_app_missing: "History of an app that is not in v2 (deleted, or not moved) is not moved.",
  history_time_unreadable: "A history row whose time cannot be read is not moved.",
  charge_too_old: "Charges older than 89 days are not copied: v2 deletes charges at 90 days, and one deleted during the run would be counted twice.",
  charge_customer_rate_guess: "v1 never stored which price it used. A charge for a model the connection has its own price for is labelled customer_rate, a guess.",
  charge_estimate_kept: "v1 priced these at the closest known price for a service mode with no exact one. They stay marked as estimates.",
  charge_cost_source_unknown: "A charge with a cost source v2 does not know is moved as unresolved.",
  charge_operation_unrecognized: "The operation of these charges could not be named, so they show as unrecognized.",
  end_user_blocked: "End users v1 blocked stay blocked in v2.",
  rejection_reason_unknown: "A refusal of a reason v2 does not have is not moved.",
  rejection_reason_renamed: "A refusal v2 names otherwise moves under v2's name.",
  rejection_value_unrecognized: "A refusal's model or provider v2 does not know is stored as unrecognized, as v2 does.",
  auth_event_unknown: "A sign-in event of a kind v2 does not have is not moved.",
  rollup_left_out: "v1's day totals hold only usage older than 90 days, which no run copies. They are not moved.",

  // Stored conversations.
  conversations_no_bucket: "The v2 deployment has no conversation bucket, so stored conversations are not copied.",
  conversations_not_copied: "Stored conversations were not copied in this run, on purpose (--no-conversations), or because the run did not apply.",
  conversations_copied: "Stored conversations were copied into v2's bucket, under each app's account.",
  conversation_unexpected: "Objects under an app's folder in v1's bucket that v1 does not write were left where they are.",
  bucket_folder_unexpected: "Folders in v1's conversation bucket whose names are not v1 app ids were left alone and not retired.",
  retired_from_bucket: "App ids found only in v1's conversation bucket (deleted apps) are retired, so v2 never gives them out again.",
  conversation_batch_split: "A batch of records that spans UTC midnight is split by day, as v2 keeps one UTC day per batch.",
  conversation_unreadable: "A stored batch that could not be read is not copied.",
  conversation_copy_failed: "Copying an app's stored conversations stopped. Run again to copy the rest.",
} as const;

export type ReportCode = keyof typeof REPORT_CODES;

export function explain(code: ReportCode): string {
  return REPORT_CODES[code];
}
