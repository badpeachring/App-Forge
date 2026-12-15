(() => {
  if (window.__afLaunchBoostLoaded) return;
  window.__afLaunchBoostLoaded = true;

  const $ = id => document.getElementById(id);
  const getToken = () => localStorage.getItem('app_forge_gh_token_v1') || $('ghToken')?.value.trim() || '';
  const getRepo = () => $('repoSelect')?.value || '';
  const getHeaders = () => ({
    Authorization: `Bearer ${getToken()}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json'
  });

  function encodeB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(bin);
  }

  function decodeB64(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function makeStarterIconB64(title) {
    const cv = document.createElement('canvas');
    cv.width = 512; cv.height = 512;
    const ctx = cv.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 512, 512);
    g.addColorStop(0, '#3b0764'); g.addColorStop(0.5, '#09050f'); g.addColorStop(1, '#083344');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 512, 512);
    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 16;
    ctx.beginPath(); ctx.arc(256, 256, 170, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = '#f8fafc'; ctx.font = '900 150px sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText((title || 'AF').slice(0, 2).toUpperCase(), 256, 268);
    return cv.toDataURL('image/png').split(',')[1];
  }

  async function getOwner() {
    const r = await fetch('https://api.github.com/user', { headers: getHeaders(), cache: 'no-store' });
    if (!r.ok) throw new Error('Connect GitHub token first.');
    return (await r.json()).login;
  }

  function detectTargets(rawText) {
    if (!rawText) return [];
    try {
      const obj = JSON.parse(rawText);
      if (Array.isArray(obj.patches)) {
        return [...new Set(obj.patches.map(p => p?.repo?.trim()).filter(Boolean))];
      }
      if (typeof obj.repo === 'string' && obj.repo.trim()) return [obj.repo.trim()];
    } catch {
      const matches = [...rawText.matchAll(/"repo"\s*:\s*"([^"]+)"/g)].map(m => m[1].trim());
      if (matches.length) return [...new Set(matches)];
    }
    return [];
  }

  function syncRepoDropdown(targetRepo) {
    const sel = $('repoSelect');
    if (!sel || !targetRepo) return false;
    const match = Array.from(sel.options).find(o => o.value.toLowerCase() === targetRepo.toLowerCase());
    if (match) {
      if (sel.value !== match.value) {
        sel.value = match.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return true;
    }
    const opt = document.createElement('option');
    opt.value = targetRepo; opt.textContent = targetRepo;
    sel.appendChild(opt);
    sel.value = targetRepo;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  async function executeBatchPatches(patches, logFn) {
    const owner = await getOwner();
    const headers = getHeaders();
    for (const p of patches) {
      const repo = p.repo;
      logFn(`📦 Patching ${repo} (${(p.ops || []).length} ops)...`, 'text-cyan-300');
      for (const op of (p.ops || [])) {
        const url = `https://api.github.com/repos/${owner}/${repo}/contents/${op.file}`;
        let sha = null;
        let existing = '';
        const getRes = await fetch(url, { headers, cache: 'no-store' });
        if (getRes.ok) {
          const fd = await getRes.json();
          sha = fd.sha;
          existing = decodeB64(fd.content || '');
        }
        let nextContent = op.content || '';
        if (op.action === 'append') {
          if (op.before && existing.includes(op.before)) {
            nextContent = existing.replace(op.before, `${op.content}\n${op.before}`);
          } else {
            nextContent = existing + '\n' + op.content;
          }
        } else if (op.action === 'replace' && op.find) {
          nextContent = existing.replace(op.find, op.content);
        }
        const body = { message: p.commitMessage || `Batch patch ${op.file}`, content: encodeB64(nextContent) };
        if (sha) body.sha = sha;
        const putRes = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
        if (!putRes.ok) throw new Error(`${repo}/${op.file} failed (HTTP ${putRes.status})`);
        logFn(`  ✅ ${repo}/${op.file} committed`, 'text-emerald-300');
      }
    }
  }

  let pollTimer = null;
  async function startPagesPoll(targetRepo) {
    const repo = targetRepo || getRepo();
    if (!repo || !getToken()) return;
    if (pollTimer) clearInterval(pollTimer);
    let tries = 0;
    const badge = $('afPollBadge');
    if (badge) { badge.textContent = `⏳ Building ${repo}...`; badge.classList.remove('hidden'); }

    const check = async () => {
      tries++;
      if (tries > 14) { clearInterval(pollTimer); if (badge) badge.textContent = '⚠️ Poll timeout — tap Refresh'; return; }
      try {
        const owner = await getOwner();
        const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/pages`, { headers: getHeaders(), cache: 'no-store' });
        if (!r.ok) return;
        const pg = await r.json();
        if (badge) badge.textContent = `📡 ${repo}: ${pg.status || 'queued'} (${tries * 10}s)`;
        if (pg.status === 'built') {
          clearInterval(pollTimer);
          if (badge) badge.textContent = `🟢 ${repo} LIVE!`;
          const openBtn = $('afLaunchLiveBtn');
          if (openBtn) {
            openBtn.classList.add('ring-2', 'ring-emerald-300', 'animate-pulse');
            setTimeout(() => openBtn.classList.remove('animate-pulse'), 8000);
          }
        }
      } catch {}
    };
    pollTimer = setInterval(check, 10000);
    setTimeout(check, 4000);
  }
  window.afStartPagesPoll = startPagesPoll;

  function clearPatchBox(ta) {
    if (!ta) return;
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  let wasPatchOpen = false;
  function enhancePatchModal() {
    const modal = $('afPatchModal');
    if (!modal) return;
    const isOpen = !modal.classList.contains('hidden');
    const ta = modal.querySelector('textarea');
    if (!ta) return;

    if (isOpen && !wasPatchOpen) clearPatchBox(ta);
    wasPatchOpen = isOpen;
    if (!isOpen) return;

    if (!modal.querySelector('#afJsonFileWrap')) {
      const wrap = document.createElement('div');
      wrap.id = 'afJsonFileWrap';
      wrap.className = 'space-y-1.5';
      wrap.innerHTML = `<div class='flex items-center justify-between gap-2'><div class='flex items-center gap-1.5'><label class='px-2.5 py-1.5 rounded-lg bg-indigo-600/30 border border-indigo-400/50 text-indigo-200 text-[11px] font-bold cursor-pointer'>📂 Load .json<input id='afJsonFileIn' type='file' accept='.json,application/json,.txt' class='hidden'></label><button id='afClearJsonBtn' type='button' class='px-2.5 py-1.5 rounded-lg bg-rose-950/80 border border-rose-500/40 text-rose-200 text-[11px] font-bold'>🗑️ Clear</button></div><span id='afCharCount' class='text-[10px] font-mono text-slate-400'>0 chars</span></div><div id='afTargetBanner' class='px-2.5 py-1 rounded-lg bg-emerald-950/70 border border-emerald-500/35 text-[11px] font-mono text-emerald-300'>🎯 Target: ${getRepo() || 'Auto-detect from JSON'}</div>`;
      ta.insertAdjacentElement('beforebegin', wrap);

      const upd = () => {
        const raw = ta.value;
        const n = raw.length;
        const c = $('afCharCount');
        if (c) { c.textContent = `${n.toLocaleString()} chars`; c.className = n >= 19500 ? 'text-[10px] font-mono text-amber-300 font-bold' : 'text-[10px] font-mono text-slate-400'; }
        const targets = detectTargets(raw);
        const banner = $('afTargetBanner');
        if (targets.length > 1) {
          if (banner) banner.textContent = `🎯 Multi-App Batch (${targets.length}): ${targets.join(', ')}`;
        } else if (targets.length === 1) {
          syncRepoDropdown(targets[0]);
          if (banner) banner.textContent = `🎯 Auto-Target Locked: ${targets[0]}`;
        } else if (banner) {
          banner.textContent = `🎯 Target: ${getRepo() || 'Paste JSON to auto-detect'}`;
        }
      };
      ta.addEventListener('input', upd);
      upd();

      $('afClearJsonBtn').onclick = () => { clearPatchBox(ta); ta.focus(); };
      $('afJsonFileIn').onchange = async e => {
        const f = e.target.files?.[0];
        if (!f) return;
        ta.value = await f.text();
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        e.target.value = '';
      };
    }

    modal.querySelectorAll('button').forEach(b => {
      if (/Close/i.test(b.textContent) && !b.dataset.clearHook) {
        b.dataset.clearHook = '1';
        b.addEventListener('click', () => clearPatchBox(ta));
      }
      if (/Dry Run|Execute Patch/i.test(b.textContent) && !b.dataset.targetHook) {
        b.dataset.targetHook = '1';
        b.addEventListener('click', async ev => {
          let parsed = null;
          try { parsed = JSON.parse(ta.value); } catch {}
          if (parsed && Array.isArray(parsed.patches)) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const logBox = modal.querySelector('pre, .font-mono:last-of-type') || $('afTargetBanner');
            const logFn = msg => { if (logBox) logBox.textContent = msg; };
            if (/Dry Run/i.test(b.textContent)) {
              const totalOps = parsed.patches.reduce((s, p) => s + (p.ops?.length || 0), 0);
              logFn(`✅ Multi-App Dry Run: ${parsed.patches.length} apps, ${totalOps} ops ready.`);
              return;
            }
            try {
              await executeBatchPatches(parsed.patches, logFn);
              const lastRepo = parsed.patches[parsed.patches.length - 1]?.repo;
              if (lastRepo) { syncRepoDropdown(lastRepo); startPagesPoll(lastRepo); }
              logFn(`🚀 Multi-App Batch Complete (${parsed.patches.length} apps updated)!`);
              setTimeout(() => clearPatchBox(ta), 2500);
            } catch (err) {
              logFn('❌ Batch Error: ' + err.message);
            }
            return;
          }
          const targets = detectTargets(ta.value);
          if (targets[0]) syncRepoDropdown(targets[0]);
          if (/Execute Patch/i.test(b.textContent)) {
            const target = targets[0] || getRepo();
            setTimeout(() => startPagesPoll(target), 3000);
            setTimeout(() => clearPatchBox(ta), 2500);
          }
        }, true);
      }
    });
  }

  async function openFastLaunch() {
    if (!getToken()) return alert('Connect your GitHub token first.');
    const rawName = prompt('New Repo Name (no spaces, e.g. Job-Tracker):');
    if (!rawName) return;
    const repo = rawName.trim().replace(/[^a-zA-Z0-9._-]/g, '-');
    const title = prompt('App Display Title:', repo.replace(/-/g, ' ')) || repo;
    const headers = getHeaders();
    try {
      const owner = await getOwner();
      const cr = await fetch('https://api.github.com/user/repos', {
        method: 'POST', headers,
        body: JSON.stringify({ name: repo, description: `${title} — forged with App Forge`, private: false, auto_init: true })
      });
      if (!cr.ok) throw new Error('Repo create failed (HTTP ' + cr.status + ')');
      await new Promise(r => setTimeout(r, 1500));

      const manifest = JSON.stringify({
        name: title, short_name: title, start_url: `/${repo}/`, scope: `/${repo}/`,
        display: 'standalone', background_color: '#09090b', theme_color: '#18181b',
        icons: [
          { src: './icon.png?v=1', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: './icon.png?v=1', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      }, null, 2);

      const sw = "self.addEventListener('install',e=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>e.respondWith(fetch(e.request)));";

      const html = `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8">\n  <meta name="viewport" content="width=device-width,initial-scale=1">\n  <title>${title}</title>\n  <link rel="manifest" href="manifest.json?v=1">\n  <script src="https://cdn.tailwindcss.com"></script>\n</head>\n<body class="bg-zinc-950 text-white min-h-screen flex items-center justify-center p-6">\n  <div class="text-center space-y-2">\n    <h1 class="text-2xl font-black">${title}</h1>\n    <p class="text-xs text-zinc-400">Installable PWA ready for Patch 1</p>\n  </div>\n  <script>if('serviceWorker' in navigator)navigator.serviceWorker.register('./sw.js?v=1');</script>\n</body>\n</html>`;

      const files = [
        ['icon.png', makeStarterIconB64(title)],
        ['sw.js', encodeB64(sw)],
        ['manifest.json', encodeB64(manifest)],
        ['index.html', encodeB64(html)]
      ];
      for (const [file, content] of files) {
        await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${file}`, {
          method: 'PUT', headers,
          body: JSON.stringify({ message: `Init ${file} via Fast-Launch`, content })
        });
      }

      await fetch(`https://api.github.com/repos/${owner}/${repo}/pages`, {
        method: 'POST', headers,
        body: JSON.stringify({ source: { branch: 'main', path: '/' } })
      });

      syncRepoDropdown(repo);
      alert(`✅ ${repo} created with icon.png, sw.js & Pages! Polling live build...`);
      startPagesPoll(repo);
    } catch (e) {
      alert('Fast-Launch Error: ' + e.message);
    }
  }

  function mountControls() {
    const bar = $('afGodModeBar');
    const grid = bar?.querySelector('.grid');
    if (!grid) return;
    if (!$('afPollBadge')) {
      const b = document.createElement('div');
      b.id = 'afPollBadge';
      b.className = 'hidden col-span-2 text-center py-1 px-2 rounded-lg bg-black/60 border border-emerald-500/35 text-[11px] font-mono text-emerald-300';
      grid.prepend(b);
    }
    if (!$('afFastLaunchBtn')) {
      const btn = document.createElement('button');
      btn.id = 'afFastLaunchBtn';
      btn.type = 'button';
      btn.className = 'flex flex-col items-center justify-center px-2 py-2 leading-tight text-center rounded-xl bg-fuchsia-950/85 border border-fuchsia-400/50 text-fuchsia-200';
      btn.innerHTML = `<span class='font-black text-xs'>⚡ New App</span><span class='text-[10px] font-normal opacity-75 mt-0.5'>Public PWA + icon + Pages</span>`;
      btn.onclick = openFastLaunch;
      const tBtn = $('afTimeBtn');
      if (tBtn) tBtn.insertAdjacentElement('afterend', btn);
      else grid.appendChild(btn);
    }
  }

  const obs = new MutationObserver(() => { mountControls(); enhancePatchModal(); });
  obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  setInterval(() => { mountControls(); enhancePatchModal(); }, 600);
})();