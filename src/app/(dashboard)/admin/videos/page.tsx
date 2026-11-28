'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Film, Play, Search } from 'lucide-react';

type CustomerVideo = {
  id: string;
  styleId: string;
  provider: string;
  durationSeconds: number | null;
  hasAudio: boolean | null;
  createdAt: string;
  completedAt: string | null;
  customerName: string;
  customerEmail: string;
  playable: boolean;
  streamUrl: string | null;
};

const dateTime = (value: string | null) => value
  ? new Intl.DateTimeFormat('ms-MY', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kuala_Lumpur' }).format(new Date(value))
  : '—';

export default function CustomerVideoArchive() {
  const [videos, setVideos] = useState<CustomerVideo[]>([]);
  const [emailInput, setEmailInput] = useState('');
  const [styleInput, setStyleInput] = useState('');
  const [filters, setFilters] = useState({ email: '', styleId: '' });
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [selected, setSelected] = useState<CustomerVideo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [playbackError, setPlaybackError] = useState(false);
  const playerRef = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ page: String(page) });
      if (filters.email) params.set('email', filters.email);
      if (filters.styleId) params.set('styleId', filters.styleId);
      const response = await fetch(`/api/admin/videos?${params}`, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Arkib video tidak dapat dimuatkan.');
      setVideos(result.videos || []);
      setHasMore(Boolean(result.hasMore));
      setSelected(null);
    } catch (cause) {
      setVideos([]);
      setHasMore(false);
      setSelected(null);
      setError(cause instanceof Error ? cause.message : 'Arkib video tidak dapat dimuatkan.');
    } finally { setLoading(false); }
  }, [filters, page]);

  useEffect(() => { void load(); }, [load]);

  function applyFilters(event: React.FormEvent) {
    event.preventDefault();
    setPage(0);
    setFilters({ email: emailInput.trim(), styleId: styleInput.trim().toUpperCase() });
  }

  function selectVideo(video: CustomerVideo) {
    setPlaybackError(false);
    setSelected(video);
    window.setTimeout(() => playerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  }

  return <main className="mx-auto max-w-6xl space-y-5 pb-16">
    <Link href="/admin?tab=videos" className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-indigo-700"><ArrowLeft className="h-4 w-4" /> Kembali ke Video & Queue</Link>
    <header className="rounded-3xl bg-slate-950 p-5 text-white sm:p-7">
      <span className="text-[11px] font-bold uppercase tracking-[0.2em] text-indigo-300">Owner · paparan sahaja</span>
      <h1 className="mt-2 text-2xl font-black sm:text-3xl">Video Pelanggan</h1>
      <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-300">Tonton hasil MP4 sebenar yang telah siap untuk menilai kualiti. Halaman ini tidak meluluskan, menolak atau mengubah kredit pelanggan.</p>
    </header>

    <form onSubmit={applyFilters} className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
      <label className="text-xs font-bold text-slate-700">Emel pelanggan (tepat)
        <input type="email" value={emailInput} onChange={event => setEmailInput(event.target.value)} placeholder="nama@contoh.com" className="mt-1 min-h-11 w-full rounded-xl border border-slate-200 px-3 text-sm font-normal" />
      </label>
      <label className="text-xs font-bold text-slate-700">Kod gaya
        <input value={styleInput} onChange={event => setStyleInput(event.target.value)} maxLength={4} placeholder="Contoh NX14" className="mt-1 min-h-11 w-full rounded-xl border border-slate-200 px-3 text-sm font-normal uppercase" />
      </label>
      <button className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 text-sm font-bold text-white"><Search className="h-4 w-4" /> Cari video</button>
    </form>

    {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</p>}
    {selected?.streamUrl && <section ref={playerRef} className="scroll-mt-5 space-y-3 rounded-2xl border border-indigo-200 bg-white p-4 shadow-sm sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2"><div><h2 className="font-black text-slate-900">{selected.styleId} · {selected.customerName}</h2><p className="text-xs text-slate-500">{selected.customerEmail} · Siap {dateTime(selected.completedAt)}</p></div><button onClick={() => setSelected(null)} className="min-h-10 rounded-lg border border-slate-200 px-3 text-xs font-bold text-slate-600">Tutup pratonton</button></div>
      <video key={selected.id} controls playsInline preload="metadata" onError={() => setPlaybackError(true)} src={selected.streamUrl} className="mx-auto max-h-[70vh] w-full max-w-sm rounded-xl bg-black" />
      {playbackError && <p role="alert" className="text-sm text-red-700">MP4 tidak dapat dimainkan. Fail storan mungkin tidak tersedia.</p>}
      <p className="break-all font-mono text-[10px] text-slate-400">Job {selected.id}</p>
    </section>}

    <div className="flex items-center justify-between gap-3"><div><h2 className="text-lg font-black text-slate-900">Hasil video siap</h2><p className="text-xs text-slate-500">24 video setiap halaman · yang terbaru dahulu</p></div><button onClick={() => void load()} disabled={loading} className="min-h-10 rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 disabled:opacity-50">Segarkan</button></div>
    {loading && <p role="status" className="rounded-xl bg-white p-5 text-sm text-slate-600">Memuatkan video pelanggan...</p>}
    {!loading && !error && videos.length === 0 && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">Tiada video siap untuk carian ini.</p>}
    {!loading && <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{videos.map(video => <article key={video.id} className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex gap-3"><div className="flex h-14 w-12 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600"><Film className="h-6 w-6" /></div><div className="min-w-0"><strong className="block truncate text-sm text-slate-900">{video.customerName}</strong><span className="block truncate text-xs text-slate-500">{video.customerEmail || 'Emel tidak tersedia'}</span><span className="mt-1 inline-block rounded-full bg-violet-50 px-2 py-0.5 text-[10px] font-black text-violet-700">{video.styleId}</span></div></div>
      <div className="text-xs text-slate-500"><p>Siap: {dateTime(video.completedAt)}</p><p>{video.provider} · {video.durationSeconds ?? '—'}s · Audio {video.hasAudio === null ? 'belum disemak' : video.hasAudio ? 'ada' : 'tiada'}</p></div>
      {video.playable ? <button onClick={() => selectVideo(video)} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-slate-950 px-4 text-sm font-bold text-white"><Play className="h-4 w-4" /> Tonton video</button> : <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">MP4 lama belum tersedia dalam storan. <Link href="/admin/recovery" className="font-bold underline">Semak pemulihan</Link></p>}
    </article>)}</div>}
    {!loading && !error && <nav aria-label="Halaman video pelanggan" className="flex items-center justify-between gap-3"><button onClick={() => setPage(current => Math.max(0, current - 1))} disabled={page === 0} className="inline-flex min-h-11 items-center gap-1 rounded-xl border border-slate-200 bg-white px-4 text-sm font-bold disabled:opacity-40"><ChevronLeft className="h-4 w-4" /> Sebelum</button><span className="text-xs font-bold text-slate-600">Halaman {page + 1}</span><button onClick={() => setPage(current => current + 1)} disabled={!hasMore} className="inline-flex min-h-11 items-center gap-1 rounded-xl border border-slate-200 bg-white px-4 text-sm font-bold disabled:opacity-40">Seterusnya <ChevronRight className="h-4 w-4" /></button></nav>}
  </main>;
}
