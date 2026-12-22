/**
 * 统一失败态（移动端卡片式重试）
 *
 * 文案结构：发生了什么 + 下一步怎么办；提供「重试」动作，替代各页 `catch(() => {})` 静默吞错。
 * 整页失败直接渲染本组件；局部模块失败时传 `compact` 嵌在模块位置，不打断整页。
 */
import React from 'react';
import { ExclamationCircleOutlined, ReloadOutlined } from '@ant-design/icons';

export interface PageErrorProps {
  /** 标题：一句话说明发生了什么 */
  title?: string;
  /** 补充说明：下一步怎么办 */
  description?: React.ReactNode;
  /** 重试按钮文案，默认「重新加载」 */
  retryText?: string;
  onRetry?: () => void;
  /** 紧凑模式：用于局部模块内的失败提示 */
  compact?: boolean;
  style?: React.CSSProperties;
  className?: string;
}

export default function PageError({
  title = '加载失败',
  description = '请检查网络连接后重试',
  retryText = '重新加载',
  onRetry,
  compact = false,
  style,
  className
}: PageErrorProps) {
  return (
    <div
      className={`m-error-card${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="alert"
      style={style}
    >
      <span className="m-error-ico" aria-hidden="true">
        <ExclamationCircleOutlined />
      </span>
      <div className="m-error-body">
        <b>{title}</b>
        {description && <p>{description}</p>}
      </div>
      {onRetry && (
        <button type="button" className="kb-pill-btn pri m-error-retry" onClick={onRetry}>
          <ReloadOutlined aria-hidden="true" />
          <span>{retryText}</span>
        </button>
      )}
    </div>
  );
}
