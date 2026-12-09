-- CA follow-up reconciliation: a place to store the contract administrator's
-- comment on a finding when they return an updated MOR report after the
-- owner/agent has responded. Populated by the "Scan CA follow-up" action on the
-- Findings tab, which also sets the finding's status to "Follow Up".
alter table findings add column if not exists ca_comment text;
