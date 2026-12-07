export type TauntOutcome = 'given' | 'denied';

export type CustomTaunt = { text: string; avatarId: string; audioUrl: string };

export type TauntAllowance = { remaining: number; resetAt: string };

export type TauntSlot = TauntAllowance & {
  outcome: TauntOutcome;
  slot: number;
  text: string;
  avatarId: string | null;
  audioUrl: string | null;
};

export type TauntLibrary = TauntAllowance & { slots: TauntSlot[] };
