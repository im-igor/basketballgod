import { pool, query } from '../pool.js';
import type { Player, PlayerApplication, PlayerStatus, PlayerTeam, Team } from '../types.js';
import { computeActivityDates } from '../../domain/activity.js';
import { splitRosterName } from '../../domain/playerName.js';

export async function listPlayers(team?: Team): Promise<Player[]> {
  const { rows } = team
    ? await query<Player>("select * from players where team = $1 or team = 'BOTH' order by name", [team])
    : await query<Player>('select * from players order by team, name');
  return rows;
}

export async function listActive(team: Team): Promise<Player[]> {
  const { rows } = await query<Player>(
    "select * from players where (team = $1 or team = 'BOTH') and active = true order by name",
    [team],
  );
  return rows;
}

export async function getByLogin(tgLogin: string): Promise<Player | null> {
  const { rows } = await query<Player>('select * from players where lower(tg_login) = lower($1)', [
    tgLogin,
  ]);
  return rows[0] ?? null;
}

export async function getPlayerById(id: number): Promise<Player | null> {
  const { rows } = await query<Player>('select * from players where id = $1', [id]);
  return rows[0] ?? null;
}

/** Найти игрока по числовому Telegram ID из системного chat_member-обновления. */
export async function getByTelegramUserId(tgUserId: number): Promise<Player | null> {
  const { rows } = await query<Player>('select * from players where tg_user_id = $1', [tgUserId]);
  return rows[0] ?? null;
}

/** Связать подтверждённое имя Telegram с карточкой игрока, только если ID ещё не назначен. */
export async function bindPlayerTelegramId(playerId: number, tgUserId: number): Promise<void> {
  await query('update players set tg_user_id = $2, updated_at = now() where id = $1 and tg_user_id is null', [playerId, tgUserId]);
}

export async function updatePlayerProfile(input: {
  id: number;
  tgLogin: string;
  name: string;
  surname: string;
  first_name: string;
  patronymic: string | null;
  height_cm: number;
  weight_kg: number;
  birth_date: string;
  shirt_size: string;
  shorts_size: string;
  personal_email: string;
}): Promise<Player | null> {
  const { rows } = await query<Player>(
    `update players set name = $2, surname = $3, first_name = $4, patronymic = $5,
       tg_login = $6, height_cm = $7, weight_kg = $8, birth_date = $9::date,
       shirt_size = $10, shorts_size = $11, personal_email = $12, updated_at = now()
     where id = $1 returning *`,
    [input.id, input.name, input.surname, input.first_name, input.patronymic, input.tgLogin, input.height_cm, input.weight_kg, input.birth_date,
      input.shirt_size, input.shorts_size, input.personal_email],
  );
  return rows[0] ?? null;
}

export async function updatePlayerUniform(input: {
  tgLogin: string;
  jerseyNumber: string | null;
  uniformIssued: boolean;
}): Promise<void> {
  await query(
    `update players set jersey_number = $2, uniform_issued = $3, updated_at = now()
     where lower(tg_login) = lower($1)`,
    [input.tgLogin, input.jerseyNumber, input.uniformIssued],
  );
}

export async function getPlayerApplicationByTelegramId(tgUserId: number): Promise<PlayerApplication | null> {
  const { rows } = await query<PlayerApplication>(
    'select * from player_applications where tg_user_id = $1', [tgUserId],
  );
  return rows[0] ?? null;
}

export async function savePlayerApplication(input: {
  tgUserId: number;
  tgLogin: string;
  name: string;
  surname: string;
  firstName: string;
  patronymic: string | null;
  team: Team;
  heightCm: number;
  weightKg: number;
  birthDate: string;
  shirtSize: string;
  shortsSize: string;
  email: string;
}): Promise<PlayerApplication> {
  const { rows } = await query<PlayerApplication>(
    `insert into player_applications
       (tg_user_id, tg_login, name, surname, first_name, patronymic, requested_team, height_cm, weight_kg, birth_date, shirt_size, shorts_size, personal_email)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11,$12,$13)
     on conflict (tg_user_id) do update set
       tg_login = excluded.tg_login, name = excluded.name, surname = excluded.surname,
       first_name = excluded.first_name, patronymic = excluded.patronymic, requested_team = excluded.requested_team,
       height_cm = excluded.height_cm, weight_kg = excluded.weight_kg, birth_date = excluded.birth_date,
       shirt_size = excluded.shirt_size, shorts_size = excluded.shorts_size,
       personal_email = excluded.personal_email,
       status = 'PENDING',
       updated_at = now()
     returning *`,
    [input.tgUserId, input.tgLogin, input.name, input.surname, input.firstName, input.patronymic,
      input.team, input.heightCm, input.weightKg, input.birthDate, input.shirtSize, input.shortsSize, input.email],
  );
  return rows[0]!;
}

export async function listPlayerApplications(status: PlayerApplication['status'] = 'PENDING'): Promise<PlayerApplication[]> {
  const { rows } = await query<PlayerApplication>(
    'select * from player_applications where status = $1 order by created_at desc', [status],
  );
  return rows;
}

export async function reviewPlayerApplication(id: number, decision: 'APPROVED' | 'REJECTED'): Promise<Player | null> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const application = await client.query<PlayerApplication>(
      "select * from player_applications where id = $1 and status = 'PENDING' for update", [id],
    );
    const a = application.rows[0];
    if (!a) {
      await client.query('rollback');
      return null;
    }
    let player: Player | null = null;
    if (decision === 'APPROVED') {
      const byTelegramId = await client.query<Player>('select * from players where tg_user_id = $1 for update', [a.tg_user_id]);
      if (byTelegramId.rows[0]) {
        const updated = await client.query<Player>(
          `update players set name=$2, surname=$3, first_name=$4, patronymic=$5,
             height_cm=$6, weight_kg=$7, birth_date=$8, shirt_size=$9,
             shorts_size=$10, personal_email=$11, updated_at=now() where id=$1 returning *`,
          [byTelegramId.rows[0].id, a.name, a.surname, a.first_name, a.patronymic, a.height_cm, a.weight_kg, a.birth_date, a.shirt_size, a.shorts_size, a.personal_email],
        );
        player = updated.rows[0] ?? null;
      } else {
        const inserted = await client.query<Player>(
          `insert into players
             (name, surname, first_name, patronymic, tg_login, tg_user_id, team, active, height_cm, weight_kg, birth_date, shirt_size, shorts_size, personal_email)
           values ($1,$2,$3,$4,$5,$6,$7,true,$8,$9,$10,$11,$12,$13) returning *`,
          [a.name, a.surname, a.first_name, a.patronymic, a.tg_login, a.tg_user_id, a.requested_team, a.height_cm, a.weight_kg, a.birth_date,
            a.shirt_size, a.shorts_size, a.personal_email],
        );
        player = inserted.rows[0] ?? null;
      }
    }
    await client.query(
      'update player_applications set status=$2, reviewed_at=now(), updated_at=now() where id=$1', [id, decision],
    );
    await client.query('commit');
    return player;
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export async function upsertPlayer(p: {
  name: string;
  tg_login: string;
  team: PlayerTeam;
  is_employee?: boolean;
  active?: boolean;
  active_from?: string | null;
  active_to?: string | null;
  notes?: string | null;
}): Promise<Player> {
  const nameParts = splitRosterName(p.name);
  const { rows } = await query<Player>(
    `insert into players (name, surname, first_name, patronymic, tg_login, team, is_employee, active, active_from, active_to, notes)
     values ($1,$2,$3,$4,$5,$6,$7,coalesce($8,true),$9,$10,$11)
     on conflict (tg_login) do update set
       name = excluded.name,
       surname = excluded.surname,
       first_name = excluded.first_name,
       patronymic = excluded.patronymic,
       team = excluded.team,
       is_employee = excluded.is_employee,
       active = excluded.active,
       active_from = excluded.active_from,
       active_to = excluded.active_to,
       notes = excluded.notes,
       updated_at = now()
     returning *`,
    [
      p.name,
      nameParts.surname, nameParts.first_name || null, nameParts.patronymic || null,
      p.tg_login, p.team, p.is_employee ?? false, p.active ?? null,
      p.active_from ?? null, p.active_to ?? null, p.notes ?? null,
    ],
  );
  return rows[0]!;
}

/**
 * Установить статус активности и диапазон дат.
 * При активации задаём active_from и ОЧИЩАЕМ active_to (иначе осталась бы устаревшая
 * дата окончания от прошлой деактивации, которая выкидывала бы игрока из расчёта).
 * При деактивации задаём active_to, сохраняя active_from.
 */
export async function setActive(
  tgLogin: string,
  active: boolean,
  activeFrom: string | null,
  activeTo: string | null,
): Promise<Player | null> {
  const { rows } = await query<Player>(
    `update players set
       active = $2,
       active_from = case when $2 then $3::date else active_from end,
       active_to   = case when $2 then null else $4::date end,
       updated_at = now()
     where lower(tg_login) = lower($1)
     returning *`,
    [tgLogin, active, activeFrom, activeTo],
  );
  return rows[0] ?? null;
}

/** Меняем команду и активность атомарно; снятие активности сохраняет заявку. */
export async function setPlayerStatus(tgLogin: string, status: PlayerStatus): Promise<Player | null> {
  const active = status !== 'INACTIVE';
  const dates = computeActivityDates(active);
  const { rows } = await query<Player>(
    `update players set
       team = case when $2 = 'INACTIVE' then team else $2 end,
       active_from = case when not active and $3 then $4::date else active_from end,
       active_to = case when $3 then null when active then $5::date else active_to end,
       active = $3,
       updated_at = now()
     where lower(tg_login) = lower($1) returning *`,
    [tgLogin, status, active, dates.active_from, dates.active_to],
  );
  return rows[0] ?? null;
}

/** Меняем только признак сотрудника, не перезаписывая остальные поля игрока. */
export async function setPlayerEmployee(tgLogin: string, isEmployee: boolean): Promise<Player | null> {
  const { rows } = await query<Player>(
    `update players set is_employee = $2, updated_at = now()
     where lower(tg_login) = lower($1)
     returning *`,
    [tgLogin, isEmployee],
  );
  return rows[0] ?? null;
}

/** Меняем только примечание, не перезаписывая остальные поля игрока. */
export async function setPlayerNotes(tgLogin: string, notes: string | null): Promise<Player | null> {
  const { rows } = await query<Player>(
    `update players set notes = $2, updated_at = now()
     where lower(tg_login) = lower($1)
     returning *`,
    [tgLogin, notes],
  );
  return rows[0] ?? null;
}

export async function linkTelegramUser(
  tgLogin: string,
  tgUserId: number,
): Promise<boolean> {
  const { rows } = await query<{ id: number }>('update players set tg_user_id = $2, updated_at = now() where lower(tg_login) = lower($1) returning id', [
    tgLogin,
    tgUserId,
  ]);
  return rows.length > 0;
}

export async function deletePlayer(id: number): Promise<void> {
  await query('delete from players where id = $1', [id]);
}
