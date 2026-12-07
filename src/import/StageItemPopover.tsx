import { useEffect, useEffectEvent, useRef } from 'react';
import { stageDefinition } from '../mesh/stages';
import { ITEM_TEXT, type StageItem } from './stage-items';

/** Facts and the fix choice of one mesh-stage item, shown at the click in the 3D view. */
export default function StageItemPopover({
  item,
  at,
  onChoose,
  onClose,
}: {
  item: StageItem;
  /** Click position in pixels inside the viewer. */
  at: { x: number; y: number };
  onChoose: (fix: boolean) => void;
  onClose: () => void;
}) {
  const text = ITEM_TEXT[item.kind],
    first = useRef<HTMLButtonElement>(null);
  const close = useEffectEvent(() => onClose());
  // Focus the current choice when an item opens; Escape closes.
  useEffect(() => {
    first.current?.focus();
    const key = (event: KeyboardEvent) => event.key === 'Escape' && close();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [item.stage, item.kind, item.index]);
  const title = `${text.noun} ${item.index + 1}`;
  return (
    <div
      className="item-popover"
      role="dialog"
      aria-label={title}
      data-testid="item-popover"
      style={{
        left: `max(8px, min(${at.x + 12}px, calc(100% - 288px)))`,
        top: `max(8px, min(${at.y + 12}px, calc(100% - 210px)))`,
      }}
    >
      <div className="item-popover-head">
        <strong>{title}</strong>
        <button type="button" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      <small>{stageDefinition(item.stage).label}</small>
      <p>{item.facts}</p>
      <p className="hint">Last run: {item.outcome}</p>
      <div className="item-popover-choices" role="group" aria-label={`Fix for ${title}`}>
        <button
          ref={item.fix ? first : undefined}
          type="button"
          aria-pressed={item.fix}
          onClick={() => onChoose(true)}
        >
          {text.fix}
        </button>
        <button
          ref={item.fix ? undefined : first}
          type="button"
          aria-pressed={!item.fix}
          onClick={() => onChoose(false)}
        >
          {text.leave}
        </button>
      </div>
      <p className="hint">Choosing runs the stages again from the root.</p>
    </div>
  );
}
