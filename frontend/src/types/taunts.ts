export type TauntOutcome = 'given' | 'denied';

export type CustomTaunt = { text: string; avatarId: string; audioUrl: string };

export type TauntSlot = {
  outcome: TauntOutcome;
  slot: 0 | 1;
  text: string;
  avatarId: string | null;
  audioUrl: string | null;
  remaining: number;
  resetAt: string;
};
