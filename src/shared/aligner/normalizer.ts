import { pinyin } from 'pinyin-pro';

export interface ScriptToken {
  text: string;
  norm: string;
  origStart: number;
  origEnd: number;
  paragraphId: number;
  kind: 'han' | 'word' | 'number';
  pinyin?: string;
  readings?: string[][];
}

export interface RecognitionToken {
  norm: string;
  pinyin?: string;
  startSec?: number;
  endSec?: number;
}

const han = /^\p{Script=Han}$/u;
const lexemes = /\p{Script=Han}|[a-z]+(?:[a-z0-9]|[-'_](?=[a-z0-9]))*|[0-9]+(?:[a-z][a-z0-9]*)?/giu;
const digits = '零一二三四五六七八九';

function numberReadings(text: string): string[][] {
  const serial = [...text].map((digit) => digits[Number(digit)]);
  const variants = [serial, serial.map((digit) => digit === '零' ? '〇' : digit)];
  if (text.length > 4 || text.startsWith('0')) return variants;
  const units = ['', '十', '百', '千'];
  let cardinal = '';
  let zero = false;
  for (let i = 0; i < text.length; i++) {
    const value = Number(text[i]);
    const place = text.length - i - 1;
    if (value === 0) {
      zero = cardinal.length > 0;
      continue;
    }
    if (zero) cardinal += '零';
    zero = false;
    if (!(i === 0 && place === 1 && value === 1)) cardinal += digits[value];
    cardinal += units[place];
  }
  variants.push([...cardinal], [...cardinal.replace(/二(?=[百千])/g, '两')]);
  return [...new Map(variants.map((value) => [value.join(''), value])).values()];
}

function contextualPinyin(text: string): Map<number, string> {
  const result = new Map<number, string>();
  for (const run of text.matchAll(/\p{Script=Han}+/gu)) {
    let offset = run.index;
    const sounds = pinyin(run[0], { toneType: 'none', type: 'array' });
    [...run[0]].forEach((character, i) => {
      if (sounds[i]) result.set(offset, sounds[i]);
      offset += character.length;
    });
  }
  return result;
}

export function normalizeScript(script: string): ScriptToken[] {
  const result: ScriptToken[] = [];
  let offset = 0;
  let paragraphId = 0;
  let boundary = false;
  for (const line of script.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []) {
    const text = line.replace(/[\r\n]+$/, '');
    if (!text.trim()) boundary = true;
    else {
      const heading = /^ {0,3}#{1,6}(?:\s|$)/.test(text);
      if ((boundary || heading) && result.at(-1)?.paragraphId === paragraphId) paragraphId++;
      boundary = heading;
      const sounds = contextualPinyin(text);
      for (const match of text.matchAll(lexemes)) {
        const word = match[0];
        const kind = han.test(word) ? 'han' : /^\d+$/.test(word) ? 'number' : 'word';
        result.push({
          text: word, norm: word.toLowerCase(), origStart: offset + match.index,
          origEnd: offset + match.index + word.length, paragraphId, kind,
          pinyin: sounds.get(match.index),
          readings: kind === 'number' ? numberReadings(word) : undefined,
        });
      }
    }
    offset += line.length;
  }
  return result;
}

export function normalizeRecognition(tokens: readonly string[], timestamps: readonly number[] = [],
  durations: readonly number[] = []): RecognitionToken[] {
  const words: RecognitionToken[] = [];
  let joinWord = false;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const piece = raw.replace(/^▁+/, ' ').toLowerCase();
    const wordPiece = piece.startsWith('##') ? piece.slice(2) : piece;
    const start = Number.isFinite(timestamps[i]) ? timestamps[i] : undefined;
    const end = start === undefined ? undefined : Number.isFinite(durations[i]) && durations[i] > 0
      ? start + durations[i] : (Number.isFinite(timestamps[i + 1]) ? Math.min(start + 0.8, timestamps[i + 1]) : undefined);
    const matches = [...wordPiece.matchAll(lexemes)];
    if (!matches.length) {
      const last = words.at(-1);
      if (joinWord && last && /^[-'_]$/.test(piece)) last.norm += piece;
      else joinWord = false;
      continue;
    }
    for (const match of matches) {
      const norm = match[0];
      const previous = words.at(-1);
      if (joinWord && previous && match.index === 0 && !han.test(norm) &&
        /^[a-z0-9-]+$/.test(wordPiece)) {
        previous.norm += norm;
        previous.endSec = end;
      } else {
        words.push({ norm, startSec: start, endSec: end });
      }
      joinWord = !han.test(norm) && match.index + norm.length === wordPiece.length;
    }
    if (joinWord && /-$/.test(piece)) words[words.length - 1].norm += '-';
  }
  let i = 0;
  while (i < words.length) {
    if (!han.test(words[i].norm)) { i++; continue; }
    let end = i + 1;
    while (end < words.length && han.test(words[end].norm)) end++;
    const sounds = pinyin(words.slice(i, end).map((word) => word.norm).join(''), { toneType: 'none', type: 'array' });
    for (let j = i; j < end; j++) words[j].pinyin = sounds[j - i];
    i = end;
  }
  return words;
}

export function nearPinyin(value: string): string {
  return value.replace(/^(z|c|s)h/, '$1').replace(/ng$/, 'n');
}
