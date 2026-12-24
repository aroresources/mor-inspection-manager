-- ============================================================================
-- MOR Inspection Manager — MOR-level findings notes.
-- Stores a JSON array of dated note entries ({ id, date, text }) shown at the
-- top of the Findings tab, separate from the Prep notes (prep_notes).
-- Idempotent.
-- ============================================================================
alter table mors add column if not exists findings_notes jsonb;
