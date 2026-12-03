-- Compact page audit summaries: PRIMARY KEY only (ZERO secondary indexes!)
-- Every secondary index doubles D1 row writes on upsert. Keeping only the composite PK
-- reduces D1 write cost to 1 row write per changed page (~$1.20 / 4M pages/mo at 30% churn).
CREATE TABLE IF NOT EXISTS page_audits (
  tenant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  page_key TEXT NOT NULL,
  url TEXT NOT NULL,
  final_url TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  etag TEXT,
  content_hash TEXT NOT NULL,
  audit_hash TEXT NOT NULL,
  build_key TEXT NOT NULL,
  seo_score INTEGER,
  a11y_score INTEGER,
  bp_score INTEGER,
  perf_score INTEGER,
  agentic_score INTEGER,
  perf_source TEXT NOT NULL DEFAULT 'static',
  failing_json TEXT NOT NULL,
  csr_shell INTEGER NOT NULL DEFAULT 0,
  lhr_r2_key TEXT,
  wasm_ms REAL NOT NULL DEFAULT 0,
  audited_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, site_key, page_key)
) WITHOUT ROWID;

-- Async slice batch tracking (1 row created + 1 row completed per 15-page slice).
CREATE TABLE IF NOT EXISTS slice_jobs (
  job_id TEXT PRIMARY KEY NOT NULL,
  tenant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  build_key TEXT NOT NULL,
  status TEXT NOT NULL,
  pages_total INTEGER NOT NULL,
  pages_audited INTEGER NOT NULL DEFAULT 0,
  pages_unchanged INTEGER NOT NULL DEFAULT 0,
  pages_skipped INTEGER NOT NULL DEFAULT 0,
  pages_failed INTEGER NOT NULL DEFAULT 0,
  asset_cache_hits INTEGER NOT NULL DEFAULT 0,
  asset_fetches INTEGER NOT NULL DEFAULT 0,
  d1_writes INTEGER NOT NULL DEFAULT 0,
  r2_writes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
) WITHOUT ROWID;
