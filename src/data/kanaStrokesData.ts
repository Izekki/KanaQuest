import rawData from './kanaStrokes.json';

export type ScriptType = 'hiragana' | 'katakana';
export type GroupFilter = 'seion' | 'dakuon' | 'all';
export type WritingMode = 'normal' | 'shodo';
export type StrokeEnding = 'tome' | 'hane' | 'harai';

export interface ShodoSegment {
  outline: string;
  median: string;
}

export interface ShodoStroke {
  segments: ShodoSegment[];
  start: [number, number];
  end: [number, number];
  angleStart: number;
  angleEnd: number;
  ending: StrokeEnding;
}

export interface NormalStroke {
  d: string;
  numPos: [number, number];
}

export interface KanaStrokeItem {
  char: string;
  romaji: string;
  script: ScriptType;
  group: 'seion' | 'dakuon';
  row: string;
  col: number;
  shodo: ShodoStroke[];
  normal: NormalStroke[];
}

export interface EndingMeta {
  key: StrokeEnding;
  jp: string;
  romaji: string;
  es: string;
  cue: string;
  color: string;
}

export const ENDING_INFO: Record<StrokeEnding, EndingMeta> = {
  tome: {
    key: 'tome',
    jp: 'とめ',
    romaji: 'Tome',
    es: 'Parada',
    cue: 'Detén con firmeza antes de levantar',
    color: '#1e8289', // KanaQuest Asagi
  },
  hane: {
    key: 'hane',
    jp: 'はね',
    romaji: 'Hane',
    es: 'Gancho',
    cue: 'Pausa breve y rebote hacia el siguiente trazo',
    color: '#6b2832', // KanaQuest Primary Wine
  },
  harai: {
    key: 'harai',
    jp: 'はらい',
    romaji: 'Harai',
    es: 'Barrido',
    cue: 'Desliza aligerando presión hasta afinar la punta',
    color: '#c98a2c', // KanaQuest Ochre
  },
};

export const KANA_STROKE_LIST: KanaStrokeItem[] = rawData as KanaStrokeItem[];

export const KANA_STROKE_BY_CHAR: Record<string, KanaStrokeItem> = Object.fromEntries(
  KANA_STROKE_LIST.map((item) => [item.char, item])
);

export const ROW_ORDER: Record<ScriptType, Record<'seion' | 'dakuon', string[]>> = {
  hiragana: {
    seion: ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ'],
    dakuon: ['が', 'ざ', 'だ', 'ば', 'ぱ'],
  },
  katakana: {
    seion: ['ア', 'カ', 'サ', 'タ', 'ナ', 'ハ', 'マ', 'ヤ', 'ラ', 'ワ'],
    dakuon: ['ガ', 'ザ', 'ダ', 'バ', 'パ'],
  },
};

export function getRowOrder(script: ScriptType, group: GroupFilter): string[] {
  if (group === 'seion') return ROW_ORDER[script].seion;
  if (group === 'dakuon') return ROW_ORDER[script].dakuon;
  return [...ROW_ORDER[script].seion, ...ROW_ORDER[script].dakuon];
}

export function getFilteredKana(
  script: ScriptType,
  group: GroupFilter,
  rowFilter: string
): KanaStrokeItem[] {
  return KANA_STROKE_LIST.filter((k) => {
    if (k.script !== script) return false;
    if (group !== 'all' && k.group !== group) return false;
    if (rowFilter !== 'all' && k.row !== rowFilter) return false;
    return true;
  });
}

export interface KanaGridRow {
  rowKey: string;
  cells: (KanaStrokeItem | null)[];
}

export function buildGojuonRows(
  script: ScriptType,
  group: GroupFilter,
  rowFilter: string
): KanaGridRow[] {
  const items = getFilteredKana(script, group, rowFilter);
  const rows = rowFilter === 'all' ? getRowOrder(script, group) : [rowFilter];
  const result: KanaGridRow[] = [];

  for (const rowKey of rows) {
    const rowItems = items.filter((k) => k.row === rowKey);
    if (rowItems.length === 0) continue;

    const mainRow = rowItems.filter((k) => k.char !== 'ん' && k.char !== 'ン');
    const nItem = rowItems.find((k) => k.char === 'ん' || k.char === 'ン');

    if (mainRow.length > 0) {
      const cells: (KanaStrokeItem | null)[] = [null, null, null, null, null];
      for (const item of mainRow) {
        cells[item.col] = item;
      }
      result.push({ rowKey, cells });
    }

    if (nItem) {
      result.push({
        rowKey: nItem.char,
        cells: [nItem, null, null, null, null],
      });
    }
  }

  return result;
}
