// Storage layer.
//
// Workout state is always stored locally in localStorage ('sl55-data').
// When a GitHub personal access token is configured, changes are also
// automatically backed up to the configured GitHub repository and filename
// via the GitHub Contents REST API, and can be restored on demand.

const DATA_KEY = 'sl55-data';
const GITHUB_KEY = 'sl55-github';
const LEGACY_MODE_KEY = 'sl55-storage-mode';

export const DEFAULT_GITHUB_REPO = 'howardchung/data';
export const DEFAULT_GITHUB_FILENAME = 'stronglifts.json';

const AUTO_BACKUP_DELAY_MS = 1500;

export function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function fromBase64(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function parseRepo(raw) {
  let cleaned = String(raw ?? '').trim();
  if (!cleaned) cleaned = DEFAULT_GITHUB_REPO;
  cleaned = cleaned
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git\/?$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2 || parts.some((p) => /\s/.test(p))) {
    throw new Error('Repository must be in "owner/repo" format (e.g. howardchung/data).');
  }
  return { owner: parts[0], repo: parts[1], fullName: `${parts[0]}/${parts[1]}` };
}

export function parseFilename(raw) {
  let cleaned = String(raw ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!cleaned) cleaned = DEFAULT_GITHUB_FILENAME;
  const segs = cleaned.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error('Invalid backup filename.');
  }
  return {
    filename: segs.join('/'),
    encodedPath: segs.map(encodeURIComponent).join('/'),
  };
}

function ghHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function ghError(res, notFoundMsg) {
  let detail = '';
  try {
    const body = await res.json();
    if (body?.message) detail = body.message;
  } catch { /* ignore */ }
  if (res.status === 401) return new Error('Invalid or expired GitHub access token (401).');
  if (res.status === 403) {
    return new Error(
      detail ? `GitHub access denied: ${detail}` : 'GitHub access denied (403). Check token permissions.'
    );
  }
  if (res.status === 404) {
    return new Error(
      notFoundMsg || 'Not found on GitHub (404). Check repository, filename, and token permissions.'
    );
  }
  return new Error(detail ? `GitHub error (${res.status}): ${detail}` : `GitHub error (${res.status}).`);
}

async function fetchRemoteFile({ owner, repo, encodedPath, token }) {
  const baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const res = await fetch(`${baseUrl}/contents/${encodedPath}`, {
    headers: ghHeaders(token),
    cache: 'no-store',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await ghError(res);

  const meta = await res.json();
  if (Array.isArray(meta) || (meta?.type && meta.type !== 'file')) {
    throw new Error('Backup filename points to a directory on GitHub, not a file.');
  }

  let text = '';
  if (meta.content) {
    text = fromBase64(meta.content);
  } else if (meta.sha) {
    const blobRes = await fetch(`${baseUrl}/git/blobs/${encodeURIComponent(meta.sha)}`, {
      headers: ghHeaders(token),
      cache: 'no-store',
    });
    if (!blobRes.ok) throw await ghError(blobRes);
    const blob = await blobRes.json();
    text = blob.content ? fromBase64(blob.content) : '';
  }
  return { sha: meta.sha, text };
}

export class Storage {
  constructor({ onStatusChange } = {}) {
    this.onStatusChange = onStatusChange || null;
    this.github = {
      repo: DEFAULT_GITHUB_REPO,
      filename: DEFAULT_GITHUB_FILENAME,
      token: '',
      lastSyncAt: null,
      dirty: false,
    };
    this.syncing = false;
    this.syncAction = null; // 'backup' | 'restore' | null
    this.lastError = null;
    this._debounceTimer = null;
    this._queue = Promise.resolve();
  }

  get isGitHubConfigured() {
    return Boolean(this.github.token.trim());
  }

  init() {
    try { localStorage.removeItem(LEGACY_MODE_KEY); } catch { /* ignore */ }
    try { navigator.storage?.persist?.(); } catch { /* ignore */ }

    try {
      const raw = JSON.parse(localStorage.getItem(GITHUB_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        this.github = {
          repo: typeof raw.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : DEFAULT_GITHUB_REPO,
          filename:
            typeof raw.filename === 'string' && raw.filename.trim()
              ? raw.filename.trim()
              : DEFAULT_GITHUB_FILENAME,
          token: typeof raw.token === 'string' ? raw.token.trim() : '',
          lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
          dirty: Boolean(raw.dirty),
        };
      }
    } catch { /* ignore */ }

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        if (this.isGitHubConfigured && this.github.dirty) this.scheduleBackup(300);
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && this._debounceTimer) {
          this.flushScheduledBackup();
        }
      });
    }

    if (this.isGitHubConfigured && this.github.dirty) {
      this.scheduleBackup(500);
    }
  }

  _saveGitHubMeta() {
    localStorage.setItem(GITHUB_KEY, JSON.stringify(this.github));
  }

  _emit() {
    this.onStatusChange?.();
  }

  setGitHubConfig(patch) {
    const prevRepo = this.github.repo;
    const prevFile = this.github.filename;
    if ('repo' in patch) this.github.repo = String(patch.repo ?? '').trim();
    if ('filename' in patch) this.github.filename = String(patch.filename ?? '').trim();
    if ('token' in patch) this.github.token = String(patch.token ?? '').trim();
    if (this.github.repo !== prevRepo || this.github.filename !== prevFile || !this.isGitHubConfigured) {
      this.lastError = null;
    }
    if (!this.isGitHubConfigured) {
      this.cancelScheduledBackup();
      this.github.dirty = false;
    }
    this._saveGitHubMeta();
    this._emit();
  }

  /** Normalize empty repo/filename back to defaults (e.g. on input blur). */
  finalizeGitHubDefaults() {
    let changed = false;
    if (!this.github.repo.trim()) {
      this.github.repo = DEFAULT_GITHUB_REPO;
      changed = true;
    }
    if (!this.github.filename.trim()) {
      this.github.filename = DEFAULT_GITHUB_FILENAME;
      changed = true;
    }
    if (changed) {
      this._saveGitHubMeta();
      this._emit();
    }
  }

  load() {
    try {
      const raw = localStorage.getItem(DATA_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  /** Save data locally and schedule an automatic GitHub backup if configured. */
  save(data, { sync = true } = {}) {
    const json = JSON.stringify(data, null, 2);
    localStorage.setItem(DATA_KEY, json);
    if (sync && this.isGitHubConfigured) {
      this.github.dirty = true;
      this._saveGitHubMeta();
      this.scheduleBackup();
    }
    this._emit();
  }

  /** Apply data restored from GitHub without scheduling a redundant upload. */
  applyRestored(data) {
    this.cancelScheduledBackup();
    const json = JSON.stringify(data, null, 2);
    localStorage.setItem(DATA_KEY, json);
    this.github.dirty = false;
    this.github.lastSyncAt = new Date().toISOString();
    this.lastError = null;
    this._saveGitHubMeta();
    this._emit();
  }

  cancelScheduledBackup() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  scheduleBackup(delayMs = AUTO_BACKUP_DELAY_MS) {
    if (!this.isGitHubConfigured) return;
    this.cancelScheduledBackup();
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      this.backup().catch((err) => {
        console.warn('Automatic GitHub backup failed:', err);
      });
    }, delayMs);
  }

  flushScheduledBackup() {
    if (!this._debounceTimer) return;
    this.cancelScheduledBackup();
    if (this.isGitHubConfigured && this.github.dirty) {
      this.backup().catch((err) => {
        console.warn('Automatic GitHub backup failed:', err);
      });
    }
  }

  /** Immediately back up current localStorage state to GitHub. */
  backup({ confirmOverwrite } = {}) {
    this.cancelScheduledBackup();
    const run = async () => {
      const token = this.github.token.trim();
      if (!token) throw new Error('Enter a GitHub access token first.');
      this.finalizeGitHubDefaults();
      const { owner, repo, fullName } = parseRepo(this.github.repo);
      const { filename, encodedPath } = parseFilename(this.github.filename);

      const rawLocal = localStorage.getItem(DATA_KEY);
      const localObj = rawLocal ? JSON.parse(rawLocal) : {};
      const json = JSON.stringify(localObj, null, 2);

      this.syncing = true;
      this.syncAction = 'backup';
      this._emit();

      try {
        const baseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
        for (let attempt = 0; attempt < 2; attempt++) {
          const existing = await fetchRemoteFile({ owner, repo, encodedPath, token });

          if (existing && attempt === 0 && confirmOverwrite) {
            let remoteWorkouts = 0;
            try {
              const parsed = JSON.parse(existing.text);
              remoteWorkouts = Array.isArray(parsed?.workouts) ? parsed.workouts.length : 0;
            } catch { /* ignore */ }
            const localWorkouts = Array.isArray(localObj?.workouts) ? localObj.workouts.length : 0;
            if (localWorkouts === 0 && remoteWorkouts > 0) {
              const ok = confirmOverwrite({ remoteWorkouts, fullName, filename });
              if (!ok) return { status: 'cancelled', repo: fullName, filename };
            }
          }

          if (existing && existing.text.trim() === json.trim()) {
            const latestRaw = localStorage.getItem(DATA_KEY);
            const stillSame = (latestRaw ? latestRaw.trim() : '{}') === json.trim();
            this.github.repo = fullName;
            this.github.filename = filename;
            this.github.lastSyncAt = new Date().toISOString();
            this.github.dirty = !stillSame;
            this.lastError = null;
            this._saveGitHubMeta();
            if (!stillSame) this.scheduleBackup();
            return { status: 'unchanged', repo: fullName, filename };
          }

          const putRes = await fetch(`${baseUrl}/contents/${encodedPath}`, {
            method: 'PUT',
            headers: {
              ...ghHeaders(token),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              message: `Update Stronglifts backup (${new Date().toISOString().slice(0, 10)})`,
              content: toBase64(json + '\n'),
              ...(existing?.sha ? { sha: existing.sha } : {}),
            }),
          });

          if (putRes.status === 409 && attempt === 0) continue;
          if (!putRes.ok) {
            throw await ghError(
              putRes,
              `Repository "${fullName}" not found or token lacks Contents write permission (404).`
            );
          }

          const latestRaw = localStorage.getItem(DATA_KEY);
          const stillSame = (latestRaw ? latestRaw.trim() : '{}') === json.trim();
          this.github.repo = fullName;
          this.github.filename = filename;
          this.github.lastSyncAt = new Date().toISOString();
          this.github.dirty = !stillSame;
          this.lastError = null;
          this._saveGitHubMeta();
          if (!stillSame) this.scheduleBackup();
          return { status: 'updated', repo: fullName, filename };
        }
        throw new Error('GitHub file changed concurrently (409). Please try again.');
      } catch (err) {
        this.lastError = err?.message || String(err);
        throw err;
      } finally {
        this.syncing = false;
        this.syncAction = null;
        this._emit();
      }
    };

    const next = this._queue.catch(() => {}).then(run);
    this._queue = next.catch(() => {});
    return next;
  }

  /** Fetch and validate backup state from GitHub without applying it yet. */
  fetchRestore() {
    this.cancelScheduledBackup();
    const run = async () => {
      const token = this.github.token.trim();
      if (!token) throw new Error('Enter a GitHub access token first.');
      this.finalizeGitHubDefaults();
      const { owner, repo, fullName } = parseRepo(this.github.repo);
      const { filename, encodedPath } = parseFilename(this.github.filename);

      this.syncing = true;
      this.syncAction = 'restore';
      this._emit();

      try {
        const existing = await fetchRemoteFile({ owner, repo, encodedPath, token });
        if (!existing) {
          throw new Error(
            `File "${filename}" not found in ${fullName} (or token lacks Contents read permission).`
          );
        }
        let parsed;
        try {
          parsed = JSON.parse(existing.text);
        } catch {
          throw new Error(`"${filename}" in ${fullName} is not valid JSON.`);
        }
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workouts)) {
          throw new Error(`"${filename}" in ${fullName} is not a Stronglifts backup file.`);
        }
        this.github.repo = fullName;
        this.github.filename = filename;
        this.lastError = null;
        this._saveGitHubMeta();
        return { data: parsed, repo: fullName, filename };
      } catch (err) {
        this.lastError = err?.message || String(err);
        throw err;
      } finally {
        this.syncing = false;
        this.syncAction = null;
        this._emit();
      }
    };

    const next = this._queue.catch(() => {}).then(run);
    this._queue = next.catch(() => {});
    return next;
  }
}
