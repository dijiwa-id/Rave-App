import { api, ApiError } from '@/lib/api';

/**
 * Unduh file berotorisasi (Bearer) lewat fetch → blob → object URL.
 * Nama berkas: argumen `filename` → header Content-Disposition → `fallbackName`.
 */
export async function downloadAuthed(path: string, filename?: string, fallbackName = 'download') {
  const res = await api<Response>(path, { raw: true });
  if (!res.ok) {
    const text = await res.text();
    let problem: Record<string, unknown>;
    try {
      problem = JSON.parse(text);
    } catch {
      problem = { detail: text || res.statusText };
    }
    throw new ApiError(res.status, problem);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const fromHeader = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd)?.[1];
  const name = filename ?? (fromHeader ? decodeURIComponent(fromHeader) : fallbackName);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
