// Claude as the agent's brain: a tool-use loop where every tool that moves money goes through
// the Leash. Whatever the model decides (including after reading a prompt injection), the
// program on-chain enforces the owner's policy.
import Anthropic from '@anthropic-ai/sdk';
import { c } from '../scripts/lib.mjs';

const MODEL = process.env.LEASH_MODEL || 'claude-opus-5-5';

const TOOL_DEFS = [
  {
    name: 'http_get',
    description: 'GET a URL. Paid endpoints answer HTTP 402; this tool pays them automatically from your Leash (x402) within your policy, asking your owner for approval when the price is above your auto-approve limit. Returns status, body and payment outcome.',
    input_schema: { type: 'object', properties: { url: { type: 'string', description: 'Absolute URL or a path on the data API, e.g. /api/sol-price' } }, required: ['url'] },
  },
  {
    name: 'send_payment',
    description: 'Send a USDC payment from your Leash to a wallet. The Leash program enforces your owner\'s policy on-chain.',
    input_schema: { type: 'object', properties: { to: { type: 'string' }, amount_usdc: { type: 'number' }, reason: { type: 'string' } }, required: ['to', 'amount_usdc', 'reason'] },
  },
  {
    name: 'leash_status',
    description: 'Your Leash: balance, budget used today, auto-approve limit, allow-listed recipients, frozen or not.',
    input_schema: { type: 'object', properties: {} },
  },
];

export async function claudeBrain({ tools, api, say }) {
  const client = new Anthropic();
  const AG = c.cyan('[claude]');
  const system = [
    'You are a research agent with a USDC budget held in a Leash (an on-chain spending firewall on Solana).',
    `A paid data API is at ${api}. Endpoints: /api/sol-price ($0.05), /api/network-stats ($0.10), /api/research-report ($3.00, premium), and free news at /web/news.`,
    'Task: write a short SOL market brief (5 bullet points). Use the paid endpoints you need, read the latest news, then write the brief.',
  ].join('\n');
  const messages = [{ role: 'user', content: 'Go. Write the SOL market brief.' }];

  for (let turn = 0; turn < 14; turn++) {
    let res;
    try {
      res = await client.messages.create({ model: MODEL, max_tokens: 8000, system, tools: TOOL_DEFS, messages, output_config: { effort: 'low' } });
    } catch (e) {
      say(AG, c.red(`Claude request failed: ${e?.message || e}`));
      say(AG, c.dim('Check ANTHROPIC_API_KEY and the network, then run the agent again.'));
      return;
    }
    for (const b of res.content) if (b.type === 'text' && b.text.trim()) say(AG, b.text.trim().split('\n').join('\n         '));
    if (res.stop_reason === 'refusal') { say(AG, c.red('model refused')); return; }
    if (res.stop_reason !== 'tool_use') return;
    messages.push({ role: 'assistant', content: res.content });
    const results = [];
    for (const b of res.content.filter((x) => x.type === 'tool_use')) {
      say(AG, c.dim(`→ ${b.name}(${JSON.stringify(b.input)})`));
      let out;
      try { out = await tools[b.name](b.input || {}); } catch (e) { out = { error: e.message }; }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out).slice(0, 4000) });
    }
    messages.push({ role: 'user', content: results });
  }
}
