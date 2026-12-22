/**
 * 三端实时同步上下文（全局唯一 SSE 长连接 + 页面订阅）
 *
 * - 登录后建立一条 /api/v1/v2/sync/stream 长连接，收到服务端广播的 sync 事件后按主题分发给已订阅页面；
 * - 页面用 useSyncRefresh(topics, reload) 声明自己关心哪些主题，事件到达时自动重新拉取最新数据；
 * - 页面处于后台时只标记待刷新，切回前台再刷新一次，避免无谓请求；
 * - 纯离线演示包（未开启 data-sync）不建立连接，页面行为与之前完全一致。
 */
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from './session';
import { startSyncChannel, syncChannelSupported, type SyncEvent } from '../api/syncChannel';

type SyncListener = { topics: string[]; fn: (ev: SyncEvent) => void };

interface SyncCtx {
  /** 同步长连接当前是否在线（仅用于提示，不影响业务读写） */
  connected: boolean;
  subscribe: (topics: string[], fn: (ev: SyncEvent) => void) => () => void;
}

const Ctx = createContext<SyncCtx>({ connected: false, subscribe: () => () => undefined });

/** 主题匹配：精确匹配；支持通配 `notice.*` 与 `*` */
function topicMatches(pattern: string, topic: string): boolean {
  if (pattern === '*' || pattern === topic) return true;
  if (pattern.endsWith('*')) return topic.startsWith(pattern.slice(0, -1));
  return false;
}

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const { user } = useSession();
  const [connected, setConnected] = useState(false);
  const listenersRef = useRef<Set<SyncListener>>(new Set());
  const userId = user?.userId || '';

  useEffect(() => {
    if (!userId || !syncChannelSupported()) {
      setConnected(false);
      return;
    }
    const stop = startSyncChannel({
      onEvent: (ev) => {
        listenersRef.current.forEach((l) => {
          if (!l.topics.some((p) => topicMatches(p, ev.topic))) return;
          try {
            l.fn(ev);
          } catch (err) {
            console.warn('[sync] 页面处理同步事件异常', ev.topic, err);
          }
        });
      },
      onStatus: (ok) => setConnected(ok)
    });
    return stop;
  }, [userId]);

  const value = useMemo<SyncCtx>(
    () => ({
      connected,
      subscribe: (topics, fn) => {
        const l: SyncListener = { topics, fn };
        listenersRef.current.add(l);
        return () => {
          listenersRef.current.delete(l);
        };
      }
    }),
    [connected]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSync(): SyncCtx {
  return useContext(Ctx);
}

/**
 * 页面级订阅：服务端广播到 topics 中任一主题时调用 reload（防抖合并，后台页延迟到切回前台再刷新）。
 * reload 始终读取最新闭包，调用方无需 useCallback。
 */
export function useSyncRefresh(topics: string[], reload: () => void, debounceMs = 350): void {
  const { subscribe } = useSync();
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const key = topics.join('|');

  useEffect(() => {
    if (!key) return;
    const list = key.split('|').filter(Boolean);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let dirty = false;
    const fire = () => {
      timer = null;
      try {
        reloadRef.current();
      } catch {
        /* 单次刷新失败不影响后续事件 */
      }
    };
    const schedule = (ms: number) => {
      if (timer) return;
      timer = setTimeout(fire, ms);
    };
    const onVisible = () => {
      if (!document.hidden && dirty) {
        dirty = false;
        schedule(80);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    const off = subscribe(list, () => {
      if (document.hidden) {
        dirty = true;
        return;
      }
      schedule(debounceMs);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [subscribe, key, debounceMs]);
}
