-- ============================================================================
-- MOR Inspection Manager — MOR-level prep notes.
-- Stores a JSON array of dated note entries ({ id, date, text }) shown at the
-- top of the Prep tab, separate from the per-item notes on each prep task.
-- Idempotent.
-- ============================================================================
alter table mors add column if not exists prep_notes jsonb;
