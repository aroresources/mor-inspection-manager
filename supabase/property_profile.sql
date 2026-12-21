-- Shared "Property Info" fields used across the document generators
-- (Tenant Selection Plan, House Rules, EIV). Entered once on the Overview tab;
-- each generator inherits these as defaults and can still override per-document.
alter table properties add column if not exists occupancy_type   text; -- family | elderly | elderly_disabled
alter table properties add column if not exists program_type     text; -- section8 | section202_8 | pac_prac | section811_prac | section236 | other
alter table properties add column if not exists state            text; -- e.g. PA, NJ, CT (drives TSP NJ module + House Rules late-fee rule)
alter table properties add column if not exists phone            text; -- property / office phone
alter table properties add column if not exists hap_contract_no  text;
alter table properties add column if not exists num_units        text;
alter table properties add column if not exists managing_agent   text;
alter table properties add column if not exists doc_effective_date text; -- default effective date shown on generated documents
