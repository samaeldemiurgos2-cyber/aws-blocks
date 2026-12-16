-- Supabase E2E test schema.
-- Applied automatically by test/apply-schema.ts at the start of E2E runs.
-- All statements are idempotent (IF NOT EXISTS / DROP IF EXISTS).

-- ── Existing: todos (auth.uid() policy — should be SKIPPED by db pull) ──

CREATE TABLE IF NOT EXISTS todos (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid NOT NULL,
  content text NOT NULL,
  done boolean NOT NULL DEFAULT false
);

ALTER TABLE todos ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_own_todos" ON todos;
CREATE POLICY "users_own_todos" ON todos
  FOR ALL USING (auth.uid() = user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON todos TO authenticated;

-- ── Composite PK ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS composite_pk_items (
  order_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity integer NOT NULL DEFAULT 1,
  PRIMARY KEY (order_id, product_id)
);

ALTER TABLE composite_pk_items ENABLE ROW LEVEL SECURITY;
-- db pull only generates CRUD for tables with RLS enabled. This policy shares the
-- table with every signed-in user on purpose, so the CRUD E2E can exercise it.
DROP POLICY IF EXISTS "shared" ON composite_pk_items;
CREATE POLICY "shared" ON composite_pk_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON composite_pk_items TO authenticated;

-- ── No PK (append-only log) ─────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS no_pk_log (
  event_type text NOT NULL,
  payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- No test reaches this table through an API role: the E2E only reads its column
-- types over the direct connection. RLS is on with no policy and the API roles
-- hold no privilege on it (TRUNCATE included, which RLS does not restrict), so
-- the project's Data API cannot read or change it.
ALTER TABLE no_pk_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON no_pk_log FROM anon, authenticated;

-- ── Unmapped PG types ───────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS exotic_types (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  display_name citext NOT NULL,
  ip_address inet,
  search_vector tsvector
);

ALTER TABLE exotic_types ENABLE ROW LEVEL SECURITY;
-- db pull only generates CRUD for tables with RLS enabled. This policy shares the
-- table with every signed-in user on purpose, so the CRUD E2E can exercise it.
DROP POLICY IF EXISTS "shared" ON exotic_types;
CREATE POLICY "shared" ON exotic_types FOR ALL TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON exotic_types TO authenticated;

-- ── Reserved-word columns ───────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS reserved_cols (
  id serial PRIMARY KEY,
  "order" integer NOT NULL,
  "group" text,
  "select" boolean NOT NULL DEFAULT false
);

ALTER TABLE reserved_cols ENABLE ROW LEVEL SECURITY;
-- db pull only generates CRUD for tables with RLS enabled. This policy shares the
-- table with every signed-in user on purpose, so the CRUD E2E can exercise it.
DROP POLICY IF EXISTS "shared" ON reserved_cols;
CREATE POLICY "shared" ON reserved_cols FOR ALL TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON reserved_cols TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE reserved_cols_id_seq TO authenticated;

-- ── OIDC-compatible RLS (auth.jwt(), NOT auth.uid()) — should be INCLUDED ─

CREATE TABLE IF NOT EXISTS jwt_policy_table (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  owner_sub text NOT NULL,
  content text NOT NULL
);

ALTER TABLE jwt_policy_table ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "jwt_sub_policy" ON jwt_policy_table;
CREATE POLICY "jwt_sub_policy" ON jwt_policy_table
  FOR ALL USING ((auth.jwt() ->> 'sub') = owner_sub);

GRANT SELECT, INSERT, UPDATE, DELETE ON jwt_policy_table TO authenticated;

-- ── anon: nothing but SELECT on todos ───────────────────────────────────

-- Supabase grants anon every privilege on each table and sequence created in
-- public, and the anon key is publishable. RLS does not restrict TRUNCATE, so
-- the grants are removed here, for the objects above, for the ones the suites
-- left behind, and for the ones they create later. The scoped E2E reads todos
-- as anon to show that RLS returns no rows, so that one SELECT stays.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
GRANT SELECT ON todos TO anon;
