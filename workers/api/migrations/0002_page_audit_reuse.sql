-- Nullable for existing rows and single audits, which have no slice dependency evidence.
ALTER TABLE page_audits ADD COLUMN reuse_json TEXT;
ALTER TABLE page_audits ADD COLUMN scan_started_at INTEGER;
