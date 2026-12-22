-- Deleting an account failed as soon as it had hosted one room. The room now stays, without a host.
alter table public.rooms
  drop constraint rooms_host_user_id_fkey,
  add constraint rooms_host_user_id_fkey foreign key (host_user_id) references auth.users (id) on delete set null;
