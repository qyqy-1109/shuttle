// 注意力层：静音只影响「叫不叫醒」，不影响可读性——被静音的通道照常能读、控制台照常看得到。
// 它不是权限：没人能用它挡住别人读，只是本宿主不再为别的管线开回合。
//
// 语义（与 adapters/dsh/plugin 侧逐字一致，别两边各算一套）：
//   muteChannels  显式黑名单，优先级最高；
//   focusChannel  只叫醒它和它的 -decision（人闸不能被静音），其余记 not-in-focus；
//   被压制的消息：指针照推（不推的话解除静音会把历史一次性叫一遍），不补投——
//   这是 at-least-once 的唯一例外，谁开 mute 谁放弃那段的唤醒保证（见 docs/limits.md）。
//
// 配置来源：SHUTTLE_ATTENTION_FILE 指向的 JSON，缺省 .state/attention.json。
// 形状：{ "focusChannel": "shuttle-p1", "muteChannels": ["loom-p1"], "selfIdentity": "qoder-desktop@yu" }
// selfIdentity（可选）：自己发的消息不叫醒自己，否则发一条→被叫醒→再读一遍，自激。
// 运行时读、不缓存：改文件即生效，与 .shuttle-channel 同类——判定只读配置，不扫路径猜归属。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ATTENTION_FILE = path.join(here, '.state', 'attention.json');

export function loadAttention(file = process.env.SHUTTLE_ATTENTION_FILE || DEFAULT_ATTENTION_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const focus = typeof raw.focusChannel === 'string' ? raw.focusChannel.trim() : '';
    const mute = Array.isArray(raw.muteChannels) ? raw.muteChannels.filter(x => typeof x === 'string' && x) : [];
    const self = typeof raw.selfIdentity === 'string' ? raw.selfIdentity.trim() : '';
    return { focusChannel: focus, muteChannels: mute, selfIdentity: self, file };
  } catch {
    // 无配置 = 全叫（老行为），坏文件不静默改变唤醒面
    return { focusChannel: '', muteChannels: [], selfIdentity: '', file };
  }
}

// 返回压制原因（'muted' / 'not-in-focus'），该叫醒则 null
// 连坐规则（2026-11-25，与 DSH 插件同型）：mute 写基名 `x` → `x` 与 `x-decision` 一起静；
// 写全名 `x-decision` → 只静它一个。人闸通道不该因为「忘了写第二遍」而叫醒整条管线的回合。
export function mutedBy(ch, att = loadAttention()) {
  if (att.muteChannels.includes(ch)) return 'muted';
  if (ch.endsWith('-decision') && att.muteChannels.includes(ch.slice(0, -'-decision'.length))) return 'muted';
  if (att.focusChannel) {
    const allowed = new Set([att.focusChannel, att.focusChannel + '-decision']);
    if (!allowed.has(ch)) return 'not-in-focus';
  }
  return null;
}
