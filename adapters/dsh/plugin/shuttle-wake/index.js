// shuttle 文件总线的 DSH 侧唤醒器（P2 的 DSH 半边）。
//
// 干什么：盯 <root>/channels/ 下订阅的通道，一旦有新消息落盘，就 followup() 唤醒绑定的会话。
// 不干什么（四条都刻意的）：
//   1) 不投消息正文。只投地址和条数，叫醒它自己去读原文——投正文等于在协议层加了一层转述，
//      红线 2（转述层 = 0）当场破。这条是这插件唯一容易做错的地方。
//   2) 不轮询。fs.watch 事件驱动；只有在节流窗口内被压住的批次才会补一次定时器。
//   3) 不猜身份。哪个会话要唤醒由「自绑定文件 → 配置 sessionId」依次兜底；都不匹配就不唤醒，
//      也不静默丢弃，诊断写进 wakeLog。DSH 关掉/会话没开时没有活 agent，这时谁也唤不醒——
//      这是物理前提，不是缺陷，DETAIL.md 里写明了。
//   4) 不在 decision 通道上替人闸做判断：那条通道只认 human 卡片的 approve/reject。
//      agent 发的 approve 在审计里本来就标 invalid，叫醒我只是白烧一个回合。
//
// 唤醒用的 API：agents.list() → Agent[]；Agent.followup(UserMessage) 会「排队一条下一轮提示词
// 并唤醒驱动器」（@deepseek-ai/dsh-agent README「驱动 agent 的对话」节；签名见
// src/runtime-types.ts:252）。inject() 不唤醒，steer() 是下一步输入——这里要的是新开一轮，所以用 followup。
//
// 2026-11-23 两处结构缺陷的修法（都是实测出来的，不是设计洁癖）：
//   a) 只盯一个文件 → decision 通道上的人闸 approve 永远叫不醒我。改成多通道订阅。
//   b) sessionId 写死在配置里 → 会话崩溃重建后 id 变了，插件找不到活会话，记 no-live-agent，
//      消息不丢但一次也唤不醒。改成适配器自己写 wake-target.json 自绑定，配置只作兜底。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const inject = ['agents']

const DEFAULTS = {
  root: '',
  channel: '',            // 单通道（旧配置，等价于 channels: [channel]）
  channels: [],           // 多通道
  readCardChannels: false,// true = 每次唤醒前读 cards/<selfIdentity>.json 的 channels[]，成员变更即时生效
  includeDecision: true,  // 每个订阅通道自动带上 <name>-decision（人闸必须能叫醒）
  humanOnlyOnDecision: true, // decision 通道只认 human 卡片的 approve/reject
  sessionId: '',          // 兜底：自绑定文件缺失/失效时才用
  wakeTargetFile: '',     // 适配器写的自绑定文件（bus.mjs 每次调用都会刷新）
  cursorFile: '',         // 宿主本地读游标（与 bus.mjs inbox 同一份）——推和拉共用真相，见下
  selfIdentity: '',
  // 注意力层隔离（2026-11-25）：多工作区多管线时，数据/写/读都分开了，只剩"叫醒"还混着。
  // focusChannel 是"我现在只在哪个工作区干活"——它和它的 -decision 照常叫醒，其余只更新指针不叫醒。
  // muteChannels 是显式黑名单，优先级高于 focus。
  // 两者的语义都只有一条：**只影响叫不叫醒，不影响可读性**（inbox / 控制台照常读得到）。
  focusChannel: '',
  muteChannels: [],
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
  const baseChannels = [...new Set(
    [].concat(cfg.channel || [], cfg.channels || [])
      .map(c => String(c || '').trim())
      .filter(Boolean),
  )]
  if (!cfg.root || (!baseChannels.length && !cfg.readCardChannels)) {
    throw new Error('shuttle-wake: config.root and one of config.channel / config.channels / config.readCardChannels are required')
  }

  const dir = path.join(cfg.root, 'channels')

  // lastSeq 按通道分开：多通道各推各的指针，一个通道静默不该拖住别的通道
  const state = {
    lastSeq: new Map(),
    timer: null,
    lastWakeAt: 0,
    closed: false,
    cardErrorLogged: false,
  }

  function log(record) {
    if (!cfg.wakeLog) return
    try {
      fs.mkdirSync(path.dirname(cfg.wakeLog), { recursive: true })
      fs.appendFileSync(cfg.wakeLog, JSON.stringify({ ts: Date.now(), ...record }) + '\n', 'utf8')
    } catch {
      // 诊断写不进去不能反过来影响唤醒
    }
  }

  const chanFile = (name) => path.join(dir, name + '.jsonl')

  function subscribed() {
    const names = new Set(baseChannels)
    if (cfg.readCardChannels && cfg.selfIdentity) {
      try {
        const raw = fs.readFileSync(path.join(cfg.root, 'cards', cfg.selfIdentity + '.json'), 'utf8')
        const card = JSON.parse(raw)
        for (const c of card.channels || []) if (c) names.add(String(c))
        state.cardErrorLogged = false
      } catch (e) {
        if (!state.cardErrorLogged) {
          state.cardErrorLogged = true
          log({ event: 'card-read-failed', file: path.join(cfg.root, 'cards', cfg.selfIdentity + '.json'), message: String(e && e.message) })
        }
      }
    }
    if (cfg.includeDecision) {
      for (const n of [...names]) if (!n.endsWith('-decision')) names.add(n + '-decision')
    }
    return [...names].sort()
  }

  // 注意力层：这条通道该不该叫醒我。只看配置，不猜——猜错了会漏掉该叫的。
  // 用黑名单而不是白名单：白名单（focus）对未知通道是 fail-closed，新开一条管线就悄悄不叫了；
  // 黑名单对未知通道 fail-open，最多多叫一次，不会静默漏活。隔离的目的是省回合，不是省掉活。
  function mutedBy(channelName) {
    const muted = Array.isArray(cfg.muteChannels) ? cfg.muteChannels : []
    const base = channelName.endsWith('-decision') ? channelName.slice(0, -'-decision'.length) : null
    if (muted.includes(channelName) || (base && muted.includes(base))) return 'muted'
    if (cfg.focusChannel) {
      const allowed = new Set([cfg.focusChannel, cfg.focusChannel + '-decision'])
      if (!allowed.has(channelName)) return 'not-in-focus'
    }
    return null
  }

  function readAll(name) {
    let raw
    try {
      raw = fs.readFileSync(chanFile(name), 'utf8')
    } catch {
      return null
    }
    const out = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      try {
        out.push(JSON.parse(line))
      } catch {
        // 撕裂行：留下一条诊断，不猜内容
        log({ event: 'torn-line', channel: name })
      }
    }
    return out
  }

  const tailSeq = (messages) => (messages.length ? messages[messages.length - 1].seq : 0)

  // 与人闸有关的判定要卡片：哪张卡是 human。只在 decision 通道上用。
  let cards = null
  function humanIds() {
    if (cards) return cards
    const set = new Set()
    try {
      const cardDir = path.join(cfg.root, 'cards')
      for (const f of fs.readdirSync(cardDir)) {
        if (!f.endsWith('.json')) continue
        try {
          const card = JSON.parse(fs.readFileSync(path.join(cardDir, f), 'utf8'))
          if (card && card.kind === 'human' && card.id) set.add(card.id)
        } catch { /* 单张卡坏了不影响别的卡 */ }
      }
    } catch { /* 卡片目录读不到：退化成「不筛」，并在消息上留诊断 */ }
    cards = set
    return set
  }

  // 激活那一刻各通道的位置：之后才订阅的通道从这里起算，不为激活前的历史唤醒。
  // （不这么做的话，卡片里新加一个通道，要么把整条历史叫一遍，要么把刚到的第一条吞掉。）
  const activationTails = new Map()
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const n = f.slice(0, -'.jsonl'.length)
      activationTails.set(n, tailSeq(readAll(n) || []))
    }
  } catch (e) {
    log({ event: 'channels-dir-unreadable', dir, message: String(e && e.message) })
  }

  // 激活时把每个订阅通道的指针跟到起点：开个会话就被历史炸一遍是要命的
  function prime(name) {
    state.lastSeq.set(name, activationTails.has(name) ? activationTails.get(name) : 0)
  }
  for (const n of subscribed()) prime(n)

  function wake(agent, name, others, target) {
    const fromSeq = others[0].seq
    const toSeq = others[others.length - 1].seq
    const senders = [...new Set(others.map(m => m.from))].join(', ')
    const human = others.filter(m => m.requiresHuman).length
    const text = [
      `shuttle 通道 ${name} 有 ${others.length} 条新消息（seq ${fromSeq}–${toSeq}，来自 ${senders}${human ? `，其中 ${human} 条标了 requiresHuman` : ''}）。`,
      `先去读原文：node adapters/dsh/bus.mjs inbox ${name}（或 read --from-seq ${fromSeq}）。`,
      '这条只是叫醒通知，不含消息内容；不要在这里复述别人的话。',
    ].join('')
    agent.followup({
      // id 必须唯一：收件箱按 id 去重，重用一个 id（包括 undefined）会抛
      // `message "undefined" is already pending`——实测踩到过
      id: 'shuttle-wake-' + randomUUID(),
      // role 不能省：followup 收的是 UserMessage，正常由宿主的
      // createUserMessage() 补上（{...input, role:'user'}）。这里手搓对象，
      // 少了它 live 路径照跑（唤醒当时一切正常），但**落盘日志的校验器**
      // 要求 user/message 的 data 是一条 role='user' 的消息
      // （dsh assertMessageEventShape + MESSAGE_ROLE_BY_TYPE）。
      // 后果不是少一次唤醒：整个会话重启后打不开——
      //   stored session "…" failed validation: session event at seq N message must have role "user"
      // 2026-12-01 实测：9b0abce5 里 27 条唤醒把 2501 事件的会话写死。
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'shuttle-wake' },
    })
    state.lastWakeAt = Date.now()
    log({ event: 'wake', channel: name, sessionId: target.id, targetSrc: target.src, fromSeq, toSeq, count: others.length, senders, requiresHuman: human })
  }

  // 自绑定文件优先，配置兜底。两个都试：文件可能是上一次会话留下的死 id。
  function targetCandidates() {
    const out = []
    if (cfg.wakeTargetFile) {
      try {
        const t = JSON.parse(fs.readFileSync(cfg.wakeTargetFile, 'utf8'))
        if (t && typeof t.sessionId === 'string' && t.sessionId) out.push({ id: t.sessionId, src: 'wake-target' })
      } catch { /* 文件不存在或半截写入：静默退回配置 */ }
    }
    if (cfg.sessionId) out.push({ id: cfg.sessionId, src: 'config' })
    return out
  }

  function resolveAgent(pending) {
    let list = []
    try {
      list = ctx.agents.list() || []
    } catch (e) {
      log({ event: 'agents-list-failed', message: String(e && e.message) })
      return null
    }
    // sessionId 的挂法不止一种形状（Agent.sessionId / Agent.session.id / …），
    // 所以把每个 agent 的候选标识都摊平再比，别赌某一个字段名。
    const ident = (a) => [a && a.sessionId, a && a.session && a.session.id, a && a.session && a.session.sessionId, a && a.id]
      .filter(v => typeof v === 'string' && v)
      .map(v => v.toLowerCase())
    const hit = (v, needle) => v === needle
      || (needle !== '' && v.includes(needle))
      || (needle !== '' && v.length >= 8 && needle.includes(v))

    const tried = []
    for (const c of targetCandidates()) {
      const needle = c.id.toLowerCase()
      tried.push(c.src + '=' + c.id)
      const found = list.find(a => ident(a).some(v => hit(v, needle)))
      if (found) {
        if (c.src !== 'config') log({ event: 'target-resolved', sessionId: c.id, src: c.src })
        return { agent: found, src: c.src, id: c.id }
      }
    }
    log({
      event: 'no-live-agent',
      sessionId: tried.join(',') || '(none)',
      live: list.length,
      pending,
      seen: list.map(a => ident(a).join('|')).slice(0, 8),
    })
    return null
  }

  // 推(唤醒)与拉(收件箱)必须是同一份游标真相：我在回合里用 inbox 读过的消息，
  // 不该在回合结束后又被叫醒一次。2026-11-23 实测过这种「叫醒我去读我刚读过的」。
  // 游标按 (身份 × 通道) 分开，所以路径支持 {channel} 占位（bus.mjs 的命名正是 cursor-<me>--<ch>.json）。
  function hostCursor(channelName) {
    if (!cfg.cursorFile) return null;
    const file = cfg.cursorFile.includes('{channel}')
      ? cfg.cursorFile.split('{channel}').join(channelName)
      : cfg.cursorFile;
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Number.isFinite(j.lastSeq) ? j.lastSeq : null;
    } catch { return null; }
  }

  function flush() {
    state.timer = null
    if (state.closed) return
    const names = subscribed()
    // 新出现的订阅通道续上指针：重配后不该把该通道的历史一次叫醒
    for (const n of names) if (!state.lastSeq.has(n)) prime(n)

    const groups = []
    for (const name of names) {
      const messages = readAll(name)
      if (!messages) {
        // 自动带上的 <name>-decision 可能压根不存在：只在它曾经有内容时报一次
        if ((state.lastSeq.get(name) || 0) > 0) log({ event: 'channel-missing-at-flush', channel: name, file: chanFile(name) })
        continue
      }
      const fresh = messages.filter(m => m.seq > (state.lastSeq.get(name) || 0))
      if (!fresh.length) continue

      // 宿主读游标已经越过这些消息（我在回合里用 inbox 读过了）：不叫醒，只把自己指针推过去。
      // 反方向不成立——游标落后于推送时，仍然要叫醒（那才是真的新消息）。
      const cursor = hostCursor(name)
      if (cursor !== null && fresh.every(m => m.seq <= cursor)) {
        state.lastSeq.set(name, tailSeq(fresh))
        log({ event: 'suppressed-by-cursor', channel: name, count: fresh.length, cursor })
        continue
      }

      // 注意力层隔离：别的管线有消息也不开我的回合，但指针要跟上（不然解除静音后会把历史一次性叫一遍）。
      // 日志必须带 seq 区间：否则「静音」和「钩子坏了」在日志上分不开（Monitor 被静默杀掉那次就栽在这）。
      const muteReason = mutedBy(name)
      if (muteReason) {
        state.lastSeq.set(name, tailSeq(fresh))
        log({
          event: 'suppressed-by-mute', channel: name, reason: muteReason,
          count: fresh.length, fromSeq: fresh[0].seq, toSeq: tailSeq(fresh),
        })
        continue
      }

      // 自己发的消息不叫醒自己，否则自激：发一条 → 被叫醒 → 再读一遍
      const others = cfg.selfIdentity ? fresh.filter(m => m.from !== cfg.selfIdentity) : fresh
      // act 过滤：claim / release 这类对侧自己排队的动作不叫醒（见 DEFAULTS.wakeActs）
      let wakeable = others.filter(m => cfg.wakeActs.includes(m.act) && m.op !== 'release')

      // decision 通道：只认 human 卡片的 approve/reject
      if (cfg.humanOnlyOnDecision && name.endsWith('-decision') && wakeable.length) {
        const humans = humanIds()
        const kept = wakeable.filter(m => humans.has(m.from))
        if (kept.length !== wakeable.length) {
          log({ event: 'non-human-gate-suppressed', channel: name, dropped: wakeable.length - kept.length, from: [...new Set(wakeable.filter(m => !humans.has(m.from)).map(m => m.from))].join(', ') })
        }
        wakeable = kept
      }

      if (!wakeable.length) {
        state.lastSeq.set(name, tailSeq(fresh))
        if (others.length) log({ event: 'suppressed', channel: name, count: others.length, acts: [...new Set(others.map(m => m.act))].join(',') })
        continue
      }
      groups.push({ name, wakeable, fresh })
    }

    if (!groups.length) return

    const waitFor = state.lastWakeAt + cfg.minWakeIntervalMs - Date.now()
    if (waitFor > 0) {
      // 节流窗口内：不推进 lastSeq，等窗口过去再一次性唤醒（合并，省模型回合的钱）
      if (!state.timer) state.timer = setTimeout(flush, waitFor)
      return
    }

    const pendingCount = groups.reduce((n, g) => n + g.wakeable.length, 0)
    const resolved = resolveAgent(pendingCount)
    // 找不到活会话就不推进 lastSeq：会话回来时还能补唤醒
    if (!resolved) return

    for (const g of groups) {
      try {
        wake(resolved.agent, g.name, g.wakeable, { id: resolved.id, src: resolved.src })
        state.lastSeq.set(g.name, tailSeq(g.fresh))
      } catch (e) {
        log({ event: 'followup-failed', channel: g.name, message: String(e && e.message) })
      }
    }
    cards = null // 人闸判定不跨轮缓存：卡片随时可能被改
  }

  function schedule() {
    if (state.closed) return
    if (state.timer) return
    state.timer = setTimeout(flush, cfg.debounceMs)
  }

  // 不归我管的通道上落盘：记一行就够，别每事件一屏。
  // 将来"为什么没收到"这类争议，有这一行就能直接判定是成员关系而不是漏收。
  const skippedLogged = new Set()

  ctx.effect(() => {
    let watcher = null
    try {
      watcher = fs.watch(dir, (eventType, filename) => {
        if (!filename) return schedule()             // 平台不给文件名：只能全量过一次
        if (!filename.endsWith('.jsonl')) return
        const name = filename.slice(0, -'.jsonl'.length)
        if (!subscribed().includes(name)) {
          // 不是我的通道：每个通道只记一行，判"为什么没收到"时能直接排除漏收
          if (!skippedLogged.has(name)) {
            skippedLogged.add(name)
            log({ event: 'skipped-by-membership', channel: name })
          }
          return
        }
        schedule()
      })
    } catch (e) {
      log({ event: 'watch-failed', message: String(e && e.message), dir })
    }
    log({
      event: 'armed',
      dir,
      channels: subscribed(),
      focusChannel: cfg.focusChannel || null,
      muteChannels: Array.isArray(cfg.muteChannels) ? cfg.muteChannels : [],
      wakeChannels: subscribed().filter(c => !mutedBy(c)),
      startSeq: Object.fromEntries(state.lastSeq),
      sessionId: targetCandidates().map(c => c.src + '=' + c.id).join(',') || '(none)',
      watching: Boolean(watcher),
    })

    return () => {
      state.closed = true
      if (state.timer) clearTimeout(state.timer)
      state.timer = null
      if (watcher) watcher.close()
      log({ event: 'disposed' })
    }
  })
}
