-- Guest recovery keys and private hands live in the server checkpoint.
revoke select, insert, update, delete, truncate, references, trigger on public.rooms from public,anon,authenticated;
grant select (id, code, host_user_id, player_count, card_removal_variant, status, created_at, updated_at, is_matchmaking)
  on public.rooms to authenticated;
