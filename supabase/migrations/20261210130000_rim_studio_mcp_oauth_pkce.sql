-- OAuth 2.1 authorization-code + PKCE storage for the RIM Studio MCP resource server.
create table if not exists public.rim_mcp_oauth_clients (
  client_id text primary key check (client_id ~ '^rim_client_[A-Za-z0-9_-]{40,64}$'),
  client_name text not null check (char_length(btrim(client_name)) between 1 and 120),
  redirect_uris jsonb not null check (jsonb_typeof(redirect_uris) = 'array' and jsonb_array_length(redirect_uris) between 1 and 20),
  created_at timestamptz not null default now()
);

create table if not exists public.rim_mcp_oauth_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  client_id text not null references public.rim_mcp_oauth_clients(client_id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  redirect_uri text not null check (char_length(redirect_uri) between 1 and 2048),
  code_challenge text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43,128}$'),
  scope text not null check (char_length(scope) between 1 and 200),
  resource text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists rim_mcp_oauth_codes_expiry_idx on public.rim_mcp_oauth_codes(expires_at) where used_at is null;

create table if not exists public.rim_mcp_oauth_tokens (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  client_id text not null references public.rim_mcp_oauth_clients(client_id) on delete cascade,
  access_token_hash text not null unique check (access_token_hash ~ '^[0-9a-f]{64}$'),
  refresh_token_hash text not null unique check (refresh_token_hash ~ '^[0-9a-f]{64}$'),
  scope text not null check (char_length(scope) between 1 and 200),
  resource text not null,
  access_expires_at timestamptz not null,
  refresh_expires_at timestamptz not null,
  family_id uuid not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists rim_mcp_oauth_tokens_owner_idx on public.rim_mcp_oauth_tokens(owner_id, created_at desc);
create index if not exists rim_mcp_oauth_tokens_family_idx on public.rim_mcp_oauth_tokens(family_id) where revoked_at is null;

alter table public.rim_mcp_oauth_clients enable row level security;
alter table public.rim_mcp_oauth_codes enable row level security;
alter table public.rim_mcp_oauth_tokens enable row level security;
revoke all on table public.rim_mcp_oauth_clients, public.rim_mcp_oauth_codes, public.rim_mcp_oauth_tokens from public, anon, authenticated;
grant select, insert, update, delete on table public.rim_mcp_oauth_clients, public.rim_mcp_oauth_codes, public.rim_mcp_oauth_tokens to service_role;

comment on table public.rim_mcp_oauth_clients is 'Dynamically registered public MCP OAuth clients; PKCE is mandatory and no client secret is issued.';
comment on table public.rim_mcp_oauth_codes is 'Hashed, one-time, short-lived OAuth authorization codes bound to a user, client, redirect URI and PKCE challenge.';
comment on table public.rim_mcp_oauth_tokens is 'Hashed, revocable OAuth access/refresh credentials scoped to a RIM Studio account.';
