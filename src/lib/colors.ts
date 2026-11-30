export const PARTICIPANT_COLORS = [
  '#f43f5e', // rose
  '#3b82f6', // blue
  '#10b981', // emerald
  '#8b5cf6', // violet
  '#f59e0b', // amber
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#84cc16', // lime
  '#14b8a6', // teal
  '#6366f1', // indigo
];

export function getRandomParticipantColor(): string {
  const index = Math.floor(Math.random() * PARTICIPANT_COLORS.length);
  return PARTICIPANT_COLORS[index];
}

const FUN_NAMES = [
  'Cosmic Fox',
  'Quantum Panda',
  'Neon Falcon',
  'Lunar Owl',
  'Astro Bear',
  'Solar Lynx',
  'Velociraptor',
  'Pixel Otter',
  'Nova Hawk',
  'Cyber Wolf',
  'Starlight Raven',
];

export function getRandomFunName(): string {
  const index = Math.floor(Math.random() * FUN_NAMES.length);
  return FUN_NAMES[index];
}

export function generateShortId(length = 6): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}
