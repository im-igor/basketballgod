import { query } from '../pool.js';
import type { PayoutRecipient, PayoutTransfer } from '../types.js';

export async function listPayoutTransfers(month?: number, year?: number): Promise<PayoutTransfer[]> {
  const { rows } = await query<PayoutTransfer>(
    `select * from payout_transfers${month === undefined ? '' : ' where month=$1 and year=$2'}`,
    month === undefined ? [] : [month, year],
  );
  return rows;
}

/** null снимает отметку; повторная отправка той же суммы сохраняет дату перевода. */
export async function setPayoutTransfer(
  month: number, year: number, recipient: PayoutRecipient, amount: number | null,
): Promise<void> {
  if (amount === null) {
    await query('delete from payout_transfers where month=$1 and year=$2 and recipient=$3', [month, year, recipient]);
    return;
  }
  await query(
    `insert into payout_transfers(month,year,recipient,amount) values($1,$2,$3,$4)
     on conflict(year,month,recipient) do update set amount=excluded.amount,transferred_at=now()
     where payout_transfers.amount <> excluded.amount`,
    [month, year, recipient, amount],
  );
}
