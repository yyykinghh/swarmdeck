import React, { useEffect, useMemo, useRef, useState } from "react";
import type { BoardMessage, SwarmSession } from "../../shared/types";

interface BoardTabProps {
  swarm: SwarmSession;
  selectedChannel: string;
  onSelectChannel: (channel: string) => void;
  onSendMessage: (payload: { channel: string; text: string }) => Promise<void>;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

export const BoardTab: React.FC<BoardTabProps> = ({
  swarm,
  selectedChannel,
  onSelectChannel,
  onSendMessage,
}) => {
  const [memberFilter, setMemberFilter] = useState<string>("all");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [composeChannel, setComposeChannel] = useState<string>(
    selectedChannel !== "all" ? selectedChannel : "general",
  );
  const [composeText, setComposeText] = useState("");
  const [sending, setSending] = useState(false);
  const [flashSeq, setFlashSeq] = useState<number | null>(null);

  const listEndRef = useRef<HTMLDivElement | null>(null);
  const messageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const channels = useMemo(() => {
    const list = Object.values(swarm.channels);
    if (list.length === 0) {
      return [{ name: "general", topic: "默认频道", creator: "system", archived: false, createdAt: "" }];
    }
    return list;
  }, [swarm.channels]);

  const memberNames = useMemo(() => Object.keys(swarm.members), [swarm.members]);

  useEffect(() => {
    if (selectedChannel !== "all") {
      setComposeChannel(selectedChannel);
    } else if (channels.length > 0 && !channels.some((c) => c.name === composeChannel)) {
      setComposeChannel(channels[0].name);
    }
  }, [selectedChannel, channels, composeChannel]);

  const sortedMessages = useMemo(
    () => [...swarm.messages].sort((a, b) => a.seq - b.seq),
    [swarm.messages],
  );

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedMessages.filter((msg) => {
      if (selectedChannel !== "all" && msg.channel !== selectedChannel) return false;
      if (memberFilter !== "all" && msg.sender !== memberFilter) return false;
      if (tagFilter !== "all") {
        const hasTag =
          msg.tags.includes(tagFilter) ||
          (tagFilter === "human" && msg.sender === "human") ||
          (tagFilter === "done" && /\[done\]/i.test(msg.text)) ||
          (tagFilter === "stall" && /\[stall\]/i.test(msg.text));
        if (!hasTag) return false;
      }
      if (q) {
        const seqStr = `#${msg.seq}`;
        const hit =
          msg.text.toLowerCase().includes(q) ||
          msg.sender.toLowerCase().includes(q) ||
          seqStr.includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [sortedMessages, selectedChannel, memberFilter, tagFilter, searchQuery]);

  // 新消息到达时平滑滚底
  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [filteredMessages.length]);

  const jumpToSeq = (seq: number) => {
    const targetEl = messageRefs.current.get(seq);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashSeq(seq);
      window.setTimeout(() => {
        setFlashSeq((prev) => (prev === seq ? null : prev));
      }, 1900);
      return;
    }

    // 若当前被筛选隐藏，则重置筛选后定位
    onSelectChannel("all");
    setMemberFilter("all");
    setTagFilter("all");
    setSearchQuery("");
    window.setTimeout(() => {
      const el = messageRefs.current.get(seq);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        setFlashSeq(seq);
        window.setTimeout(() => {
          setFlashSeq((prev) => (prev === seq ? null : prev));
        }, 1900);
      }
    }, 60);
  };

  const insertMention = (mention: string) => {
    const token = `${mention} `;
    const el = textareaRef.current;
    if (!el) {
      setComposeText((prev) => prev + token);
      return;
    }
    const start = el.selectionStart ?? composeText.length;
    const end = el.selectionEnd ?? composeText.length;
    const next = composeText.slice(0, start) + token + composeText.slice(end);
    setComposeText(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleSend = async () => {
    const trimmed = composeText.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await onSendMessage({ channel: composeChannel, text: trimmed });
      setComposeText("");
    } finally {
      setSending(false);
    }
  };

  const renderMessageText = (text: string) => {
    // 匹配 @#channel、@member/@all、#123 序号引用、[done]/[stall]
    const pattern = /(@#[a-zA-Z0-9_-]+|@[a-zA-Z0-9_-]+|#\d+\b|\[done\]|\[stall\])/gi;
    const parts = text.split(pattern);

    return parts.map((part, idx) => {
      if (!part) return null;
      if (/^#\d+$/.test(part)) {
        const seqNum = Number.parseInt(part.slice(1), 10);
        return (
          <button
            key={idx}
            type="button"
            onClick={() => jumpToSeq(seqNum)}
            className="mx-0.5 inline-flex cursor-pointer items-center rounded px-1 py-0.2 font-mono text-xs font-semibold underline decoration-dotted hover:opacity-80"
            style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" }}
            title={`跳转到消息 ${part}`}
          >
            {part}
          </button>
        );
      }
      if (/^@#[a-zA-Z0-9_-]+$/.test(part)) {
        return (
          <span
            key={idx}
            className="mx-0.5 rounded px-1 py-0.2 font-mono text-xs font-semibold text-violet-500 bg-violet-500/12"
          >
            {part}
          </span>
        );
      }
      if (/^@[a-zA-Z0-9_-]+$/.test(part)) {
        const isAll = part.toLowerCase() === "@all";
        return (
          <span
            key={idx}
            className={`mx-0.5 rounded px-1 py-0.2 font-mono text-xs font-semibold ${
              isAll ? "bg-amber-500/15 text-amber-500" : ""
            }`}
            style={
              isAll
                ? undefined
                : { backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" }
            }
          >
            {part}
          </span>
        );
      }
      if (/^\[done\]$/i.test(part)) {
        return (
          <span
            key={idx}
            className="mx-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-500"
          >
            [done]
          </span>
        );
      }
      if (/^\[stall\]$/i.test(part)) {
        return (
          <span
            key={idx}
            className="mx-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-500"
          >
            [stall]
          </span>
        );
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  };

  const renderMessageBadges = (msg: BoardMessage) => {
    const isHuman = msg.sender === "human" || msg.tags.includes("human");
    const isDone = msg.tags.includes("done") || /\[done\]/i.test(msg.text);
    const isStall = msg.tags.includes("stall") || /\[stall\]/i.test(msg.text);
    const isError = msg.tags.includes("error");

    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {isHuman && (
          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-400">
            HUMAN
          </span>
        )}
        {isDone && (
          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-500">
            [done]
          </span>
        )}
        {isStall && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-500">
            [stall]
          </span>
        )}
        {isError && (
          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-500">
            error
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col">
      {/* 顶部筛选栏 */}
      <div
        className="shrink-0 space-y-2.5 border-b p-3"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        {/* 频道胶囊 */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSelectChannel("all")}
            className="cursor-pointer rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors"
            style={{
              backgroundColor:
                selectedChannel === "all" ? "var(--accent-soft)" : "var(--bg-elevated)",
              borderColor:
                selectedChannel === "all" ? "var(--accent)" : "var(--border-subtle)",
              color: selectedChannel === "all" ? "var(--accent-text)" : "var(--text-secondary)",
            }}
          >
            全部频道
          </button>
          {channels.map((ch) => {
            const active = selectedChannel === ch.name;
            return (
              <button
                key={ch.name}
                type="button"
                onClick={() => onSelectChannel(ch.name)}
                className="cursor-pointer rounded-full border px-2.5 py-0.5 font-mono text-xs transition-colors"
                style={{
                  backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                  borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                  color: active ? "var(--accent-text)" : "var(--text-secondary)",
                }}
              >
                #{ch.name}
              </button>
            );
          })}
        </div>

        {/* 成员 / 标签筛选 + 搜索 */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={memberFilter}
            onChange={(e) => setMemberFilter(e.target.value)}
            className="rounded-lg border px-2 py-1 text-xs outline-none"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-strong)",
              color: "var(--text-primary)",
            }}
          >
            <option value="all">所有发送者</option>
            <option value="human">human</option>
            <option value="coordinator">coordinator</option>
            {memberNames.map((name) => (
              <option key={name} value={name}>
                @{name}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1">
            {[
              { id: "all", label: "全部" },
              { id: "done", label: "[done]" },
              { id: "stall", label: "[stall]" },
              { id: "human", label: "human" },
            ].map((t) => {
              const active = tagFilter === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTagFilter(t.id)}
                  className="cursor-pointer rounded-md border px-2 py-0.5 font-mono text-[11px]"
                  style={{
                    backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                    borderColor: active ? "var(--accent)" : "var(--border-subtle)",
                    color: active ? "var(--accent-text)" : "var(--text-muted)",
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>

          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索正文、发送者或 #seq..."
            className="min-w-[160px] flex-1 rounded-lg border px-2.5 py-1 text-xs outline-none"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-strong)",
              color: "var(--text-primary)",
            }}
          />
        </div>
      </div>

      {/* 实时消息流 */}
      <div className="flex-1 space-y-2.5 overflow-y-auto p-3 md:p-4">
        {filteredMessages.length === 0 ? (
          <div
            className="rounded-xl border border-dashed p-8 text-center text-xs"
            style={{ borderColor: "var(--border-strong)", color: "var(--text-muted)" }}
          >
            暂无匹配的消息记录。
          </div>
        ) : (
          filteredMessages.map((msg) => {
            const isHuman = msg.sender === "human" || msg.tags.includes("human");
            const isFlashing = flashSeq === msg.seq;
            return (
              <div
                key={msg.seq}
                ref={(el) => {
                  if (el) messageRefs.current.set(msg.seq, el);
                  else messageRefs.current.delete(msg.seq);
                }}
                className={`rounded-xl border p-3 transition-colors ${
                  isFlashing ? "animate-msg-flash" : ""
                }`}
                style={{
                  backgroundColor: isHuman ? "var(--accent-soft)" : "var(--bg-panel)",
                  borderColor: isHuman ? "var(--accent)" : "var(--border-subtle)",
                }}
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold"
                      style={{
                        backgroundColor: "var(--bg-code)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      #{msg.seq}
                    </span>
                    <span
                      className="font-mono text-xs font-semibold"
                      style={{ color: isHuman ? "var(--accent-text)" : "var(--text-primary)" }}
                    >
                      @{msg.sender}
                    </span>
                    <span
                      className="rounded px-1.5 py-0.5 font-mono text-[10px]"
                      style={{
                        backgroundColor: "var(--bg-elevated)",
                        color: "var(--text-muted)",
                      }}
                    >
                      #{msg.channel}
                    </span>
                    {renderMessageBadges(msg)}
                  </div>
                  <span className="font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
                    {formatTime(msg.createdAt)}
                  </span>
                </div>

                <div
                  className="whitespace-pre-wrap break-words text-[13px] leading-relaxed"
                  style={{ color: "var(--text-primary)" }}
                >
                  {renderMessageText(msg.text)}
                </div>
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* 底部人类直达发帖框 */}
      <div
        className="shrink-0 border-t p-3"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
              快捷提及：
            </span>
            <button
              type="button"
              onClick={() => insertMention("@all")}
              className="cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[11px] text-amber-500"
              style={{ borderColor: "var(--border-subtle)", backgroundColor: "var(--bg-elevated)" }}
            >
              @all
            </button>
            {memberNames.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => insertMention(`@${name}`)}
                className="cursor-pointer rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors hover:opacity-80"
                style={{
                  borderColor: "var(--border-subtle)",
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--accent-text)",
                }}
              >
                @{name}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              频道
            </span>
            <select
              value={composeChannel}
              onChange={(e) => setComposeChannel(e.target.value)}
              className="rounded border px-2 py-0.5 font-mono text-xs outline-none"
              style={{
                backgroundColor: "var(--bg-input)",
                borderColor: "var(--border-strong)",
                color: "var(--text-primary)",
              }}
            >
              {channels.map((ch) => (
                <option key={ch.name} value={ch.name}>
                  #{ch.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={2}
            value={composeText}
            onChange={(e) => setComposeText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder="以 human 身份发送指令或唤醒对应 @member（Ctrl+Enter 发送）..."
            className="min-h-[56px] flex-1 resize-y rounded-lg border px-3 py-2 text-xs leading-relaxed outline-none focus:ring-2"
            style={{
              backgroundColor: "var(--bg-input)",
              borderColor: "var(--border-strong)",
              color: "var(--text-primary)",
            }}
          />
          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={sending || !composeText.trim()}
            className="h-9 shrink-0 cursor-pointer rounded-lg px-3.5 text-xs font-medium text-white transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
            style={{ backgroundColor: "var(--accent)" }}
          >
            {sending ? "发送中..." : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
};
