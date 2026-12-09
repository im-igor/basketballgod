alter table players
  add column if not exists height_cm integer,
  add column if not exists weight_kg numeric,
  add column if not exists birth_date date,
  add column if not exists shirt_size text,
  add column if not exists shorts_size text,
  add column if not exists personal_email text,
  add column if not exists jersey_number text,
  add column if not exists uniform_issued boolean not null default false;

create table if not exists player_applications (
  id serial primary key,
  tg_user_id bigint not null unique,
  tg_login text not null,
  name text not null,
  requested_team text not null check (requested_team in ('RED','BLACK')),
  height_cm integer not null check (height_cm between 120 and 230),
  weight_kg numeric not null check (weight_kg between 35 and 250),
  birth_date date not null,
  shirt_size text not null,
  shorts_size text not null,
  personal_email text not null,
  status text not null default 'PENDING' check (status in ('PENDING','APPROVED','REJECTED')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create index if not exists idx_player_applications_status_created
  on player_applications (status, created_at desc);

create unique index if not exists idx_players_tg_user_id_unique
  on players (tg_user_id) where tg_user_id is not null;
