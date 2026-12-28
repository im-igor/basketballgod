import type { Player } from '../db/types.js';
import { normalizeLogin } from '../util/args.js';
import { splitRosterName } from './playerName.js';

// Одинаковые границы записи при проверке на сервере и при замене слова под курсором.
export const MANUAL_PLAYER_TOKEN = /[^,\s]+/g;

type RosterPlayer = Pick<Player, 'id' | 'name' | 'surname' | 'tg_login'>;

function playerKey(value: string): string {
  return value.trim().toLowerCase().replace(/ё/g, 'е');
}

/** В форму передаём только ФИО, логин и ключи поиска. Явный @ означает только логин. */
export function manualPlayerOption(player: RosterPlayer) {
  const login = normalizeLogin(player.tg_login);
  const surname = player.surname?.trim() || splitRosterName(player.name).surname;
  const keys = new Set([playerKey(login), playerKey(login.slice(1))]);
  if (surname && !surname.startsWith('@')) keys.add(playerKey(surname));
  return { name: player.name, login, keys: [...keys] };
}

/** Подсказка может быть частичной, начисление требует точного и однозначного совпадения. */
export function resolveManualPlayers<T extends RosterPlayer>(entries: string[], roster: T[]): T[] {
  const byKey = new Map<string, T[]>();
  for (const player of roster) {
    for (const key of manualPlayerOption(player).keys) {
      const candidates = byKey.get(key) ?? [];
      candidates.push(player);
      byKey.set(key, candidates);
    }
  }

  const matched = new Map<number, T>();
  const unknown: string[] = [];
  for (const entry of entries) {
    const candidates = byKey.get(playerKey(entry));
    if (!candidates) {
      unknown.push(entry);
      continue;
    }
    if (candidates.length > 1) {
      throw new Error(`Несколько игроков подходят под «${entry}». Укажи Telegram-логин с @`);
    }
    const player = candidates[0]!;
    if (matched.has(player.id)) throw new Error(`Игрок ${player.tg_login} указан несколько раз`);
    matched.set(player.id, player);
  }
  if (unknown.length) throw new Error(`Не найдены игроки: ${unknown.join(', ')}. Игра не сохранена`);
  if (!matched.size) throw new Error('Укажи хотя бы одного сыгравшего');
  return [...matched.values()];
}
