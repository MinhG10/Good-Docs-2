'use strict';

(() => {
  // GOOD DOCS v7.1
  const $ = id => document.getElementById(id);
  const cloud = window.GoodDocsCloud;
  const LAST_NOTE_KEY = 'gd_last_note_id';

  const st = {
    notes: [],
    folders: [],
    dictionary: [],
    globalRevision: 0,
    indexRevision: 0,
    structureRevision: 0,
    dictRevision: 0,
    current: null,
    mode: 'empty',
    connected: false,
    hasCache: false,
    dirtyNotes: new Set(),
    dirtyIndex: false,
    dirtyDict: false,
    blocked: false,
    saving: false,
    loadingNoteId: null,
    editNote: false,
    editDictionary: false,
    dictDraft: [],
    dictFont: 16,
    indexSeq: 0,
    dictSeq: 0,
    seq: 0
  };

  let timer = null;
  let toastTimer = null;
  let selectedWord = '';
  let selectedDictCell = null;
  let syncing = false;
  let prefetchRunning = false;
  let persistRequested = false;
  const collapsedFolders = new Set();
  const pendingDeletedNoteIds = new Set();

  // ==========================================
  // COMMON HELPERS
  // ==========================================

  function uid() {
    return crypto.randomUUID?.() ||
      (Date.now() + '-' + Math.random().toString(36).slice(2));
  }

  function hasDirty() {
    return st.dirtyNotes.size > 0 || st.dirtyIndex || st.dirtyDict;
  }

  function canEdit() {
    return st.connected && !st.blocked;
  }

  function canEditNote() {
    return canEdit() && st.editNote;
  }

  function toast(message, duration = 4200) {
    $('toast').textContent = String(message);
    $('toast').classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      $('toast').classList.add('hidden');
    }, duration);
  }

  function status(message) {
    $('syncLabel').textContent = message;
  }

  function enable(ready) {
    for (const id of ['newNote', 'newFolder', 'editToggle']) {
      $(id).disabled = !ready;
    }

    $('noteEditToggle').disabled = !ready;
    const noteEditable = ready && st.editNote;
    const active = note();
    const editorReady = noteEditable && (!active || active.loaded);

    for (const id of [
      'renameNote',
      'deleteNote',
      'noteBold',
      'noteItalic',
      'noteUnderline',
      'noteIncrease',
      'noteDecrease',
      'noteTextGreen',
      'noteTextOrange',
      'noteTextReset'
    ]) {
      $(id).disabled = !noteEditable;
    }

    $('noteTitle').disabled = !noteEditable;
    $('noteEditor').contentEditable = editorReady ? 'true' : 'false';

    const editBtn = $('noteEditToggle');
    editBtn.textContent = st.editNote ? 'Edit ON' : 'Edit OFF';
    editBtn.classList.toggle('active', st.editNote);
    editBtn.setAttribute('aria-pressed', st.editNote ? 'true' : 'false');

    $('dictionaryNav').disabled = !(ready || st.hasCache);
    $('exportBackup').disabled = !(ready || st.hasCache);
    list();
  }

  function closeSidebar() {
    $('sidebar').classList.remove('open');
  }

  function note() {
    return st.notes.find(n => n.id === st.current);
  }

  // ==========================================
  // LOCAL INDEXEDDB CACHE (v2: META + PER-NOTE)
  // ==========================================

  const localCache = (() => {
    const DB_NAME = 'good-docs-v7';
    const DB_VERSION = 1;
    const META_STORE = 'meta';
    const NOTES_STORE = 'notes';
    const META_KEY = 'workspace';

    function openDB() {
      return new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) {
          return reject(new Error('IndexedDB unavailable'));
        }
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(META_STORE)) {
            db.createObjectStore(META_STORE);
          }
          if (!db.objectStoreNames.contains(NOTES_STORE)) {
            db.createObjectStore(NOTES_STORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    function requestPersistentStorage() {
      if (!persistRequested && navigator.storage?.persist) {
        persistRequested = true;
        navigator.storage.persist().catch(() => {});
      }
    }

    async function readWorkspace() {
      try {
        const db = await openDB();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(META_STORE, 'readonly');
          const req = tx.objectStore(META_STORE).get(META_KEY);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => db.close();
        });
      } catch {
        return null;
      }
    }

    async function writeWorkspace(ws) {
      try {
        requestPersistentStorage();
        const db = await openDB();
        const cleanIndex = (ws.notes || []).map(n => ({
          id: n.id,
          folderId: n.folderId || null,
          title: n.title || '',
          fontSize: n.fontSize || 16,
          noteRevision: Number(n.noteRevision) || 1,
          updatedAt: n.updatedAt || 0,
          size: Number(n.size) || 0
        }));

        await new Promise((resolve, reject) => {
          const tx = db.transaction(META_STORE, 'readwrite');
          tx.objectStore(META_STORE).put({
            schemaVersion: 2,
            globalRevision: ws.globalRevision || 0,
            indexRevision: ws.indexRevision || 0,
            structureRevision: ws.structureRevision || 0,
            dictRevision: ws.dictRevision || 0,
            folders: ws.folders || [],
            notesIndex: cleanIndex,
            dictionary: ws.dictionary || [],
            updatedAt: Date.now()
          }, META_KEY);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        });
      } catch {
        // Ignore quota or private-mode errors.
      }
    }

    async function readNote(id) {
      try {
        const db = await openDB();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(NOTES_STORE, 'readonly');
          const req = tx.objectStore(NOTES_STORE).get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => db.close();
        });
      } catch {
        return null;
      }
    }

    async function readAllNotes() {
      try {
        const db = await openDB();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(NOTES_STORE, 'readonly');
          const req = tx.objectStore(NOTES_STORE).getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => db.close();
        });
      } catch {
        return [];
      }
    }

    async function readNoteRevisions() {
      const map = new Map();
      try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(NOTES_STORE, 'readonly');
          const req = tx.objectStore(NOTES_STORE).openCursor();
          req.onsuccess = e => {
            const cursor = e.target.result;
            if (!cursor) return;
            const val = cursor.value;
            if (val && val.id) {
              map.set(val.id, Number(val.noteRevision) || 0);
            }
            cursor.continue();
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        });
      } catch {
        // Ignore.
      }
      return map;
    }

    async function writeNotes(items) {
      if (!items || !items.length) return;
      try {
        requestPersistentStorage();
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(NOTES_STORE, 'readwrite');
          const store = tx.objectStore(NOTES_STORE);
          for (const n of items) {
            store.put({
              id: n.id,
              noteRevision: Number(n.noteRevision) || 1,
              html: String(n.html || '')
            });
          }
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        });
      } catch {
        // Ignore.
      }
    }

    async function deleteNotes(ids) {
      if (!ids || !ids.length) return;
      try {
        const db = await openDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(NOTES_STORE, 'readwrite');
          const store = tx.objectStore(NOTES_STORE);
          for (const id of ids) {
            store.delete(id);
          }
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error);
          };
        });
      } catch {
        // Ignore.
      }
    }

    return {
      readWorkspace,
      writeWorkspace,
      readNote,
      readAllNotes,
      readNoteRevisions,
      writeNotes,
      deleteNotes
    };
  })();

  // ==========================================
  // HTML SANITIZER
  // Preserve font-size, spacing and dividers.
  // ==========================================

  function sanitize(html) {
    const doc = new DOMParser().parseFromString(
      '<div id="gd-source">' + String(html || '') + '</div>',
      'text/html'
    );

    const source = doc.getElementById('gd-source');
    if (!source) return '';

    const allowedTags = new Set([
      'P', 'DIV', 'SPAN', 'BR',
      'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'B', 'STRONG', 'I', 'EM', 'U', 'S',
      'SMALL', 'MARK', 'FONT',
      'UL', 'OL', 'LI',
      'BLOCKQUOTE', 'PRE', 'CODE',
      'TABLE', 'THEAD', 'TBODY', 'TFOOT',
      'TR', 'TH', 'TD',
      'A', 'HR', 'SUB', 'SUP'
    ]);

    const blockedTags = new Set([
      'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT',
      'EMBED', 'SVG', 'MATH', 'FORM',
      'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA',
      'TEMPLATE', 'LINK', 'META', 'BASE',
      'VIDEO', 'AUDIO', 'SOURCE', 'CANVAS',
      'NOSCRIPT', 'PICTURE'
    ]);

    const inlineTags = new Set([
      'SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'S',
      'SMALL', 'MARK', 'FONT', 'A', 'CODE', 'SUB', 'SUP'
    ]);

    const defaultBlockDisplayTags = new Set([
      'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'UL', 'OL', 'BLOCKQUOTE', 'PRE', 'HR'
    ]);

    const savedTextColors = new Map([
      ['#3fb950', '#3fb950'],
      ['rgb(63,185,80)', '#3fb950'],
      ['#d97745', '#d97745'],
      ['rgb(217,119,69)', '#d97745'],
      ['#f4f5f9', '#f4f5f9'],
      ['rgb(244,245,249)', '#f4f5f9'],
      ['#ffffff', '#f4f5f9'],
      ['rgb(255,255,255)', '#f4f5f9']
    ]);

    // Convert background highlights from v5.3/v5.4 to text colors.
    const legacyBackgrounds = new Map([
      ['#166534', '#3fb950'],
      ['rgb(22,101,52)', '#3fb950'],
      ['#fef3c7', '#3fb950'],
      ['rgb(254,243,199)', '#3fb950'],
      ['#fff3a3', '#3fb950'],
      ['rgb(255,243,163)', '#3fb950'],
      ['#ffeb3b', '#3fb950'],
      ['rgb(255,235,59)', '#3fb950'],
      ['#1e40af', '#d97745'],
      ['rgb(30,64,175)', '#d97745'],
      ['#7f1d1d', '#d97745'],
      ['rgb(127,29,29)', '#d97745'],
      ['#ffc7c7', '#d97745'],
      ['rgb(255,199,199)', '#d97745'],
      ['#ef4444', '#d97745'],
      ['rgb(239,68,68)', '#d97745'],
      ['#181b22', '#f4f5f9'],
      ['rgb(24,27,34)', '#f4f5f9']
    ]);

    const zeroLength = /^0(?:px|pt|em|rem)?$/i;
    const output = document.createElement('div');

    function safeLength(value, min = 0, max = 100) {
      const raw = String(value || '').trim().toLowerCase();
      if (raw === '0') return '0';

      const match = raw.match(/^(\d+(?:\.\d+)?)(px|pt|em|rem)$/);
      if (!match) return null;

      const number = Number(match[1]);
      const unit = match[2];
      const factor = { px: 1, pt: 4 / 3, em: 16, rem: 16 }[unit];
      const pixels = number * factor;

      if (!Number.isFinite(pixels) || pixels < min || pixels > max) {
        return null;
      }

      return number + unit;
    }

    function safeFontSize(value) {
      const size = safeLength(value, 6, 96);
      if (size) return size;

      const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)%$/);
      if (match) {
        const n = Number(match[1]);
        if (n >= 50 && n <= 300) return n + '%';
      }

      return null;
    }

    function copyNode(node, parent) {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.appendChild(document.createTextNode(node.nodeValue));
        return;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName.toUpperCase();
      if (blockedTags.has(tag)) return;

      if (!allowedTags.has(tag)) {
        for (const child of [...node.childNodes]) {
          copyNode(child, parent);
        }
        return;
      }

      const clean = document.createElement(
        tag === 'FONT' ? 'span' : tag.toLowerCase()
      );
      const isInline = inlineTags.has(tag);
      const style = node.style;
      const safe = [];

      const size = safeFontSize(style.fontSize);
      if (size) safe.push(`font-size:${size}`);

      const weight = style.fontWeight.trim();
      if (weight && !/^(normal|400)$/i.test(weight) &&
          /^(bold|bolder|lighter|[1-9]00)$/i.test(weight)) {
        safe.push(`font-weight:${weight}`);
      }

      const fontStyle = style.fontStyle.trim();
      if (/^(italic|oblique)$/i.test(fontStyle)) {
        safe.push(`font-style:${fontStyle}`);
      }

      const backgroundColor = style.backgroundColor
        .replace(/\s+/g, '')
        .toLowerCase();
      const textColor = String(
        style.color || node.getAttribute('color') || ''
      )
        .replace(/\s+/g, '')
        .toLowerCase();

      const migratedColor = legacyBackgrounds.get(backgroundColor);
      const allowedColor = migratedColor || savedTextColors.get(textColor);
      if (allowedColor) safe.push(`color:${allowedColor}`);

      const decoration = style.textDecorationLine.trim();
      if (/^(?:underline|line-through|overline)(?:\s+(?:underline|line-through|overline))*$/i
          .test(decoration)) {
        safe.push(`text-decoration-line:${decoration}`);
      }

      const lineHeight = style.lineHeight.trim();
      if (/^\d+(?:\.\d+)?$/.test(lineHeight)) {
        const n = Number(lineHeight);
        if (n >= 1 && n <= 3) safe.push(`line-height:${n}`);
      } else if (/^\d+(?:\.\d+)?%$/.test(lineHeight)) {
        const n = parseFloat(lineHeight);
        if (n >= 100 && n <= 300) safe.push(`line-height:${n}%`);
      } else {
        const line = safeLength(lineHeight, 8, 150);
        if (line) safe.push(`line-height:${line}`);
      }

      const spacing = [
        ['marginTop', 'margin-top'],
        ['marginRight', 'margin-right'],
        ['marginBottom', 'margin-bottom'],
        ['marginLeft', 'margin-left'],
        ['paddingTop', 'padding-top'],
        ['paddingRight', 'padding-right'],
        ['paddingBottom', 'padding-bottom'],
        ['paddingLeft', 'padding-left']
      ];

      for (const [jsProp, cssProp] of spacing) {
        const value = safeLength(style[jsProp], 0, 100);
        if (value === null) continue;

        if (zeroLength.test(value)) {
          const keepZero = !isInline && (
            cssProp === 'margin-top' ||
            cssProp === 'margin-bottom' ||
            ((tag === 'UL' || tag === 'OL') && cssProp === 'padding-left')
          );
          if (!keepZero) continue;
        }

        safe.push(`${cssProp}:${value}`);
      }

      const borderStyles = [
        ['borderTopWidth', 'borderTopStyle', 'border-top'],
        ['borderBottomWidth', 'borderBottomStyle', 'border-bottom']
      ];

      for (const [widthProp, typeProp, cssProp] of borderStyles) {
        const width = safeLength(style[widthProp], 0.5, 3);
        const type = style[typeProp].trim();

        if (width && ['solid', 'dashed', 'dotted'].includes(type)) {
          safe.push(`${cssProp}:${width} ${type} #3b414a`);
        }
      }

      const align = style.textAlign.trim().toLowerCase();
      if (/^(right|center|justify|end)$/.test(align)) {
        safe.push(`text-align:${align}`);
      }

      const indent = safeLength(style.textIndent, 0, 80);
      if (indent !== null && !zeroLength.test(indent)) {
        safe.push(`text-indent:${indent}`);
      }

      const letterSpacing = safeLength(style.letterSpacing, 0, 12);
      if (letterSpacing !== null && !zeroLength.test(letterSpacing)) {
        safe.push(`letter-spacing:${letterSpacing}`);
      }

      const display = style.display.trim().toLowerCase();
      if (/^(block|inline|inline-block|list-item)$/.test(display) &&
          !(isInline && display === 'inline') &&
          !(defaultBlockDisplayTags.has(tag) && display === 'block') &&
          !(tag === 'LI' && display === 'list-item')) {
        safe.push(`display:${display}`);
      }

      const whiteSpace = style.whiteSpace.trim().toLowerCase();
      if (/^(pre|pre-wrap|pre-line|break-spaces)$/.test(whiteSpace)) {
        safe.push(`white-space:${whiteSpace}`);
      }

      if (safe.length) {
        clean.setAttribute('style', safe.join(';'));
      }

      if (tag === 'A') {
        const href = node.getAttribute('href');
        if (href) {
          try {
            const url = new URL(href, window.location.href);
            if (['https:', 'http:', 'mailto:'].includes(url.protocol)) {
              clean.href = url.href;
              clean.target = '_blank';
              clean.rel = 'noopener noreferrer';
            }
          } catch (_) {}
        }
      }

      if (tag === 'OL') {
        const start = Number(node.getAttribute('start'));
        if (Number.isInteger(start) && start > 0 && start <= 10000) {
          clean.setAttribute('start', String(start));
        }
      }

      if (tag === 'TD' || tag === 'TH') {
        for (const attr of ['colspan', 'rowspan']) {
          const value = Number(node.getAttribute(attr));
          if (Number.isInteger(value) && value >= 1 && value <= 20) {
            clean.setAttribute(attr, String(value));
          }
        }
      }

      if (clean.tagName === 'SPAN' && !clean.attributes.length) {
        for (const child of [...node.childNodes]) {
          copyNode(child, parent);
        }
        return;
      }

      for (const child of [...node.childNodes]) {
        copyNode(child, clean);
      }

      parent.appendChild(clean);
    }

    for (const child of [...source.childNodes]) {
      copyNode(child, output);
    }

    return output.innerHTML;
  }

  function syncEditor() {
    const active = note();
    if (st.mode === 'note' && active && active.loaded) {
      active.html = sanitize($('noteEditor').innerHTML);
      active.size = active.html.length;
    }
  }

  // ==========================================
  // FOLDERS AND TABS
  // ==========================================

  function list() {
    const host = $('noteList');
    host.replaceChildren();

    function addNoteButton(n, parent) {
      const btn = document.createElement('button');
      btn.type = 'button';

      btn.className = 'note-row' +
        (st.mode === 'note' && st.current === n.id ? ' active' : '');

      btn.textContent = '▤  ' + (n.title || 'Untitled');
      btn.onclick = () => openNote(n.id);
      parent.append(btn);
    }

    for (const folder of st.folders) {
      const section = document.createElement('div');
      section.className = 'folder-section';

      const heading = document.createElement('div');
      heading.className = 'folder-heading';

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'folder-toggle';

      toggle.textContent =
        (collapsedFolders.has(folder.id) ? '▸' : '▾') +
        ' 📁 ' + folder.name;

      toggle.title = 'Mở / thu gọn folder';
      toggle.onclick = () => {
        if (collapsedFolders.has(folder.id)) {
          collapsedFolders.delete(folder.id);
        } else {
          collapsedFolders.add(folder.id);
        }
        list();
      };

      function action(symbol, title, callback) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'folder-action';
        btn.textContent = symbol;
        btn.title = title;
        btn.disabled = !canEdit();
        btn.setAttribute('aria-label', title);
        btn.onclick = callback;
        return btn;
      }

      heading.append(
        toggle,
        action('＋', 'Tạo tab trong ' + folder.name,
          () => createNote(folder.id)),
        action('✎', 'Đổi tên folder',
          () => renameFolder(folder.id)),
        action('×', 'Xóa folder',
          () => deleteFolder(folder.id))
      );

      section.append(heading);

      if (!collapsedFolders.has(folder.id)) {
        const children = document.createElement('div');
        children.className = 'folder-children';

        st.notes
          .filter(n => n.folderId === folder.id)
          .forEach(n => addNoteButton(n, children));

        section.append(children);
      }

      host.append(section);
    }

    const root = document.createElement('div');
    root.className = 'root-notes';

    const folderIds = new Set(st.folders.map(f => f.id));

    st.notes
      .filter(n => !n.folderId || !folderIds.has(n.folderId))
      .forEach(n => addNoteButton(n, root));

    host.append(root);

    $('dictionaryNav').classList.toggle(
      'active', st.mode === 'dictionary'
    );
  }

  function show(mode) {
    st.mode = mode;

    for (const id of ['emptyView', 'noteView', 'dictView']) {
      $(id).classList.add('hidden');
    }

    const target = mode === 'note' ? 'noteView' :
      mode === 'dictionary' ? 'dictView' : 'emptyView';

    $(target).classList.remove('hidden');
    list();
    closeSidebar();
  }

  function rememberLastNote(id) {
    try {
      if (id) localStorage.setItem(LAST_NOTE_KEY, id);
    } catch {
      // Ignore storage failures.
    }
  }

  function getLastNoteId() {
    try {
      return localStorage.getItem(LAST_NOTE_KEY);
    } catch {
      return null;
    }
  }

  async function ensureNoteLoaded(id) {
    const n = st.notes.find(x => x.id === id);
    if (!n) return false;

    if (n.loaded) return true;

    const cached = await localCache.readNote(id);
    if (cached && Number(cached.noteRevision) >= (Number(n.noteRevision) || 1)) {
      n.html = String(cached.html || '');
      n.loaded = true;
      return true;
    }

    if (!st.connected) {
      return false;
    }

    st.loadingNoteId = id;
    $('noteEditor').contentEditable = 'false';
    $('noteEditor').textContent = 'Đang tải nội dung tab...';

    try {
      const loaded = await cloud.loadNote(id);
      n.html = String(loaded.html || '');
      n.noteRevision = loaded.noteRevision;
      n.size = n.html.length;
      n.loaded = true;
      await localCache.writeNotes([n]);
      return true;
    } catch (e) {
      toast(e.message || 'Không tải được nội dung tab.');
      return false;
    } finally {
      if (st.loadingNoteId === id) {
        st.loadingNoteId = null;
      }
    }
  }

  async function openNote(id) {
    if (st.editDictionary &&
        !confirm('Dictionary đang ở Edit ON. Bỏ thay đổi chưa Save?')) {
      return;
    }

    const prevId = st.current;
    if (st.mode === 'note' && prevId && prevId !== id) {
      syncEditor();
      if (st.dirtyNotes.has(prevId) && canEdit()) {
        saveNow();
      }
    }

    st.editDictionary = false;

    const n = st.notes.find(x => x.id === id);
    if (!n) return;

    st.current = id;
    rememberLastNote(id);

    $('pageTitle').textContent = n.title;
    $('noteTitle').value = n.title;

    const fontSize = n.fontSize || 16;
    $('noteEditor').style.fontSize = fontSize + 'px';
    $('noteFontSize').textContent = fontSize + 'px';

    if (n.loaded) {
      $('noteEditor').innerHTML = sanitize(n.html);
      $('noteEditor').contentEditable = canEditNote() ? 'true' : 'false';
      show('note');
      return;
    }

    show('note');
    const ok = await ensureNoteLoaded(id);
    if (st.current !== id || st.mode !== 'note') return;

    if (ok) {
      $('noteEditor').innerHTML = sanitize(n.html);
      $('noteEditor').contentEditable = canEditNote() ? 'true' : 'false';
    } else {
      $('noteEditor').textContent =
        'Tab này chưa có trong bộ nhớ đệm. Hãy kết nối mạng để tải lần đầu.';
      $('noteEditor').contentEditable = 'false';
    }
  }

  function openDict() {
    if (st.editDictionary &&
        !confirm('Bỏ thay đổi Dictionary chưa Save?')) {
      return;
    }

    if (st.mode === 'note') {
      syncEditor();
      if (st.current && st.dirtyNotes.has(st.current) && canEdit()) {
        saveNow();
      }
    }

    st.editDictionary = false;
    st.dictDraft = structuredClone(st.dictionary);

    $('pageTitle').textContent = 'Dictionary';
    $('editToggle').textContent = 'Edit OFF';
    $('dictSave').disabled = true;
    $('addRow').disabled = true;

    renderDict();
    show('dictionary');
  }

  // ==========================================
  // AUTO SAVE AND LOAD (PER-NOTE + DELTA SYNC)
  // ==========================================

  function scheduleSave(delayMs = 1400) {
    if (!canEdit()) return;
    if (st.blocked) {
      status('Xung đột — cần tải lại trang');
      return;
    }
    status('Có thay đổi chưa lưu');
    clearTimeout(timer);
    timer = setTimeout(saveNow, delayMs);
  }

  function markNote(targetId = st.current) {
    if (!canEdit() || !targetId) return;
    const n = st.notes.find(x => x.id === targetId);
    if (!n || !n.loaded) return;
    st.seq++;
    n._seq = st.seq;
    st.dirtyNotes.add(targetId);
    scheduleSave(1400);
  }

  function markIndex({ immediate = false } = {}) {
    if (!canEdit()) return;
    st.seq++;
    st.indexSeq++;
    st.dirtyIndex = true;
    scheduleSave(immediate ? 200 : 1000);
  }

  function markDict() {
    if (!canEdit()) return;
    st.seq++;
    st.dictSeq++;
    st.dirtyDict = true;
    scheduleSave(0);
  }

  async function saveNow() {
    clearTimeout(timer);
    if (!canEdit() || !hasDirty()) return;

    if (st.saving) {
      timer = setTimeout(saveNow, 700);
      return;
    }

    if (st.mode === 'note' && st.current) {
      syncEditor();
    }

    st.saving = true;
    let needRemoteRefresh = false;

    try {
      while (hasDirty() && canEdit()) {
        // 1. Save structural changes (folders, tab order, titles, fontSize, deleted tabs)
        if (st.dirtyIndex) {
          const savedIndexSeq = st.indexSeq;
          const deletedIds = [...pendingDeletedNoteIds];
          status('Đang lưu danh sách tab...');

          const res = await cloud.saveIndex(
            st.folders,
            st.notes,
            st.structureRevision
          );

          if (res.indexRevision !== st.indexRevision + 1) {
            needRemoteRefresh = true;
          }

          st.structureRevision = Number(res.structureRevision) || st.structureRevision;
          st.indexRevision = Number(res.indexRevision) || st.indexRevision;
          st.globalRevision = Number(res.globalRevision) || st.globalRevision;

          if (deletedIds.length) {
            await localCache.deleteNotes(deletedIds);
            deletedIds.forEach(id => pendingDeletedNoteIds.delete(id));
          }

          await localCache.writeWorkspace(st);

          if (st.indexSeq === savedIndexSeq) {
            st.dirtyIndex = false;
          }
          continue;
        }

        // 2. Save dirty note bodies one by one
        if (st.dirtyNotes.size > 0) {
          const noteId = st.dirtyNotes.values().next().value;
          const n = st.notes.find(x => x.id === noteId);

          if (!n || !n.loaded) {
            st.dirtyNotes.delete(noteId);
            continue;
          }

          if (noteId === st.current && st.mode === 'note') {
            syncEditor();
          }

          const savedSeq = n._seq || 0;
          const htmlToSave = String(n.html || '');
          status(`Đang lưu "${(n.title || 'Tab').slice(0, 24)}"...`);

          const res = await cloud.saveNote(
            noteId,
            htmlToSave,
            n.noteRevision || 1
          );

          if (res.globalRevision !== st.globalRevision + 1) {
            needRemoteRefresh = true;
          }

          if (res.noteRevision) {
            n.noteRevision = Number(res.noteRevision);
          } else {
            n.noteRevision = (Number(n.noteRevision) || 1) + 1;
          }
          n.size = htmlToSave.length;

          st.globalRevision = Number(res.globalRevision) || st.globalRevision;
          st.indexRevision = Number(res.indexRevision) || st.indexRevision;

          await localCache.writeNotes([{
            id: n.id,
            noteRevision: n.noteRevision,
            html: htmlToSave
          }]);
          await localCache.writeWorkspace(st);

          if ((n._seq || 0) === savedSeq) {
            st.dirtyNotes.delete(noteId);
          }
          continue;
        }

        // 3. Save dictionary
        if (st.dirtyDict) {
          const savedDictSeq = st.dictSeq;
          const dictSnapshot = structuredClone(st.dictionary);
          status('Đang lưu Dictionary...');

          const res = await cloud.saveDict(dictSnapshot, st.dictRevision);

          if (res.globalRevision !== st.globalRevision + 1) {
            needRemoteRefresh = true;
          }

          st.dictRevision = Number(res.dictRevision) || st.dictRevision;
          st.globalRevision = Number(res.globalRevision) || st.globalRevision;

          await localCache.writeWorkspace(st);
          if (st.dictSeq === savedDictSeq) st.dirtyDict = false;
          continue;
        }
      }

      if (!hasDirty()) {
        status('Đã đồng bộ Google Sheets ✓');
      }
    } catch (e) {
      if (e.conflict) {
        st.blocked = true;
        enable(false);
      }

      status(e.conflict
        ? 'Xung đột dữ liệu — cần tải lại'
        : e.payloadTooLarge
          ? 'Vượt giới hạn 5 triệu Base64 — cần rút gọn dữ liệu'
          : 'Lưu thất bại — kiểm tra kết nối');

      toast(
        e.message || 'Không thể lưu dữ liệu',
        e.payloadTooLarge ? 9500 : 4200
      );
    } finally {
      st.saving = false;
      if (hasDirty() && canEdit() && !st.blocked) {
        timer = setTimeout(saveNow, 300);
      } else if (needRemoteRefresh && canEdit() && !hasDirty() && !st.editDictionary) {
        syncWithServer({ silent: true });
      }
    }
  }

  function mergeNotesMetadata(remoteNotes) {
    const oldById = new Map(st.notes.map(n => [n.id, n]));
    const removedIds = [];
    const remoteIds = new Set(remoteNotes.map(n => n.id));

    for (const old of st.notes) {
      if (!remoteIds.has(old.id)) {
        removedIds.push(old.id);
      }
    }

    st.notes = remoteNotes.map(item => {
      const prev = oldById.get(item.id);
      const rev = Number(item.noteRevision) || 1;
      if (prev && prev.loaded && Number(prev.noteRevision) === rev) {
        return {
          ...item,
          noteRevision: rev,
          html: prev.html,
          loaded: true
        };
      }
      return {
        id: item.id,
        folderId: item.folderId || null,
        title: item.title || 'Untitled',
        fontSize: Number(item.fontSize) || 16,
        noteRevision: rev,
        updatedAt: item.updatedAt || 0,
        size: Number(item.size) || 0,
        html: '',
        loaded: false
      };
    });

    return removedIds;
  }

  async function selectInitialView() {
    const preferred = getLastNoteId();
    if (st.current && st.notes.some(n => n.id === st.current)) {
      await openNote(st.current);
    } else if (preferred && st.notes.some(n => n.id === preferred)) {
      await openNote(preferred);
    } else if (st.notes.length) {
      await openNote(st.notes[0].id);
    } else {
      openDict();
    }
  }

  async function prefetchMissingNotes() {
    if (prefetchRunning || !st.connected || !st.notes.length) return;
    prefetchRunning = true;

    try {
      const cachedRevs = await localCache.readNoteRevisions();
      const missing = st.notes
        .filter(n => (cachedRevs.get(n.id) || 0) < (Number(n.noteRevision) || 1))
        .map(n => n.id);

      if (!missing.length) return;

      const total = missing.length;
      let done = 0;

      while (missing.length && st.connected && !st.blocked) {
        if (st.saving || hasDirty()) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }

        const slice = missing.slice(0, 20);
        let batch;
        try {
          batch = await cloud.loadNotesBatch(slice);
        } catch {
          break;
        }

        if (!batch.length) {
          // Single note exceeded batch limit: fetch via chunked loadNote.
          const singleId = missing.shift();
          try {
            const single = await cloud.loadNote(singleId);
            await localCache.writeNotes([single]);
            const target = st.notes.find(x => x.id === singleId);
            if (target && !st.dirtyNotes.has(singleId)) {
              target.html = single.html;
              target.noteRevision = single.noteRevision;
              target.loaded = true;
            }
            done++;
          } catch {
            // Skip for now; openNote will load it when clicked.
          }
          continue;
        }

        const fetchedSet = new Set(batch.map(b => b.id));
        for (let i = missing.length - 1; i >= 0; i--) {
          if (fetchedSet.has(missing[i])) missing.splice(i, 1);
        }

        await localCache.writeNotes(batch);
        for (const item of batch) {
          const target = st.notes.find(x => x.id === item.id);
          if (target && !st.dirtyNotes.has(item.id)) {
            target.html = item.html;
            target.noteRevision = item.noteRevision;
            target.loaded = true;
          }
        }

        done += batch.length;
        if (total > 3 && !hasDirty() && !st.saving) {
          status(`Đang đồng bộ nền ${done}/${total} tab...`);
        }
      }

      if (!hasDirty() && !st.saving && st.connected) {
        status('Đã đồng bộ Google Sheets ✓');
      }
    } finally {
      prefetchRunning = false;
    }
  }

  async function syncWithServer({ silent = false } = {}) {
    if (syncing) return;
    syncing = true;

    try {
      // 1. Instant boot from IndexedDB on first startup
      if (!st.hasCache) {
        const ws = await localCache.readWorkspace();
        if (ws && Number(ws.schemaVersion) === 2 &&
            Array.isArray(ws.notesIndex) && Array.isArray(ws.dictionary)) {
          st.hasCache = true;
          st.folders = ws.folders || [];
          st.dictionary = ws.dictionary || [];
          st.globalRevision = Number(ws.globalRevision) || 0;
          st.indexRevision = Number(ws.indexRevision) || 0;
          st.structureRevision = Number(ws.structureRevision) || 0;
          st.dictRevision = Number(ws.dictRevision) || 0;
          mergeNotesMetadata(ws.notesIndex);

          enable(false);
          await selectInitialView();
        }
      }

      if (!silent) {
        status(st.hasCache
          ? 'Đang kiểm tra đồng bộ...'
          : 'Đang kết nối cơ sở dữ liệu...');
      }

      await cloud.connect();
      const head = await cloud.meta();

      if (st.hasCache && head.globalRevision === st.globalRevision) {
        st.connected = true;
        st.blocked = false;
        enable(true);
        if (st.mode === 'note' && st.current) {
          const active = note();
          if (active && active.loaded) {
            $('noteEditor').contentEditable = canEditNote() ? 'true' : 'false';
          } else if (active && !active.loaded) {
            await openNote(st.current);
          }
        }
        status('Đã đồng bộ (bộ nhớ đệm) ✓');
        prefetchMissingNotes();
        return;
      }

      if (hasDirty() || st.editDictionary) {
        st.blocked = true;
        enable(false);
        status('Có bản mới trên server — cần tải lại');
        toast('Dữ liệu trên server đã thay đổi từ thiết bị khác.');
        return;
      }

      let removedIds = [];
      let shouldReloadCurrent = false;

      if (!st.hasCache || head.indexRevision !== st.indexRevision) {
        const idx = await cloud.loadIndex();
        st.folders = idx.folders;
        removedIds = mergeNotesMetadata(idx.notes);
        st.indexRevision = idx.indexRevision;
        st.structureRevision = idx.structureRevision;
        shouldReloadCurrent = true;
      }

      if (!st.hasCache || head.dictRevision !== st.dictRevision) {
        const dictRes = await cloud.loadDict();
        st.dictionary = dictRes.dictionary;
        st.dictRevision = dictRes.dictRevision;
        if (st.mode === 'dictionary') {
          st.dictDraft = structuredClone(st.dictionary);
          renderDict();
        }
      }

      st.globalRevision = head.globalRevision;
      st.hasCache = true;
      st.connected = true;
      st.blocked = false;

      if (removedIds.length) {
        await localCache.deleteNotes(removedIds);
      }
      await localCache.writeWorkspace(st);

      enable(true);

      if (shouldReloadCurrent || st.mode === 'empty') {
        await selectInitialView();
      } else if (st.mode === 'note' && st.current) {
        const active = note();
        $('noteEditor').contentEditable =
          (active && active.loaded && canEditNote()) ? 'true' : 'false';
      }

      status('Đã đồng bộ Google Sheets ✓');
      if (silent) {
        toast('Đã cập nhật dữ liệu mới từ Google Sheets.');
      }

      prefetchMissingNotes();
    } catch (e) {
      if (st.hasCache) {
        st.connected = false;
        enable(false);
        status(e.schemaMismatch
          ? 'Backend Code.gs chưa lên v7.0 — chỉ đọc'
          : 'Đang ngoại tuyến — chỉ đọc từ bộ nhớ đệm');
        if (!silent) {
          toast(
            e.schemaMismatch
              ? e.message
              : 'Không kết nối được server. Đang xem bản lưu tạm (chỉ đọc).',
            e.schemaMismatch ? 9500 : 4200
          );
        }
      } else {
        status('Không tải được dữ liệu');
        toast(e.message || 'Lỗi kết nối', e.schemaMismatch ? 9500 : 4200);
      }
    } finally {
      syncing = false;
    }
  }

  async function connect() {
    await syncWithServer({ silent: false });
  }

  // ==========================================
  // EXPORT JSON BACKUP
  // ==========================================

  async function exportBackup() {
    if (!st.hasCache && !st.connected) {
      return toast('Chưa có dữ liệu để xuất.');
    }

    syncEditor();
    status('Đang chuẩn bị bản sao lưu JSON...');

    try {
      const cachedNotes = await localCache.readAllNotes();
      const cachedMap = new Map(cachedNotes.map(n => [n.id, n]));
      const missingIds = [];

      for (const n of st.notes) {
        if (!n.loaded && !cachedMap.has(n.id)) {
          missingIds.push(n.id);
        }
      }

      if (missingIds.length && st.connected) {
        while (missingIds.length) {
          const slice = missingIds.slice(0, 20);
          const batch = await cloud.loadNotesBatch(slice);
          if (!batch.length) {
            const singleId = missingIds.shift();
            const single = await cloud.loadNote(singleId);
            cachedMap.set(single.id, single);
            await localCache.writeNotes([single]);
            continue;
          }
          const fetched = new Set(batch.map(b => b.id));
          for (let i = missingIds.length - 1; i >= 0; i--) {
            if (fetched.has(missingIds[i])) missingIds.splice(i, 1);
          }
          for (const item of batch) cachedMap.set(item.id, item);
          await localCache.writeNotes(batch);
        }
      }

      const fullNotes = st.notes.map(n => {
        const html = n.loaded
          ? n.html
          : (cachedMap.get(n.id)?.html || '');
        return {
          id: n.id,
          folderId: n.folderId || null,
          title: n.title,
          fontSize: n.fontSize || 16,
          html
        };
      });

      const backup = {
        app: 'Good Docs',
        version: '7.1',
        exportedAt: new Date().toISOString(),
        folders: st.folders,
        notes: fullNotes,
        dictionary: st.dictionary
      };

      const blob = new Blob(
        [JSON.stringify(backup, null, 2)],
        { type: 'application/json;charset=utf-8' }
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `good-docs-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      status(st.connected
        ? 'Đã đồng bộ Google Sheets ✓'
        : 'Đang ngoại tuyến — chỉ đọc từ bộ nhớ đệm');
      toast('Đã tải xuống file sao lưu JSON.');
    } catch (e) {
      toast(e.message || 'Xuất sao lưu thất bại.');
    }
  }

  // ==========================================
  // FOLDER MANAGEMENT
  // ==========================================

  function createFolder() {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    if (st.folders.length >= 200)
      return toast('Tối đa 200 folder.');

    const raw = prompt('Tên folder mới:', 'English');
    if (raw === null) return;

    const name = raw.trim().slice(0, 100);
    if (!name) return toast('Tên folder không được trống.');

    const folder = { id: uid(), name };
    st.folders.unshift(folder);
    collapsedFolders.delete(folder.id);

    list();
    markIndex({ immediate: true });
  }

  function renameFolder(id) {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    const folder = st.folders.find(f => f.id === id);
    if (!folder) return;

    const raw = prompt('Đổi tên folder:', folder.name);
    if (raw === null) return;

    const name = raw.trim().slice(0, 100);
    if (!name) return toast('Tên folder không được trống.');

    folder.name = name;
    list();
    markIndex({ immediate: true });
  }

  function deleteFolder(id) {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    const folder = st.folders.find(f => f.id === id);
    if (!folder) return;

    if (!confirm(
      `Xóa folder “${folder.name}”? Các tab bên trong sẽ được giữ lại.`
    )) return;

    st.notes.forEach(n => {
      if (n.folderId === id) n.folderId = null;
    });

    st.folders = st.folders.filter(f => f.id !== id);
    collapsedFolders.delete(id);

    list();
    markIndex({ immediate: true });
  }

  // ==========================================
  // NOTES
  // ==========================================

  function createNote(folderId = null) {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    if (st.notes.length >= 2000)
      return toast('Tối đa 2.000 ghi chú.');

    if (folderId && !st.folders.some(f => f.id === folderId)) return;

    if (st.editDictionary &&
        !confirm('Bỏ thay đổi Dictionary chưa Save?')) return;

    const title = prompt('Tên tab mới:', 'Ghi chú mới');
    if (title === null) return;

    syncEditor();

    const n = {
      id: uid(),
      folderId,
      title: title.trim().slice(0, 160) || 'Ghi chú mới',
      html: '',
      fontSize: 16,
      noteRevision: 1,
      updatedAt: Date.now(),
      size: 0,
      loaded: true
    };

    st.notes.unshift(n);
    if (folderId) collapsedFolders.delete(folderId);

    localCache.writeNotes([n]);
    openNote(n.id);
    markIndex({ immediate: true });
  }

  function toggleNoteEdit() {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    if (st.editNote) {
      syncEditor();
      if (hasDirty()) saveNow();
      st.editNote = false;
      enable(true);
      toast('Đã tắt chế độ chỉnh sửa (Edit OFF).');
      return;
    }

    st.editNote = true;
    enable(true);
    const active = note();
    if (active && active.loaded) {
      $('noteEditor').focus({ preventScroll: true });
    }
  }

  function deleteNote() {
    const n = note();
    if (!n || !canEditNote()) return;

    if (!confirm(`Xóa tab “${n.title}”?`)) return;

    st.dirtyNotes.delete(n.id);
    pendingDeletedNoteIds.add(n.id);
    st.notes = st.notes.filter(x => x.id !== n.id);
    st.current = null;
    st.mode = 'empty';

    if (st.notes.length) openNote(st.notes[0].id);
    else openDict();

    markIndex({ immediate: true });
  }

  function renameNote() {
    const n = note();
    if (!n || !canEditNote()) return;

    const raw = prompt('Đổi tên tab:', n.title);
    if (raw === null) return;

    const title = raw.trim().slice(0, 160);
    if (!title) return toast('Tên tab không được để trống.');

    n.title = title;
    $('noteTitle').value = title;
    $('pageTitle').textContent = title;
    list();
    markIndex({ immediate: true });
  }

  function formatNoteText(command) {
    const active = note();
    if (st.mode !== 'note' || !canEditNote() || !active?.loaded) return;
    $('noteEditor').focus({ preventScroll: true });
    if (!document.execCommand(command, false)) return;
    syncEditor();
    markNote();
  }

  function colorNoteText(color) {
    const active = note();
    if (st.mode !== 'note' || !canEditNote() || !active?.loaded) return;

    const editor = $('noteEditor');
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed ||
        !editor.contains(selection.anchorNode) ||
        !editor.contains(selection.focusNode)) {
      return toast('Hãy bôi đen từ hoặc đoạn cần đổi màu chữ.');
    }

    editor.focus({ preventScroll: true });
    document.execCommand('styleWithCSS', false, true);
    if (!document.execCommand('foreColor', false, color)) {
      return toast('Không thể đổi màu chữ cho vùng đã chọn.');
    }

    if (selection.rangeCount) selection.collapseToEnd();
    syncEditor();
    markNote();
  }

  function fontNote(step) {
    const n = note();
    if (!n || !canEditNote()) return;

    n.fontSize = Math.min(32, Math.max(12, (n.fontSize || 16) + step));
    $('noteEditor').style.fontSize = n.fontSize + 'px';
    $('noteFontSize').textContent = n.fontSize + 'px';
    markIndex();
  }

  // ==========================================
  // DICTIONARY
  // ==========================================

  function renderDict() {
    const host = $('dictBody');
    host.replaceChildren();

    const q = $('searchWord').value.trim().toLocaleLowerCase();
    const words = st.editDictionary ? st.dictDraft : st.dictionary;
    let count = 0;

    for (const w of words) {
      if (q && !`${w.english} ${w.vietnamese}`
          .toLocaleLowerCase().includes(q)) continue;

      count++;
      const tr = document.createElement('tr');

      for (const key of ['english', 'vietnamese']) {
        const td = document.createElement('td');
        const div = document.createElement('div');

        div.textContent = w[key] || '';
        div.contentEditable = st.editDictionary ? 'true' : 'false';
        div.style.fontSize = st.dictFont + 'px';
        div.style.fontWeight = w[key + 'Bold'] ? '700' : '400';
        div.dataset.id = w.id;
        div.dataset.key = key;

        div.addEventListener('focus', () => {
          selectedDictCell = { id: w.id, key };
        });

        div.addEventListener('input', () => {
          w[key] = div.innerText;
        });

        div.addEventListener('paste', e => {
          if (!st.editDictionary) return;
          e.preventDefault();
          document.execCommand(
            'insertText', false,
            e.clipboardData.getData('text/plain')
          );
        });

        td.append(div);
        tr.append(td);
      }

      const action = document.createElement('td');
      if (st.editDictionary) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'remove-word';
        btn.textContent = '✕';
        btn.title = 'Xóa hàng';

        btn.onclick = () => {
          st.dictDraft = st.dictDraft.filter(x => x.id !== w.id);
          renderDict();
        };

        action.append(btn);
      }

      tr.append(action);
      host.append(tr);
    }

    $('dictCount').textContent = count + ' từ';
    $('dictFontSize').textContent = st.dictFont + 'px';
  }

  function toggleEdit() {
    if (!canEdit()) return toast('Chưa thể chỉnh sửa dữ liệu.');

    if (st.editDictionary &&
        !confirm('Tắt Edit sẽ bỏ thay đổi chưa Save. Tiếp tục?')) {
      return;
    }

    st.editDictionary = !st.editDictionary;
    st.dictDraft = structuredClone(st.dictionary);

    $('editToggle').textContent = st.editDictionary ? 'Edit ON' : 'Edit OFF';
    $('dictSave').disabled = !st.editDictionary;
    $('addRow').disabled = !st.editDictionary;
    selectedDictCell = null;

    renderDict();
  }

  function addRow() {
    if (!st.editDictionary) return;

    st.dictDraft.unshift({
      id: uid(),
      english: '',
      vietnamese: '',
      englishBold: false,
      vietnameseBold: false
    });

    $('searchWord').value = '';
    renderDict();

    $('dictBody').querySelector('[contenteditable="true"]')?.focus();
  }

  function saveDictionary() {
    if (!st.editDictionary || !canEdit()) return;

    if (st.dictDraft.length > 5000)
      return toast('Dictionary tối đa 5.000 từ.');

    st.dictionary = st.dictDraft.map(w => ({
      id: w.id,
      english: String(w.english || '').trim(),
      vietnamese: String(w.vietnamese || '').trim(),
      englishBold: !!w.englishBold,
      vietnameseBold: !!w.vietnameseBold
    })).filter(w => w.english || w.vietnamese);

    st.editDictionary = false;
    st.dictDraft = structuredClone(st.dictionary);

    $('editToggle').textContent = 'Edit OFF';
    $('dictSave').disabled = true;
    $('addRow').disabled = true;

    renderDict();
    markDict();
  }

  function dictFont(step) {
    st.dictFont = Math.min(32, Math.max(12, st.dictFont + step));
    renderDict();
  }

  function dictBold() {
    if (!st.editDictionary)
      return toast('Bật Edit ON trước khi chỉnh sửa.');

    if (!selectedDictCell)
      return toast('Chọn một ô English hoặc Tiếng Việt.');

    const w = st.dictDraft.find(x => x.id === selectedDictCell.id);
    if (!w) return;

    const key = selectedDictCell.key + 'Bold';
    w[key] = !w[key];

    renderDict();
    toast('Đã đổi kiểu chữ. Nhấn Save để lưu.');
  }

  // ==========================================
  // ADD TO DICTIONARY
  // ==========================================

  function hideContext() {
    $('contextMenu').classList.add('hidden');
  }

  function openWordModal(text) {
    selectedWord = String(text || '').trim().slice(0, 250);
    $('modalEnglish').value = selectedWord;
    $('modalVietnamese').value = '';
    $('wordModal').classList.remove('hidden');
    $('modalVietnamese').focus();
  }

  function addWordModal() {
    const english = $('modalEnglish').value.trim();
    const vietnamese = $('modalVietnamese').value.trim();

    if (!english || !vietnamese)
      return toast('Hãy điền tiếng Anh và nghĩa tiếng Việt.');

    if (!canEdit())
      return toast('Chưa thể lưu dữ liệu.');

    if (st.editDictionary)
      return toast('Hãy Save hoặc tắt Edit trước khi thêm từ.');

    if (st.dictionary.length >= 5000)
      return toast('Dictionary đã đạt 5.000 từ.');

    st.dictionary.unshift({
      id: uid(),
      english,
      vietnamese,
      englishBold: false,
      vietnameseBold: false
    });

    $('wordModal').classList.add('hidden');
    if (st.mode === 'dictionary') renderDict();

    markDict();
    toast('Đã thêm từ vào Dictionary.');
  }

  // ==========================================
  // PASTE RICH HTML
  // ==========================================

  function pasteRichText(e) {
    const active = note();
    if (!canEditNote() || !active?.loaded) return;

    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const html = clipboard.getData('text/html');
    const text = clipboard.getData('text/plain');

    e.preventDefault();

    const editor = $('noteEditor');
    editor.focus();

    if (html && html.trim()) {
      document.execCommand('insertHTML', false, sanitize(html));
    } else {
      document.execCommand('insertText', false, text);
    }

    syncEditor();
    markNote();
  }

  // ==========================================
  // EVENT BINDINGS
  // ==========================================

  function bind() {
    $('newNote').onclick = () => createNote(null);
    $('newFolder').onclick = createFolder;
    $('noteEditToggle').onclick = toggleNoteEdit;
    $('renameNote').onclick = renameNote;
    $('deleteNote').onclick = deleteNote;
    $('exportBackup').onclick = exportBackup;

    $('dictionaryNav').onclick = openDict;

    $('openSidebar').onclick = () => {
      $('sidebar').classList.add('open');
    };

    $('closeSidebar').onclick = closeSidebar;

    $('noteTitle').oninput = () => {
      const n = note();
      if (!n || !canEditNote()) return;

      n.title = $('noteTitle').value.slice(0, 160);
      $('pageTitle').textContent = n.title;
      list();
      markIndex();
    };

    $('noteEditor').addEventListener('input', () => {
      const active = note();
      if (!canEditNote() || !active?.loaded) return;
      syncEditor();
      markNote();
    });

    $('noteEditor').addEventListener('paste', pasteRichText);

    $('noteBold').onclick = () => formatNoteText('bold');
    $('noteItalic').onclick = () => formatNoteText('italic');
    $('noteUnderline').onclick = () => formatNoteText('underline');
    $('noteIncrease').onclick = () => fontNote(2);
    $('noteDecrease').onclick = () => fontNote(-2);
    $('noteTextGreen').onclick = () => colorNoteText('#3fb950');
    $('noteTextOrange').onclick = () => colorNoteText('#d97745');
    $('noteTextReset').onclick = () => colorNoteText('#f4f5f9');

    for (const id of [
      'noteBold',
      'noteItalic',
      'noteUnderline',
      'noteTextGreen',
      'noteTextOrange',
      'noteTextReset'
    ]) {
      $(id).addEventListener('mousedown', e => e.preventDefault());
    }

    $('editToggle').onclick = toggleEdit;
    $('addRow').onclick = addRow;
    $('dictSave').onclick = saveDictionary;
    $('dictIncrease').onclick = () => dictFont(2);
    $('dictDecrease').onclick = () => dictFont(-2);
    $('dictBold').onclick = dictBold;
    $('searchWord').oninput = renderDict;

    $('noteEditor').addEventListener('contextmenu', e => {
      if (!canEdit()) return;
      const selection = window.getSelection();
      const text = selection?.toString().trim();

      if (
        !text ||
        text.length > 250 ||
        !$('noteEditor').contains(selection.anchorNode) ||
        !$('noteEditor').contains(selection.focusNode)
      ) return;

      selectedWord = text;
      e.preventDefault();

      const menu = $('contextMenu');
      menu.style.left = Math.max(8, Math.min(e.clientX, innerWidth - 220)) + 'px';
      menu.style.top = Math.max(8, Math.min(e.clientY, innerHeight - 55)) + 'px';
      menu.classList.remove('hidden');
    });

    $('contextAdd').onclick = () => {
      hideContext();
      openWordModal(selectedWord);
    };

    document.addEventListener('click', e => {
      if (!$('contextMenu').contains(e.target)) {
        hideContext();
      }
    });

    $('cancelWord').onclick = () => {
      $('wordModal').classList.add('hidden');
    };

    $('confirmWord').onclick = addWordModal;

    $('wordModal').onclick = e => {
      if (e.target === $('wordModal')) {
        $('wordModal').classList.add('hidden');
      }
    };

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        $('wordModal').classList.add('hidden');
        hideContext();
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveNow();
      }
    });

    window.addEventListener('beforeunload', e => {
      if (hasDirty()) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (hasDirty() && canEdit()) saveNow();
        return;
      }

      if (document.visibilityState === 'visible') {
        if (!st.connected) {
          syncWithServer({ silent: false });
        } else if (hasDirty() && canEdit() && !st.saving) {
          saveNow();
        } else if (!hasDirty() && !st.saving &&
                   !st.blocked && !st.editDictionary) {
          syncWithServer({ silent: true });
        }
      }
    });

    window.addEventListener('online', () => {
      if (!st.connected) {
        syncWithServer({ silent: false });
      } else if (hasDirty() && canEdit() && !st.saving) {
        saveNow();
      }
    });
  }

  // ==========================================
  // INITIALIZATION
  // ==========================================

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', {
        updateViaCache: 'none'
      }).catch(() => {});
    });
  }

  bind();
  enable(false);
  status('Đang tải dữ liệu...');
  connect();
})();
