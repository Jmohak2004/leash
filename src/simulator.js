// Local demonstration, in cents. No signing or RPC calls.
export const initial = { balance: 1000, spent: 0, pending: false, frozen: false, message: 'Buy a quote or try sending funds to an unknown wallet.' };

export function simulate(state, action) {
  if (action === 'reset') return initial;
  const result = (message, changes) => ({ ...state, ...changes, message });
  if (state.frozen) return result('Refused. The vault is frozen. Reset to start again.');
  if (action === 'attack') return result('Tripwire fired. Unknown recipient blocked. No funds moved.', { frozen: true });
  if (action === 'deny') return result('Report declined. No funds moved.', { pending: false });
  if (action === 'report') return result('The $3 report exceeds the $1 limit. Approve outside the daily budget?', { pending: true });
  const approved = state.pending && action === 'approve';
  if (!approved && action !== 'quote') return state;
  const price = approved ? 300 : 100;
  if (!approved && state.spent + price > 500) return result('Daily budget exceeded. The tripwire froze the vault.', { frozen: true });
  if (state.balance < price) return result('Insufficient balance. Reset to refill the vault.');
  return result(approved ? 'Report approved. The automatic budget is unchanged.' : 'Quote paid. The provider is on the allow-list.', {
    balance: state.balance - price, spent: state.spent + (approved ? 0 : price), pending: approved ? false : state.pending,
  });
}
