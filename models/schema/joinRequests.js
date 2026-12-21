// Someone who wants to join and left four details on the technician sign-up page. The office calls them, then
// selects them (they are sent the full form) or rejects them. One row for a number, however often they ask.
export const technician_join_requests = `
CREATE TABLE IF NOT EXISTS technician_join_requests (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  services JSON NOT NULL,
  area VARCHAR(160) NULL,
  latitude DECIMAL(10,7) NULL,
  longitude DECIMAL(10,7) NULL,
  language VARCHAR(5) NULL,
  status ENUM('waiting','selected','rejected','applied') NOT NULL DEFAULT 'waiting',
  note VARCHAR(500) NULL,
  asked_count INT UNSIGNED NOT NULL DEFAULT 1,
  asked_at DATETIME(3) NOT NULL,
  decided_at DATETIME(3) NULL,
  decided_by VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uniq_technician_join_requests_phone (phone),
  INDEX idx_technician_join_requests_status (status, asked_at)
)
`.trim();
