-- The deployment sets the password separately so no credential is stored in migrations.
create role literati_game_writer login connection limit 8;
alter role literati_game_writer set statement_timeout = '10s';
grant usage on schema public to literati_game_writer;
grant usage on type public.room_status to literati_game_writer;

grant select (id, status, game_start_id, game_generation, game_sequence, game_write_id, game_state),
      update (status, game_start_id, game_generation, game_sequence, game_write_id, game_state, checkpoint_sequence)
  on public.rooms to literati_game_writer;
create policy game_writer_read_rooms on public.rooms for select to literati_game_writer
  using (status in ('starting', 'in_progress', 'completed', 'abandoned'));
create policy game_writer_update_rooms on public.rooms for update to literati_game_writer
  using (status in ('starting', 'in_progress', 'completed', 'abandoned'))
  with check (status in ('in_progress', 'completed', 'abandoned'));

grant select (room_id), insert (room_id, sequence, event), delete
  on public.game_updates to literati_game_writer;
create policy game_writer_find_updates on public.game_updates for select to literati_game_writer using (true);
create policy game_writer_append_updates on public.game_updates for insert to literati_game_writer with check (true);
create policy game_writer_clear_updates on public.game_updates for delete to literati_game_writer using (true);

grant execute on function
  public.save_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status),
  public.complete_game_update(uuid, uuid, integer, uuid, jsonb, jsonb, public.room_status),
  public.increment_user_stats(uuid, integer, integer, integer, integer, integer, integer, integer)
  to literati_game_writer;
