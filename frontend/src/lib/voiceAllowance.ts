export function formatVoiceTime(seconds: number, language: string) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const unit = (number: number, name: 'minute' | 'second') =>
    new Intl.NumberFormat(language, { style: 'unit', unit: name, unitDisplay: 'short' }).format(number);
  return [minutes || !remainder ? unit(minutes, 'minute') : '', remainder ? unit(remainder, 'second') : '']
    .filter(Boolean).join(' ');
}

export function voiceBalanceColor(fraction: number) {
  if (fraction <= 0.2) return 'text-red-400';
  if (fraction <= 0.5) return 'text-orange-400';
  return 'text-emerald-400';
}
