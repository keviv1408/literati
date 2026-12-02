import { trackEvent } from '@/lib/analytics';

export function trackLobbyGameStarted(players: ReadonlyArray<{ isBot?: boolean }>, startedFromHome: boolean) {
  const bots = players.filter(player => player.isBot).length;
  trackEvent('lobby_game_started', {
    player_count: players.length,
    human_count: players.length - bots,
    bot_count: bots,
    started_from_home_with_bots: startedFromHome,
  });
}
