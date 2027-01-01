// The demo owner's CLI (the dashboard does the same with a wallet).
//   node scripts/owner.mjs status | freeze | unfreeze | approve | deny | topup <usdc> | withdraw <usdc>
import * as L from '../sdk/leash.js';
import { LeashOwner, send } from '../sdk/client.js';
import { conn as mkConn, demoKey, readDemo, usdc, explorer } from './lib.mjs';

const [cmd = 'status', arg] = process.argv.slice(2);
const demo = readDemo();
const conn = mkConn();
const ownerKp = await demoKey('owner');
const o = new LeashOwner({ conn, owner: ownerKp });
const show = (r) => console.log(r.err ? `failed: ${L.explainError(r.err)}` : 'ok', explorer(r.signature));

if (cmd === 'status') {
  const s = await L.fetchLeash(conn, demo.leash);
  const vault = await conn.getAccountInfo(await L.ataAddress(demo.leash, demo.mint), 'confirmed');
  console.log({ ...s, balanceUsdc: usdc(vault ? L.tokenAmount(vault.data) : 0), spentNowUsdc: usdc(L.spentNow(s)) });
  console.log('pending requests', await L.fetchRequests(conn, demo.leash));
} else if (cmd === 'freeze' || cmd === 'unfreeze') {
  show(await o.setFrozen(demo.leash, cmd === 'freeze'));
} else if (cmd === 'approve' || cmd === 'deny') {
  if (!arg) throw new Error('Provide a request address from the status command');
  const requests = await L.fetchRequests(conn, demo.leash);
  const q = requests.find(request => request.address === arg);
  if (!q) throw new Error('Unknown request');
  console.log(cmd, `#${q.nonce} $${usdc(q.amount)}`);
  show(await o[cmd](demo.leash, q.address));
} else if (cmd === 'topup') {
  const usdcAmount = Number(arg ?? 10);
  const amount = Math.round(usdcAmount * 1e6);
  if (!Number.isFinite(usdcAmount) || usdcAmount <= 0 || !Number.isSafeInteger(amount) || amount <= 0)
    throw new Error('topup needs a positive USDC amount, for example: topup 5');
  const src = await L.ataAddress(ownerKp.publicKey, demo.mint);
  const vault = await L.ataAddress(demo.leash, demo.mint);
  show(await send(conn, [ownerKp], [L.tokenTransferIx({ source: src, dest: vault, owner: ownerKp.publicKey, amount })]));
} else if (cmd === 'withdraw') {
  const usdcAmount = Number(arg ?? 0);
  const amount = Math.round(usdcAmount * 1e6);
  if (!Number.isFinite(usdcAmount) || usdcAmount <= 0 || !Number.isSafeInteger(amount) || amount <= 0)
    throw new Error('withdraw needs a positive USDC amount, for example: withdraw 5');
  show(await o.withdraw(demo.leash, amount));
} else {
  console.log('usage: status | freeze | unfreeze | approve | deny | topup <usdc> | withdraw <usdc>');
}
