import type { Annotation, FileEntry } from './types.js';

export function timecode(seconds: number): string {
  const ms = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  return `${pad(Math.floor(ms / 60000), 2)}:${pad(Math.floor(ms / 1000) % 60, 2)}.${pad(ms % 1000, 3)}`;
}

export function stamp(note: Partial<Annotation>): string {
  if (note.timeSec === undefined) return '';
  const frame = note.frame === undefined ? '' : 'F' + String(note.frame).padStart(3, '0') + ' · ';
  return frame + timecode(note.timeSec) + (note.fps ? ' · ' + Number(note.fps.toFixed(3)) + ' fps' : '') + (note.endSec === undefined ? '' : ' – ' + timecode(note.endSec));
}

export function levels(file: Pick<FileEntry,'loudness'>): string {
  const meter = file.loudness;
  if (!meter) return '';
  if (meter.status === 'no-track') return 'No audio track';
  if (meter.status === 'unavailable') return 'Audio analysis unavailable';
  return (meter.lufs?.toFixed(1) ?? '—') + ' LUFS · ' + (meter.dbtp?.toFixed(2) ?? '—') + ' dBTP';
}
