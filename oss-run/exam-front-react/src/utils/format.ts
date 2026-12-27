/**
 * 统一格式化工具（约束规范 §5.1 日期/时间/数字/分数展示规则、§9.2 时间规范）
 *
 * 时间：接口统一返回 ISO 8601 带时区，页面一律经 formatDateTime 输出 `YYYY-MM-DD HH:mm`，
 *      不得再出现 `String(t).replace('T',' ').slice(0,16)` 这类手写截断。
 */
import dayjs from 'dayjs';

/** ISO 8601 → `YYYY-MM-DD HH:mm`，空值统一显示 `-` */
export function formatDateTime(v?: string | null): string {
  if (!v) return '-';
  const d = dayjs(v);
  return d.isValid() ? d.format('YYYY-MM-DD HH:mm') : String(v);
}

/** ISO 8601 → `YYYY-MM-DD` */
export function formatDate(v?: string | null): string {
  if (!v) return '-';
  const d = dayjs(v);
  return d.isValid() ? d.format('YYYY-MM-DD') : String(v);
}

/** 时间区间：`起 ~ 止`，任一端为空时显示 `-` */
export function formatDateTimeRange(start?: string | null, end?: string | null): string {
  if (!start && !end) return '-';
  return `${formatDateTime(start)} ~ ${formatDateTime(end)}`;
}

/** 分数：整数不带小数位，小数保留一位（0.5 分步长场景），空值 `-` */
export function formatScore(v?: number | string | null): string {
  if (v === null || v === undefined || v === '') return '-';
  const n = Number(v);
  if (Number.isNaN(n)) return String(v);
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** 比率（0~1 小数）→ 百分比文本 */
export function formatPercent(v?: number | null, digits = 0): string {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '-';
  return `${(Number(v) * 100).toFixed(digits)}%`;
}

/** 时长（分钟）→ 文本 */
export function formatDuration(min?: number | null): string {
  if (min === null || min === undefined) return '-';
  return `${min} 分钟`;
}

/**
 * 作答用时（秒）→ `mm:ss`（整分显示为 `17:00`，不再出现「17分0秒」）；超过 1 小时用 `h:mm:ss`。
 * 排行榜、历史评分报告、成绩单共用同一口径。
 */
export function formatSeconds(sec?: number | null): string {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '-';
  const total = Math.max(0, Math.round(Number(sec)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * 通知标题去掉与卡片红/橙标签重复的类型前缀：
 * - 方括号前缀，如「【作弊告警·已自动交卷】」「【异常作答提醒】」「【考试异常预警】」；
 * - 冒号前缀，如「考试异常预警：王思远（2023013）」「系统通知：…」。
 * 通知列表已用类型标签标出类别，标题只保留学员与事件正文，避免同一条说明出现两遍。
 * 个人页「消息通知」预览没有标签，仍直接显示原始标题。
 */
export function cleanNoticeTitle(title?: string | null): string {
  const raw = String(title || '');
  const stripped = raw
    .replace(/^【(?:作弊告警(?:·已自动交卷)?|异常作答提醒|考试异常预警)】\s*/, '')
    .replace(/^(?:考试异常预警|异常作答提醒|异常预警|作弊告警(?:·已自动交卷)?|系统通知)\s*[：:]\s*/, '')
    .trim();
  return stripped || raw;
}

/**
 * 作答内容统一格式化：判断题 T/F → 正确/错误，多空答案用 `｜` 分隔。
 * 成绩单、错题本、题库详情共用，避免三处各写一份。
 */
export function formatAnswer(v: unknown, type?: string): string {
  if (v === null || v === undefined || v === '') return '';
  if (type === 'judge') {
    const one = (x: unknown) => (x === 'T' ? '正确' : x === 'F' ? '错误' : String(x ?? ''));
    return Array.isArray(v) ? v.map(one).filter(Boolean).join(' ｜ ') : one(v);
  }
  if (Array.isArray(v)) {
    return v
      .map((x) => (Array.isArray(x) ? x.join(' / ') : x))
      .filter((x) => x !== '' && x !== null && x !== undefined)
      .join(' ｜ ');
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
