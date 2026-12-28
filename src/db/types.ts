export type Team = 'RED' | 'BLACK';
/** Заявка игрока: BOTH — обе команды, NONE — без командной заявки. */
export type PlayerTeam = Team | 'BOTH' | 'NONE';
export type PlayerStatus = PlayerTeam | 'INACTIVE';
/** COMMON используется только для новых общих месячных бюджетов. */
export type BudgetTeam = Team | 'COMMON';

export interface Player {
  id: number;
  name: string;
  surname: string | null;
  first_name: string | null;
  patronymic: string | null;
  tg_login: string;
  tg_user_id: number | null;
  is_employee: boolean;
  team: PlayerTeam;
  active: boolean;
  active_from: string | null;
  active_to: string | null;
  notes: string | null;
  height_cm: number | null;
  weight_kg: number | null;
  birth_date: string | null;
  shirt_size: string | null;
  shorts_size: string | null;
  personal_email: string | null;
  jersey_number: string | null;
  uniform_issued: boolean;
}

export interface PlayerApplication {
  id: number;
  tg_user_id: number;
  tg_login: string;
  name: string;
  surname: string | null;
  first_name: string | null;
  patronymic: string | null;
  requested_team: Team;
  height_cm: number;
  weight_kg: number;
  birth_date: string;
  shirt_size: string;
  shorts_size: string;
  personal_email: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  created_at: string | Date;
  updated_at: string | Date;
  reviewed_at: string | Date | null;
}

export interface Tariffs {
  coach_per_session: number;
  coach_per_game: number;
  gym_paid_price: number;
  locker_rent_price: number;
}

export interface CronConfig {
  timezone: string | null;
  // Опросы на тренировки (TYPE=TRAINING) — своё расписание и горизонт.
  poll_training_weekday: number | null; // 1=Пн … 7=Вс
  poll_training_time: string | null; // «ЧЧ:ММ»
  poll_training_horizon_days: number | null; // окно опроса, дней вперёд
  // Опросы на игры (TYPE=GAME|FRIENDLY) — отдельное расписание и горизонт.
  poll_game_weekday: number | null;
  poll_game_time: string | null;
  poll_game_horizon_days: number | null;
  fixation_day: number | null;
  fixation_time: string | null;
  budget_day: number | null;
  budget_time: string | null;
  schedule_import_enabled: boolean;
  schedule_import_interval_minutes: number;
  schedule_import_send_polls: boolean;
  chat_member_check_enabled: boolean;
}

export interface Tag {
  id: number;
  tag_key: string;
  tag_value: string;
  description: string | null;
  sort_order: number;
}

export interface Budget {
  id: number;
  team: BudgetTeam;
  month: number;
  year: number;
  chat_id: number | null;
  message_id: number | null;
  total_per_player: number | null;
  details: BudgetDetails | null;
}

export interface BudgetDetails {
  automatic_stats_verified?: boolean;
  game_stats_warnings?: string[];
  total_players: number;
  players_team: number;
  players_other: number;
  paid_gym_sessions: number;
  coach_sessions: number; // календарное число тренировок (для строки «N трен.»)
  gym_per_person: number;
  coach_per_person: number; // итог с учётом coach_delta
  base_per_person: number;
  coach_shared_sessions?: Record<Team, number>; // эффективные оплаты обеих команд с ноября-2026
  coach_shared_notes?: Record<Team, string | null>;
  chat_check?: {
    checked_at: string;
    statuses: Record<string, 'member' | 'left' | 'missing_id' | 'check_error'>;
  };
  // Ручные корректировки черновика (кнопками в личке):
  coach_delta?: number; // ± оплат тренера к календарному coach_sessions
  coach_note?: string | null; // комментарий к строке тренера
  /** Состав и тарифы, по которым был собран опубликованный бюджет. */
  event_snapshot?: BudgetEventSnapshot;
  /** Зачёт изменений прошлого месяца только в сборе с игроков. */
  correction?: BudgetCorrection;
}

export interface BudgetEventSnapshot {
  events: Array<{
    uid: string;
    team: Team;
    start: string;
    paid_coach: boolean;
    paid_gym: boolean;
  }>;
  coach_rate: number;
  gym_rate: number;
  locker_rate: number;
}

export interface BudgetCorrection {
  source_month: number;
  source_year: number;
  coach_delta: Record<Team, number>;
  gym_delta: number;
  coach_rate: number;
  gym_rate: number;
  note: string;
  note_edited: boolean;
  reviewed: boolean;
  source_fingerprint?: string;
  /** Актуальные оплачиваемые события прошлого месяца на момент сборки черновика. */
  source_snapshot?: BudgetEventSnapshot['events'];
  quantities_edited?: boolean;
  source_changes?: string[];
  /** Даты отменённых и добавленных платных событий относительно опубликованного бюджета. */
  source_removed_dates?: string[];
  source_added_dates?: string[];
  rate_estimated?: boolean;
}

export interface PayoutCorrection {
  component: 'COACH' | 'GYM';
  team?: Team;
  sessions: number;
  amount: number;
  note: string;
}

/** Зафиксированные в конце месяца суммы к переводу. */
export interface MonthlyPayoutItem {
  kind: 'TRAINING' | 'GAME' | 'ADJUSTMENT' | 'GYM' | 'LOCKER';
  date: string | null;
  label: string;
  amount: number;
  team?: Team;
}

export interface MonthlyPayout {
  month: number;
  year: number;
  coach_amount: number;
  gym_amount: number;
  coach_training_sessions: number;
  coach_games: number;
  paid_gym_sessions: number;
  coach_per_session: number;
  coach_per_game: number;
  gym_paid_price: number;
  locker_rent_price: number;
  coach_items: MonthlyPayoutItem[];
  gym_items: MonthlyPayoutItem[];
  corrections: PayoutCorrection[];
  calculated_at: string | Date;
  notified_at: string | Date | null;
}

export type PayoutRecipient = 'COACH' | 'GYM';

/** Отметка фактического перевода, независимая от предварительных расчётов. */
export interface PayoutTransfer {
  month: number;
  year: number;
  recipient: PayoutRecipient;
  amount: number;
  transferred_at: string | Date;
}

export interface Charge {
  id: number;
  budget_id: number;
  player_id: number | null;
  tg_login: string;
  name: string | null;
  /** Заявка игрока на момент сборки бюджета. */
  team_badge: PlayerTeam | null;
  base_amount: number;
  game_amount: number;
  extra_amount: number;
  extra_items: ExtraFeeItem[];
  amount: number;
  paid: boolean;
  paid_at: string | null;
}

export interface ExtraFee {
  id: number;
  title: string;
  amount_per_player: number;
  team: Team | 'BOTH';
  mode: 'PLAYED' | 'BUDGET' | 'ACTIVE';
  league: 'ANY' | 'MLBL' | 'LCHB';
  start_period: number;
  end_period: number | null;
  active: boolean;
  recipient_scope: 'ALL' | 'SELECTED';
  /** Заполняется репозиторием; для ALL остаётся пустым. */
  recipient_player_ids: number[];
}

export interface ExtraFeeItem {
  fee_id: number;
  title: string;
  amount: number;
}

export interface ExtraFeeAllocation extends ExtraFeeItem {
  player_id: number | null;
  tg_login: string;
  budget_id: number;
}

export interface GameParticipant {
  name: string;
  tg_login?: string;
  matched_player_id?: number;
}

export interface Game {
  id: number;
  event_uid: string | null;
  team: Team | 'MIXED';
  opponent: string | null;
  played_on: string | null;
  stat_url: string | null;
  fee_per_player: number | null;
  participants: GameParticipant[];
  coach_present: boolean; // тренер был на игре → в взнос входит coach_per_game
  judge: boolean;
  referee_fee: number | null; // сумма за судейство всего матча, учитывается только при judge
  month: number | null;
  year: number | null;
}

export type ScheduleSource = 'LCHB' | 'MLBL';
export type ScheduledGameSource = ScheduleSource | 'CALENDAR';

/** Сохранённая страница турнира, которую cron периодически перепроверяет. */
export interface ScheduleSourceConfig {
  source: ScheduleSource;
  team: Team;
  url: string;
  enabled: boolean;
  last_checked_at: string | Date | null;
  last_success_at: string | Date | null;
  last_found: number | null;
  last_new: number | null;
  last_saved: number | null;
  last_calendar_synced: number | null;
  last_error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** Матч из расписания лиги; не смешивается с учётом сыгравших и взносов в `games`. */
export interface ScheduledGame {
  id: string;
  source: ScheduledGameSource;
  source_url: string;
  external_id: string;
  team: Team;
  team_a: string;
  team_b: string;
  game_date: string | Date;
  game_time: string | null;
  location: string | null;
  details_url: string | null;
  calendar_event_id: string | null;
  coach_present: boolean | null;
  coach_override: boolean;
  coach_conflict: boolean;
  present_in_source: boolean;
  duplicate_notified_at: string | Date | null;
  poll_pending: boolean;
  poll_sent_at: string | Date | null;
  poll_last_error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}
