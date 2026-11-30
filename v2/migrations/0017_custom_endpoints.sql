-- Presets are Custom Endpoints again, as in v1: an app's `presets` setting
-- is now `endpoints`. The app config is strict, so a stored `presets` key
-- would make the app unreadable. Only apps that have the key change.
UPDATE `app`
SET `config_json` = json_set(json_remove(`config_json`, '$.presets'), '$.endpoints', json(json_extract(`config_json`, '$.presets')))
WHERE json_type(`config_json`, '$.presets') IS NOT NULL;
