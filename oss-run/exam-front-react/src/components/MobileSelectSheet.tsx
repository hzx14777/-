/**
 * 移动端统一选择器（底部抽屉）
 *
 * 替代窄屏下会截断、弹层漂移的 antd Select：触发条只显示当前值，点开从底部弹出抽屉，
 * 每项 = 主文案 + 可选说明 + 选中对勾；支持搜索（选项 > 8 或显式开启）与多选。
 */
import { useEffect, useMemo, useState } from 'react';
import { Drawer } from 'antd';
import { CheckOutlined, DownOutlined, SearchOutlined } from '@ant-design/icons';

export interface SheetOption {
  value: string;
  label: string;
  /** 次要说明（如「12 份」「异常 3 例」） */
  desc?: string;
}

export interface MobileSelectSheetProps {
  value?: string | string[];
  options: SheetOption[];
  onChange: (value: any) => void;
  placeholder?: string;
  /** 抽屉标题，默认取 placeholder */
  title?: string;
  /** 选项较多时开启搜索（未显式传入时 > 8 项自动开启） */
  searchable?: boolean;
  multiple?: boolean;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
}

export default function MobileSelectSheet({
  value,
  options,
  onChange,
  placeholder = '请选择',
  title,
  searchable,
  multiple = false,
  disabled = false,
  className,
  style,
  ariaLabel
}: MobileSelectSheetProps) {
  const [open, setOpen] = useState(false);
  const [kw, setKw] = useState('');
  const [draft, setDraft] = useState<string[]>([]);

  const selectedValues = useMemo<string[]>(() => {
    if (multiple) return Array.isArray(value) ? value : value ? [value] : [];
    /* 空字符串是有效选项（如「全部考试」）时也按已选处理；无对应选项时自然回落为占位文案 */
    if (value === null || value === undefined) return [];
    return [String(value)];
  }, [multiple, value]);

  const selectedOptions = useMemo(
    () => options.filter((o) => selectedValues.includes(o.value)),
    [options, selectedValues]
  );

  const showSearch = searchable ?? options.length > 8;

  const filtered = useMemo(() => {
    const k = kw.trim().toLowerCase();
    if (!k) return options;
    return options.filter((o) => `${o.label} ${o.desc || ''}`.toLowerCase().includes(k));
  }, [options, kw]);

  useEffect(() => {
    if (open) {
      setKw('');
      setDraft(selectedValues);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const pickSingle = (v: string) => {
    onChange(v);
    setOpen(false);
  };

  const toggleDraft = (v: string) => {
    setDraft((prev) => (prev.includes(v) ? prev.filter((x) => x !== v) : [...prev, v]));
  };

  const confirmMultiple = () => {
    /* 保持与 options 一致的顺序，避免已选值顺序随点击变化 */
    const ordered = options.filter((o) => draft.includes(o.value)).map((o) => o.value);
    onChange(ordered);
    setOpen(false);
  };

  const triggerText = !selectedOptions.length
    ? ''
    : multiple
      ? selectedOptions.length <= 2
        ? selectedOptions.map((o) => o.label).join('、')
        : `已选 ${selectedOptions.length} 项`
      : selectedOptions[0].label;

  return (
    <>
      <button
        type="button"
        className={`m-sheet-trigger${triggerText ? '' : ' is-empty'}${disabled ? ' is-disabled' : ''}${
          className ? ` ${className}` : ''
        }`}
        onClick={() => !disabled && setOpen(true)}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaLabel || title || placeholder}
        style={style}
      >
        <span className="m-sheet-trigger-text">{triggerText || placeholder}</span>
        <DownOutlined className="m-sheet-trigger-ico" aria-hidden="true" />
      </button>

      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom"
        height="auto"
        title={title || placeholder}
        rootClassName="m-sheet-root"
        styles={{ body: { padding: '4px 14px calc(18px + env(safe-area-inset-bottom))' } }}
      >
        {showSearch && (
          <div className="m-sheet-search">
            <SearchOutlined aria-hidden="true" />
            <input
              type="search"
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              placeholder="搜索选项"
              aria-label="搜索选项"
            />
          </div>
        )}
        <div className="m-sheet-list" role={multiple ? 'group' : 'listbox'} aria-label={title || placeholder}>
          {filtered.length === 0 ? (
            <div className="m-sheet-empty">没有匹配的选项，换个关键词试试</div>
          ) : (
            filtered.map((o) => {
              const on = multiple ? draft.includes(o.value) : selectedOptions.some((s) => s.value === o.value);
              return (
                <button
                  key={o.value}
                  type="button"
                  role={multiple ? 'checkbox' : 'option'}
                  aria-selected={on}
                  aria-checked={multiple ? on : undefined}
                  className={`m-sheet-opt${on ? ' is-cur' : ''}`}
                  onClick={() => (multiple ? toggleDraft(o.value) : pickSingle(o.value))}
                >
                  <span className="m-sheet-opt-main">
                    <b>{o.label}</b>
                    {o.desc && <small>{o.desc}</small>}
                  </span>
                  <span className={`m-sheet-opt-check${on ? '' : ' ghost'}`} aria-hidden="true">
                    {on && <CheckOutlined />}
                  </span>
                </button>
              );
            })
          )}
        </div>
        {multiple && (
          <div className="m-sheet-foot">
            <button type="button" className="kb-pill-btn soft" onClick={() => setDraft([])}>
              清空
            </button>
            <button type="button" className="kb-pill-btn pri m-sheet-ok" onClick={confirmMultiple}>
              确定{draft.length ? `（${draft.length}）` : ''}
            </button>
          </div>
        )}
      </Drawer>
    </>
  );
}
