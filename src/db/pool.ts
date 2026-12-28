import pg from 'pg';
import { BudgetValidationError } from '../domain/budget.js';
import { env } from '../config/env.js';

// Числовые типы (numeric/int8) Postgres по умолчанию приходят строками.
// Приводим numeric (1700) к number, чтобы не городить parseFloat везде.
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('[db] неожиданная ошибка пула:', err.message);
});

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}

export async function closePool(): Promise<void> {
  await pool.end();
}

/** Общая блокировка расчёта: два бюджета не могут одновременно забрать один разовый взнос. */
export async function budgetTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(3802026)');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

/** Serialize build, publish and removal without letting waiting requests exhaust the pool. */
export async function withBudgetOperation<T>(work: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let locked = false;
  try {
    const result = await client.query<{ locked: boolean }>('select pg_try_advisory_lock(3802027) as locked');
    locked = result.rows[0]?.locked === true;
    if (!locked) throw new BudgetValidationError('Уже выполняется операция с бюджетом. Дождись завершения и повтори действие.');
    return await work();
  } finally {
    try {
      if (locked) await client.query('select pg_advisory_unlock(3802027)');
    } catch (err) {
      client.release(err as Error);
      throw err;
    }
    client.release();
  }
}
