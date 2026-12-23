// "Help Thozhan learn": each customer's own yes or no (no row: on by default), and, only while it is on, what they said to
// ResQNow-Thozhan with names and numbers taken out (services/voiceLearning.js). Text only, never sound.
export const voice_learning_consents = `
CREATE TABLE IF NOT EXISTS voice_learning_consents (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  is_on BOOLEAN NOT NULL DEFAULT FALSE,
  policy_version VARCHAR(20) NOT NULL,
  changed_at DATETIME(3) NOT NULL,
  UNIQUE KEY uniq_voice_learning_consents_user (user_id)
)
`.trim();

export const voice_learning_conversations = `
CREATE TABLE IF NOT EXISTS voice_learning_conversations (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  client_key VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  policy_version VARCHAR(20) NOT NULL,
  outcome ENUM('form','left') NOT NULL,
  sentences SMALLINT UNSIGNED NOT NULL,
  turns JSON NOT NULL,
  understood JSON NOT NULL,
  confirmed JSON NULL,
  created_at DATETIME(3) NOT NULL,
  UNIQUE KEY uniq_voice_learning_conversations_key (user_id, client_key),
  INDEX idx_voice_learning_conversations_created (created_at)
)
`.trim();
