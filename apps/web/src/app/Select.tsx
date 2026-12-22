/* The app's dropdown, in place of the browser's <select>: the same box as a button (an icon fits
 * inside it, centred like the buttons' icons), and a list drawn by the app instead of the OS.
 * It takes the same <option> / <optgroup> children as a <select>, and calls onChange with an
 * event-shaped object, so swapping one for the other needs no other change. */
import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../panels/icons';
import { useDismiss } from './settingsUi';

/** What onChange gets: the chosen value, like a <select>'s change event's target. */
export interface SelectChange { target: { value: string; blur(): void } }

interface Opt { value: string; label: string; disabled?: boolean; hidden?: boolean; title?: string; group?: string; className?: string }

function collect(children: ReactNode, out: Opt[], group?: string) {
  Children.forEach(children, (node) => {
    if (!isValidElement(node)) return;
    const c = node as React.ReactElement<any>;
    if (c.type === Fragment) collect(c.props.children, out, group);
    else if (c.type === 'optgroup') collect(c.props.children, out, c.props.label);
    else if (c.type === 'option') {
      const label = Children.toArray(c.props.children).join('');
      out.push({ value: String(c.props.value ?? label), label, disabled: c.props.disabled, hidden: c.props.hidden, title: c.props.title, group, className: c.props.className });
    }
  });
}

export interface SelectProps {
  value: string | number;
  onChange(e: SelectChange): void;
  children: ReactNode;
  /** An icon inside the box, before the value. */
  icon?: string;
  className?: string;
  title?: string;
  disabled?: boolean;
  'aria-label'?: string;
}

export function Select({ value, onChange, children, icon, className, title, disabled, 'aria-label': ariaLabel }: SelectProps) {
  const opts: Opt[] = [];
  collect(children, opts);
  const v = String(value);
  const sel = opts.findIndex((o) => o.value === v);
  const shown = sel >= 0 ? opts[sel] : opts.find((o) => o.hidden);
  const listed = opts.map((_o, i) => i).filter((i) => !opts[i].hidden);
  const enabled = listed.filter((i) => !opts[i].disabled);

  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });
  const id = useId();

  const close = (focus = true) => { setOpen(false); if (focus) btn.current?.focus(); };
  /** `keyboard`: focus goes back to the box; a click leaves nothing focused, so the reader's keys work. */
  const choose = (i: number, keyboard: boolean) => {
    const o = opts[i];
    close(keyboard);
    if (o && !o.disabled && o.value !== v) onChange({ target: { value: o.value, blur: () => btn.current?.blur() } });
  };
  const openList = () => {
    if (disabled || !listed.length) return;
    setActive(enabled.includes(sel) ? sel : enabled[0] ?? -1);
    setOpen(true);
  };

  useDismiss(open, [btn, list], () => close(false));

  // placed under the box (over it when there's more room above), never past the window
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const place = () => {
      const r = btn.current?.getBoundingClientRect();
      if (!r) return;
      const below = window.innerHeight - r.bottom - 8, above = r.top - 8;
      const up = below < 240 && above > below;
      const width = Math.max(r.width, 160);
      setPos({
        left: Math.max(8, Math.min(r.left, window.innerWidth - 8 - width)), minWidth: r.width, maxWidth: window.innerWidth - 16,
        maxHeight: Math.min(360, up ? above : below) - 4,
        ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
      });
    };
    place();
    // only a scroll that moves the box closes the list (not a page view gliding to the current word)
    const scrolled = (e: Event) => {
      const t = e.target as Node;
      if (t === document || (t instanceof Node && btn.current && t.contains(btn.current))) close(false);
    };
    window.addEventListener('resize', place);
    window.addEventListener('scroll', scrolled, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', scrolled, true); };
  }, [open]);

  useEffect(() => {
    if (open && pos) list.current?.focus({ preventScroll: true });
  }, [open, !!pos]);
  useEffect(() => {
    if (open) list.current?.querySelector('.select-opt.active')?.scrollIntoView({ block: 'nearest' });
  }, [open, active, !!pos]);

  const move = (to: number) => { if (enabled.length) setActive(enabled[Math.max(0, Math.min(enabled.length - 1, to))]); };
  const onListKey = (e: React.KeyboardEvent) => {
    const at = enabled.indexOf(active);
    const k = e.key;
    if (k === 'Tab') { close(false); return; }
    e.stopPropagation(); // the list's keys, not the reader's
    if (k === 'ArrowDown') move(at + 1);
    else if (k === 'ArrowUp') move(at < 0 ? enabled.length - 1 : at - 1);
    else if (k === 'Home' || k === 'PageUp') move(0);
    else if (k === 'End' || k === 'PageDown') move(enabled.length - 1);
    else if (k === 'Enter' || k === ' ') { if (active >= 0) choose(active, true); }
    else if (k === 'Escape') close();
    else if (k.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // type to jump: the next option starting with what was typed
      const t = typed.current;
      t.text = (Date.now() - t.at < 700 ? t.text : '') + k.toLowerCase();
      t.at = Date.now();
      const from = t.text.length === 1 ? at + 1 : at;
      const n = enabled.length;
      for (let j = 0; j < n; j++) {
        const i = enabled[(from + j + n) % n];
        if (opts[i].label.trim().toLowerCase().startsWith(t.text)) { setActive(i); break; }
      }
    } else return;
    e.preventDefault();
  };
  const onButtonKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      openList();
    }
  };

  let lastGroup: string | undefined;
  return (
    <>
      <button ref={btn} type="button" className={'select' + (className ? ' ' + className : '') + (open ? ' open' : '')}
        disabled={disabled} title={title} aria-label={ariaLabel} data-value={v} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : openList())} onKeyDown={onButtonKey}>
        {icon && <Icon name={icon} />}
        {/* every option in one cell, only the chosen one visible: the box is as wide as the widest, like a <select> */}
        <span className="select-value">
          {listed.filter((i) => i === sel || !opts[i].className?.includes('action')) // an action (Reset…) only shows in the list: it doesn't widen the box
            .map((i) => <span key={i} className={i === sel ? '' : 'ghost'} aria-hidden={i !== sel}>{opts[i].label}</span>)}
          {shown?.hidden && <span>{shown.label}</span>}
        </span>
        <Icon name="chevronDown" />
      </button>
      {open && pos && createPortal(
        <div ref={list} id={id} role="listbox" tabIndex={-1} className="select-list" style={pos} aria-label={ariaLabel ?? title}
          aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined} onKeyDown={onListKey}>
          {listed.map((i) => {
            const o = opts[i];
            const head = o.group && o.group !== lastGroup ? o.group : null;
            lastGroup = o.group;
            return (
              <Fragment key={i}>
                {head && <div className="select-group" role="presentation">{head}</div>}
                <div id={`${id}-${i}`} role="option" aria-selected={i === sel} aria-disabled={o.disabled || undefined} data-value={o.value} title={o.title}
                  className={'select-opt' + (i === active ? ' active' : '') + (i === sel ? ' on' : '') + (o.group ? ' in-group' : '') + (o.className ? ' ' + o.className : '')}
                  onPointerMove={() => { if (!o.disabled && active !== i) setActive(i); }} onClick={() => choose(i, false)}>
                  <span>{o.label}</span>
                  {i === sel && <Icon name="check" />}
                </div>
              </Fragment>
            );
          })}
        </div>,
        // inside a modal dialog, everything outside it can't be reached
        btn.current?.closest('dialog') ?? document.body,
      )}
    </>
  );
}
