/*
 * Claude chat FULL exporter - paste into the DevTools console on an open claude.ai/chat/<id> page.
 * Downloads ONE .zip. Per conversation it contains:
 *   RESUME.md               how to continue in a new chat + inventory
 *   transcript.md           full readable active branch (text, thinking, tool calls, tool results)
 *   transcript-condensed.md same branch, text only (cheap to hand to a new chat)
 *   conversation.json       raw API response, ALL branches, nothing dropped
 *   branches/               every other branch (edits / regenerations) as readable text
 *   artifacts/              every artifact version found in the chat
 *   visuals/                source (SVG/HTML) of every inline visual/widget
 *   created-files/          every file written with create_file
 *   file-history/           every version of every file, replayed from create_file / str_replace / heredocs
 *   sandbox-files/          generated files (and your uploads) still in the chat's sandbox
 *   uploads/                uploaded files, previews, extracted text of attachments
 *   published-artifacts/    hosted artifact pages, when they can be fetched
 *   manifest.json           what was fetched, what failed (with HTTP status), what was skipped
 * If the chat is in a project, also:
 *   project/                instructions, description, knowledge docs, file listing
 *   project-chats/<chat>/   every other chat of the project, same layout as above
 *
 * Uses claude.ai's private, undocumented web API with your own logged-in session. Nothing is sent anywhere
 * except to claude.ai itself. It can break whenever Anthropic changes those endpoints.
 */
(async () => {
  'use strict';

  // ---------- config (everything on; edit only if you want less) ----------
  const CFG = {
    convId: null,              // null = take it from the page URL
    orgId: null,               // null = auto-detect
    sandboxFiles: true,        // download generated files from the chat's sandbox
    uploadsFromSandbox: true,  // also copy YOUR uploads out of the sandbox (re-exports will contain older zips)
    uploads: true,             // download uploaded files exposed through direct links
    project: true,             // export project instructions + knowledge when the chat is in a project
    projectChats: true,        // export every other chat of that project
    publishedArtifacts: true,  // fetch hosted artifact pages
    delayMs: 120,              // pause between requests
  };

  // ---------- helpers ----------
  const tag = '%c[claude-export]';
  const css = 'color:#d97757;font-weight:bold';
  const log = (...a) => console.log(tag, css, ...a);
  const warn = (...a) => console.warn(tag, css, ...a);
  const enc = new TextEncoder();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const manifest = { exportedAt: new Date().toISOString(), page: location.href, failed: [], conversations: [], notes: [] };
  const files = new Map();
  let prefix = '';

  const safe = (s, max = 80) =>
    String(s ?? '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, max) || 'untitled';
  const fence = (s, lang = '') => {
    s = String(s ?? '');
    let n = 3;
    const m = s.match(/`{3,}/g);
    if (m) n = Math.max(...m.map((x) => x.length)) + 1;
    const f = '`'.repeat(n);
    return `${f}${lang}\n${s}\n${f}`;
  };
  const uniquePath = (p) => {
    if (!files.has(p)) return p;
    const dot = p.lastIndexOf('.');
    const hasExt = dot > p.lastIndexOf('/');
    const base = hasExt ? p.slice(0, dot) : p;
    const ext = hasExt ? p.slice(dot) : '';
    for (let i = 2; ; i++) if (!files.has(`${base}-${i}${ext}`)) return `${base}-${i}${ext}`;
  };
  const addFile = (p, data) => {
    const path = uniquePath(prefix + p);
    files.set(path, typeof data === 'string' ? enc.encode(data) : data);
    return path.slice(prefix.length);
  };
  const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
  const slugPath = (p) => String(p).replace(/^\/+/, '').replace(/[\/\\]+/g, '__').replace(/[:*?"<>|\x00-\x1f]/g, '_').slice(0, 150);
  const withVersion = (name, n) => {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `${name.slice(0, dot)}.v${n}${name.slice(dot)}` : `${name}.v${n}`;
  };

  async function api(url, { binary = false, retries = 2, quiet = false } = {}) {
    const full = url.startsWith('http') ? url : location.origin + url;
    for (let i = 0; i <= retries; i++) {
      try {
        const r = await fetch(full, { credentials: 'include', headers: { accept: binary ? '*/*' : 'application/json' } });
        if (r.ok) {
          if (binary) return { buf: new Uint8Array(await r.arrayBuffer()), type: r.headers.get('content-type') || '' };
          return await r.json();
        }
        if ((r.status === 429 || r.status >= 500) && i < retries) { await sleep(800 * (i + 1)); continue; }
        if (!quiet) manifest.failed.push({ url, status: r.status });
        return null;
      } catch (e) {
        if (i === retries) { if (!quiet) manifest.failed.push({ url, error: String(e) }); return null; }
        await sleep(500);
      }
    }
    return null;
  }

  const TYPE_EXT = { 'text/html': 'html', 'image/svg+xml': 'svg', 'application/vnd.ant.react': 'jsx', 'text/markdown': 'md', 'application/vnd.ant.mermaid': 'mmd' };
  const LANG_EXT = { javascript: 'js', typescript: 'ts', python: 'py', bash: 'sh', shell: 'sh', markdown: 'md', rust: 'rs', csharp: 'cs', 'c++': 'cpp', ruby: 'rb', yaml: 'yml' };
  const CT_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json', 'text/html': 'html' };
  const artExt = (type, lang) => {
    if (TYPE_EXT[type]) return TYPE_EXT[type];
    const l = String(lang || '').toLowerCase();
    return (LANG_EXT[l] || l || 'txt').replace(/[^a-z0-9]/g, '') || 'txt';
  };
  const ART_RE = /<antArtifact\b([^>]*\bidentifier="[^"]*"[^>]*)>([\s\S]*?)<\/antArtifact>/g;
  const parseAttrs = (s) => { const o = {}; s.replace(/([\w-]+)="([^"]*)"/g, (_, k, v) => (o[k] = v)); return o; };
  const HEREDOC_RE = /cat\s*(>>?)\s*(['"]?)([^\s'"<]+)\2\s*<<-?\s*(['"]?)(\w+)\4[^\n]*\n([\s\S]*?)\n[ \t]*\5(?=\s|$)/g;
  const collectPaths = (x, out) => {
    if (typeof x === 'string') { if (x.startsWith('/')) out.add(x); return; }
    if (Array.isArray(x)) return x.forEach((v) => collectPaths(v, out));
    if (x && typeof x === 'object') {
      for (const k of ['path', 'file_path', 'filepath']) if (typeof x[k] === 'string') out.add(x[k]);
      if (typeof x.name === 'string' && x.name.startsWith('/')) out.add(x.name);
      for (const k in x) if (x[k] && typeof x[k] === 'object') collectPaths(x[k], out);
    }
  };
  const attName = (a) => safe(a.file_name || `pasted-${String(a.id || '').slice(0, 8)}.txt`);
  const asList = (x) => (Array.isArray(x) ? x : x?.data || x?.conversations || x?.items || x?.results || []);

  // =====================================================================
  //  one conversation -> files under `pfx`
  // =====================================================================
  async function exportConversation(conv, orgId, pfx) {
    prefix = pfx;
    const convId = conv.uuid;
    const msgs = conv.chat_messages;
    const cm = {
      id: convId, title: conv.name, model: conv.model, messages: msgs.length, folder: pfx || '(root)',
      created: conv.created_at, updated: conv.updated_at, summary: conv.summary || '',
      notes: [], skipped: [], downloaded: [], publishedLinks: [],
    };
    manifest.conversations.push(cm);
    addFile('conversation.json', JSON.stringify(conv, null, 2));

    const blocksOf = (m) => (Array.isArray(m.content) && m.content.length ? m.content : [{ type: 'text', text: m.text || '' }]);
    const hasContent = (m) => (m.text && m.text.trim()) || (Array.isArray(m.content) && m.content.some((b) => b.type !== 'text' || (b.text || '').trim()));

    // ----- branches -----
    const byId = new Map(msgs.map((m) => [m.uuid, m]));
    const chainTo = (leafId) => {
      const out = [], seen = new Set();
      for (let id = leafId; id && byId.has(id) && !seen.has(id); ) { seen.add(id); const m = byId.get(id); out.push(m); id = m.parent_message_uuid; }
      return out.reverse();
    };
    let branch = chainTo(conv.current_leaf_message_uuid);
    if (!branch.length) { branch = msgs.slice(); cm.notes.push('Branch graph unusable; used server order.'); }
    const activeSet = new Set(branch.map((m) => m.uuid));

    // ----- artifacts, created files, visuals (all branches) -----
    const artifactIndex = new Map();
    const versionCount = {}, lastContent = {}, artMeta = {}, createdCount = {};
    let artifactCount = 0, createdFiles = 0, visualCount = 0;
    const saveArtifact = (id, type, lang, title, content, msgUuid) => {
      const n = (versionCount[id] = (versionCount[id] || 0) + 1);
      const prev = artMeta[id] || {};
      type = type || prev.type; lang = lang || prev.lang; title = title || prev.title;
      artMeta[id] = { type, lang, title };
      lastContent[id] = content;
      const path = addFile(`artifacts/${safe(id, 60)}.v${n}.${artExt(type, lang)}`, content);
      artifactCount++;
      if (msgUuid) { if (!artifactIndex.has(msgUuid)) artifactIndex.set(msgUuid, []); artifactIndex.get(msgUuid).push({ file: path, title: title || id }); }
    };
    for (const m of msgs) {
      for (const b of blocksOf(m)) {
        if (b.type === 'text' && typeof b.text === 'string' && b.text.includes('antArtifact')) {
          for (const x of b.text.matchAll(ART_RE)) {
            const a = parseAttrs(x[1]);
            saveArtifact(a.identifier || a.id || `artifact-${artifactCount + 1}`, a.type, a.language, a.title, x[2].replace(/^\n/, ''), m.uuid);
          }
        }
        if (b.type !== 'tool_use' || !b.input) continue;
        const i = b.input;
        if (b.name === 'artifacts' && i.id) {
          let content = i.content;
          if (i.command === 'update' && lastContent[i.id] != null && i.old_str != null) content = lastContent[i.id].replace(i.old_str, i.new_str ?? '');
          if (typeof content === 'string') saveArtifact(i.id, i.type, i.language, i.title, content, m.uuid);
        }
        if (b.name === 'create_file' && typeof i.file_text === 'string' && i.path) {
          const base = String(i.path).split('/').pop() || 'file';
          const n = (createdCount[i.path] = (createdCount[i.path] || 0) + 1);
          addFile(`created-files/${safe(n === 1 ? base : withVersion(base, n), 120)}`, i.file_text);
          createdFiles++;
        }
        if (b.name === 'show_widget' && typeof i.widget_code === 'string') {
          const isSvg = i.widget_code.trimStart().startsWith('<svg');
          addFile(`visuals/${safe(i.title || `visual-${visualCount + 1}`, 80)}.${isSvg ? 'svg' : 'html'}`, i.widget_code);
          visualCount++;
        }
      }
    }

    // ----- file history replay (active branch): create_file, str_replace, shell heredocs -----
    const hist = {};
    const warned = new Set();
    let histVersions = 0;
    const histSave = (path, content) => {
      const h = hist[path] || (hist[path] = { n: 0, content: '' });
      h.n++; h.content = content; histVersions++;
      addFile(`file-history/${withVersion(slugPath(path), h.n)}`, content);
    };
    for (const m of branch) {
      for (const b of blocksOf(m)) {
        if (b.type !== 'tool_use' || !b.input) continue;
        const i = b.input;
        if (b.name === 'create_file' && i.path && typeof i.file_text === 'string') histSave(i.path, i.file_text);
        else if (b.name === 'str_replace' && i.path && i.old_str != null) {
          const cur = hist[i.path];
          if (!cur) { if (!warned.has(i.path)) { warned.add(i.path); cm.notes.push(`Edit history for ${i.path} starts mid-way (file was created outside the tracked tools).`); } continue; }
          const idx = cur.content.indexOf(i.old_str);
          if (idx >= 0 && cur.content.indexOf(i.old_str, idx + 1) < 0) histSave(i.path, cur.content.slice(0, idx) + (i.new_str ?? '') + cur.content.slice(idx + i.old_str.length));
          else cm.notes.push(`A str_replace on ${i.path} did not apply cleanly during replay; later versions of it may be off.`);
        } else if (typeof i.command === 'string' && i.command.includes('<<')) {
          for (const h of i.command.matchAll(HEREDOC_RE)) {
            let p = h[3];
            const cds = [...i.command.slice(0, h.index).matchAll(/\bcd\s+([^\s;&|]+)/g)];
            if (!p.startsWith('/') && cds.length) p = cds[cds.length - 1][1].replace(/\/$/, '') + '/' + p;
            histSave(p, h[1] === '>>' && hist[p] ? hist[p].content + '\n' + h[6] : h[6]);
          }
        }
      }
    }
    if (histVersions) cm.notes.push('file-history/ is replayed from create_file, str_replace and shell heredocs only; files changed by other shell commands (sed, python, git...) show only what those commands wrote, see transcript.md.');

    // ----- transcript rendering -----
    const publishedLinks = new Set();
    const resultText = (b) => {
      const c = b.content;
      if (typeof c === 'string') return c;
      if (!Array.isArray(c)) return JSON.stringify(c ?? b, null, 2);
      return c.map((x) => {
        if (x?.type === 'text') return x.text;
        if (x?.type === 'local_resource') return `[file presented: ${x.name || ''} ${x.file_path || ''} (${x.mime_type || ''})]`;
        return JSON.stringify(x, null, 2);
      }).join('\n');
    };
    const renderBlock = (b, msg, counter, lite) => {
      switch (b.type) {
        case 'text':
          return String(b.text || '').replace(ART_RE, (_, attrs) => {
            const hit = (artifactIndex.get(msg.uuid) || [])[counter.n++];
            const a = parseAttrs(attrs);
            return `\n> **Artifact: ${a.title || a.identifier || ''}** -> \`${hit ? hit.file : 'see conversation.json'}\`\n`;
          });
        case 'thinking':
          { const t = b.thinking || b.text || ''; return lite || !t.trim() ? '' : `<details><summary>Thinking</summary>\n\n${t}\n\n</details>`; }
        case 'tool_use': {
          const i = b.input || {};
          if (lite) return `_[tool: ${b.name}${i.description ? ' - ' + i.description : i.path ? ' - ' + i.path : ''}]_`;
          let body;
          if (typeof i.file_text === 'string') body = `\`${i.path}\`\n\n${fence(i.file_text)}`;
          else if (typeof i.command === 'string') body = fence(i.command, 'bash');
          else body = fence(JSON.stringify(i, null, 2), 'json');
          return `**Tool call: \`${b.name}\`**${i.description ? ` - ${i.description}` : ''}\n\n${body}`;
        }
        case 'tool_result': {
          let t = resultText(b);
          try {
            const j = JSON.parse(t);
            if (j && typeof j.stdout === 'string') t = `${j.stdout}${j.stderr ? `\n[stderr]\n${j.stderr}` : ''}${j.returncode ? `\n[exit code ${j.returncode}]` : ''}`;
          } catch (e) { /* not JSON */ }
          for (const l of t.matchAll(/https?:\/\/claude\.ai\/[^\s"')\]]*/g)) if (/artifact/i.test(l[0])) publishedLinks.add(l[0]);
          if (lite) { const fl = [...t.matchAll(/\[file presented:[^\]]*\]/g)].map((x) => x[0]); return fl.length ? `_${fl.join(' ')}_` : ''; }
          return `**Tool result${b.name ? `: \`${b.name}\`` : ''}**\n\n${fence(t)}`;
        }
        default:
          return lite ? '' : fence(JSON.stringify(b, null, 2), 'json');
      }
    };
    const buildMd = (lite, list, heading) => {
      let md = `# ${conv.name || 'Untitled chat'}${heading ? ` - ${heading}` : ''}${lite ? ' (condensed)' : ''}\n\n- Model: ${conv.model || 'unknown'}\n- Created: ${conv.created_at}\n- Updated: ${conv.updated_at}\n- Conversation ID: ${convId}\n${lite ? '- Condensed: human/assistant text only. Thinking, tool inputs and tool output are omitted; see transcript.md for everything.\n' : ''}\n---\n\n`;
      for (const m of list) {
        md += `## ${m.sender === 'human' ? 'Human' : 'Assistant'}  \n_${m.created_at || ''}_\n\n`;
        for (const a of m.attachments || []) md += `> Attachment: **${a.file_name || 'pasted text'}** (${a.file_type || ''}) -> \`uploads/${attName(a)}.extracted.txt\`\n\n`;
        for (const f of m.files_v2 || m.files || []) md += `> Uploaded file: **${f.file_name || f.name || f.file_uuid || ''}**${f.path ? ` (${f.path})` : ''}\n\n`;
        const counter = { n: 0 };
        md += blocksOf(m).map((b) => renderBlock(b, m, counter, lite)).filter((x) => x && x.trim()).join('\n\n') + '\n\n';
      }
      return md;
    };
    addFile('transcript.md', buildMd(false, branch));          // full pass first: also collects published links
    addFile('transcript-condensed.md', buildMd(true, branch));

    // other branches
    const hasChild = new Set(msgs.map((m) => m.parent_message_uuid).filter(Boolean));
    let bn = 0;
    for (const leaf of msgs.filter((m) => !hasChild.has(m.uuid) && !activeSet.has(m.uuid))) {
      const chain = chainTo(leaf.uuid);
      if (!chain.filter((m) => !activeSet.has(m.uuid)).some(hasContent)) continue; // only empty stubs
      bn++;
      addFile(`branches/branch-${bn}.md`, buildMd(false, chain, `branch ${bn}`));
    }
    if (branch.length !== msgs.length) cm.notes.push(`Transcript shows the active branch (${branch.length} of ${msgs.length} messages).${bn ? ` ${bn} other branch(es) are in branches/.` : ' The remaining messages are empty stubs.'} All are in conversation.json.`);

    // ----- attachments with extracted text -----
    for (const m of msgs) for (const a of m.attachments || []) {
      if (typeof a.extracted_content === 'string') addFile(`uploads/${attName(a)}.extracted.txt`, a.extracted_content);
    }

    // ----- uploaded files (direct links) -----
    let uploadsSaved = 0;
    if (CFG.uploads) {
      const SRC = [['file_url', ''], ['document_asset.url', ''], ['preview_url', 'preview'], ['preview_asset.url', 'preview'], ['thumbnail_url', 'thumb'], ['thumbnail_asset.url', 'thumb']];
      const done = new Set();
      for (const m of msgs) for (const f of m.files_v2 || m.files || []) {
        const name = safe(f.file_name || f.name || f.file_uuid || 'file');
        for (const [key, label] of SRC) {
          const u = getPath(f, key);
          if (typeof u !== 'string' || !(u.startsWith('/') || u.startsWith(location.origin)) || done.has(u)) continue;
          done.add(u);
          await sleep(CFG.delayMs);
          const r = await api(u, { binary: true, retries: 1 });
          if (!r || !r.buf.length) continue;
          const ext = CT_EXT[r.type.split(';')[0]] || '';
          const hasExt = /\.[A-Za-z0-9]{1,6}$/.test(name);
          const base = hasExt ? name.replace(/(\.[A-Za-z0-9]{1,6})$/, `${label ? '.' + label : ''}$1`) : `${name}${label ? '.' + label : ''}${ext ? '.' + ext : ''}`;
          addFile(`uploads/${base}`, r.buf);
          uploadsSaved++;
        }
      }
    }

    // ----- sandbox files -----
    const sandboxWanted = new Set();
    (function walk(x) {
      if (!x || typeof x !== 'object') return;
      if (Array.isArray(x)) return x.forEach(walk);
      if (x.type === 'local_resource' && typeof x.file_path === 'string') sandboxWanted.add(x.file_path);
      if (x.name === 'present_files' && Array.isArray(x.input?.filepaths)) x.input.filepaths.forEach((p) => sandboxWanted.add(p));
      if (x.name === 'Artifact' && typeof x.input?.file_path === 'string') sandboxWanted.add(x.input.file_path);
      if (typeof x.path === 'string' && /^\/mnt\/user-data\//.test(x.path) && (x.file_uuid || x.file_kind)) sandboxWanted.add(x.path);
      for (const k in x) walk(x[k]);
    })(msgs);
    let sandboxSaved = 0;
    if (CFG.sandboxFiles) {
      const base = `/api/organizations/${orgId}/conversations/${convId}/wiggle`;
      const listing = await api(`${base}/list-files`, { quiet: true, retries: 0 });
      if (listing) {
        cm.sandboxListing = listing;
        const listed = new Set();
        collectPaths(listing, listed);
        for (const p of listed) if (/^\/mnt\/user-data\//.test(p) && !p.endsWith('/')) sandboxWanted.add(p);
      } else cm.notes.push('Sandbox list-files returned nothing (sandbox probably expired); used paths found in the transcript only.');
      for (const p of sandboxWanted) {
        if (!CFG.uploadsFromSandbox && p.startsWith('/mnt/user-data/uploads/')) { cm.skipped.push({ sandboxFile: p, reason: 'your own upload' }); continue; }
        const rel = p.replace(/^\/mnt\/user-data\//, '');
        let hit = null;
        for (const [k, v] of [['path', p], ['path', rel], ['file_path', p], ['file_path', rel]]) {
          await sleep(CFG.delayMs);
          const r = await api(`${base}/download-file?${k}=${encodeURIComponent(v)}`, { binary: true, retries: 0, quiet: true });
          if (r && r.buf.length) { hit = { r, k, v }; break; }
        }
        if (hit) {
          addFile(`sandbox-files/${rel.replace(/^\/+/, '').replace(/[:*?"<>|]/g, '_')}`, hit.r.buf);
          cm.downloaded.push({ path: p, param: hit.k, bytes: hit.r.buf.length });
          sandboxSaved++;
        } else cm.skipped.push({ sandboxFile: p, reason: 'download failed or file no longer in sandbox' });
      }
    }

    // ----- published artifact pages -----
    cm.publishedLinks = [...publishedLinks];
    let publishedSaved = 0;
    if (CFG.publishedArtifacts) {
      let n = 0;
      for (const link of publishedLinks) {
        n++;
        await sleep(CFG.delayMs);
        const r = await api(link, { binary: true, retries: 0, quiet: true });
        if (r && r.buf.length) {
          addFile(`published-artifacts/${n}-${safe(link.split('/').filter(Boolean).pop() || 'page', 60)}.html`, r.buf);
          publishedSaved++;
        } else cm.skipped.push({ sandboxFile: link, reason: 'published page could not be fetched; its source is normally in sandbox-files/outputs/' });
      }
    }

    log(`"${conv.name}": ${msgs.length} msgs, artifacts ${artifactCount}, visuals ${visualCount}, file versions ${histVersions}, sandbox ${sandboxSaved}/${sandboxWanted.size}, uploads ${uploadsSaved}, published ${publishedSaved}, extra branches ${bn}`);
    prefix = '';
    return cm;
  }

  // =====================================================================
  //  RESUME.md for one conversation folder
  // =====================================================================
  const writeResume = (cm, pfx, extra = '') => {
    const keys = [...files.keys()].filter((k) => k.startsWith(pfx)).map((k) => k.slice(pfx.length))
      .filter((k) => /^(artifacts|visuals|created-files|file-history|sandbox-files|uploads|published-artifacts|branches)\//.test(k));
    const inventory = keys.map((k) => `- \`${k}\``).join('\n') || '- (none)';
    const own = cm.skipped.filter((x) => x.reason === 'your own upload');
    const lost = cm.skipped.filter((x) => x.reason !== 'your own upload');
    const resume = `# Resume: ${cm.title || 'Untitled chat'}

Exported ${manifest.exportedAt} from claude.ai (model: ${cm.model || 'unknown'}).

## How to continue in a new chat or another model
1. Start a new chat.
2. Upload this whole .zip as it is (with code execution / file creation turned on, an uploaded zip costs no tokens until it is opened). Do NOT upload the .md files loose: loose text files are loaded into the chat in full.
3. Paste this as your first message:

> I'm continuing earlier work. The attached zip is an export of that chat. Unzip it and read ONLY RESUME.md and transcript-condensed.md. Do not open any other file unless you need it for the next step. Then tell me in 5 lines: the goal, what is finished, what is still open, and which files exist. Then continue from the last assistant message.

If you can't use code execution (or the other tool has no sandbox): upload \`transcript-condensed.md\` alone, and add \`transcript.md\` only if exact code or tool output is needed.

${cm.summary ? `## Auto-generated summary from claude.ai\n\n${cm.summary}\n\n` : ''}${extra}## Files in this export
${inventory}

## Notes
${cm.notes.length ? [...new Set(cm.notes)].map((n) => `- ${n}`).join('\n') : '- none'}
${own.length ? `\n## Uploaded by you (not copied, re-upload the originals if needed)\n${own.map((x) => `- ${x.sandboxFile.split('/').pop()}`).join('\n')}\n` : ''}${lost.length ? `\n## Could not be downloaded\n${lost.map((x) => `- ${x.sandboxFile} (${x.reason})`).join('\n')}\nDownload these manually from the original chat if you still need them.\n` : ''}`;
    prefix = pfx;
    addFile('RESUME.md', resume);
    prefix = '';
  };

  // =====================================================================
  //  main
  // =====================================================================
  const convId = CFG.convId || (location.pathname.match(/\/chat\/([0-9a-f-]{36})/i) || [])[1];
  if (!convId) { warn('Open the chat you want to export (URL like claude.ai/chat/<uuid>) and run the script again.'); return; }
  log('Conversation', convId);

  const convQuery = (o, id) => `/api/organizations/${o}/chat_conversations/${id}?tree=True&rendering_mode=messages&render_all_tools=true`;
  let orgId = CFG.orgId, conv = null;
  if (orgId) conv = await api(convQuery(orgId, convId));
  else {
    const orgs = (await api('/api/organizations')) || [];
    for (const o of asList(orgs.organizations ? orgs.organizations : orgs)) {
      conv = await api(convQuery(o.uuid, convId), { retries: 0, quiet: true });
      if (conv) { orgId = o.uuid; break; }
      await sleep(CFG.delayMs);
    }
  }
  if (!conv || !Array.isArray(conv.chat_messages)) { warn('Could not load the conversation. Logged in? Right tab? Failures:', manifest.failed); return; }
  manifest.failed = [];
  manifest.organization = orgId;

  const rootCm = await exportConversation(conv, orgId, '');

  // ----- project -----
  const projectId = conv.project_uuid || conv.project?.uuid || conv.project_id || (location.pathname.match(/\/project\/([0-9a-f-]{36})/i) || [])[1] || null;
  let projectExtra = '';
  let siblingCount = 0;
  if (!projectId) {
    manifest.notes.push('This chat is not in a project (or claude.ai did not expose a project id); no project data exported.');
  } else if (CFG.project) {
    log('Project', projectId);
    const pb = `/api/organizations/${orgId}/projects/${projectId}`;
    prefix = 'project/';
    const p = await api(pb);
    if (p) {
      addFile('project.json', JSON.stringify(p, null, 2));
      if (typeof p.prompt_template === 'string' && p.prompt_template) addFile('instructions.md', p.prompt_template);
      if (p.description) addFile('description.md', String(p.description));
    }
    const docs = await api(`${pb}/docs`);
    let docCount = 0;
    for (const d of asList(docs)) { addFile(`knowledge/${safe(d.file_name || d.uuid || 'doc', 120)}`, typeof d.content === 'string' ? d.content : JSON.stringify(d, null, 2)); docCount++; }
    const fl = await api(`${pb}/files`, { quiet: true, retries: 0 });
    if (fl) addFile('files-listing.json', JSON.stringify(fl, null, 2));
    prefix = '';
    projectExtra = `## Project\nThis chat belongs to a project. Instructions and ${docCount} knowledge doc(s) are in \`project/\`.\n\n`;
    log(`Project exported: instructions ${p?.prompt_template ? 'yes' : 'no'}, knowledge docs ${docCount}`);

    if (CFG.projectChats) {
      const others = [];
      for (let off = 0; off < 2000; off += 100) {
        const page = await api(`${pb}/conversations_v2?limit=100&offset=${off}`, { quiet: true, retries: 1 });
        const list = asList(page);
        others.push(...list);
        if (list.length < 100) break;
        await sleep(CFG.delayMs);
      }
      if (!others.length) manifest.notes.push('Could not list the other chats of this project (endpoint returned nothing).');
      const seenIds = new Set([convId]);
      for (const o of others) {
        if (!o.uuid || seenIds.has(o.uuid)) continue;
        seenIds.add(o.uuid);
        await sleep(CFG.delayMs);
        const c = await api(convQuery(orgId, o.uuid));
        if (!c || !Array.isArray(c.chat_messages)) { manifest.notes.push(`Could not load project chat ${o.uuid}.`); continue; }
        const pfx = `project-chats/${safe(c.name, 50)} - ${o.uuid.slice(0, 8)}/`;
        const cm = await exportConversation(c, orgId, pfx);
        writeResume(cm, pfx);
        siblingCount++;
      }
      projectExtra += `Other chats of the project (${siblingCount}) are in \`project-chats/\`, each with its own RESUME.md.\n\n`;
    }
  }
  writeResume(rootCm, '', projectExtra);
  manifest.siblingChats = siblingCount;

  // ----- manifest + zip -----
  prefix = '';
  addFile('manifest.json', JSON.stringify(manifest, null, 2));

  const T = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; T[n] = c >>> 0; }
  const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const buildZip = (entries) => {
    const parts = [], central = [];
    let offset = 0;
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    for (const [name, data] of entries) {
      const nb = enc.encode(name), crc = crc32(data), size = data.length;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, nb.length, true); lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), nb, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true); ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, size, true); ch.setUint32(24, size, true); ch.setUint16(28, nb.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), nb);
      offset += 30 + nb.length + size;
    }
    const cdSize = central.reduce((a, p) => a + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  };
  if (files.size > 65000) warn('More than 65,000 files: this simple zip writer may not open in every tool.');
  const blob = buildZip([...files.entries()]);
  const fileName = `${safe(conv.name, 60)} - ${convId.slice(0, 8)}.zip`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 15000);

  log(`Done -> ${fileName} (${(blob.size / 1024).toFixed(0)} KB, ${files.size} files, ${manifest.conversations.length} conversation(s))`);
  if (manifest.failed.length) warn('Some requests failed:', manifest.failed);
  for (const c of manifest.conversations) {
    const lost = c.skipped.filter((x) => x.reason !== 'your own upload');
    if (lost.length) warn(`Could not download (${c.title}):`, lost);
  }
  return { fileName, files: [...files.keys()], manifest };
})();
