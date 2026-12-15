(() => {
  if (window.__afPatchRunnerV2) return;
  window.__afPatchRunnerV2 = true;

  function toUtf8Base64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(bin);
  }
  function fromUtf8Base64(b64) {
    const raw = atob((b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function getAuthHeaders() {
    const token = localStorage.getItem('app_forge_gh_token_v1') || document.getElementById('ghToken')?.value.trim() || '';
    if (!token) throw new Error('GitHub token missing. Connect your token first.');
    return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' };
  }

  const RETRY_CODES = new Set([409, 429, 500, 502, 503, 504]);
  async function ghFetchRetry(url, opts = {}, log = null, maxTries = 4) {
    const delays = [900, 1800, 3200];
    let lastErr = null;
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        const res = await fetch(url, { cache: 'no-store', ...opts });
        if (!RETRY_CODES.has(res.status) || attempt === maxTries) return res;
        log?.(`  [RETRY ${attempt}/${maxTries - 1}] GitHub HTTP ${res.status} — waiting ${delays[attempt - 1] / 1000}s...`);
      } catch (err) {
        lastErr = err;
        if (attempt === maxTries) throw err;
        log?.(`  [RETRY ${attempt}/${maxTries - 1}] Network blip — retrying...`);
      }
      await new Promise(r => setTimeout(r, delays[attempt - 1] || 2000));
    }
    throw lastErr || new Error('Request failed after retries');
  }

  async function getOwner(headers, log) {
    const res = await ghFetchRetry('https://api.github.com/user', { headers }, log);
    if (!res.ok) throw new Error(`GitHub auth failed (HTTP ${res.status})`);
    return (await res.json()).login;
  }

  async function fetchFile(owner, repo, path, headers, log) {
    const res = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, { headers }, log);
    if (res.status === 404) return { exists: false, sha: null, content: '' };
    if (!res.ok) throw new Error(`GET ${path} failed (HTTP ${res.status})`);
    const data = await res.json();
    return { exists: true, sha: data.sha, content: data.content ? fromUtf8Base64(data.content) : '' };
  }

  async function runPatch(rawJson, { dryRun = false, log }) {
    let payload;
    try { payload = JSON.parse(rawJson); } catch (err) { throw new Error(`Invalid JSON syntax: ${err.message}`); }
    const repo = String(payload.repo || '').trim();
    const ops = Array.isArray(payload.ops) ? payload.ops : [];
    const commitMsg = payload.commitMessage || 'Atomic patch via App Forge';
    if (!repo) throw new Error('Patch JSON missing required "repo" field.');
    if (!ops.length) throw new Error('Patch JSON has no operations in "ops".');

    const headers = getAuthHeaders();
    const owner = await getOwner(headers, log);
    log(`${dryRun ? '[DRY RUN]' : '[ATOMIC EXECUTE]'} Target: ${owner}/${repo} (${ops.length} op${ops.length === 1 ? '' : 's'})`);
    if (!dryRun && typeof window.setMjState === 'function') {
      window.setMjState('hack', `Building atomic commit for ${repo} (${ops.length} ops)...`);
    }

    // Track in-memory state so multiple ops targeting the same file chain cleanly
    const working = new Map();
    const getWorking = async (path) => {
      if (working.has(path)) return working.get(path);
      const cur = await fetchFile(owner, repo, path, headers, log);
      const state = { exists: cur.exists, originallyExisted: cur.exists, content: cur.content, modified: false, deleted: false };
      working.set(path, state);
      return state;
    };

    let passed = 0, failed = 0;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      const tag = `#${i + 1} [${String(op.action || '').toUpperCase()}] ${op.file || '?'}`;
      try {
        if (!op.file) throw new Error('Missing "file" path.');
        const st = await getWorking(op.file);
        if (op.action === 'replace') {
          if (!st.exists || st.deleted) throw new Error('File does not exist.');
          if (typeof op.find !== 'string' || !op.find.length) throw new Error('Missing "find" string.');
          if (!st.content.includes(op.find)) throw new Error('Target snippet not found in live file.');
          st.content = op.all ? st.content.split(op.find).join(op.replace ?? '') : st.content.replace(op.find, () => (op.replace ?? ''));
          st.modified = true;
          log(`  [OK] ${tag} — matched & staged`);
          passed++;
        } else if (op.action === 'write' || op.action === 'create') {
          if (typeof op.content !== 'string') throw new Error('Missing "content" string.');
          const wasEx = st.exists && !st.deleted;
          st.content = op.content; st.exists = true; st.deleted = false; st.modified = true;
          log(`  [OK] ${tag} — ${wasEx ? 'overwrite' : 'create'} staged`);
          passed++;
        } else if (op.action === 'append') {
          if (!st.exists || st.deleted) throw new Error('File does not exist.');
          if (typeof op.content !== 'string') throw new Error('Missing "content" string.');
          if (op.before) {
            if (!st.content.includes(op.before)) throw new Error(`Anchor "${op.before}" not found.`);
            st.content = st.content.replace(op.before, () => `${op.content}\n${op.before}`);
          } else {
            st.content = `${st.content}\n${op.content}`;
          }
          st.modified = true;
          log(`  [OK] ${tag} — append staged`);
          passed++;
        } else if (op.action === 'delete') {
          if (!st.exists || st.deleted) {
            log(`  [SKIP] ${tag} — already deleted`);
            passed++; continue;
          }
          st.deleted = true; st.exists = false; st.modified = true;
          log(`  [OK] ${tag} — delete staged`);
          passed++;
        } else {
          throw new Error(`Unknown action "${op.action}"`);
        }
      } catch (err) {
        failed++;
        log(`  [FAIL] ${tag} — ${err.message}`);
      }
    }

    if (dryRun) {
      log('----------------------------------------');
      log(`DONE: ${passed} passed, ${failed} failed.`);
      return;
    }
    if (failed > 0) {
      log('----------------------------------------');
      log(`ABORTED: ${failed} op(s) failed — ZERO changes committed (repo untouched).`);
      return;
    }

    // === ATOMIC 1-COMMIT PUSH VIA GITHUB GIT TREES API ===
    const changed = [...working.entries()].filter(([, s]) => s.modified && !(s.deleted && !s.originallyExisted));
    if (!changed.length) {
      log('----------------------------------------');
      log(`DONE: ${passed} passed, 0 failed (no file changes needed).`);
      return;
    }

    log(`Committing ${changed.length} file(s) as 1 atomic commit...`);
    const rRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}`, { headers }, log);
    if (!rRes.ok) throw new Error(`Repo lookup failed (HTTP ${rRes.status})`);
    const branch = (await rRes.json()).default_branch || 'main';

    const refRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${branch}`, { headers }, log);
    if (!refRes.ok) throw new Error(`Branch ref lookup failed (HTTP ${refRes.status})`);
    const headCommitSha = (await refRes.json()).object.sha;

    const cRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/commits/${headCommitSha}`, { headers }, log);
    if (!cRes.ok) throw new Error(`HEAD commit lookup failed (HTTP ${cRes.status})`);
    const baseTreeSha = (await cRes.json()).tree.sha;

    const treeEntries = [];
    for (const [path, st] of changed) {
      if (st.deleted) {
        treeEntries.push({ path, mode: '100644', type: 'blob', sha: null });
      } else {
        const bRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/blobs`, {
          method: 'POST', headers, body: JSON.stringify({ content: toUtf8Base64(st.content), encoding: 'base64' })
        }, log);
        if (!bRes.ok) throw new Error(`Blob upload failed for ${path} (HTTP ${bRes.status})`);
        const blob = await bRes.json();
        treeEntries.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
      }
    }

    const tRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/trees`, {
      method: 'POST', headers, body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries })
    }, log);
    if (!tRes.ok) throw new Error(`Git tree creation failed (HTTP ${tRes.status})`);
    const newTreeSha = (await tRes.json()).sha;

    const ncRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/commits`, {
      method: 'POST', headers, body: JSON.stringify({ message: commitMsg, tree: newTreeSha, parents: [headCommitSha] })
    }, log);
    if (!ncRes.ok) throw new Error(`Git commit creation failed (HTTP ${ncRes.status})`);
    const newCommitSha = (await ncRes.json()).sha;

    const pRes = await ghFetchRetry(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH', headers, body: JSON.stringify({ sha: newCommitSha })
    }, log);
    if (!pRes.ok) throw new Error(`Branch update failed (HTTP ${pRes.status})`);

    log(`✅ Atomic Commit ${newCommitSha.slice(0, 7)} pushed to ${repo}/${branch}!`);
    log('----------------------------------------');
    log(`DONE: ${passed} passed, 0 failed.`);
    if (typeof window.setMjState === 'function') window.setMjState('celebrate', `Atomic commit (${passed} ops) live on ${repo}!`);
    if (typeof window.afStartPagesPoll === 'function') window.afStartPagesPoll(repo);
  }

  window.afRunAtomicPatch = runPatch;

  function mountPatchRunnerUI() {
    if (document.getElementById('afPatchRunnerBtn')) return;
    const createBtn = document.getElementById('createFileModeBtn');
    const targetRow = createBtn?.parentElement;
    if (!targetRow) return;
    const btn = document.createElement('button');
    btn.id = 'afPatchRunnerBtn'; btn.type = 'button'; btn.textContent = '⚡ Patch';
    btn.className = 'px-3 py-1.5 bg-amber-500/20 border border-amber-400/50 text-amber-200 font-bold rounded-xl text-xs shrink-0';
    targetRow.appendChild(btn);

    const modal = document.createElement('div');
    modal.id = 'afPatchModal';
    modal.className = 'hidden fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4';
    modal.innerHTML = `
      <div class='w-full max-w-lg rounded-2xl bg-[#120b1c] border border-amber-500/45 p-4 space-y-3 shadow-2xl'>
        <div class='flex items-center justify-between gap-2'>
          <span class='text-xs font-black uppercase tracking-wider text-amber-300'>⚡ Atomic JSON Patch Runner v2</span>
          <div class='flex gap-1.5'>
            <button id='afPastePatchBtn' type='button' class='px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 font-black text-[11px]'>📋 Paste JSON</button>
            <button id='afClosePatchBtn' type='button' class='px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold text-[11px]'>Close</button>
          </div>
        </div>
        <textarea id='afPatchInput' rows='8' spellcheck='false' placeholder='Paste JSON patch payload here...' class='w-full bg-[#07040b] border border-amber-500/25 rounded-xl p-2.5 text-[11px] text-amber-100 font-mono leading-relaxed outline-none'></textarea>
        <div class='flex gap-2'>
          <button id='afDryRunPatchBtn' type='button' class='flex-1 py-2 rounded-xl bg-slate-800 border border-sky-400/45 text-sky-200 font-bold text-xs'>🧪 Dry Run</button>
          <button id='afExecPatchBtn' type='button' class='flex-1 py-2 rounded-xl bg-gradient-to-r from-amber-500 to-rose-500 text-slate-950 font-black text-xs'>🚀 Execute Patch</button>
        </div>
        <textarea id='afPatchLog' readonly rows='7' placeholder='Execution log will appear here...' class='w-full bg-[#050308] border border-slate-700/60 rounded-xl p-2.5 text-[10px] text-emerald-300 font-mono leading-relaxed outline-none'></textarea>
      </div>`;
    document.body.appendChild(modal);
    const inputEl = document.getElementById('afPatchInput');
    const logEl = document.getElementById('afPatchLog');
    const appendLog = (line) => { logEl.value += (logEl.value ? '\n' : '') + line; logEl.scrollTop = logEl.scrollHeight; };

    btn.addEventListener('click', () => modal.classList.remove('hidden'));
    document.getElementById('afClosePatchBtn').addEventListener('click', () => modal.classList.add('hidden'));
    document.getElementById('afPastePatchBtn').addEventListener('click', async () => {
      try { const clip = await navigator.clipboard.readText(); if (clip) inputEl.value = clip; }
      catch { const manual = prompt('Paste JSON patch:'); if (manual !== null) inputEl.value = manual; }
      inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const trigger = async (dryRun) => {
      logEl.value = '';
      try { await runPatch(inputEl.value, { dryRun, log: appendLog }); }
      catch (err) { appendLog(`[ERROR] ${err.message}`); }
    };
    document.getElementById('afDryRunPatchBtn').addEventListener('click', () => trigger(true));
    document.getElementById('afExecPatchBtn').addEventListener('click', () => trigger(false));
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountPatchRunnerUI);
  else mountPatchRunnerUI();
})();