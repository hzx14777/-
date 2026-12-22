/**
 * SSE 流式响应解析（event: / data: 以空行分隔的事件块）。
 * 供 request.ts 的 streamApi 与 aiChannel.ts 的在线 AI 流复用，避免两处解析逻辑分叉。
 */
export type SseEventHandler = (event: string, data: any) => void;

export async function consumeSse(res: Response, onEvent: SseEventHandler): Promise<void> {
  if (!res.body) throw new Error('当前浏览器不支持流式响应');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let eventName = 'message';
  let dataLines: string[] = [];

  const dispatch = () => {
    if (!dataLines.length && eventName === 'message') return;
    const raw = dataLines.join('\n');
    const ev = eventName;
    eventName = 'message';
    dataLines = [];
    if (!raw) return;
    let payload: any = raw;
    try {
      payload = JSON.parse(raw);
    } catch {
      /* 保留原始文本 */
    }
    onEvent(ev, payload);
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim();
      return;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      processLine(line);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) buf.split(/\r?\n/).forEach(processLine);
  dispatch();
}
