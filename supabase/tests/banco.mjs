// Banco Postgres em memória (PGlite) com o mínimo do Supabase, para testar as migrations.
// Uso: npm i --no-save @electric-sql/pglite && node supabase/tests/seguranca.mjs
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { unaccent } from '@electric-sql/pglite/contrib/unaccent';
import fs from 'node:fs';
export async function load(repo, { until, quiet } = {}) {
  const db = await PGlite.create({ extensions: { pgcrypto, uuid_ossp, unaccent } });
  await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create role supabase_auth_admin nologin;
  create schema auth; create schema storage; create schema extensions; create schema cron; create schema net; create schema vault;
  grant usage on schema public, auth, extensions, storage to anon, authenticated, service_role;
  create table auth.users(id uuid primary key default gen_random_uuid(), phone text, email text, raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}', created_at timestamptz default now(), updated_at timestamptz default now(), last_sign_in_at timestamptz, phone_confirmed_at timestamptz, email_confirmed_at timestamptz, deleted_at timestamptz);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select nullif(current_setting('request.jwt.claim.role', true),'') $$;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true),''),'{}')::jsonb $$;
  create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql as $$ select string_to_array(name,'/') $$;
  create function cron.schedule(a text,b text,c text) returns bigint language sql as $$ select 1::bigint $$;
  create function cron.schedule(b text,c text) returns bigint language sql as $$ select 1::bigint $$;
  create function cron.unschedule(a text) returns boolean language sql as $$ select true $$;
  create table cron.job(jobid bigint, jobname text);
  create function net.http_post(url text, headers jsonb default '{}', body jsonb default '{}') returns bigint language sql as $$ select 1::bigint $$;
  create publication supabase_realtime;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  set search_path = public, extensions;
  `);
  const dir = repo + '/supabase/migrations';
  const failed = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (until && f >= until) break;
    const sql = fs.readFileSync(`${dir}/${f}`, 'utf8').replace(/CREATE EXTENSION[^;]*\b(pg_net|pg_cron|vector)\b[^;]*;/gi, '');
    try { await db.exec(sql); } catch (e) { failed.push(f.slice(0, 14) + ' ' + e.message); try { await db.exec('rollback'); } catch {} }
    await db.exec('set search_path = public, extensions');
  }
  if (failed.length && !quiet) console.log('MIGRATIONS COM ERRO:', failed);
  db.failed = failed;
  return db;
}
export async function as(db, role, sub, sql) {
  await db.exec(`select set_config('request.jwt.claim.sub','${sub ?? ''}',false), set_config('request.jwt.claim.role','${role}',false); set role ${role};`);
  try { return { rows: (await db.query(sql)).rows, n: undefined }; }
  catch (e) { return { error: e.message }; }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('request.jwt.claim.role','',false)`); }
}
