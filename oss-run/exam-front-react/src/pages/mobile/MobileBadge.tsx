/**
 * 移动端通用状态徽章
 *
 * 桌面端用 antd `StatusTag`（Tag 组件），移动端不做 antd 组件移植，只把数据字典的中文标签
 * 渲染成 `m-badge`（20px 高、8px 圆角、语气色），保证「同一份字典、同一套编码 → 同一句中文」。
 *
 * 由 MobileManage / MobileAiBank / MobilePublish 共用，字典新增编码时只改 constants/dictionary.ts。
 */
import { dict, type DictKind } from '../../constants/dictionary';

/** antd Tag color → 移动端徽章语气（与 mobile.css 的 .m-badge 语气类一一对应） */
const TONE: Record<string, string> = {
  green: 'ok',
  red: 'bad',
  orange: 'warn',
  gold: 'warn',
  volcano: 'bad',
  blue: 'pri',
  cyan: 'pri',
  geekblue: 'pri',
  purple: 'pri',
  magenta: 'pri',
  success: 'ok',
  warning: 'warn',
  error: 'bad',
  processing: 'pri'
};

export default function StatusBadge({ kind, value }: { kind: DictKind; value?: string | null }) {
  const d = dict(kind, value);
  return <span className={`m-badge ${TONE[d.color] || ''}`}>{d.label}</span>;
}
