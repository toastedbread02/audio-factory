/* ==========================================================================
   AUDIO FACTORY — authentication configuration

   Fill these two values in from your auth project (Supabase → Project
   Settings → API). Both are public by design: the anon key is meant to ship in
   a browser, and this file contains no allowlist and no secret.

   Security is not decided in this file. It is decided in Postgres:
   supabase/schema.sql defines who counts as a moderator, keeps submitted
   audio and takes in private buckets, and applies row-level security to every
   read and write. A visitor who edits this file gains nothing.

   NEVER put a service_role / secret key in this file, or anywhere in a website.

   url:      https://<your-project-ref>.supabase.co   (no trailing slash)
   anonKey:  the "anon" or "publishable" key
   ========================================================================== */

window.AUDIO_FACTORY_AUTH = {
  url: 'https://wclcrfivcqhtiudclbel.supabase.co',
  anonKey: 'sb_publishable_Cu5ghsvhFmEtSxAuau8egQ_vyb2NJ0p'
};
