import { send } from '../../src/index.js';

const [root, channel, countArg] = process.argv.slice(2);
const count = Number(countArg);
for (let i = 0; i < count; i++) {
  send(root, channel, {
    from: 'selftest@local',
    act: 'status',
    payload: { text: `watch selftest message ${i}`, artifacts: [] },
  });
  await new Promise(r => setTimeout(r, 20));
}