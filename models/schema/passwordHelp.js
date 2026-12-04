// A technician who forgot their password asks from the login page. The office calls the number
// on their record, checks it is them, and reads out a temporary password (it works once, for a day).
// technician_id is empty when no technician has the number that was typed.
export const technician_password_requests = `
CREATE TABLE IF NOT EXISTS technician_password_requests (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  technician_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  phone VARCHAR(20) NOT NULL,
  status ENUM('open','done','closed') NOT NULL DEFAULT 'open',
  outcome VARCHAR(32) NULL,
  asked_count INT UNSIGNED NOT NULL DEFAULT 1,
  call_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  last_call_at DATETIME(3) NULL,
  last_asked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  handled_at DATETIME(3) NULL,
  handled_by VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_password_requests_status (status, created_at),
  INDEX idx_password_requests_technician (technician_id, status),
  INDEX idx_password_requests_phone (phone, status)
)
`.trim();
