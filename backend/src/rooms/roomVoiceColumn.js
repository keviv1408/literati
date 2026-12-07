'use strict';

async function withRoomVoiceColumn(run) {
  const result = await run(true);
  const error = result.error;
  const missingColumn = error?.code === '42703' && /^column (?:[\w".]+\.)?"?voice_enabled"? (?:of relation "rooms" )?does not exist$/.test(error.message);
  const missingFromCache = error?.code === 'PGRST204' && error.message === "Could not find the 'voice_enabled' column of 'rooms' in the schema cache";
  return missingColumn || missingFromCache ? run(false) : result;
}

module.exports = { withRoomVoiceColumn };
