import type { GameParticipant, Tariffs } from '../db/types.js';

/** Взнос за игру на одного сыгравшего с округлением вверх до рубля. */
export function feePerPlayer(totalFee: number, playedCount: number): number {
  if (playedCount <= 0) return 0;
  return Math.ceil(totalFee / playedCount);
}

/** При ручном вводе стоимость судьи обязательна только для игры с судьёй. */
export function manualRefereeFee(judge: boolean, value: unknown): number | null {
  if (!judge) return null;
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const fee = Number(raw.replace(',', '.'));
  if (!/^\d+([.,]\d{1,2})?$/.test(raw) || fee <= 0 || fee > 9999999999.99) {
    throw new Error('Укажи положительную сумму за судейство в рублях, максимум два знака после запятой');
  }
  return fee;
}

/** Сначала складываем оплату тренера и судьи за матч, затем делим и округляем один раз. */
export function computeGameFee(
  tariffs: Pick<Tariffs, 'coach_per_game'>,
  flags: { coach_present: boolean; judge: boolean; referee_fee?: number | null },
  playedCount: number,
): number {
  if (flags.judge && flags.referee_fee == null) {
    throw new Error('Стоимость судейства не указана. Её можно задать при ручном добавлении игры');
  }
  const total = (flags.coach_present ? tariffs.coach_per_game : 0) +
    (flags.judge ? Number(flags.referee_fee) : 0);
  return feePerPlayer(total, playedCount);
}

/** Игры участников бюджета, независимо от команды, за которую они сыграли. */
export function gamesForPlayers<T extends { participants: GameParticipant[] }>(
  games: T[],
  playerIds: (number | null)[],
): T[] {
  const ids = new Set(playerIds.filter((id): id is number => id !== null));
  return games.filter((g) => g.participants.some(
    (p) => p.matched_player_id != null && ids.has(p.matched_player_id),
  ));
}

/** Сумма взносов за игры конкретного игрока (по совпадению matched_player_id). */
export function gameFeeForPlayer(
  playerId: number,
  games: { fee_per_player: number | null; participants: GameParticipant[] }[],
): number {
  let sum = 0;
  for (const g of games) {
    const played = g.participants.some((p) => p.matched_player_id === playerId);
    if (played) sum += g.fee_per_player ?? 0;
  }
  return sum;
}
