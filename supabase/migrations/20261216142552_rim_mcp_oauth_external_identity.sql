-- RIM Messenger and RIM Studio intentionally use separate Supabase Auth projects.
-- OAuth owner_id is the immutable UUID returned by RIM Messenger Auth, not a local
-- Studio auth.users identity. Keep the UUID typed, but do not enforce a cross-project FK.
alter table public.rim_mcp_oauth_codes
  drop constraint if exists rim_mcp_oauth_codes_owner_id_fkey;

alter table public.rim_mcp_oauth_tokens
  drop constraint if exists rim_mcp_oauth_tokens_owner_id_fkey;

comment on column public.rim_mcp_oauth_codes.owner_id is
  'UUID of the principal authenticated by the RIM Messenger Auth project; intentionally has no local auth.users foreign key.';

comment on column public.rim_mcp_oauth_tokens.owner_id is
  'UUID of the principal authenticated by the RIM Messenger Auth project; intentionally has no local auth.users foreign key.';
