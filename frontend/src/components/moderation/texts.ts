import type { Action, ActiveRestriction, Case, CaseLine, Days, LogEntry, Report, Step } from '@/lib/moderationApi';

/** This page is in English only. The catalogs go to every player, so its words stay here. */
export const TEXT = {
  title: 'Player reports',
  home: 'Back to home',
  refresh: 'Refresh',
  tryAgain: 'Try again',
  loading: 'Loading',
  loadingQueue: 'Loading the list',
  loadedAt: 'Loaded {time}',
  account: 'account',
  guest: 'guest',
  signedOut: 'You are signed out, or your sign-in ran out. Nothing you typed is lost.',
  signIn: 'Sign in again in a new tab',
  signInAfter: 'Then come back to this tab.',

  alertsOff: 'Alert emails are off, so nobody hears about a new report. The runbook says how to turn them on.',
  alertFailed: 'The last alert email was not sent: {error}',
  queueStale: 'The list could not be loaded again. This is the list from {time}.',

  searchLabel: 'Exact name or player ID',
  search: 'Search',
  searchTitle: 'Find a player',
  searching: 'Searching',
  nobodyFound: 'Nobody found.',
  searchFailed: 'The search did not work. Try again.',

  back: 'Back to the list',
  playerId: 'Player ID {id}',
  caseGone: 'There is no record of this player any more.',
  caseFailed: 'This case could not be loaded.',
  caseStale: 'This case could not be loaded again. What you see may be out of date.',
  openReports: 'Open reports',
  noOpenReports: 'No open reports.',
  closedReports: 'Closed reports ({count})',
  reportedBy: 'Reported by {name}',
  reporterDeleted: 'Reported by someone whose account is deleted',
  room: 'Room {code}',
  fromProfile: 'From the profile page',
  nameThen: 'Name at the time: {name}',
  note: 'Note:',
  inCall: 'In the call:',
  reporter: 'reporter',
  unknownPlayer: 'Unknown player',
  to: 'to',
  endUnknown: '. Still in the call, or end not recorded',
  wasDismissed: 'Dismissed',
  wasActioned: 'Acted on',
  names: 'Name',
  nameNow: 'Now: {name}',
  usedNames: 'Names used in rooms ({count})',
  lines: 'Custom lines',
  noLines: 'No custom lines.',
  play: 'Play',
  stop: 'Stop',
  clipFailed: 'This clip does not play.',
  restrictions: 'In force now',
  noRestrictions: 'Nothing.',
  removedName: 'Name removed: {name}',
  since: 'since {time}',
  log: 'Earlier actions',
  noLog: 'None.',
  byModerator: '{time}, by {name}',
  deletedModerator: 'a deleted account',
  actions: 'What to do',

  cancel: 'Cancel',
  sending: 'Sending',
  howLong: 'For how long?',
  untilLifted: 'Until lifted',
  whichReports: 'Reports this closes',
  noReportsToClose: 'There are no open reports to close.',
  liftClosesNothing: 'This closes no reports.',
  noteLabel: 'Note for the log. Only moderators see it.',
  told: 'They see what is off, until when and how to appeal. They are not told about a report.',
  isTeen: '{name} is 13 to 17, so voice and custom lines are off anyway.',
  isTeenName: '{name} is 13 to 17 and gets app-made names only.',
  isUnder13: '{name} answered under 13 and cannot play anyway.',
  isUnanswered: '{name} has no age answer yet. Until there is one: no new seat, no voice, no custom lines and an app-made name.',
  isSuspended: '{name} is suspended, so voice and custom lines are off anyway.',
  guestAge: 'This works only from 18, and this page does not know the age of a guest.',
  isGuest: '{name} is a guest. This counts for this guest, and for an account they sign in to later on the same device.',
  notSaved: 'This try saved nothing. The server did not accept this. Try again in a minute.',
  unknown: 'No answer came. It may have been saved, so look under “Earlier actions” before you send it again.',
  refusedLater: 'The server did not accept this try. But an earlier one got no answer and may have been saved, so look under “Earlier actions” before you send it again.',
  needsCase: 'What you see may be out of date. Load the case before you send this.',
  loadCase: 'Load the case again',
  isNew: 'Not on this page when you opened this question: {what}. Check whether it is yours. Send it again only if you want a second one.',
  saved: 'Saved for {name}: {what}.',
  savedInPart: 'Some parts did not confirm. They are at the top of this page.',

  unconfirmed: 'Not confirmed yet',
  unconfirmedHelp: 'These rules are already in force. Only the parts named here did not confirm.',
  retry: 'Retry',
  retrying: 'Trying',
  retryFailed: 'That did not work. Try again.',
  retryStill: 'Still not confirmed.',
};

export const KINDS: Record<Report['kind'], string> = { name: 'Name', line: 'Custom line', voice: 'Voice', other: 'Something else' };

export const REASONS: Record<Report['reason'], string> = {
  harassment: 'Harassment', hate: 'Hate', threats: 'Threats', sexual: 'Sexual content', personal_info: 'Personal information', other: 'Other',
};

export const ACTIONS: Record<Action, string> = {
  remove_name: 'Remove name', remove_line: 'Remove line', voice_off: 'Voice off', lines_off: 'Lines off',
  suspend: 'Suspend', lift: 'Lift', dismiss: 'Dismiss', clear_age: 'Clear age answer',
};

export const STEPS: Record<Step, string> = {
  policy: 'the memory of the server', players: 'the screens of people at the table', voice: 'the voice call',
  clip: 'the recording in storage', seat: 'the seat in the room',
};

export const LINE_STATES: Record<CaseLine['state'], string> = { live: 'In use', retired: 'No longer in use', removed: 'Removed' };

export const LINE_OUTCOMES: Record<CaseLine['outcome'], string> = { given: 'said when giving a card', denied: 'said when refusing a card' };

const _RESTRICTIONS: Record<ActiveRestriction['kind'], string> = {
  voice: 'Voice off', lines: 'Custom lines off', suspended: 'Suspended', name: 'Name removed',
};

export const CONFLICTS: Record<string, string | undefined> = {
  report_closed: 'Someone already closed this report.',
  restriction_inactive: 'This restriction is already over.',
  not_possible: "This can't be done for this player any more.",
};
export const OTHER_CONFLICT = 'Something changed in the meantime.';
export const CONFLICT_HELP = 'This try saved nothing, and your note is kept.';
export const CONFLICT_UNSURE = 'But an earlier try got no answer and may have been saved, so this can be your own action. Look under “Earlier actions”. Your note is kept.';

const _DONE: Record<Action, string> = {
  remove_name: 'Name removed', remove_line: 'Line removed', voice_off: 'Voice off', lines_off: 'Custom lines off',
  suspend: 'Suspended', lift: 'Restriction lifted', dismiss: 'Reports dismissed', clear_age: 'Age answer cleared',
};

const _AGES: Record<NonNullable<Case['ageGroup']>, string> = { under_13: 'under 13', '13_to_17': '13 to 17', adult: '18 or over' };

/** What each action does, with `{name}` for the player and `{length}` for how long. */
export const EFFECTS: Record<Exclude<Action, 'remove_name' | 'lift'>, string> = {
  remove_line: "This line and its recording are deleted everywhere, also in games that are running. {name} can't save the same text again. This can't be undone.",
  voice_off: "{name} can't join voice {length}, and has to leave a call they are in now. This alone does not stop them from playing.",
  lines_off: "{name} can't make custom lines {length}, and nobody hears the ones they have. This alone does not stop them from playing.",
  suspend: "{name} can't take a seat in any room {length}. If they are in a game now, a bot takes that seat for good.",
  dismiss: 'The reports you tick are closed. Nothing changes for {name}.',
  clear_age: 'From now on this account counts as “no answer”: no new seat, no voice, no custom lines and an app-made name. When {name} next opens the app or joins a room, the account takes the answer saved on that device without asking. The app asks only if there is none. If that device answered under 13 less than 24 hours ago, the app neither asks nor lets them in until the 24 hours are over.',
};

export const REMOVE_NAME_EFFECT = {
  account: 'Nobody sees this name again. {name} gets an app-made name until they pick another one.',
  guest: 'Nobody sees this name again. {name} is asked for another one and stays the same guest.',
};

export const LIFT_EFFECTS: Record<ActiveRestriction['kind'], string> = {
  voice: '{name} can join voice again.',
  lines: '{name} can use custom lines again.',
  suspended: '{name} can join new rooms again. They do not get an old seat back.',
  name: '{name} can use the removed name again.',
};

const _TIME = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const _AGO = new Intl.RelativeTimeFormat('en');

export function formatTime(time: string | number): string {
  return `${_TIME.format(new Date(time))} UTC`;
}

export function formatAgo(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return _AGO.format(-minutes, 'minute');
  if (minutes < 48 * 60) return _AGO.format(-Math.floor(minutes / 60), 'hour');
  return _AGO.format(-Math.floor(minutes / (24 * 60)), 'day');
}

export function countReports(count: number): string {
  return count === 1 ? '1 report' : `${count} reports`;
}

export function countFound(count: number): string {
  if (count === 0) return TEXT.nobodyFound;
  return count === 1 ? '1 player found.' : `${count} players found.`;
}

export function countWaiting(count: number): string {
  if (count === 0) return 'Nobody is waiting';
  return count === 1 ? '1 person waiting' : `${count} people waiting`;
}

export function describeOthers(count: number): string {
  return count === 1 ? 'Nothing changes yet, because 1 other restriction of this kind stays in force.'
    : `Nothing changes yet, because ${count} other restrictions of this kind stay in force.`;
}

export function describePlayer({ isGuest, ageGroup }: Case): string {
  if (isGuest) return 'Guest, age not saved';
  return `Account, ${ageGroup ? _AGES[ageGroup] : 'no age answer yet'}`;
}

export function describeDays(days: Exclude<Days, null>): string {
  return days === 1 ? '1 day' : `${days} days`;
}

export function describeLength(days: Days | undefined): string {
  if (days === undefined) return 'for the time you pick';
  return days === null ? 'until someone lifts it' : `for ${describeDays(days)}`;
}

function _describeEnd(expiresAt: string | null): string {
  return expiresAt === null ? 'until someone lifts it' : `until ${formatTime(expiresAt)}`;
}

export function describeRestriction({ kind, expiresAt }: ActiveRestriction): string {
  return kind === 'name' ? _RESTRICTIONS.name : `${_RESTRICTIONS[kind]} ${_describeEnd(expiresAt)}`;
}

export function describeDone(action: Action, days?: Days): string {
  return days === undefined ? _DONE[action] : `${_DONE[action]} ${describeLength(days)}`;
}

export function describeLogEntry({ action, expiresAt }: LogEntry): string {
  return ['voice_off', 'lines_off', 'suspend'].includes(action) ? `${_DONE[action]} ${_describeEnd(expiresAt)}` : _DONE[action];
}
