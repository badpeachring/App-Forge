(() => {
  if (window.__afSupertoolsLoaded) return;
  window.__afSupertoolsLoaded = true;

  const $ = id => document.getElementById(id);
  const getToken = () => localStorage.getItem('app_forge_gh_token_v1') || $('ghToken')?.value.trim() || '';
  const getRepo = () => $('repoSelect')?.value || '';
  const getHeaders = () => ({
    Authorization: `Bearer ${getToken()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json'
  });
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = b => b >= 1048576 ? (b / 1048576).toFixed(2) + ' MB' : (b >= 1024 ? (b / 1024).toFixed(1) + ' KB' : (b || 0) + ' B');

  function decodeB64(b64) {
    const raw = atob((b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  let cachedOwner = '';
  async function getOwner() {
    if (cachedOwner) return cachedOwner;
    const r = await fetch('https://api.github.com/user', { headers: getHeaders(), cache: 'no-store' });
    if (!r.ok) throw new Error('Connect your GitHub token first.');
    cachedOwner = (await r.json()).login;
    return cachedOwner;
  }

  async function loadFileIntoEditor(repo, path, highlightTerm = '') {
    const sel = $('repoSelect');
    if (sel && sel.value !== repo) {
      sel.value = repo;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 900));
    }
    const fSel = $('fileSelect');
    if (fSel) {
      const opt = Array.from(fSel.options).find(o => o.value === path);
      if (opt) {
        fSel.value = path;
        fSel.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        const owner = await getOwner();
        const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, { headers: getHeaders(), cache: 'no-store' });
        if (res.ok) {
          const d = await res.json();
          if ($('activePathLabel')) $('activePathLabel').textContent = `${repo}/${path}`;
          if ($('codeEditor') && d.content) $('codeEditor').value = decodeB64(d.content);
        }
      }
    }
    if (highlightTerm) {
      setTimeout(() => {
        const ed = $('codeEditor');
        if (!ed) return;
        const idx = ed.value.toLowerCase().indexOf(highlightTerm.toLowerCase());
        if (idx !== -1) { ed.focus(); ed.setSelectionRange(idx, idx + highlightTerm.length); }
      }, 650);
    }
  }

  // === TOOL 1: FILE MANAGER (DELETE, INSTANT BINARY-SAFE RENAME & SIZE INSPECTOR) ===
  async function atomicRenameFile(owner, repo, oldPath, newPath, blobSha, mode = '100644') {
    const headers = getHeaders();
    const rRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers, cache: 'no-store' });
    const branch = (await rRes.json()).default_branch || 'main';
    const refRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${branch}`, { headers, cache: 'no-store' });
    const headSha = (await refRes.json()).object.sha;
    const cRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/commits/${headSha}`, { headers, cache: 'no-store' });
    const baseTree = (await cRes.json()).tree.sha;
    const tRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees`, {
      method: 'POST', headers,
      body: JSON.stringify({ base_tree: baseTree, tree: [{ path: newPath, mode, type: 'blob', sha: blobSha }, { path: oldPath, mode: '100644', type: 'blob', sha: null }] })
    });
    if (!tRes.ok) throw new Error('Tree rename failed (HTTP ' + tRes.status + ')');
    const newTree = (await tRes.json()).sha;
    const ncRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/commits`, {
      method: 'POST', headers,
      body: JSON.stringify({ message: `Rename ${oldPath} -> ${newPath}`, tree: newTree, parents: [headSha] })
    });
    const newCommit = (await ncRes.json()).sha;
    const pRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: 'PATCH', headers, body: JSON.stringify({ sha: newCommit })
    });
    if (!pRes.ok) throw new Error('Branch ref update failed (HTTP ' + pRes.status + ')');
  }

  async function openFileManager() {
    const repo = getRepo();
    if (!repo || !getToken()) return alert('Connect your GitHub token and select a repo first.');
    let m = $('afFileMgrModal');
    if (!m) {
      m = document.createElement('div'); m.id = 'afFileMgrModal';
      m.className = 'fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-3';
      document.body.appendChild(m);
    }
    m.classList.remove('hidden');
    m.innerHTML = `<div class='w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl bg-[#120b1c] border border-amber-400/50 p-4 space-y-2.5 shadow-2xl'>
      <div class='flex items-center justify-between gap-2'>
        <span class='text-xs font-black uppercase tracking-wider text-amber-300'>🗂️ File Manager • ${esc(repo)}</span>
        <div class='flex gap-1.5'>
          <button id='fmSortBtn' type='button' class='px-2 py-1 rounded-lg bg-slate-800 border border-slate-600 text-[10px] font-bold text-slate-200'>Sort: Size</button>
          <button id='fmCloseBtn' type='button' class='px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold text-[11px]'>Close</button>
        </div>
      </div>
      <input id='fmFilterIn' type='search' placeholder='Filter files...' class='w-full bg-black/75 border border-amber-500/30 rounded-xl px-3 py-1.5 text-xs text-white outline-none'>
      <div id='fmStats' class='text-[11px] font-mono text-cyan-300'>Loading repository tree...</div>
      <div id='fmList' class='flex-1 overflow-y-auto space-y-1.5 min-h-[180px] pr-0.5'></div>
    </div>`;
    $('fmCloseBtn').onclick = () => m.classList.add('hidden');

    let sortBySize = true, blobs = [], owner = '', unusedSet = new Set();
    async function refresh() {
      $('fmStats').textContent = `Loading ${repo}...`;
      try {
        owner = await getOwner();
        const headers = getHeaders();
        const tRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`, { headers, cache: 'no-store' });
        if (!tRes.ok) throw new Error('Tree fetch failed (HTTP ' + tRes.status + ')');
        blobs = ((await tRes.json()).tree || []).filter(i => i.type === 'blob');
        // Quick check of index.html for unused JS badges
        unusedSet = new Set();
        const idxBlob = blobs.find(b => b.path === 'index.html');
        if (idxBlob) {
          const ir = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/index.html`, { headers, cache: 'no-store' });
          if (ir.ok) {
            const txt = decodeB64((await ir.json()).content || '');
            const allTextRefs = txt;
            blobs.filter(b => /\.m?js$/i.test(b.path) && b.path !== 'sw.js').forEach(b => {
              const base = b.path.split('/').pop();
              if (!allTextRefs.includes(base) && !b.path.startsWith('ast-')) unusedSet.add(b.path);
            });
          }
        }
        render();
      } catch (e) { $('fmStats').textContent = '❌ ' + e.message; }
    }
    function render() {
      const q = ($('fmFilterIn').value || '').trim().toLowerCase();
      const totalBytes = blobs.reduce((s, b) => s + (b.size || 0), 0);
      $('fmStats').textContent = `${blobs.length} files • Total: ${fmtSize(totalBytes)}`;
      const shown = blobs.filter(b => !q || b.path.toLowerCase().includes(q));
      shown.sort((a, b) => sortBySize ? ((b.size || 0) - (a.size || 0)) : a.path.localeCompare(b.path));
      const listEl = $('fmList'); listEl.innerHTML = '';
      shown.forEach(b => {
        const isBig = (b.size || 0) > 5 * 1024 * 1024;
        const isText = /\.(html?|m?js|json|css|md|txt|svg)$/i.test(b.path);
        const row = document.createElement('div');
        row.className = `p-2 rounded-xl bg-black/65 border ${isBig ? 'border-rose-500/50' : 'border-slate-700/80'} flex items-center justify-between gap-2`;
        row.innerHTML = `
          <div class='min-w-0 flex-1'>
            <div class='font-mono text-[11px] font-bold text-slate-100 truncate'>${esc(b.path)}</div>
            <div class='text-[10px] font-mono ${isBig ? 'text-rose-300 font-bold' : 'text-slate-400'}'>${fmtSize(b.size)}${isBig ? ' • HEAVY' : ''}${unusedSet.has(b.path) ? ' • ⚠️ Not in index.html' : ''}</div>
          </div>
          <div class='flex gap-1 shrink-0'>
            ${isText ? `<button type='button' data-ed='${esc(b.path)}' class='px-2 py-1 rounded-lg bg-sky-500/25 border border-sky-400/50 text-sky-200 text-[10px] font-bold'>Edit</button>` : ''}
            <button type='button' data-rn='${esc(b.path)}' class='px-2 py-1 rounded-lg bg-amber-500/20 border border-amber-400/45 text-amber-200 text-[10px] font-bold'>Ren</button>
            <button type='button' data-dl='${esc(b.path)}' class='px-2 py-1 rounded-lg bg-rose-950 border border-rose-500/50 text-rose-300 text-[10px] font-bold'>Del</button>
          </div>`;
        row.querySelector('[data-ed]')?.addEventListener('click', () => { m.classList.add('hidden'); loadFileIntoEditor(repo, b.path); });
        row.querySelector('[data-rn]')?.addEventListener('click', async () => {
          const np = prompt(`Rename ${b.path} to:`, b.path);
          if (!np || np.trim() === b.path) return;
          try {
            $('fmStats').textContent = `Renaming ${b.path}...`;
            await atomicRenameFile(owner, repo, b.path, np.trim(), b.sha, b.mode || '100644');
            $('repoSelect')?.dispatchEvent(new Event('change', { bubbles: true }));
            await refresh();
          } catch (e) { alert('Rename failed: ' + e.message); }
        });
        row.querySelector('[data-dl]')?.addEventListener('click', async () => {
          if (!confirm(`Permanently delete ${repo}/${b.path}?`)) return;
          try {
            $('fmStats').textContent = `Deleting ${b.path}...`;
            const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${b.path}`, {
              method: 'DELETE', headers: getHeaders(), body: JSON.stringify({ message: `Delete ${b.path} via File Manager`, sha: b.sha })
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            $('repoSelect')?.dispatchEvent(new Event('change', { bubbles: true }));
            await refresh();
          } catch (e) { alert('Delete failed: ' + e.message); }
        });
        listEl.appendChild(row);
      });
    }
    $('fmFilterIn').oninput = render;
    $('fmSortBtn').onclick = () => { sortBySize = !sortBySize; $('fmSortBtn').textContent = sortBySize ? 'Sort: Size' : 'Sort: Name'; render(); };
    refresh();
  }

  // === TOOL 2: CROSS-REPO SEARCH (GREP ALL APPS WITH 3-MIN CACHE) ===
  let searchCache = { ts: 0, owner: '', files: [] };
  async function ensureSearchCache(scopeRepo, statusCb, force = false) {
    const owner = await getOwner();
    const now = Date.now();
    if (!force && !scopeRepo && searchCache.files.length && searchCache.owner === owner && now - searchCache.ts < 180000) {
      return searchCache.files;
    }
    const headers = getHeaders();
    let repoNames = [];
    if (scopeRepo) repoNames = [scopeRepo];
    else {
      statusCb('Listing all repositories...');
      const rRes = await fetch('https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner', { headers, cache: 'no-store' });
      repoNames = (await rRes.json()).map(r => r.name);
    }
    const collected = [];
    for (let i = 0; i < repoNames.length; i++) {
      const rn = repoNames[i];
      statusCb(`Indexing [${i + 1}/${repoNames.length}] ${rn}...`);
      const tRes = await fetch(`https://api.github.com/repos/${owner}/${rn}/git/trees/HEAD?recursive=1`, { headers, cache: 'no-store' });
      if (!tRes.ok) continue;
      const codeFiles = ((await tRes.json()).tree || []).filter(f => f.type === 'blob' && /\.(html?|m?js|json|css)$/i.test(f.path) && (f.size || 0) < 110000);
      for (let j = 0; j < codeFiles.length; j += 5) {
        const batch = codeFiles.slice(j, j + 5);
        await Promise.all(batch.map(async f => {
          try {
            const fr = await fetch(`https://api.github.com/repos/${owner}/${rn}/contents/${f.path}`, { headers, cache: 'no-store' });
            if (!fr.ok) return;
            const d = await fr.json();
            if (d.content) collected.push({ repo: rn, path: f.path, text: decodeB64(d.content) });
          } catch {}
        }));
      }
    }
    if (!scopeRepo) searchCache = { ts: Date.now(), owner, files: collected };
    return collected;
  }

  function openGlobalSearch() {
    if (!getToken()) return alert('Connect your GitHub token first.');
    let m = $('afGlobalSearchModal');
    if (!m) {
      m = document.createElement('div'); m.id = 'afGlobalSearchModal';
      m.className = 'fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-3';
      document.body.appendChild(m);
    }
    m.classList.remove('hidden');
    const curRepo = getRepo();
    m.innerHTML = `<div class='w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl bg-[#120b1c] border border-sky-400/50 p-4 space-y-2.5 shadow-2xl'>
      <div class='flex items-center justify-between gap-2'>
        <span class='text-xs font-black uppercase tracking-wider text-sky-300'>🔍 Search All Apps</span>
        <button id='gsCloseBtn' type='button' class='px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold text-[11px]'>Close</button>
      </div>
      <div class='flex gap-1.5'>
        <input id='gsQueryIn' type='text' placeholder='e.g. drive.readonly, client_id, ?v=70, tbr-inventory' class='flex-1 bg-black/80 border border-sky-400/45 rounded-xl px-3 py-2 text-xs text-white outline-none'>
        <button id='gsRunBtn' type='button' class='px-3.5 py-2 rounded-xl bg-sky-400 text-slate-950 font-black text-xs shrink-0'>Search</button>
      </div>
      <div class='flex items-center justify-between gap-2 text-[11px]'>
        <select id='gsScopeSel' class='bg-black/75 border border-slate-700 rounded-lg px-2 py-1 text-slate-200 text-[11px]'>
          <option value=''>All Owned Apps</option>
          ${curRepo ? `<option value='${esc(curRepo)}'>Only ${esc(curRepo)}</option>` : ''}
        </select>
        <button id='gsRefreshCacheBtn' type='button' class='text-[10px] text-amber-300 underline'>↻ Refresh Index</button>
      </div>
      <div id='gsStatus' class='text-[11px] font-mono text-emerald-300 truncate'>Enter any keyword, filename, or API key to search across your apps.</div>
      <div id='gsResults' class='flex-1 overflow-y-auto space-y-1.5 min-h-[180px] pr-0.5'></div>
    </div>`;
    $('gsCloseBtn').onclick = () => m.classList.add('hidden');

    const doSearch = async (force = false) => {
      const q = ($('gsQueryIn').value || '').trim();
      if (!q) return;
      const ql = q.toLowerCase();
      const scope = $('gsScopeSel').value;
      $('gsResults').innerHTML = '';
      try {
        const files = await ensureSearchCache(scope, s => { $('gsStatus').textContent = s; }, force);
        const hits = [];
        for (const f of files) {
          const lines = f.text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(ql)) {
              hits.push({ repo: f.repo, path: f.path, line: i + 1, text: lines[i].trim().slice(0, 110) });
              if (hits.length >= 120) break;
            }
          }
          if (hits.length >= 120) break;
        }
        $('gsStatus').textContent = `Found ${hits.length}${hits.length >= 120 ? '+' : ''} match(es) across ${files.length} indexed files.`;
        const resEl = $('gsResults');
        if (!hits.length) { resEl.innerHTML = `<div class='p-4 text-center text-slate-400 text-xs'>No matches for "${esc(q)}".</div>`; return; }
        hits.forEach(h => {
          const row = document.createElement('div');
          row.className = 'p-2 rounded-xl bg-black/65 border border-slate-700/80 space-y-1';
          row.innerHTML = `
            <div class='flex items-center justify-between gap-2'>
              <span class='font-mono text-[11px] font-black text-amber-200 truncate'>${esc(h.repo)}/${esc(h.path)}:${h.line}</span>
              <button type='button' class='px-2 py-0.5 rounded-lg bg-sky-500/25 border border-sky-400/50 text-sky-200 text-[10px] font-bold shrink-0'>Jump</button>
            </div>
            <div class='font-mono text-[10px] text-slate-300 truncate'>${esc(h.text)}</div>`;
          row.querySelector('button').onclick = () => { m.classList.add('hidden'); loadFileIntoEditor(h.repo, h.path, q); };
          resEl.appendChild(row);
        });
      } catch (e) { $('gsStatus').textContent = '❌ ' + e.message; }
    };
    $('gsRunBtn').onclick = () => doSearch(false);
    $('gsRefreshCacheBtn').onclick = () => doSearch(true);
    $('gsQueryIn').onkeydown = e => { if (e.key === 'Enter') doSearch(false); };
    $('gsQueryIn').focus();
  }

  function mountSupertoolBtns() {
    const grid = document.querySelector('#afGodModeBar .grid');
    if (!grid || $('afFileMgrBtn')) return;
    const fmBtn = document.createElement('button');
    fmBtn.id = 'afFileMgrBtn'; fmBtn.type = 'button';
    fmBtn.className = 'flex flex-col items-center justify-center px-2 py-2 leading-tight text-center rounded-xl bg-amber-950/85 border border-amber-400/50 text-amber-200';
    fmBtn.innerHTML = `<span class='font-black text-xs'>🗂️ File Manager</span><span class='text-[10px] font-normal opacity-75 mt-0.5'>Delete, rename &amp; check sizes</span>`;
    fmBtn.onclick = openFileManager;

    const gsBtn = document.createElement('button');
    gsBtn.id = 'afGlobalSearchBtn'; gsBtn.type = 'button';
    gsBtn.className = 'flex flex-col items-center justify-center px-2 py-2 leading-tight text-center rounded-xl bg-sky-950/85 border border-sky-400/50 text-sky-200';
    gsBtn.innerHTML = `<span class='font-black text-xs'>🔍 Search All Apps</span><span class='text-[10px] font-normal opacity-75 mt-0.5'>Grep code across every repo</span>`;
    gsBtn.onclick = openGlobalSearch;

    const anchor = $('afSandboxBtn');
    if (anchor) { anchor.insertAdjacentElement('afterend', gsBtn); anchor.insertAdjacentElement('afterend', fmBtn); }
    else { grid.appendChild(fmBtn); grid.appendChild(gsBtn); }
  }
  setInterval(mountSupertoolBtns, 700);
})();