-- Preflight on the FILES database for the chosen environment before ALTER:
SELECT DATABASE();
SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'storages';
SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'storages' AND COLUMN_NAME = 'token_enc';
-- Execute this ALTER only when token_enc is absent; never run against both environments implicitly.
ALTER TABLE storages ADD COLUMN token_enc TEXT NULL;
CREATE TABLE IF NOT EXISTS admin_operation_receipts (
  operation_id CHAR(36) NOT NULL,
  request_hash VARCHAR(64) NOT NULL,
  result_json LONGTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
