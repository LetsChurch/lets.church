-- The new column starts at 2; carry over the uploads last transcoded by version 1.
UPDATE "upload_record" SET "transcode_pipeline_version" = "pipeline_version" WHERE "pipeline_version" <> 2;
