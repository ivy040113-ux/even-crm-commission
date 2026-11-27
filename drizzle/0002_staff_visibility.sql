ALTER TABLE preview_month ADD COLUMN staff_rev INTEGER NOT NULL DEFAULT -1;
--> statement-breakpoint
CREATE INDEX rule_staff_person ON rule(kind,json_extract(data,'$.staff_id'));
