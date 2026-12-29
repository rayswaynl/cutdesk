import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FileEntry, StageId } from '../shared/types.js';
import type { Store } from './db.js';

type Analysis = Pick<FileEntry, 'width' | 'height' | 'fps' | 'durationSec' | 'loudness'>;
const run = promisify(execFile);
const running = new Map<string, Promise<Analysis>>();
const options = { windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 };
const input = ['-protocol_whitelist','file','-format_whitelist','wav,mp3,ogg,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm'];
const finite = (n: unknown) => n != null && String(n).trim() && Number.isFinite(Number(n)) ? Number(n) : undefined;

async function measure(path: string): Promise<Analysis> {
  const result: Analysis = { loudness: { status: 'unavailable' } };
  try {
    const { stdout } = await run('ffprobe', ['-v','error',...input,'-show_entries',
      'stream=codec_type,avg_frame_rate,width,height,sample_aspect_ratio,duration:stream_side_data=rotation:stream_disposition=attached_pic:format=duration','-of','json',path], options);
    const info = JSON.parse(stdout);
    const video = info.streams.find((s: {codec_type:string; disposition?:{attached_pic?:number}}) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (video?.width && video.height) {
      const [x,y] = String(video.sample_aspect_ratio).split(':').map(Number);
      const width = x > 0 && y > 0 ? Math.round(video.width*x/y) : video.width;
      const rotated = video.side_data_list?.some((s: { rotation?:number }) => Math.abs(s.rotation ?? 0) % 180 === 90);
      result.width = rotated ? video.height : width;
      result.height = rotated ? width : video.height;
    }
    const [num,den] = String(video?.avg_frame_rate).split('/').map(Number);
    const duration = finite(video?.duration) ?? finite(info.format?.duration);
    if (duration && duration > 0) result.durationSec = duration;
    if (den > 0 && num > 0 && num / den <= 1000) result.fps = num / den;
    if (!info.streams.some((s: {codec_type:string}) => s.codec_type === 'audio')) {
      if (video) result.loudness = {status:'no-track'};
      return result;
    }
    // Read the input measurements only. No normalized audio is written.
    const { stderr } = await run('ffmpeg', ['-hide_banner','-nostdin','-nostats',...input,
      '-threads','1','-i',path,'-map','0:a:0','-af','loudnorm=print_format=json','-f','null','-'], options);
    const report = stderr.match(/\{\s*"input_i"[^{}]*\}/g)?.at(-1);
    if (!report) return result;
    const values = JSON.parse(report);
    result.loudness = {status:'measured', lufs:finite(values.input_i), dbtp:finite(values.input_tp)};
  } catch {
    // Missing binaries, timeouts and undecodable tracks leave the review usable.
  }
  return result;
}

// Share simultaneous requests and briefly cache failed probes, including legacy files.
const recent = new Map<string, {until:number; data:Analysis}>();
export async function measureFile(store: Store, project: string, id: string, stage: StageId, version: number, file: FileEntry) {
  const hash = file.sha256;
  let data = hash && store.payloads<Analysis>('SELECT payload FROM measurements WHERE hash=?',hash)[0];
  // Earlier cache entries did not include display dimensions.
  if (!data || (file.media === 'video' && !data.width)) {
    const {path} = store.resolveMediaFile(project,id,stage,version,file.name);
    const cached = recent.get(path);
    if (cached && cached.until > Date.now()) data = cached.data;
    else {
      let job = running.get(path);
      if (!job) {
        job = measure(path).finally(() => running.delete(path));
        running.set(path,job);
      }
      data = await job;
      if (hash && data.loudness?.status !== 'unavailable')
        store.run('INSERT INTO measurements VALUES (?,?) ON CONFLICT(hash) DO UPDATE SET payload=excluded.payload',hash,JSON.stringify(data));
      else {
        if (recent.size >= 128) recent.delete(recent.keys().next().value!);
        recent.set(path,{until:Date.now()+60_000,data});
      }
    }
  }
  file.loudness = data.loudness;
  if (data.width && data.height) {
    file.width = data.width;
    file.height = data.height;
  }
  if (file.media === 'video' && data.fps) file.fps = data.fps;
  if (data.durationSec) file.durationSec = data.durationSec;
}

export async function measuredDetail(store: Store, id: string, project?: string, onlyStage?: StageId) {
  const asset = store.detail(id,project);
  const jobs = [];
  for (const stage of onlyStage ? [onlyStage] : asset.stageOrder) {
    for (const round of asset.versions[stage]) for (const file of round.files) {
      if (file.media !== 'audio' && file.media !== 'video') continue;
      jobs.push(measureFile(store,asset.projectId,id,stage,round.version,file));
      if (jobs.length === 2) await Promise.all(jobs.splice(0));
    }
  }
  await Promise.all(jobs);
  return asset;
}
