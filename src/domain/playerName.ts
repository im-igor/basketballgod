export interface PlayerNameParts {
  surname: string;
  first_name: string;
  patronymic: string;
}

/** Legacy roster convention: surname, first name, then optional patronymic. */
export function splitRosterName(name: string | null | undefined): PlayerNameParts {
  const [surname = '', first_name = '', ...rest] = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return { surname, first_name, patronymic: rest.join(' ') };
}

export function composeRosterName(parts: PlayerNameParts): string {
  return [parts.surname, parts.first_name, parts.patronymic].map((part) => part.trim()).filter(Boolean).join(' ');
}

/** Name format used in collections and messages: first name, patronymic, surname. */
export function displayPlayerName(parts: PlayerNameParts): string {
  return [parts.first_name, parts.patronymic, parts.surname].map((part) => part.trim()).filter(Boolean).join(' ');
}
