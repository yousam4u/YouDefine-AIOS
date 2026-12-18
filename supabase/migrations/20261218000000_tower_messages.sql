-- 메시지 관제탑: 문자(SMS)·카카오톡처럼 공식 읽기 API가 없는 채널을
-- 휴대폰 전달 앱이 POST /tower/ingest 로 밀어 넣으면 여기에 쌓입니다.
create table if not exists public.tower_messages (
  id          bigint generated always as identity primary key,
  source      text        not null check (source in ('sms', 'kakao', 'email', 'slack', 'etc')),
  sender      text,
  title       text,
  body        text,
  received_at timestamptz not null default now(),
  seen        boolean     not null default false,
  created_at  timestamptz not null default now()
);

create index if not exists tower_messages_unseen_idx
  on public.tower_messages (source, received_at desc)
  where seen = false;

-- 정책(policy)을 하나도 만들지 않으므로 anon/publishable 키로는 읽고 쓸 수 없습니다.
-- 접근은 Edge Function 안의 secret(service role) 키로만 합니다.
alter table public.tower_messages enable row level security;
