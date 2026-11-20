// shuttle 文件总线的 DSH 侧唤醒器（P2 的 DSH 半边）。
//
// 干什么：盯 <root>/channels/<channel>.jsonl，一旦有新消息落盘，就 followup() 唤醒绑定的会话。
// 不干什么（三条都刻意的）：
//   1) 不投消息正文。只投地址和条数，叫醒它自己去读原文——投正文等于在协议层加了一层转述，
//      红线 2（转述层 = 0）当场破。这条是这插件唯一容易做错的地方。
//   2) 不轮询。fs.watch 事件驱动；只有在节流窗口内被压住的批次才会补一次定时器。
//   3) 不猜身份。哪个会话要唤醒写在配置里（sessionId）；匹配不到就不唤醒，也不静默丢弃，
//      诊断写进 wakeLog。DSH 关掉/会话没开时没有活 agent，这时谁也唤不醒——这是物理前提，
//      不是缺陷，DETAIL.md 里写明了。
//
// 唤醒用的 API：agents.list() → Agent[]；Agent.followup(UserMessage) 会「排队一条下一轮提示词
// 并唤醒驱动器」（@deepseek-ai/dsh-agent README「驱动 agent 的对话」节；签名见
// src/runtime-types.ts:252）。inject() 不唤醒，steer() 是下一步输入——这里要的是新开一轮，所以用 followup。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const inject = ['agents']

const DEFAULTS = {
  root: '',
  channel: '',
  sessionId: '',
  selfIdentity: '',
  debounceMs: 400,
  minWakeIntervalMs: 10000,
  wakeLog: '',
  // 只有这些 act 会叫醒会话。claim / release 是对侧在执行任务时自己排的队，
  // 叫醒我一次就是一整个回合的上下文钱，而我那时并不能做什么——实测被这样叫了五次。
  // approve / reject 必须在里面：decision 通道上人批了而 agent 不知道，等于人闸半瘫。
  wakeActs: ['status', 'propose', 'critique', 'measure', 'approve', 'reject'],
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  if (!cfg.root || !cfg.channel) {
    throw new Error('shuttle-wake: config.root and config.channel are required')
  }

  const dir = path.join(cfg.root, 'channels')
  const file = path.join(dir, cfg.channel + '.jsonl')

  // lastSeq：激活时先跟到文件尾，不为历史消息唤醒（开个会话就被历史炸一遍是要命的）
  const state = {
    lastSeq: null,
    timer: null,
    lastWakeAt: 0,
    closed: false,
  }

  function log(record) {
    if (!cfg.wakeLog) return
    try {
      fs.mkdirSync(path.dirname(cfg.wakeLog), { recursive: true })
      fs.appendFileSync(cfg.wakeLog, JSON.stringify({ ts: Date.now(), channel: cfg.channel, ...record }) + '\n', 'utf8')
    } catch {
      // 诊断写不进去不能反过来影响唤醒
    }
  }

  function readAll() {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (e) {
      return null
    }
    const out = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      try {
        out.push(JSON.parse(line))
      } catch {
        // 撕裂行：留下一条诊断，不猜内容
        log({ event: 'torn-line' })
      }
    }
    return out
  }

  function tailSeq(messages) {
    return messages.length ? messages[messages.length - 1].seq : 0
  }

  const initial = readAll()
  state.lastSeq = initial ? tailSeq(initial) : 0
  if (!initial) log({ event: 'no-channel-file', file })

  function wake(agent, others) {
    const fromSeq = others[0].seq
    const toSeq = others[others.length - 1].seq
    const senders = [...new Set(others.map(m => m.from))].join(', ')
    const human = others.filter(m => m.requiresHuman).length
    const text = [
      `shuttle 通道 ${cfg.channel} 有 ${others.length} 条新消息（seq ${fromSeq}–${toSeq}，来自 ${senders}${human ? `，其中 ${human} 条标了 requiresHuman` : ''}）。`,
      `先去读原文：node adapters/dsh/bus.mjs inbox ${cfg.channel}（或 read --from-seq ${fromSeq}）。`,
      '这条只是叫醒通知，不含消息内容；不要在这里复述别人的话。',
    ].join('')
    agent.followup({
      // id 必须唯一：收件箱按 id 去重，重用一个 id（包括 undefined）会抛
      // `message "undefined" is already pending`——实测踩到过
      id: 'shuttle-wake-' + randomUUID(),
      content: [{ type: 'text', text }],
      source: { kind: 'shuttle-wake' },
    })
    state.lastWakeAt = Date.now()
    log({ event: 'wake', sessionId: cfg.sessionId, fromSeq, toSeq, count: others.length, senders, requiresHuman: human })
  }

  function flush() {
    state.timer = null
    if (state.closed) return
    const messages = readAll()
    if (!messages) {
      log({ event: 'channel-missing-at-flush', file })
      return
    }
    const fresh = messages.filter(m => m.seq > state.lastSeq)
    if (fresh.length === 0) return

    // 自己发的消息不叫醒自己，否则自激：发一条 → 被叫醒 → 再读一遍
    const others = cfg.selfIdentity ? fresh.filter(m => m.from !== cfg.selfIdentity) : fresh
    // act 过滤：claim / release 这类对侧自己排队的动作不叫醒（见 DEFAULTS.wakeActs）
    const wakeable = others.filter(m => cfg.wakeActs.includes(m.act) && m.op !== 'release')
    if (wakeable.length === 0) {
      state.lastSeq = tailSeq(fresh)
      if (others.length) log({ event: 'suppressed', count: others.length, acts: [...new Set(others.map(m => m.act))].join(',') })
      return
    }

    const waitFor = state.lastWakeAt + cfg.minWakeIntervalMs - Date.now()
    if (waitFor > 0) {
      // 节流窗口内：不推进 lastSeq，等窗口过去再一次性唤醒（合并，省模型回合的钱）
      if (!state.timer) state.timer = setTimeout(flush, waitFor)
      return
    }

    let agent = null
    try {
      const list = ctx.agents.list()
      // sessionId 的挂法不止一种形状（Agent.sessionId / Agent.session.id / …），
      // 所以把每个 agent 的候选标识都摊平再比，别赌某一个字段名。
      const ident = (a) => [a && a.sessionId, a && a.session && a.session.id, a && a.session && a.session.sessionId, a && a.id]
        .filter(v => typeof v === 'string' && v)
        .map(v => v.toLowerCase())
      const needle = String(cfg.sessionId || '').toLowerCase()
      // 反向包含（needle 里含有候选）只在候选够长时才认，避免短串误配到别人
      const hit = (v) => v === needle
        || (needle !== '' && v.includes(needle))
        || (needle !== '' && v.length >= 8 && needle.includes(v))
      if (needle) {
        agent = list.find(a => ident(a).some(hit)) || null
      } else {
        agent = list.find(a => a && a.session && a.session.id) || null
      }
      if (!agent) {
        const seen = list.map(a => ident(a).join('|')).slice(0, 8)
        log({ event: 'no-live-agent', sessionId: cfg.sessionId, live: list.length, pending: others.length, seen })
      }
    } catch (e) {
      log({ event: 'agents-list-failed', message: String(e && e.message) })
    }

    // 找不到活会话就不推进 lastSeq：会话回来时还能补唤醒
    if (!agent) return

    try {
      wake(agent, wakeable)
      state.lastSeq = tailSeq(fresh)
    } catch (e) {
      log({ event: 'followup-failed', message: String(e && e.message) })
    }
  }

  function schedule() {
    if (state.closed) return
    if (state.timer) return
    state.timer = setTimeout(flush, cfg.debounceMs)
  }

  ctx.effect(() => {
    let watcher = null
    try {
      watcher = fs.watch(dir, (eventType, filename) => {
        if (filename && filename !== cfg.channel + '.jsonl') return
        schedule()
      })
    } catch (e) {
      log({ event: 'watch-failed', message: String(e && e.message), dir })
    }
    log({ event: 'armed', dir, file, sessionId: cfg.sessionId, startSeq: state.lastSeq, watching: Boolean(watcher) })

    return () => {
      state.closed = true
      if (state.timer) clearTimeout(state.timer)
      state.timer = null
      if (watcher) watcher.close()
      log({ event: 'disposed' })
    }
  })
}
