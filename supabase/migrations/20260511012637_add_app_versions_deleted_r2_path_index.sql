CREATE INDEX IF NOT EXISTS "idx_app_versions_deleted_r2_path"
ON "public"."app_versions" USING "btree" ("owner_org", "app_id", "r2_path")
WHERE ("deleted" = true);

CREATE INDEX IF NOT EXISTS "idx_manifest_app_version_id_s3_path"
ON "public"."manifest" USING "btree" ("app_version_id", "s3_path");

CREATE TABLE IF NOT EXISTS "public"."deleted_app_version_manifest_paths" (
  "app_version_id" bigint NOT NULL REFERENCES "public"."app_versions" ("id") ON DELETE CASCADE,
  "owner_org" uuid NOT NULL,
  "app_id" character varying NOT NULL,
  "s3_path" character varying NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("app_version_id", "s3_path")
);

CREATE INDEX IF NOT EXISTS "idx_deleted_app_version_manifest_paths_lookup"
ON "public"."deleted_app_version_manifest_paths" USING "btree" ("owner_org", "app_id", "s3_path");
