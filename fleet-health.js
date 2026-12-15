(() => {
  if (window.__afFleetHealthLoaded) return;
  window.__afFleetHealthLoaded = true;

  const $ = id => document.getElementById(id);
  const getToken = () => localStorage.getItem('app_forge_gh_token_v1') || $('ghToken')?.value.trim() || '';
  const getHeaders = () => ({
    Authorization: `Bearer ${getToken()}`,
    Accept: 'application/vnd.github+json'
  });
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function decodeB64(b64) {
    const raw = atob((b64 || '').replace(/\s/g, ''));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function resolveRelPath(baseFile, relRef) {
    const clean = String(relRef || '').split('?')[0].split('#')[0].trim();
    if (!clean || /^(https?:|data:|mailto:|tel:|javascript:|blob:)/i.test(clean)) return null;
    if (clean.startsWith('/')) {
      const parts = clean.replace(/^\/+/, '').split('/');
      return parts.length > 1 ? parts.slice(1).join('/') : parts[0];
    }
    const dir = baseFile.includes('/') ? baseFile.slice(0, baseFile.lastIndexOf('/')).split('/') : [];
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') dir.pop();
      else dir.push(seg);
    }
    return dir.join('/');
  }

  function checkJsSyntaxSafe(content) {
    const isMod = /^\s*(?:import|export)\b/m.test(content);
    if (!isMod) {
      try { new Function(content); return null; } catch (e) { return 'SyntaxError: ' + e.message; }
    }
    try {
      const stripped = content
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"]\s*;?/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"]\s*;?/gm, '')
        .replace(/^\s*export\s+default\s+/gm, 'void ')
        .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '')
        .replace(/^\s*export\s*\{[^}]*\}\s*(?:from\s*['"][^'"]+['"])?\s*;?/gm, '');
      new Function(stripped);
      return null;
    } catch (e) {
      if (/import|export/i.test(e.message)) return null;
      return 'Module SyntaxError: ' + e.message;
    }
  }

  async function auditSingleRepo(owner, repoObj, headers, onProg) {
    const name = repoObj.name;
    const res = {
      name, isPrivate: !!repoObj.private, defaultBranch: repoObj.default_branch || 'main',
      pagesStatus: 'disabled', liveUrl: '', fileCount: 0, codeCount: 0,
      errors: [], warnings: [], orphans: [],
      sync: { oauthCid: '', hasDriveFile: false, hasDriveReadonly: false, firebaseProj: '', sharedFiles: [] }
    };

    // 1. Check GitHub Pages & latest build
    try {
      const pgRes = await fetch(`https://api.github.com/repos/${owner}/${name}/pages`, { headers, cache: 'no-store' });
      if (pgRes.ok) {
        const pg = await pgRes.json();
        res.pagesStatus = pg.status || 'enabled';
        res.liveUrl = pg.html_url || `https://${owner.toLowerCase()}.github.io/${name}/`;
        const bRes = await fetch(`https://api.github.com/repos/${owner}/${name}/pages/builds/latest`, { headers, cache: 'no-store' });
        if (bRes.ok) {
          const b = await bRes.json();
          if (b.status) res.pagesStatus = b.status;
          if (b.status === 'errored') res.errors.push('GitHub Pages build ERRORED: ' + (b.error?.message || 'check repo settings'));
        }
      } else if (pgRes.status === 404) {
        res.pagesStatus = 'disabled';
        res.warnings.push('GitHub Pages is disabled');
      }
    } catch { res.pagesStatus = 'unknown'; }
    if (res.isPrivate) res.warnings.push('Repo is Private (free GitHub Pages requires Public)');

    // 2. Fetch full file tree
    const tRes = await fetch(`https://api.github.com/repos/${owner}/${name}/git/trees/HEAD?recursive=1`, { headers, cache: 'no-store' });
    if (!tRes.ok) {
      res.errors.push(tRes.status === 409 ? 'Empty repository (no commits)' : `Tree fetch failed (HTTP ${tRes.status})`);
      return res;
    }
    const blobs = ((await tRes.json()).tree || []).filter(i => i.type === 'blob');
    res.fileCount = blobs.length;
    const fileSet = new Set(blobs.map(b => b.path));
    if (!fileSet.has('index.html')) res.warnings.push('No root index.html found');

    const codeBlobs = blobs.filter(b => /\.(html?|m?js|json)$/i.test(b.path) && (b.size || 0) < 120000);
    res.codeCount = codeBlobs.length;

    // Fetch code files in small parallel batches of 4 for speed
    const contents = new Map();
    for (let i = 0; i < codeBlobs.length; i += 4) {
      const slice = codeBlobs.slice(i, i + 4);
      onProg(`${name}: reading ${Math.min(i + slice.length, codeBlobs.length)}/${codeBlobs.length} files...`);
      await Promise.all(slice.map(async f => {
        try {
          const r = await fetch(`https://api.github.com/repos/${owner}/${name}/contents/${f.path}`, { headers, cache: 'no-store' });
          if (!r.ok) return;
          const d = await r.json();
          if (d.content) contents.set(f.path, decodeB64(d.content));
        } catch {}
      }));
    }

    const referencedJs = new Set();
    const SHARED_TOKENS = ['tbr-scanner-inbox.json', 'personal-scanner-inbox.json', 'tbr-inventory-index.json', 'tbr-work-index.json', '_Scanner_Inbox'];
    const foundShared = new Set();

    for (const [path, txt] of contents.entries()) {
      // Sync contract extraction
      const cidM = txt.match(/([0-9]{10,}-[a-z0-9]+\.apps\.googleusercontent\.com)/i);
      if (cidM && !res.sync.oauthCid) res.sync.oauthCid = cidM[1].slice(0, 18) + '...';
      if (txt.includes('auth/drive.file')) res.sync.hasDriveFile = true;
      if (txt.includes('auth/drive.readonly')) res.sync.hasDriveReadonly = true;
      const fbM = txt.match(/projectId\s*:\s*['"]([^'"]+)['"]/);
      if (fbM && !res.sync.firebaseProj) res.sync.firebaseProj = fbM[1];
      SHARED_TOKENS.forEach(tk => { if (txt.includes(tk)) foundShared.add(tk); });

      if (/\.html?$/i.test(path)) {
        const bodyC = (txt.match(/<\/body\s*>/gi) || []).length;
        const htmlC = (txt.match(/<\/html\s*>/gi) || []).length;
        if (bodyC !== 1) res.errors.push(`${path}: found ${bodyC} </body> tags`);
        if (htmlC !== 1) res.errors.push(`${path}: found ${htmlC} </html> tags`);
        const scriptSeen = new Map();
        const refRe = /\b(?:src|href)=["']([^"']+)["']/gi;
        let m;
        while ((m = refRe.exec(txt)) !== null) {
          const raw = m[1].trim();
          const rel = resolveRelPath(path, raw);
          if (!rel) continue;
          if (/\.m?js$/i.test(rel)) {
            referencedJs.add(rel);
            scriptSeen.set(rel, (scriptSeen.get(rel) || 0) + 1);
          }
          if (!fileSet.has(rel) && !fileSet.has(raw.split('?')[0].replace(/^\.?\//, ''))) {
            // Ignore cross-repo github.io relative links only if not local
            if (!raw.startsWith('/' + name + '/')) res.errors.push(`${path}: missing local file "${raw}"`);
          }
        }
        for (const [sp, cnt] of scriptSeen.entries()) {
          if (cnt > 1) res.warnings.push(`${path}: duplicate script "${sp}" loaded ${cnt}x`);
        }
      } else if (/\.m?js$/i.test(path)) {
        const synErr = checkJsSyntaxSafe(txt);
        if (synErr) res.errors.push(`${path}: ${synErr}`);
        // Check relative ES module imports
        const impRe = /(?:import\s+[\s\S]*?from\s+|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
        let m;
        while ((m = impRe.exec(txt)) !== null) {
          const rel = resolveRelPath(path, m[1]);
          if (rel) {
            referencedJs.add(rel);
            if (!fileSet.has(rel)) res.errors.push(`${path}: broken import "${m[1]}"`);
          }
        }
      } else if (/\.json$/i.test(path)) {
        try {
          const j = JSON.parse(txt);
          if (path === 'manifest.json' && Array.isArray(j.icons)) {
            j.icons.forEach(ic => {
              const rel = resolveRelPath(path, ic.src);
              if (rel && !fileSet.has(rel)) res.warnings.push(`manifest.json: missing icon "${ic.src}"`);
            });
          }
        } catch (e) { res.errors.push(`${path}: Invalid JSON (${e.message})`); }
      }
    }
    res.sync.sharedFiles = [...foundShared];

    // Detect unreferenced orphan JS files (ignore sw.js)
    for (const f of codeBlobs) {
      if (/\.m?js$/i.test(f.path) && f.path !== 'sw.js' && !referencedJs.has(f.path)) {
        res.orphans.push(f.path);
      }
    }
    if (res.orphans.length) res.warnings.push(`Unused JS file(s): ${res.orphans.join(', ')}`);
    return res;
  }

  async function runFleetHealth(statusCb, renderCardCb) {
    if (!getToken()) throw new Error('Connect your GitHub token in Section 1 first.');
    const headers = getHeaders();
    statusCb('Connecting to GitHub account...');
    const uRes = await fetch('https://api.github.com/user', { headers, cache: 'no-store' });
    if (!uRes.ok) throw new Error(`GitHub auth failed (HTTP ${uRes.status})`);
    const owner = (await uRes.json()).login;

    statusCb('Loading all repositories...');
    const rRes = await fetch('https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner', { headers, cache: 'no-store' });
    if (!rRes.ok) throw new Error(`Could not list repos (HTTP ${rRes.status})`);
    const repos = await rRes.json();

    // Detect near-duplicate repo names (e.g. Lay-A-Weigh vs Lay-A-Weigh-)
    const normMap = new Map();
    repos.forEach(r => {
      const k = r.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!normMap.has(k)) normMap.set(k, []);
      normMap.get(k).push(r.name);
    });
    const dupGroups = [...normMap.values()].filter(g => g.length > 1);

    const results = [];
    for (let i = 0; i < repos.length; i++) {
      const r = repos[i];
      statusCb(`[${i + 1}/${repos.length}] Auditing ${r.name}...`);
      const audit = await auditSingleRepo(owner, r, headers, m => statusCb(`[${i + 1}/${repos.length}] ${m}`));
      results.push(audit);
      renderCardCb(audit, results, dupGroups);
    }

    // Build compact AI-ready Fleet Health Report
    const lines = [
      `FLEET HEALTH REPORT: ${owner} (${results.length} repos) • ${new Date().toLocaleString()}`,
      '========================================'
    ];
    if (dupGroups.length) {
      lines.push('[!] DUPLICATE REPO NAMES DETECTED:');
      dupGroups.forEach(g => lines.push('  - ' + g.join('  <-->  ')));
      lines.push('');
    }
    let errTot = 0, warnTot = 0;
    results.forEach(a => {
      errTot += a.errors.length; warnTot += a.warnings.length;
      const icon = a.errors.length ? '[ERR]' : (a.warnings.length ? '[WARN]' : '[OK]');
      lines.push(`${icon} ${a.name} | Pages:${a.pagesStatus} | Files:${a.fileCount} (${a.codeCount} code)`);
      a.errors.forEach(e => lines.push('   ERROR: ' + e));
      a.warnings.forEach(w => lines.push('   WARN:  ' + w));
    });

    lines.push('', '--- CROSS-APP SYNC CONTRACT MATRIX ---');
    results.forEach(a => {
      const s = a.sync;
      if (!s.oauthCid && !s.firebaseProj && !s.sharedFiles.length) return;
      const scopes = [s.hasDriveFile ? 'drive.file' : '', s.hasDriveReadonly ? 'drive.readonly' : ''].filter(Boolean).join('+');
      lines.push(`• ${a.name}: ${s.oauthCid ? 'OAuth:' + s.oauthCid : ''}${scopes ? ' [' + scopes + ']' : ''}${s.firebaseProj ? ' FB:' + s.firebaseProj : ''}${s.sharedFiles.length ? ' Files:' + s.sharedFiles.join(',') : ''}`);
    });
    lines.push('========================================');
    lines.push(`TOTALS: ${results.length} repos | ${errTot} errors | ${warnTot} warnings`);
    return { owner, results, dupGroups, reportText: lines.join('\n'), errTot, warnTot };
  }

  function openFleetModal() {
    let m = $('afFleetModal');
    if (!m) {
      m = document.createElement('div');
      m.id = 'afFleetModal';
      m.className = 'fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-3';
      document.body.appendChild(m);
    }
    m.classList.remove('hidden');
    m.innerHTML = `<div class='w-full max-w-lg max-h-[92vh] flex flex-col rounded-2xl bg-[#120b1c] border border-emerald-400/50 p-4 space-y-3 shadow-2xl'>
      <div class='flex items-center justify-between gap-2'>
        <span class='text-xs font-black uppercase tracking-wider text-emerald-300'>🩺 Fleet Health Check (All Apps)</span>
        <div class='flex gap-1.5'>
          <button id='fhRerunBtn' type='button' class='px-2.5 py-1 rounded-lg bg-emerald-400 text-slate-950 font-black text-[11px]'>↻ Scan All</button>
          <button id='fhCloseBtn' type='button' class='px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200 font-bold text-[11px]'>Close</button>
        </div>
      </div>
      <div id='fhSummary' class='grid grid-cols-3 gap-1.5 text-center'></div>
      <div id='fhStatus' class='text-[11px] font-mono text-cyan-300 truncate'>Ready to scan all repos...</div>
      <div id='fhDups' class='hidden p-2 rounded-xl bg-amber-950/60 border border-amber-400/50 text-[11px] text-amber-200'></div>
      <div id='fhCards' class='flex-1 overflow-y-auto space-y-2 pr-0.5 min-h-[140px]'></div>
      <textarea id='fhReportOut' readonly rows='5' placeholder='Compact AI Fleet Report will appear here...' class='w-full bg-[#07040b] border border-emerald-500/25 rounded-xl p-2 text-[10px] text-slate-200 font-mono outline-none'></textarea>
      <div class='grid grid-cols-2 gap-1.5'>
        <button id='fhCopyBtn' type='button' class='py-2 rounded-xl bg-amber-400 text-slate-950 font-black text-xs'>📋 Copy Fleet Report for AI</button>
        <button id='fhDlBtn' type='button' class='py-2 rounded-xl bg-cyan-400 text-slate-950 font-black text-xs'>⬇️ Download .txt</button>
      </div>
    </div>`;

    $('fhCloseBtn').onclick = () => m.classList.add('hidden');

    const startScan = async () => {
      $('fhCards').innerHTML = ''; $('fhReportOut').value = ''; $('fhDups').classList.add('hidden');
      $('fhSummary').innerHTML = `<div class='p-1.5 rounded-xl bg-black/50 border border-slate-700 text-[10px] text-slate-300'>Scanning...</div><div class='p-1.5 rounded-xl bg-black/50 border border-slate-700 text-[10px] text-slate-300'>-</div><div class='p-1.5 rounded-xl bg-black/50 border border-slate-700 text-[10px] text-slate-300'>-</div>`;
      try {
        const out = await runFleetHealth(
          msg => { $('fhStatus').textContent = msg; },
          (a, all, dupGroups) => {
            if (dupGroups.length) {
              $('fhDups').classList.remove('hidden');
              $('fhDups').innerHTML = `<b>⚠️ Duplicate Repo Names:</b> ${dupGroups.map(g => esc(g.join(' vs '))).join(' • ')}`;
            }
            const okN = all.filter(x => !x.errors.length && !x.warnings.length).length;
            const warnN = all.filter(x => !x.errors.length && x.warnings.length).length;
            const errN = all.filter(x => x.errors.length).length;
            $('fhSummary').innerHTML = `
              <div class='p-1.5 rounded-xl bg-emerald-950/60 border border-emerald-400/40'><div class='text-[9px] text-emerald-300 font-black'>HEALTHY</div><div class='text-sm font-black text-white'>${okN}</div></div>
              <div class='p-1.5 rounded-xl bg-amber-950/60 border border-amber-400/40'><div class='text-[9px] text-amber-300 font-black'>WARNINGS</div><div class='text-sm font-black text-white'>${warnN}</div></div>
              <div class='p-1.5 rounded-xl bg-rose-950/60 border border-rose-400/40'><div class='text-[9px] text-rose-300 font-black'>ERRORS</div><div class='text-sm font-black text-white'>${errN}</div></div>`;

            const bCol = a.errors.length ? 'border-rose-500/55 bg-rose-950/20' : (a.warnings.length ? 'border-amber-400/45 bg-amber-950/15' : 'border-emerald-400/40 bg-emerald-950/15');
            const dot = a.errors.length ? '🔴' : (a.warnings.length ? '🟡' : '🟢');
            const card = document.createElement('div');
            card.className = `p-2.5 rounded-xl border ${bCol} space-y-1.5`;
            card.innerHTML = `
              <div class='flex items-center justify-between gap-2'>
                <div class='min-w-0'>
                  <div class='font-black text-xs text-white truncate'>${dot} ${esc(a.name)}</div>
                  <div class='text-[10px] font-mono text-slate-300'>Pages: <b>${esc(a.pagesStatus)}</b> • ${a.codeCount} code / ${a.fileCount} files</div>
                </div>
                <div class='flex gap-1 shrink-0'>
                  <button type='button' data-sel='${esc(a.name)}' class='px-2 py-1 rounded-lg bg-slate-800 border border-slate-600 text-[10px] font-bold text-slate-200'>Select</button>
                  ${a.liveUrl ? `<button type='button' data-open='${esc(a.liveUrl)}' class='px-2 py-1 rounded-lg bg-emerald-500/25 border border-emerald-400/50 text-[10px] font-bold text-emerald-200'>Live</button>` : ''}
                </div>
              </div>
              ${a.errors.map(e => `<div class='text-[10px] font-mono text-rose-300'>❌ ${esc(e)}</div>`).join('')}
              ${a.warnings.map(w => `<div class='text-[10px] font-mono text-amber-200'>⚠️ ${esc(w)}</div>`).join('')}`;
            card.querySelector('[data-sel]')?.addEventListener('click', () => {
              const sel = $('repoSelect');
              if (sel) { sel.value = a.name; sel.dispatchEvent(new Event('change', { bubbles: true })); }
              m.classList.add('hidden');
            });
            card.querySelector('[data-open]')?.addEventListener('click', ev => window.open(ev.currentTarget.dataset.open, '_blank'));
            $('fhCards').appendChild(card);
          }
        );
        $('fhReportOut').value = out.reportText;
        $('fhStatus').textContent = `✅ Done! ${out.results.length} repos audited (${out.errTot} errors, ${out.warnTot} warnings).`;
      } catch (e) {
        $('fhStatus').textContent = '❌ ' + e.message;
      }
    };

    $('fhRerunBtn').onclick = startScan;
    $('fhCopyBtn').onclick = async () => {
      if (!$('fhReportOut').value) return;
      await navigator.clipboard.writeText($('fhReportOut').value);
      $('fhCopyBtn').textContent = 'Copied!';
      setTimeout(() => { $('fhCopyBtn').textContent = '📋 Copy Fleet Report for AI'; }, 1500);
    };
    $('fhDlBtn').onclick = () => {
      const txt = $('fhReportOut').value; if (!txt) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
      a.download = 'fleet-health-report-' + new Date().toISOString().slice(0, 10) + '.txt';
      a.click();
    };
    startScan();
  }

  function mountFleetBtn() {
    const grid = document.querySelector('#afGodModeBar .grid');
    if (!grid || $('afFleetHealthBtn')) return;
    const btn = document.createElement('button');
    btn.id = 'afFleetHealthBtn';
    btn.type = 'button';
    btn.className = 'col-span-2 flex flex-col items-center justify-center px-2 py-2 leading-tight text-center rounded-xl bg-gradient-to-r from-emerald-950/90 to-cyan-950/90 border border-emerald-400/60 text-emerald-100';
    btn.innerHTML = `<span class='font-black text-xs'>🩺 Fleet Health Check (All Apps)</span><span class='text-[10px] font-normal opacity-80 mt-0.5'>Audit Pages, imports, syntax &amp; sync across all repos</span>`;
    btn.onclick = openFleetModal;
    grid.appendChild(btn);
  }
  setInterval(mountFleetBtn, 800);
})();