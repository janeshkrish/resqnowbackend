// What the company website says that only the office knows: the next cities, how to write or visit, the public pages.
// Counts, prices and the cities already served are worked out from the live data instead, never typed here.
export const website_settings = `
CREATE TABLE IF NOT EXISTS website_settings (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  setting_key VARCHAR(64) NOT NULL,
  setting_value JSON NOT NULL,
  set_by VARCHAR(255) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_website_settings_key (setting_key)
)
`.trim();
