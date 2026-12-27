/**
 * Good Docs v7.0 – PUBLIC API (Per-Note Storage + Safe v1->v2 Auto-Migration)
 * Bind script to your Good Docs Database spreadsheet (Extensions > Apps Script).
 * Deploy as Web app / Execute as Me / Who has access Anyone.
 * NO authentication is performed. Do not store private data.
 */

const GD_CHUNK = 30000;
const GD_SCHEMA_VERSION = 2;
const GD_MAX_NOTES = 2000;
const GD_MAX_DICT = 5000;
const GD_MAX_NOTE_B64 = 5000000;
const GD_MAX_INDEX_B64 = 2000000;
const GD_MAX_DICT_B64 = 3000000;
const GD_BATCH_CHAR_LIMIT = 140000;

const GD_V1_TABS = ['Settings', 'Data_A', 'Data_B', 'Dictionary_A', 'Dictionary_B'];
const GD_V2_TABS = ['V2_Meta', 'V2_Index', 'V2_Notes', 'V2_Dict_Data', 'V2_Dict'];

function gdSpreadsheet_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function gdSheet_(name) {
  const ss = gdSpreadsheet_();
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  return sheet;
}

function gdCell_(value) {
  const text = String(value == null ? '' : value);
  return /^[\s]*[=+\-@]/.test(text) ? "'" + text : text;
}

function gdUtf8ToB64_(text) {
  return Utilities.base64Encode(Utilities.newBlob(String(text || ''), 'text/plain', 'data.txt').getBytes());
}

function gdB64ToUtf8_(b64) {
  if (!b64) return '';
  return Utilities.newBlob(Utilities.base64Decode(b64)).getDataAsString('UTF-8');
}

function gdSplitChunks_(text) {
  const str = String(text || '');
  if (!str) return [''];
  return str.match(new RegExp('.{1,' + GD_CHUNK + '}', 'g')) || [''];
}

function gdReadChunks_(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return '';
  return sheet.getRange(2, 1, lastRow - 1, 1)
    .getValues()
    .map(r => String(r[0] == null ? '' : r[0]))
    .join('');
}

function gdReadChunkAt_(sheet, chunkIndex) {
  const lastRow = sheet.getLastRow();
  const totalChunks = Math.max(0, lastRow - 1);
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    return { totalChunks, data: '' };
  }
  const data = String(sheet.getRange(chunkIndex + 2, 1).getValue() || '');
  return { totalChunks, data };
}

function gdWriteChunks_(sheet, b64) {
  const blocks = b64 ? (b64.match(new RegExp('.{1,' + GD_CHUNK + '}', 'g')) || []) : [];
  sheet.clearContents();
  sheet.getRange(1, 1).setValue('data');
  if (blocks.length) {
    sheet.getRange(2, 1, blocks.length, 1).setValues(blocks.map(s => [s]));
  }
  const readBack = blocks.length
    ? sheet.getRange(2, 1, blocks.length, 1).getValues().map(r => String(r[0] || '')).join('')
    : '';
  if (readBack !== b64) {
    throw Error('Snapshot verification failed');
  }
  return blocks.length;
}

function gdV1Head_() {
  const ss = gdSpreadsheet_();
  const settings = ss.getSheetByName('Settings');
  if (!settings || settings.getRange('A1').getValue() !== 'revision') {
    return { revision: 0, slot: 'A', chunks: 0, lastRequestId: '' };
  }
  const row = settings.getRange('A2:D2').getValues()[0];
  return {
    revision: Number(row[0]) || 0,
    slot: row[1] === 'B' ? 'B' : 'A',
    chunks: Number(row[2]) || 0,
    lastRequestId: String(row[3] || '')
  };
}

function gdReadV2MetaRaw_() {
  const sheet = gdSpreadsheet_().getSheetByName('V2_Meta');
  if (!sheet || sheet.getLastRow() < 2) return null;
  const row = sheet.getRange('A2:H2').getValues()[0];
  if (Number(row[0]) !== GD_SCHEMA_VERSION) return null;
  return {
    schemaVersion: GD_SCHEMA_VERSION,
    globalRevision: Number(row[1]) || 0,
    indexRevision: Number(row[2]) || 0,
    structureRevision: Number(row[3]) || 0,
    dictRevision: Number(row[4]) || 0,
    lastRequestId: String(row[5] || ''),
    migratedFromV1Rev: Number(row[6]) || 0,
    updatedAt: String(row[7] || '')
  };
}

function gdWriteV2Meta_(meta) {
  const sheet = gdSheet_('V2_Meta');
  if (sheet.getRange('A1').getValue() !== 'schemaVersion') {
    sheet.getRange('A1:H1').setValues([[
      'schemaVersion',
      'globalRevision',
      'indexRevision',
      'structureRevision',
      'dictRevision',
      'lastRequestId',
      'migratedFromV1Rev',
      'updatedAt'
    ]]);
  }
  sheet.getRange('A2:H2').setValues([[
    GD_SCHEMA_VERSION,
    meta.globalRevision,
    meta.indexRevision,
    meta.structureRevision,
    meta.dictRevision,
    meta.lastRequestId || '',
    meta.migratedFromV1Rev || 0,
    new Date().toISOString()
  ]]);
}

function gdWriteV2Dict_(dictionary) {
  const list = Array.isArray(dictionary) ? dictionary : [];
  if (list.length > GD_MAX_DICT) throw Error('Dictionary tối đa ' + GD_MAX_DICT + ' từ.');
  list.forEach(w => {
    if (String(w.english || '').length > 1000 || String(w.vietnamese || '').length > 10000) {
      throw Error('Dictionary entry too long');
    }
  });

  const b64 = gdUtf8ToB64_(JSON.stringify(list));
  if (b64.length > GD_MAX_DICT_B64) throw Error('Dictionary vượt giới hạn lưu trữ.');
  gdWriteChunks_(gdSheet_('V2_Dict_Data'), b64);

  const dictSheet = gdSheet_('V2_Dict');
  dictSheet.clearContents();
  dictSheet.getRange(1, 1, 1, 5).setValues([['English', 'Tiếng Việt', 'id', 'EnglishBold', 'VietnameseBold']]);
  const rows = list.map(w => [
    gdCell_(w.english),
    gdCell_(w.vietnamese),
    String(w.id || ''),
    !!w.englishBold,
    !!w.vietnameseBold
  ]);
  if (rows.length) dictSheet.getRange(2, 1, rows.length, 5).setValues(rows);
}

function gdEnsureV2_() {
  const existing = gdReadV2MetaRaw_();
  if (existing) return existing;

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw Error('Server is busy; try again.');
  try {
    const again = gdReadV2MetaRaw_();
    if (again) return again;

    GD_V2_TABS.forEach(gdSheet_);

    const v1Head = gdV1Head_();
    let v1State = { notes: [], folders: [], dictionary: [] };
    if (v1Head.chunks > 0) {
      const dataSheet = gdSpreadsheet_().getSheetByName('Data_' + v1Head.slot);
      if (dataSheet) {
        const rawB64 = gdReadChunks_(dataSheet);
        if (rawB64) {
          const parsed = JSON.parse(gdB64ToUtf8_(rawB64));
          if (parsed && Array.isArray(parsed.notes) && Array.isArray(parsed.dictionary)) {
            v1State = {
              notes: parsed.notes,
              folders: Array.isArray(parsed.folders) ? parsed.folders : [],
              dictionary: parsed.dictionary
            };
          }
        }
      }
    }

    const now = Date.now();
    const notesIndex = [];
    const noteRows = [];

    for (let i = 0; i < v1State.notes.length; i++) {
      const n = v1State.notes[i] || {};
      const id = String(n.id || ('migrated_' + i));
      const html = String(n.html || '');
      const fontSize = Number(n.fontSize) || 16;
      notesIndex.push({
        id,
        folderId: n.folderId ? String(n.folderId) : null,
        title: String(n.title || 'Untitled').slice(0, 160),
        fontSize: Math.min(32, Math.max(12, fontSize)),
        noteRevision: 1,
        updatedAt: now,
        size: html.length
      });

      const htmlB64 = gdUtf8ToB64_(html);
      const chunks = gdSplitChunks_(htmlB64);
      for (let c = 0; c < chunks.length; c++) {
        noteRows.push([id, 1, c, chunks.length, chunks[c]]);
      }
    }

    const indexObj = {
      folders: v1State.folders.map(f => ({
        id: String(f.id || ''),
        name: String(f.name || '').slice(0, 100)
      })).filter(f => f.id && f.name),
      notes: notesIndex
    };

    const indexB64 = gdUtf8ToB64_(JSON.stringify(indexObj));
    gdWriteChunks_(gdSheet_('V2_Index'), indexB64);

    const notesSheet = gdSheet_('V2_Notes');
    notesSheet.clearContents();
    notesSheet.getRange(1, 1, 1, 5).setValues([['noteId', 'noteRevision', 'chunkIndex', 'totalChunks', 'data']]);
    if (noteRows.length) {
      notesSheet.getRange(2, 1, noteRows.length, 5).setValues(noteRows);
    }

    gdWriteV2Dict_(v1State.dictionary);

    const baseRev = v1Head.chunks > 0 ? Math.max(1, v1Head.revision) : 0;
    const meta = {
      schemaVersion: GD_SCHEMA_VERSION,
      globalRevision: baseRev,
      indexRevision: baseRev,
      structureRevision: baseRev,
      dictRevision: baseRev,
      lastRequestId: v1Head.chunks > 0 ? 'migrated_v1_' + v1Head.revision : '',
      migratedFromV1Rev: v1Head.revision
    };
    gdWriteV2Meta_(meta);
    SpreadsheetApp.flush();
    return gdReadV2MetaRaw_();
  } finally {
    lock.releaseLock();
  }
}

function gdInit_() {
  GD_V1_TABS.forEach(gdSheet_);
  const settings = gdSheet_('Settings');
  if (settings.getRange('A1').getValue() !== 'revision') {
    settings.getRange('A1:D2').setValues([
      ['revision', 'slot', 'chunks', 'lastRequestId'],
      [0, 'A', 0, '']
    ]);
  }
  return gdEnsureV2_();
}

function gdReadIndexObj_() {
  const b64 = gdReadChunks_(gdSheet_('V2_Index'));
  if (!b64) return { folders: [], notes: [] };
  const obj = JSON.parse(gdB64ToUtf8_(b64));
  return {
    folders: Array.isArray(obj.folders) ? obj.folders : [],
    notes: Array.isArray(obj.notes) ? obj.notes : []
  };
}

function gdReadNoteRowMatches_(noteId) {
  const sheet = gdSheet_('V2_Notes');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  const rows = [];
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '') === noteId) {
      rows.push(i + 2);
    }
  }
  return rows;
}

function gdReadNoteChunk_(noteId, chunkIndex) {
  const sheet = gdSheet_('V2_Notes');
  const rowNums = gdReadNoteRowMatches_(noteId);
  if (!rowNums.length) return null;

  const first = rowNums[0];
  const last = rowNums[rowNums.length - 1];
  let matched;
  if (last - first + 1 === rowNums.length) {
    matched = sheet.getRange(first, 1, rowNums.length, 5).getValues();
  } else {
    matched = rowNums.map(r => sheet.getRange(r, 1, 1, 5).getValues()[0]);
  }

  matched.sort((a, b) => (Number(a[2]) || 0) - (Number(b[2]) || 0));
  const totalChunks = matched.length;
  const noteRevision = Number(matched[0][1]) || 0;
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw Error('Invalid note chunk index');
  }

  return {
    id: noteId,
    noteRevision,
    chunk: chunkIndex,
    totalChunks,
    data: String(matched[chunkIndex][4] || '')
  };
}

function gdUpsertNoteRows_(noteId, noteRevision, htmlB64) {
  const sheet = gdSheet_('V2_Notes');
  if (sheet.getRange('A1').getValue() !== 'noteId') {
    sheet.getRange(1, 1, 1, 5).setValues([['noteId', 'noteRevision', 'chunkIndex', 'totalChunks', 'data']]);
  }

  const blocks = gdSplitChunks_(htmlB64);
  const newRows = blocks.map((chunk, idx) => [noteId, noteRevision, idx, blocks.length, chunk]);
  const existing = gdReadNoteRowMatches_(noteId);

  const isContiguous = existing.length > 0 &&
    (existing[existing.length - 1] - existing[0] + 1 === existing.length);

  if (existing.length === newRows.length && isContiguous) {
    sheet.getRange(existing[0], 1, newRows.length, 5).setValues(newRows);
    return;
  }

  for (let i = existing.length - 1; i >= 0; i--) {
    sheet.deleteRow(existing[i]);
  }
  const insertAt = Math.max(2, sheet.getLastRow() + 1);
  sheet.getRange(insertAt, 1, newRows.length, 5).setValues(newRows);
}

function gdDeleteNotesRows_(deletedSet) {
  if (!deletedSet.size) return;
  const sheet = gdSheet_('V2_Notes');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--) {
    if (deletedSet.has(String(ids[i][0] || ''))) {
      sheet.deleteRow(i + 2);
    }
  }
}

function gdReply_(callback, result) {
  if (!/^GoodDocsCallbacks\.[A-Za-z_][A-Za-z0-9_]{0,70}$/.test(callback || '')) {
    return ContentService.createTextOutput('Invalid callback').setMimeType(ContentService.MimeType.TEXT);
  }
  const json = JSON.stringify(result)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return ContentService.createTextOutput(callback + '(' + json + ');')
    .setMimeType(ContentService.MimeType.JAVASCRIPT);
}

function doGet(e) {
  const params = (e && e.parameter) || {};
  try {
    const action = params.action || '';
    const meta = gdEnsureV2_();

    if (action === 'meta') {
      return gdReply_(params.callback, { ok: true, meta });
    }

    if (action === 'index') {
      const chunkIndex = Number(params.chunk || 0);
      const res = gdReadChunkAt_(gdSheet_('V2_Index'), chunkIndex);
      const latest = gdReadV2MetaRaw_() || meta;
      return gdReply_(params.callback, {
        ok: true,
        indexRevision: latest.indexRevision,
        structureRevision: latest.structureRevision,
        chunk: chunkIndex,
        totalChunks: res.totalChunks,
        data: res.data
      });
    }

    if (action === 'dict') {
      const chunkIndex = Number(params.chunk || 0);
      const res = gdReadChunkAt_(gdSheet_('V2_Dict_Data'), chunkIndex);
      const latest = gdReadV2MetaRaw_() || meta;
      return gdReply_(params.callback, {
        ok: true,
        dictRevision: latest.dictRevision,
        chunk: chunkIndex,
        totalChunks: res.totalChunks,
        data: res.data
      });
    }

    if (action === 'note') {
      const noteId = String(params.id || '');
      if (!noteId) throw Error('Missing note id');
      const chunkIndex = Number(params.chunk || 0);
      const res = gdReadNoteChunk_(noteId, chunkIndex);
      if (!res) throw Error('Không tìm thấy ghi chú: ' + noteId);
      return gdReply_(params.callback, Object.assign({ ok: true }, res));
    }

    if (action === 'notes_batch') {
      const rawIds = String(params.ids || '');
      const wanted = rawIds.split(',').map(s => s.trim()).filter(Boolean).slice(0, 60);
      const wantedSet = new Set(wanted);
      const sheet = gdSheet_('V2_Notes');
      const lastRow = sheet.getLastRow();
      const map = new Map();

      if (lastRow >= 2 && wantedSet.size) {
        const values = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
        for (let i = 0; i < values.length; i++) {
          const r = values[i];
          const id = String(r[0] || '');
          if (!wantedSet.has(id)) continue;
          if (!map.has(id)) map.set(id, []);
          map.get(id).push({
            rev: Number(r[1]) || 0,
            idx: Number(r[2]) || 0,
            total: Number(r[3]) || 1,
            data: String(r[4] || '')
          });
        }
      }

      const items = [];
      let totalChars = 0;
      for (let i = 0; i < wanted.length; i++) {
        const id = wanted[i];
        const parts = map.get(id);
        if (!parts || !parts.length) {
          items.push({ id, noteRevision: 1, htmlB64: '' });
          continue;
        }
        parts.sort((a, b) => a.idx - b.idx);
        const joined = parts.map(p => p.data).join('');
        if (items.length > 0 && totalChars + joined.length > GD_BATCH_CHAR_LIMIT) {
          break;
        }
        totalChars += joined.length;
        items.push({ id, noteRevision: parts[0].rev, htmlB64: joined });
        if (totalChars >= GD_BATCH_CHAR_LIMIT) break;
      }

      return gdReply_(params.callback, { ok: true, notes: items });
    }

    if (action === 'receipt') {
      const id = String(params.id || '');
      if (!/^[A-Za-z0-9_-]{8,100}$/.test(id)) throw Error('Invalid request ID');
      const cached = CacheService.getScriptCache().get('r_' + id);
      if (cached) return gdReply_(params.callback, JSON.parse(cached));
      const latest = gdReadV2MetaRaw_() || meta;
      return gdReply_(
        params.callback,
        latest.lastRequestId === id
          ? {
              ok: true,
              globalRevision: latest.globalRevision,
              indexRevision: latest.indexRevision,
              structureRevision: latest.structureRevision,
              dictRevision: latest.dictRevision
            }
          : { ok: false, pending: true }
      );
    }

    return gdReply_(params.callback, { ok: false, error: 'Unsupported action' });
  } catch (err) {
    return gdReply_(params.callback, { ok: false, error: String(err.message || err) });
  }
}

function doPost(e) {
  let id = '';
  try {
    const p = (e && e.parameter) || {};
    id = String(p.requestId || '');
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(id)) throw Error('Invalid request ID');

    const action = String(p.action || '');
    const cached = CacheService.getScriptCache().get('r_' + id);
    if (cached) return gdPostReply_(JSON.parse(cached));

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(25000)) throw Error('Server is busy; try again.');

    try {
      const meta = gdEnsureV2_();
      const cachedInLock = CacheService.getScriptCache().get('r_' + id);
      if (cachedInLock) return gdPostReply_(JSON.parse(cachedInLock));

      if (action === 'saveNote') {
        const noteId = String(p.noteId || '');
        if (!noteId) throw Error('Missing noteId');
        const expectedNoteRev = Number(p.expectedNoteRevision);
        if (!Number.isInteger(expectedNoteRev) || expectedNoteRev < 0) {
          throw Error('Invalid expectedNoteRevision');
        }
        const htmlB64 = String(p.payload || '');
        if (htmlB64.length > GD_MAX_NOTE_B64) {
          throw Error('Ghi chú vượt giới hạn 5 triệu ký tự Base64.');
        }

        const htmlText = gdB64ToUtf8_(htmlB64);
        const indexObj = gdReadIndexObj_();
        const entry = indexObj.notes.find(n => n.id === noteId);
        if (!entry) {
          throw Error('CONFLICT: Tab này đã bị xóa trên thiết bị khác.');
        }
        if ((Number(entry.noteRevision) || 0) !== expectedNoteRev) {
          throw Error('CONFLICT: Nội dung tab đã thay đổi trên thiết bị khác.');
        }

        const nextNoteRev = expectedNoteRev + 1;
        gdUpsertNoteRows_(noteId, nextNoteRev, htmlB64);

        entry.noteRevision = nextNoteRev;
        entry.updatedAt = Date.now();
        entry.size = htmlText.length;

        const indexB64 = gdUtf8ToB64_(JSON.stringify(indexObj));
        if (indexB64.length > GD_MAX_INDEX_B64) {
          throw Error('Index vượt giới hạn lưu trữ.');
        }
        gdWriteChunks_(gdSheet_('V2_Index'), indexB64);

        const nextMeta = {
          globalRevision: meta.globalRevision + 1,
          indexRevision: meta.indexRevision + 1,
          structureRevision: meta.structureRevision,
          dictRevision: meta.dictRevision,
          lastRequestId: id,
          migratedFromV1Rev: meta.migratedFromV1Rev
        };
        gdWriteV2Meta_(nextMeta);
        SpreadsheetApp.flush();

        const result = {
          ok: true,
          noteId,
          noteRevision: nextNoteRev,
          globalRevision: nextMeta.globalRevision,
          indexRevision: nextMeta.indexRevision,
          structureRevision: nextMeta.structureRevision,
          dictRevision: nextMeta.dictRevision
        };
        CacheService.getScriptCache().put('r_' + id, JSON.stringify(result), 600);
        return gdPostReply_(result);
      }

      if (action === 'saveIndex') {
        const expectedStructRev = Number(p.expectedStructureRevision);
        if (!Number.isInteger(expectedStructRev) || expectedStructRev < 0) {
          throw Error('Invalid expectedStructureRevision');
        }
        if (meta.structureRevision !== expectedStructRev) {
          throw Error('CONFLICT: Danh sách tab/folder đã thay đổi trên thiết bị khác.');
        }

        const rawB64 = String(p.payload || '');
        if (rawB64.length > GD_MAX_INDEX_B64) {
          throw Error('Index vượt giới hạn lưu trữ.');
        }
        const incoming = JSON.parse(gdB64ToUtf8_(rawB64));
        if (!incoming || !Array.isArray(incoming.folders) || !Array.isArray(incoming.notes)) {
          throw Error('Invalid index payload');
        }
        if (incoming.notes.length > GD_MAX_NOTES) {
          throw Error('Vượt tối đa ' + GD_MAX_NOTES + ' ghi chú.');
        }
        if (incoming.folders.length > 200) {
          throw Error('Vượt tối đa 200 folder.');
        }

        const currentIndex = gdReadIndexObj_();
        const currentById = new Map(currentIndex.notes.map(n => [n.id, n]));
        const incomingIds = new Set();

        const mergedNotes = incoming.notes.map(n => {
          const nid = String(n.id || '');
          if (!nid) throw Error('Invalid note id');
          incomingIds.add(nid);
          const prev = currentById.get(nid);
          return {
            id: nid,
            folderId: n.folderId ? String(n.folderId) : null,
            title: String(n.title || 'Untitled').slice(0, 160),
            fontSize: Math.min(32, Math.max(12, Number(n.fontSize) || 16)),
            noteRevision: prev ? (Number(prev.noteRevision) || 1) : 1,
            updatedAt: prev ? (prev.updatedAt || Date.now()) : Date.now(),
            size: prev ? (Number(prev.size) || 0) : 0
          };
        });

        const deletedIds = new Set();
        currentIndex.notes.forEach(n => {
          if (!incomingIds.has(n.id)) deletedIds.add(n.id);
        });

        if (deletedIds.size) {
          gdDeleteNotesRows_(deletedIds);
        }

        // Ensure newly created notes have a row in V2_Notes.
        for (let i = 0; i < mergedNotes.length; i++) {
          const n = mergedNotes[i];
          if (!currentById.has(n.id)) {
            gdUpsertNoteRows_(n.id, 1, '');
          }
        }

        const finalIndex = {
          folders: incoming.folders.map(f => ({
            id: String(f.id || ''),
            name: String(f.name || '').slice(0, 100)
          })).filter(f => f.id && f.name),
          notes: mergedNotes
        };

        const indexB64 = gdUtf8ToB64_(JSON.stringify(finalIndex));
        if (indexB64.length > GD_MAX_INDEX_B64) {
          throw Error('Index vượt giới hạn lưu trữ.');
        }
        gdWriteChunks_(gdSheet_('V2_Index'), indexB64);

        const nextMeta = {
          globalRevision: meta.globalRevision + 1,
          indexRevision: meta.indexRevision + 1,
          structureRevision: meta.structureRevision + 1,
          dictRevision: meta.dictRevision,
          lastRequestId: id,
          migratedFromV1Rev: meta.migratedFromV1Rev
        };
        gdWriteV2Meta_(nextMeta);
        SpreadsheetApp.flush();

        const result = {
          ok: true,
          globalRevision: nextMeta.globalRevision,
          indexRevision: nextMeta.indexRevision,
          structureRevision: nextMeta.structureRevision,
          dictRevision: nextMeta.dictRevision
        };
        CacheService.getScriptCache().put('r_' + id, JSON.stringify(result), 600);
        return gdPostReply_(result);
      }

      if (action === 'saveDict') {
        const expectedDictRev = Number(p.expectedDictRevision);
        if (!Number.isInteger(expectedDictRev) || expectedDictRev < 0) {
          throw Error('Invalid expectedDictRevision');
        }
        if (meta.dictRevision !== expectedDictRev) {
          throw Error('CONFLICT: Dictionary đã thay đổi trên thiết bị khác.');
        }

        const rawB64 = String(p.payload || '');
        if (rawB64.length > GD_MAX_DICT_B64) {
          throw Error('Dictionary vượt giới hạn lưu trữ.');
        }
        const dictList = JSON.parse(gdB64ToUtf8_(rawB64));
        if (!Array.isArray(dictList)) throw Error('Invalid dictionary payload');

        gdWriteV2Dict_(dictList);

        const nextMeta = {
          globalRevision: meta.globalRevision + 1,
          indexRevision: meta.indexRevision,
          structureRevision: meta.structureRevision,
          dictRevision: meta.dictRevision + 1,
          lastRequestId: id,
          migratedFromV1Rev: meta.migratedFromV1Rev
        };
        gdWriteV2Meta_(nextMeta);
        SpreadsheetApp.flush();

        const result = {
          ok: true,
          globalRevision: nextMeta.globalRevision,
          indexRevision: nextMeta.indexRevision,
          structureRevision: nextMeta.structureRevision,
          dictRevision: nextMeta.dictRevision
        };
        CacheService.getScriptCache().put('r_' + id, JSON.stringify(result), 600);
        return gdPostReply_(result);
      }

      throw Error('Invalid action');
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    const msg = String(err.message || err);
    const result = {
      ok: false,
      error: msg,
      conflict: msg.startsWith('CONFLICT:')
    };
    if (id && /^[A-Za-z0-9_-]{8,100}$/.test(id)) {
      CacheService.getScriptCache().put('r_' + id, JSON.stringify(result), 600);
    }
    return gdPostReply_(result);
  }
}

function gdPostReply_(object) {
  return ContentService.createTextOutput(JSON.stringify(object))
    .setMimeType(ContentService.MimeType.JSON);
}
