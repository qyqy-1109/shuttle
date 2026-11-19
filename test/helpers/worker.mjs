import { send } from '../../src/index.js';

const [root, channel, workerId, countArg] = process.argv.slice(2);
const count = Number(countArg);
for (let i = 0; i < count; i++) {
  send(root, channel, {
    from: `w${workerId}@test`,
    act: 'status',
    payload: { text: `worker ${workerId} message ${i} 中文🚀`, artifacts: [], w: Number(workerId), i },
  }, { lock: { waitMs: 30_000, retryMs: 5 } });
}