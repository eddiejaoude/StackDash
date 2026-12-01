-- Sample data (#676): a new job kind. Added in a migration of its own because a new enum value
-- cannot be used in the transaction that adds it, and the next migration uses it in an index, a
-- function, and claim_sync_jobs.
--
-- sample_data: builds the history behind "Explore with sample data" for one workspace, queued by
--   the Server Action once the simulated providers are connected, so the request returns at once.

alter type public.sync_job_kind add value if not exists 'sample_data';
