-- ============================================================
-- HUGG v3 — Complete Supabase Schema
-- Run in: Supabase > SQL Editor > New Query
-- ============================================================

drop table if exists call_summaries cascade;
drop table if exists slot_locks cascade;
drop table if exists bookings cascade;
drop table if exists product_nutritionist cascade;
drop table if exists holidays cascade;
drop table if exists nutritionists cascade;

-- 1. NUTRITIONISTS
create table nutritionists (
  id                    serial primary key,
  name                  text not null,
  phone                 text,
  email                 text,
  bio                   text,
  specialty             text not null default 'general',
  password              text not null default 'hugg1234',
  work_start            text default '10:00',
  work_end              text default '18:00',
  max_bookings_per_day  int  default 8,
  working_days          text[] default array['Mon','Tue','Wed','Thu','Fri'],
  active                boolean default true,
  created_at            timestamptz default now()
);

-- 2. PRODUCT → NUTRITIONIST
create table product_nutritionist (
  id              serial primary key,
  product         text not null,
  nutritionist_id int references nutritionists(id) on delete cascade
);

-- 3. HOLIDAYS
create table holidays (
  id              serial primary key,
  date            date not null,
  note            text,
  nutritionist_id int references nutritionists(id) on delete cascade,
  -- null nutritionist_id = global holiday
  created_at      timestamptz default now()
);

-- 4. BOOKINGS
create table bookings (
  id                  uuid primary key default gen_random_uuid(),
  customer_name       text not null,
  customer_phone      text not null,
  product             text,
  symptoms            text[],
  stool_type          text,
  conditions          text[],
  nutritionist_id     int references nutritionists(id),
  slot_date           date not null,
  slot_time           text not null,
  status              text default 'pending',
  notes               text,
  created_at          timestamptz default now()
);

-- 5. SLOT LOCKS
create table slot_locks (
  id              serial primary key,
  nutritionist_id int references nutritionists(id) on delete cascade,
  slot_date       date not null,
  slot_time       text not null,
  booking_id      uuid references bookings(id) on delete cascade,
  unique(nutritionist_id, slot_date, slot_time)
);

-- 6. CALL SUMMARIES (from n8n webhook)
create table call_summaries (
  id                serial primary key,
  booking_id        uuid references bookings(id) on delete set null,
  customer_phone    text,
  summary           text,
  transcript        text,
  duration_minutes  int,
  sentiment         text,
  created_at        timestamptz default now()
);

-- RLS
alter table nutritionists        enable row level security;
alter table product_nutritionist enable row level security;
alter table holidays             enable row level security;
alter table bookings             enable row level security;
alter table slot_locks           enable row level security;
alter table call_summaries       enable row level security;

create policy "all nutritionists"  on nutritionists        for all using (true);
create policy "all pn"             on product_nutritionist for all using (true);
create policy "all holidays"       on holidays             for all using (true);
create policy "all bookings"       on bookings             for all using (true);
create policy "all slot_locks"     on slot_locks           for all using (true);
create policy "all summaries"      on call_summaries       for all using (true);

-- SEED: 5 nutritionists (password: hugg1234 — change after setup)
insert into nutritionists (name, phone, email, bio, specialty, password, working_days) values
  ('Dt. Priya Sharma',  '+91 98000 00001', 'priya@hugg.in',   'Upper gut — acidity, heartburn & stomach lining',     'upper',     'hugg1234', array['Mon','Tue','Wed','Thu','Fri']),
  ('Dt. Ananya Mehta',  '+91 98000 00002', 'ananya@hugg.in',  'Diabetes, blood sugar & metabolic health',             'metabolic', 'hugg1234', array['Mon','Tue','Wed','Thu','Fri']),
  ('Dt. Kavya Nair',    '+91 98000 00003', 'kavya@hugg.in',   'Lower gut — Colitis, Crohn''s & IBD',                  'lower',     'hugg1234', array['Mon','Tue','Wed','Thu','Fri']),
  ('Dt. Ritu Patel',    '+91 98000 00004', 'ritu@hugg.in',    'General gut health & complex cases',                   'general',   'hugg1234', array['Mon','Tue','Wed','Thu','Fri']),
  ('Dt. Simran Kaur',   '+91 98000 00005', 'simran@hugg.in',  'Lower gut specialist — stool issues & gut microbiome', 'lower',     'hugg1234', array['Mon','Tue','Wed','Thu','Fri']);

-- SEED: product mappings
insert into product_nutritionist (product, nutritionist_id) values
  ('ColCalm', 1), ('ColCalm', 3),
  ('Tumgard', 2), ('Tumgard', 4),
  ('Mango Leaf Tonic', 2), ('Mango Leaf Tonic', 5),
  ('Kalmegh Bitter', 3), ('Kalmegh Bitter', 5);
