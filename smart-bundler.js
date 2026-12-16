(() => {
  if (window.__afSmartBundlerV1) return;
  window.__afSmartBundlerV1 = true;

  const MAX_CHUNK_BYTES = 56000;
  const CODE_EXT = /\.(html?|m?js|json|css|md)$/i;
  const CORE_PRIORITY = [
    'index.html', 'tardis-app.js', 'tablet-os.js', 'skeleton-hands.js',
    'world-graph.js', 'environments.js', 'zero-g.js', 'scarlet-terminal.js',
    'scarlet-core.js', 'scarlet-studio.js', 'scarlet-architect.js',
    'scarlet-terrain.js', 'scarlet-materials.js', 'patch-runner.js', 'context-packer.js'
  ];

  const getTok = () => localStorage.getItem('app_forge_gh_token_v1') || document.getElementById('ghToken')?.value.trim() || '';
  const getHeaders = () => ({
    Authorization: 'Bearer ' + getTok(),
    Accept: 'application/vnd.github+json'
  });

  function fromB64(b64) {
    const raw = atob((b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function priorityRank(path) {
    const idx = CORE_PRIORITY.indexOf(path);
    if (idx !== -1) return idx;
    if (path.startsWith('scarlet-')) return 20;
    if (path.startsWith('ast-')) return 900;
    return 100;
  }

  function triggerDownload(filename, text) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function splitIntoSafeParts(owner, repo, allPaths, fileRecords) {
    const rawChunks = [];
    let curFiles = [];
    let curText = '';

    const flush = () => {
      if (curText) { rawChunks.push({ files: curFiles.slice(), body: curText }); curFiles = []; curText = ''; }
    };

    for (const f of fileRecords) {
      const block = '\n=== FILE: ' + f.path + ' ===\n' + f.content + '\n';
      if (block.length <= MAX_CHUNK_BYTES) {
        if (curText.length + block.length > MAX_CHUNK_BYTES && curText.length > 0) flush();
        curFiles.push(f.path);
        curText += block;
      } else {
        flush();
        const lines = f.content.split(/\r?\n/);
        let sub = '', subIdx = 1;
        for (const ln of lines) {
          if (sub.length + ln.length + 1 > MAX_CHUNK_BYTES - 500 && sub.length > 0) {
            rawChunks.push({ files: [f.path + ' (seg ' + subIdx + ')'], body: '\n=== FILE: ' + f.path + ' [SEGMENT ' + subIdx + '] ===\n' + sub + '\n' });
            sub = ''; subIdx++;
          }
          sub += (sub ? '\n' : '') + ln;
        }
        if (sub) {
          rawChunks.push({ files: [f.path + ' (seg ' + subIdx + ')'], body: '\n=== FILE: ' + f.path + ' [SEGMENT ' + subIdx + '] ===\n' + sub + '\n' });
        }
      }
    }
    flush();

    const total = rawChunks.length;
    const manifestLines = rawChunks.map((c, i) => '  Part ' + (i + 1) + '/' + total + ': ' + c.files.join(', '));
    return rawChunks.map((c, i) => {
      const partNum = i + 1;
      const header = [
        'FULL REPO BUNDLE (EXACT VERBATIM) — ' + owner + '/' + repo + ' — PART ' + partNum + ' OF ' + total,
        'Total Repo Files: ' + allPaths.length + ' | Code Files Packed: ' + fileRecords.length,
        partNum === 1 ? ('PART MAP:\n' + manifestLines.join('\n')) : ('Included in this part: ' + c.files.join(', ')),
        '----------------------------------------'
      ].join('\n');
      const text = header + '\n' + c.body;
      return {
        partNum, total,
        filename: repo + '-part' + partNum + '-of-' + total + '.txt',
        files: c.files,
        kb: Math.max(1, Math.round(text.length / 1024)),
        text
      };
    });
  }

  function buildSkeletonMap(owner, repo, allPaths, fileRecords) {
    const lines = [
      'FULL REPO ARCHITECTURE MAP: ' + owner + '/' + repo,
      'Total Files: ' + allPaths.length + ' | Code Files: ' + fileRecords.length,
      '----------------------------------------'
    ];
    for (const f of fileRecords) {
      const fns = [];
      const re = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)/g;
      let m;
      while ((m = re.exec(f.content)) !== null) fns.push(m[1]);
      const ids = [...new Set([...f.content.matchAll(/id=['"]([A-Za-z0-9_-]+)['"]/g)].map(x => '#' + x[1]))].slice(0, 20);
      lines.push('\n[' + f.path + '] (' + Math.round(f.content.length / 1024) + ' KB)');
      if (fns.length) lines.push('  Fns: ' + fns.slice(0, 24).join(', '));
      if (ids.length) lines.push('  IDs: ' + ids.join(', '));
    }
    return lines.join('\n');
  }

  function detectActiveRepo() {
    const sels = [...document.querySelectorAll('select')];
    for (const s of sels) {
      if (s.id === 'afSbRepo') continue;
      if (s.value && /^[A-Za-z0-9._-]+$/.test(s.value) && s.options.length > 1) return s.value;
    }
    return 'TARDIS-OS';
  }

  function mountSmartBundlerUI() {
    if (document.getElementById('afSmartBundleBtn')) return;
    const anchor = document.getElementById('createFileModeBtn')?.parentElement || document.getElementById('afPatchRunnerBtn')?.parentElement;
    if (!anchor) return;

    const btn = document.createElement('button');
    btn.id = 'afSmartBundleBtn'; btn.type = 'button';
    btn.textContent = '📦 Full Bundle';
    btn.className = 'px-3 py-1.5 bg-emerald-500/20 border border-emerald-400/55 text-emerald-200 font-bold rounded-xl text-xs shrink-0';
    anchor.appendChild(btn);

    const modal = document.createElement('div');
    modal.id = 'afSbModal';
    modal.className = 'hidden fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-3';
    modal.innerHTML = `
      <div class='w-full max-w-lg max-h-[90vh] flex flex-col rounded-2xl bg-[#0d111a] border border-emerald-400/55 p-4 space-y-3 shadow-2xl overflow-hidden'>
        <div class='flex items-center justify-between gap-2'>
          <span class='text-xs font-black uppercase tracking-wider text-emerald-300'>📦 Full Repo Bundler (Zero Cutoff)</span>
          <button id='afSbClose' type='button' class='px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold text-[11px]'>Close</button>
        </div>
        <div class='text-[11px] text-slate-300 leading-snug'>Splits all repo files cleanly into <b>&lt;= 55 KB verbatim .txt parts</b> (core files first, exact blank lines kept) so chat never cuts off half your repo.</div>
        <div class='flex gap-2'>
          <select id='afSbRepo' class='flex-1 bg-black/80 border border-slate-700 rounded-xl px-2.5 py-2 text-xs text-white font-bold'></select>
          <button id='afSbRefreshRepos' type='button' class='px-2.5 py-2 rounded-xl bg-slate-800 border border-slate-600 text-slate-200 text-xs font-bold'>↻</button>
        </div>
        <div class='grid grid-cols-2 gap-2'>
          <button id='afSbBuildBtn' type='button' class='py-2.5 rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 text-slate-950 font-black text-xs'>📦 Pack All Files</button>
          <button id='afSbMapBtn' type='button' class='py-2.5 rounded-xl bg-amber-500/20 border border-amber-400/55 text-amber-200 font-black text-xs'>🗺️ 1-File Map</button>
        </div>
        <div id='afSbStatus' class='text-[11px] font-mono text-cyan-300 bg-black/60 border border-slate-800 rounded-xl px-2.5 py-1.5 truncate'>Ready — pick a repo and tap Pack All Files.</div>
        <button id='afSbDlAllBtn' type='button' class='hidden w-full py-2 rounded-xl bg-fuchsia-500/25 border border-fuchsia-400/60 text-fuchsia-100 font-black text-xs'>⬇️ Download All Parts (Staggered)</button>
        <div id='afSbPartsList' class='flex-1 overflow-y-auto space-y-2 pr-0.5'></div>
      </div>`;
    document.body.appendChild(modal);

    const statusEl = document.getElementById('afSbStatus');
    const repoSel = document.getElementById('afSbRepo');
    const partsEl = document.getElementById('afSbPartsList');
    const dlAllBtn = document.getElementById('afSbDlAllBtn');
    let lastParts = [];

    const setStatus = (m) => { statusEl.textContent = m; };

    async function populateRepos() {
      const tok = getTok();
      const active = detectActiveRepo();
      repoSel.innerHTML = `<option value='${active}'>${active}</option>`;
      if (!tok) { setStatus('Connect your GitHub token in App Forge first.'); return; }
      try {
        const r = await fetch('https://api.github.com/user/repos?per_page=50&sort=updated&affiliation=owner', { headers: getHeaders(), cache: 'no-store' });
        if (!r.ok) return;
        const list = await r.json();
        repoSel.innerHTML = list.map(rp => `<option value='${rp.name}' ${rp.name === active ? 'selected' : ''}>${rp.name}</option>`).join('');
      } catch {}
    }

    async function fetchRepoFiles(repo) {
      const tok = getTok();
      if (!tok) throw new Error('GitHub token missing.');
      setStatus('Reading GitHub file tree for ' + repo + '...');
      const uRes = await fetch('https://api.github.com/user', { headers: getHeaders(), cache: 'no-store' });
      if (!uRes.ok) throw new Error('GitHub auth failed (HTTP ' + uRes.status + ')');
      const owner = (await uRes.json()).login;
      const tRes = await fetch('https://api.github.com/repos/' + owner + '/' + repo + '/git/trees/HEAD?recursive=1', { headers: getHeaders(), cache: 'no-store' });
      if (!tRes.ok) throw new Error('Could not read repo tree (HTTP ' + tRes.status + ')');
      const tree = ((await tRes.json()).tree || []).filter(i => i.type === 'blob');
      const allPaths = tree.map(i => i.path);
      const codeItems = tree.filter(i => CODE_EXT.test(i.path) && (i.size || 0) < 240000);
      codeItems.sort((a, b) => priorityRank(a.path) - priorityRank(b.path) || a.path.localeCompare(b.path));

      const records = [];
      for (let i = 0; i < codeItems.length; i += 6) {
        const slice = codeItems.slice(i, i + 6);
        setStatus('Fetching files ' + (i + 1) + '-' + Math.min(i + 6, codeItems.length) + ' of ' + codeItems.length + '...');
        const batch = await Promise.all(slice.map(async item => {
          const r = await fetch('https://api.github.com/repos/' + owner + '/' + repo + '/git/blobs/' + item.sha, { headers: getHeaders(), cache: 'no-store' });
          if (!r.ok) return null;
          const d = await r.json();
          return { path: item.path, content: fromB64(d.content) };
        }));
        batch.forEach(x => { if (x) records.push(x); });
      }
      return { owner, repo, allPaths, records };
    }

    function renderParts(parts) {
      lastParts = parts;
      partsEl.innerHTML = '';
      dlAllBtn.classList.toggle('hidden', parts.length < 2);
      parts.forEach(p => {
        const card = document.createElement('div');
        card.className = 'p-2.5 rounded-xl bg-black/65 border border-emerald-500/35 space-y-1.5';
        card.innerHTML = `<div class='flex items-center justify-between gap-2'><span class='font-black text-white text-xs'>${p.filename}</span><span class='font-mono text-[10px] text-emerald-300 shrink-0'>${p.kb} KB • ${p.files.length} file(s)</span></div><div class='text-[10px] font-mono text-slate-400 truncate'>${p.files.join(', ')}</div>`;
        const row = document.createElement('div'); row.className = 'grid grid-cols-2 gap-1.5';
        const dl = document.createElement('button'); dl.type = 'button'; dl.className = 'py-1.5 rounded-lg bg-emerald-400 text-slate-950 font-black text-[11px]'; dl.textContent = '⬇️ Save Part ' + p.partNum;
        dl.onclick = () => { triggerDownload(p.filename, p.text); setStatus('Saved ' + p.filename); };
        const cp = document.createElement('button'); cp.type = 'button'; cp.className = 'py-1.5 rounded-lg bg-slate-800 border border-cyan-400/50 text-cyan-200 font-bold text-[11px]'; cp.textContent = '📋 Copy Part ' + p.partNum;
        cp.onclick = async () => { try { await navigator.clipboard.writeText(p.text); setStatus('Copied ' + p.filename); } catch { triggerDownload(p.filename, p.text); } };
        row.append(dl, cp); card.appendChild(row); partsEl.appendChild(card);
      });
    }

    btn.addEventListener('click', () => { modal.classList.remove('hidden'); populateRepos(); });
    document.getElementById('afSbClose').addEventListener('click', () => modal.classList.add('hidden'));
    document.getElementById('afSbRefreshRepos').addEventListener('click', populateRepos);

    document.getElementById('afSbBuildBtn').addEventListener('click', async () => {
      try {
        const repo = repoSel.value || 'TARDIS-OS';
        const data = await fetchRepoFiles(repo);
        const parts = splitIntoSafeParts(data.owner, repo, data.allPaths, data.records);
        renderParts(parts);
        setStatus('✅ Packed all ' + data.records.length + ' files into ' + parts.length + ' safe parts (<=55 KB each)!');
      } catch (e) { setStatus('❌ ' + e.message); }
    });

    document.getElementById('afSbMapBtn').addEventListener('click', async () => {
      try {
        const repo = repoSel.value || 'TARDIS-OS';
        const data = await fetchRepoFiles(repo);
        const mapTxt = buildSkeletonMap(data.owner, repo, data.allPaths, data.records);
        const fname = repo + '-architecture-map.txt';
        triggerDownload(fname, mapTxt);
        setStatus('✅ Downloaded ' + fname + ' (' + Math.max(1, Math.round(mapTxt.length / 1024)) + ' KB)');
      } catch (e) { setStatus('❌ ' + e.message); }
    });

    dlAllBtn.addEventListener('click', () => {
      lastParts.forEach((p, idx) => setTimeout(() => triggerDownload(p.filename, p.text), idx * 550));
      setStatus('Downloading all ' + lastParts.length + ' parts (allow multiple downloads if Chrome asks)...');
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountSmartBundlerUI);
  else mountSmartBundlerUI();
})();