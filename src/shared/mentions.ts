import type { MemberRecord } from "./types.js";

export interface ParsedMessageSignals {
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  isBroadcast: boolean;
  tags: string[];
}

/**
 * 解析消息板正文中的 @mention、@#channel、@all、#seq 引用以及 [done]/[stall] 标记
 */
export function parseMessageSignals(text: string): ParsedMessageSignals {
  const mentions = new Set<string>();
  const channelMentions = new Set<string>();
  const refs = new Set<number>();
  const tags = new Set<string>();
  let isBroadcast = false;

  // 解析 @#channel（避免与普通 @name 冲突）
  const channelMentionRe = /(?:^|[\s([{"'`])@#([a-z0-9][a-z0-9_-]{0,23})\b/gi;
  for (const m of text.matchAll(channelMentionRe)) {
    const ch = m[1].toLowerCase();
    if (ch !== "main") {
      channelMentions.add(ch);
    }
  }

  // 解析 @name / @all
  const mentionRe = /(?:^|[\s([{"'`])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;
  for (const m of text.matchAll(mentionRe)) {
    const name = m[1].toLowerCase();
    if (name === "all") {
      isBroadcast = true;
    } else {
      mentions.add(name);
    }
  }

  // 解析 #seq 引用（如 #4, #12）
  const refRe = /(?:^|[\s([{"'`])#(\d{1,6})\b/g;
  for (const m of text.matchAll(refRe)) {
    const num = Number.parseInt(m[1], 10);
    if (Number.isFinite(num) && num > 0) {
      refs.add(num);
    }
  }

  // 解析状态标签 [done], [stall], [error], [blocked], [quota]
  const tagRe = /\[(done|stall|error|blocked|quota|review|approved|changes)\]/gi;
  for (const m of text.matchAll(tagRe)) {
    tags.add(m[1].toLowerCase());
  }

  return {
    mentions: [...mentions],
    channelMentions: [...channelMentions],
    refs: [...refs].sort((a, b) => a - b),
    isBroadcast,
    tags: [...tags],
  };
}

/**
 * 根据消息信号与成员名册，计算本条消息应唤醒的目标 Worker 列表
 * 支持：
 * - @all 全员广播（排除发件人自己）
 * - @name 精确匹配
 * - @prefix 命中 numbered group（如 @worker 命中 worker-1, worker-2）
 * - @#channel 命中订阅该频道的所有成员
 */
export function resolveWakeTargets(
  sender: string,
  signals: ParsedMessageSignals,
  members: Record<string, MemberRecord>,
): string[] {
  const targets = new Set<string>();
  const senderLower = sender.toLowerCase();

  for (const member of Object.values(members)) {
    if (member.status === "killed") continue;
    if (member.name.toLowerCase() === senderLower) continue;

    if (signals.isBroadcast) {
      targets.add(member.name);
      continue;
    }

    // 精确名或分组前缀匹配
    const hitDirect = signals.mentions.some(
      (m) =>
        m === member.name.toLowerCase() ||
        (member.group && m === member.group.toLowerCase()) ||
        member.name.toLowerCase().startsWith(`${m}-`),
    );
    if (hitDirect) {
      targets.add(member.name);
      continue;
    }

    // 频道呼叫 @#channel
    if (signals.channelMentions.length > 0) {
      const hitChannel = signals.channelMentions.some((ch) => member.channels.includes(ch));
      if (hitChannel) {
        targets.add(member.name);
      }
    }
  }

  return [...targets];
}

export function isValidMemberName(name: string): boolean {
  if (!name || name.length > 24) return false;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) return false;
  const reserved = new Set(["all", "coordinator", "human", "monitor", "system"]);
  if (reserved.has(name) || name.startsWith("coordinator-")) return false;
  return true;
}
