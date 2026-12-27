/**
 * 防作弊提示内容（PC / 移动端共用）
 * 信息层级固定为三层：发生了什么（lead）→ 影响与后果（panel）→ 下一步怎么做（hint）。
 * 文案只保留考生需要知道的事实，不再复述服务端判定过程。
 */
import { COLORS, RADIUS } from '../constants/theme';

export type ProctorNoticeKind = 'warning' | 'auto_submitted' | 'recorded';

export interface ProctorNoticeProps {
  kind: ProctorNoticeKind;
  /** 累计有效离开次数 */
  count: number;
  /** 移动端使用略大的字号与行距，便于触屏阅读 */
  mobile?: boolean;
  /** 违规类型：leave=切屏/离开考试页面（默认）；floating_window=开启小窗/悬浮窗 */
  reason?: 'leave' | 'floating_window';
}

export default function ProctorNotice({ kind, count, mobile = false, reason = 'leave' }: ProctorNoticeProps) {
  const fs = mobile ? 13.5 : 13;
  const danger = kind !== 'warning';
  const accent = danger ? COLORS.error : COLORS.warning;
  const panelBg = danger ? COLORS.errorWeak : COLORS.warningWeak;
  const floating = reason === 'floating_window';
  const act = floating ? '检测到开启小窗/悬浮窗' : '离开考试页面';

  const lead =
    kind === 'warning' ? (
      <>
        第 <b>{count}</b> 次{act}，本次仅作 <b style={{ color: accent }}>警告</b>；考试计时不会暂停。
      </>
    ) : kind === 'auto_submitted' ? (
      <>
        第 <b>{count}</b> 次{act}，答卷已锁定，无法再修改。
      </>
    ) : (
      <>
        第 <b>{count}</b> 次{act}，已判定为 <b style={{ color: accent }}>作弊嫌疑</b>。
      </>
    );

  const rows =
    kind === 'warning'
      ? [
          floating ? (
            <>
              再次开启小窗/悬浮窗将判定为 <b style={{ color: COLORS.error }}>作弊嫌疑</b>，系统会{' '}
              <b style={{ color: COLORS.error }}>立即自动交卷并锁定作答</b>，并通知管理员与教师。
            </>
          ) : (
            <>
              累计离开达 <b style={{ color: COLORS.error }}>3 次</b> 将判定为{' '}
              <b style={{ color: COLORS.error }}>作弊嫌疑</b>，系统会{' '}
              <b style={{ color: COLORS.error }}>立即自动交卷并锁定作答</b>，并通知管理员与教师。
            </>
          )
        ]
      : kind === 'auto_submitted'
        ? [
            <>已答内容保留并参与评分，成绩待教师复核。</>,
            <>本场记录为「作弊嫌疑」，已通知管理员与教师。</>
          ]
        : [<>成绩暂缓生效，待教师复核；已通知管理员与教师。</>];

  const hint =
    kind === 'warning'
      ? floating
        ? '请留在考试页面，勿开启任何小窗、悬浮窗、分屏或画中画。'
        : '请留在考试页面，勿再切换标签页、窗口或应用。'
      : kind === 'auto_submitted'
        ? '点击查看结果；如有疑问请联系监考教师。'
        : '请继续完成考试；如有疑问请联系监考教师。';

  return (
    <div style={{ fontSize: fs, lineHeight: 1.7, color: COLORS.textSecondary }}>
      <div style={{ fontSize: mobile ? 14.5 : 14, fontWeight: 600, lineHeight: 1.6, color: COLORS.text }}>{lead}</div>
      <div
        style={{
          marginTop: 10,
          padding: '10px 12px',
          background: panelBg,
          borderLeft: `3px solid ${accent}`,
          borderRadius: RADIUS.sm
        }}
      >
        {rows.map((row, i) => (
          <div key={i} style={{ marginTop: i === 0 ? 0 : 4 }}>
            {row}
          </div>
        ))}
      </div>
      <div style={{ marginTop: 10, color: COLORS.textMuted }}>{hint}</div>
    </div>
  );
}
