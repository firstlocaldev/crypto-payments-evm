// Compiled by `npm run test:types`: the public types must accept the README example and refuse mistakes.
import { Sequelize } from 'sequelize';
import { createCryptoPayments, PaymentError, type PaidPayment, type StuckPayment } from '../../index';

const sequelize = new Sequelize('sqlite::memory:');

const payments = createCryptoPayments({
  sequelize,
  xpub: 'xpub-example',
  networks: ['POLYGON', 'BSC'],
  rpcUrls: { POLYGON: ['https://a.example', 'https://b.example'], BSC: 'https://c.example' },
  confirmations: { POLYGON: 64, BSC: 'finalized' },
  logger: console,
  stuckOnPaidAfterMs: 5 * 60_000,
  rescanDepthBlocks: 256,
  maxHeadLagBlocks: 50,
  onPaid: async (payment: PaidPayment) => {
    const id: string = payment.id;
    void id;
  },
});

async function run(): Promise<void> {
  const versions: number[] = await payments.migrate();
  void versions;
  payments.startPolling(20_000);
  const p = await payments.createPayment({ ownerId: 42, amountUsdt: 5, network: 'POLYGON', token: 'USDT', meta: { orderId: 1 } });
  const address: string = p.address;
  void address;
  const stuck: StuckPayment[] = await payments.findStuckPayments();
  for (const s of stuck) {
    if (s.kind === 'TRANSFER_UNCONFIRMED' || s.kind === 'RPC_LAGGING') void s.reason;
  }
  const rescanned = await payments.rescanPayment(p.id, { fromBlock: 1000 });
  const status: 'pending' | 'paid' | 'expired' = rescanned.status;
  void status;
  try {
    await payments.getStatus(p.id, 42);
  } catch (err) {
    if (err instanceof PaymentError && err.code === 'NOT_FOUND') void err.status;
  }
}
void run;

// @ts-expect-error onPaid is required
createCryptoPayments({ sequelize, xpub: 'x' });
// @ts-expect-error an unknown network is refused
createCryptoPayments({ sequelize, xpub: 'x', onPaid() {}, networks: ['SOLANA'] });
// @ts-expect-error the amount is a number
payments.createPayment({ ownerId: 1, amountUsdt: '5', network: 'BSC', token: 'USDT' });
// @ts-expect-error fromBlock is a number
payments.rescanPayment('id', { fromBlock: '5' });
// @ts-expect-error an unknown error code
const bad: PaymentError['code'] = 'SOMETHING_ELSE';
void bad;
