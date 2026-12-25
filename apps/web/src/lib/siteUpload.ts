// Uploading a site's zip to the dashboard in parts (each under Cloudflare's 100 MB limit for one request), then
// asking it what's inside: which folder is the site, its start file, whether it's a single-page app.

export type SiteFolder = {path: string; htmlFiles: string[]; files: number}
export type SiteAnalysis = {
  files: number
  bytes: number
  folders: SiteFolder[]
  root: string | null
  entry: string | null
  askEntry: boolean
  spa: boolean
  kind: string | null
  warnings: string[]
}
export type SiteUpload = {id: string; fileName: string; size: number; analysis: SiteAnalysis}

async function call<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, {...init, credentials: 'include'})
  const body = res.status === 204 ? null : await res.json().catch(() => null)
  if (!res.ok) throw new Error(body?.error ?? `${res.status} ${res.statusText}`)
  return body as T
}

/** Uploads the zip, part by part (a failed part is tried again a few times), and returns what's in it. */
export async function uploadSiteZip(file: File, onProgress: (sent: number) => void, signal?: AbortSignal): Promise<SiteUpload> {
  const json = {'content-type': 'application/json'}
  const {id, chunkSize} = await call<{id: string; chunkSize: number}>('/api/site-uploads', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({fileName: file.name, size: file.size}),
    signal,
  })
  let offset = 0
  while (offset < file.size) {
    const part = file.slice(offset, offset + chunkSize)
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await call<{received: number}>(`/api/site-uploads/${id}?offset=${offset}`, {
          method: 'PUT',
          headers: {'content-type': 'application/octet-stream'},
          body: part,
          signal,
        })
        offset = r.received
        break
      } catch (e) {
        if (signal?.aborted || attempt >= 4) throw e
        await new Promise((res) => setTimeout(res, attempt * 1500))
      }
    }
    onProgress(offset)
  }
  return call<SiteUpload>(`/api/site-uploads/${id}/finish`, {method: 'POST', signal})
}

export function dropSiteUpload(id: string) {
  void fetch(`/api/site-uploads/${id}`, {method: 'DELETE', credentials: 'include'})
}
