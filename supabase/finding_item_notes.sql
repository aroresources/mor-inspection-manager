-- ============================================================================
-- MOR Inspection Manager — per-finding notes.
-- Stores a JSON array of dated note entries ({ id, date, text }) on each
-- finding, shown in the finding editor (same style as prep-item notes).
-- Idempotent.
-- ============================================================================
alter table findings add column if not exists notes jsonb;
