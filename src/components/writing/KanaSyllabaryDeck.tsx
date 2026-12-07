import {
  buildGojuonRows,
  getRowOrder,
  type GroupFilter,
  type KanaStrokeItem,
  type ScriptType,
} from '../../data/kanaStrokesData';

interface KanaSyllabaryDeckProps {
  script: ScriptType;
  group: GroupFilter;
  rowFilter: string;
  activeChar: string;
  hideActiveSelection: boolean;
  practicedChars: Set<string>;
  poolCount: number;
  onGroupChange: (group: GroupFilter) => void;
  onRowFilterChange: (row: string) => void;
  onSelectKana: (item: KanaStrokeItem) => void;
}

const GROUPS: { id: GroupFilter; label: string }[] = [
  { id: 'seion', label: 'Básico' },
  { id: 'dakuon', label: 'Dakuten' },
  { id: 'all', label: 'Todo' },
];

export function KanaSyllabaryDeck({
  script,
  group,
  rowFilter,
  activeChar,
  hideActiveSelection,
  practicedChars,
  poolCount,
  onGroupChange,
  onRowFilterChange,
  onSelectKana,
}: KanaSyllabaryDeckProps) {
  const rows = buildGojuonRows(script, group, rowFilter);
  const availableRows = getRowOrder(script, group);
  const isKatakana = script === 'katakana';

  return (
    <div className="space-y-3">
      {/* Group tabs + pool count */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eaded6] pb-2">
        <div className="flex items-center gap-1" role="tablist" aria-label="Grupo del silabario">
          {GROUPS.map((g) => {
            const active = group === g.id;
            return (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onGroupChange(g.id)}
                className={[
                  'min-h-[38px] rounded-xl px-3 py-1.5 text-xs font-semibold transition-all active:scale-98',
                  active
                    ? isKatakana
                      ? 'bg-[#1e8289] text-white shadow-xs'
                      : 'bg-[#6b2832] text-white shadow-xs'
                    : 'text-[#2d1c1e]/70 hover:bg-[#faf4f2] hover:text-[#6b2832]',
                ].join(' ')}
              >
                {g.label}
              </button>
            );
          })}
        </div>

        <span className="text-[11px] font-semibold uppercase tracking-wider text-[#2d1c1e]/55">
          {poolCount} en vista
        </span>
      </div>

      {/* Horizontal row filter pills (.no-scrollbar per KanaQuest design system) */}
      <div className="no-scrollbar overscroll-contain flex items-center gap-1 overflow-x-auto pb-0.5">
        <button
          type="button"
          onClick={() => onRowFilterChange('all')}
          className={[
            'min-h-[36px] shrink-0 rounded-xl border px-3 text-xs font-semibold transition-all active:scale-98',
            rowFilter === 'all'
              ? isKatakana
                ? 'border-[#1e8289] bg-[#ebf6f7] text-[#15666d]'
                : 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#6b2832]'
              : 'border-[#eaded6] bg-white text-[#2d1c1e]/70 hover:border-[#dfc3be]',
          ].join(' ')}
        >
          Todas
        </button>
        {availableRows.map((rowKey) => {
          const active = rowFilter === rowKey;
          return (
            <button
              key={rowKey}
              type="button"
              onClick={() => onRowFilterChange(rowKey)}
              className={[
                'font-jp min-h-[36px] min-w-[36px] shrink-0 rounded-xl border px-2.5 text-sm font-bold transition-all active:scale-98',
                active
                  ? isKatakana
                    ? 'border-[#1e8289] bg-[#ebf6f7] text-[#15666d]'
                    : 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#6b2832]'
                  : 'border-[#eaded6] bg-white text-[#2d1c1e]/75 hover:border-[#dfc3be]',
              ].join(' ')}
              aria-label={`Fila ${rowKey}`}
            >
              {rowKey}
            </button>
          );
        })}
      </div>

      {/* Gojuon 5-column washi card grid */}
      <div className="grid grid-cols-5 gap-1.5 sm:gap-2" role="list" aria-label="Tarjetas del silabario">
        {rows.map((gridRow) =>
          gridRow.cells.map((item, colIdx) => {
            if (!item) {
              return <div key={`empty-${gridRow.rowKey}-${colIdx}`} aria-hidden="true" />;
            }

            const isSelected = !hideActiveSelection && item.char === activeChar;
            const isPracticed = practicedChars.has(item.char);

            return (
              <button
                key={item.char}
                type="button"
                role="listitem"
                onClick={() => onSelectKana(item)}
                aria-pressed={isSelected}
                aria-label={`${item.char} (${item.romaji}), ${item.shodo.length} trazos`}
                className={[
                  'relative flex min-h-[60px] flex-col items-center justify-center rounded-xl border px-1 py-2 transition-all active:scale-95',
                  isSelected
                    ? isKatakana
                      ? 'border-[#1e8289] bg-[#ebf6f7] ring-1 ring-[#1e8289]/40 shadow-xs'
                      : 'border-[#6b2832] bg-[#fbf0ec] ring-1 ring-[#6b2832]/30 shadow-xs'
                    : 'bg-washi border-[#eaded6] hover:border-[#d4bbb3] hover:bg-white',
                ].join(' ')}
              >
                {isPracticed && (
                  <span
                    className="absolute left-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-emerald-600"
                    aria-hidden="true"
                  />
                )}
                <span className="absolute right-1.5 top-1 text-[9px] font-semibold text-[#2d1c1e]/40">
                  {item.shodo.length}
                </span>
                <span
                  className={[
                    'font-jp text-lg sm:text-xl font-bold leading-tight',
                    isSelected
                      ? isKatakana
                        ? 'text-[#15666d]'
                        : 'text-[#6b2832]'
                      : 'text-[#2d1c1e]',
                  ].join(' ')}
                >
                  {item.char}
                </span>
                <span className="text-[10px] font-medium text-[#2d1c1e]/60 leading-none mt-0.5 truncate max-w-full">
                  {item.romaji}
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
