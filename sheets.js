/*
 * =========================================================
 * GOOD DOCS v7.1 - GOOGLE SHEETS CONNECTION (SCHEMA v2)
 * =========================================================
 *
 * Architecture:
 * GitHub Pages -> Google Apps Script -> Google Sheets
 * Per-note storage + delta index sync + batch prefetch.
 *
 * Authentication:
 * Public Apps Script Web App, no Google OAuth.
 *
 * READ:
 * JSONP requests through Apps Script doGet().
 *
 * WRITE:
 * Hidden HTML form POST to Apps Script doPost().
 * Poll request receipt via JSONP to confirm save result.
 */

'use strict';

window.GoodDocsCloud = (() => {

  const CFG = window.GOODDOCS_CONFIG || {};
  const CALLBACKS = window.GoodDocsCallbacks = {};

  let counter = 0;

  const SCHEMA_VERSION = 2;
  const TIMEOUT = 25000;
  const RECEIPT_TIMEOUT = 120000;
  const MAX_NOTE_B64 = 5000000;
  const MAX_INDEX_B64 = 2000000;
  const MAX_DICT_B64 = 3000000;

  /* =====================================================
     1. VALIDATE CONFIGURATION
     ===================================================== */

  function validate() {
    const url = String(CFG.webAppUrl || '').trim();
    const pattern = /^https:\/\/script\.google\.com\/macros\/s\/[^/?#]+\/exec$/;

    if (!pattern.test(url)) {
      throw new Error(
        'Hãy điền URL Google Apps Script Web App /exec trong config.js.'
      );
    }

    return url;
  }

  /* =====================================================
     2. JSONP REQUEST
     ===================================================== */

  function jsonp(params, timeout = TIMEOUT) {
    const base = validate();
    const key = 'cb_' + (++counter);

    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let settled = false;
      let timer;

      function finish(error, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        delete CALLBACKS[key];
        script.remove();
        if (error) reject(error);
        else resolve(value);
      }

      CALLBACKS[key] = payload => finish(null, payload);

      const query = new URLSearchParams({
        ...params,
        callback: 'GoodDocsCallbacks.' + key,
        _: String(Date.now())
      });

      timer = setTimeout(() => {
        finish(new Error(
          'API không phản hồi. Kiểm tra URL /exec, quyền Anyone và kết nối mạng.'
        ));
      }, timeout);

      script.onerror = () => {
        finish(new Error(
          'Không tải được Google Apps Script API. Kiểm tra quyền Anyone.'
        ));
      };

      script.src = base + '?' + query.toString();
      document.head.appendChild(script);
    });
  }

  /* =====================================================
     3. CHECK API RESPONSE
     ===================================================== */

  function check(result) {
    if (!result?.ok) {
      const message = result?.error ||
        'Google Apps Script trả về lỗi không xác định.';
      const error = new Error(message);
      error.conflict = !!result?.conflict ||
        String(message).startsWith('CONFLICT:');
      throw error;
    }
    return result;
  }

  /* =====================================================
     4. CONNECTION & METADATA
     ===================================================== */

  async function connect() {
    validate();
    return true;
  }

  async function meta() {
    const response = check(await jsonp({ action: 'meta' }));
    const head = response.meta;
    if (!head || Number(head.schemaVersion) !== SCHEMA_VERSION) {
      const error = new Error(
        'Backend Code.gs trên Google Apps Script chưa nâng lên v7.0. Hãy dán apps-script/Code.gs mới và Deploy New version.'
      );
      error.schemaMismatch = true;
      throw error;
    }
    return head;
  }

  /* =====================================================
     5. UTF-8 / BASE64 ENCODING
     ===================================================== */

  function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(String(text || ''));
    const parts = [];
    const blockSize = 8192;

    for (let i = 0; i < bytes.length; i += blockSize) {
      const block = bytes.subarray(i, i + blockSize);
      parts.push(String.fromCharCode(...block));
    }

    return btoa(parts.join(''));
  }

  function base64ToUtf8(base64) {
    if (!base64) return '';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  /* =====================================================
     6. CHUNKED JSONP READER (INDEX / DICT / NOTE)
     ===================================================== */

  async function readChunked(action, extraParams, revisionKey) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = check(await jsonp({
        action,
        ...extraParams,
        chunk: '0'
      }));

      const expectedRev = first[revisionKey];
      const total = Number(first.totalChunks) || 0;

      if (total === 0) {
        return { first, text: '' };
      }

      const parts = new Array(total);
      parts[0] = String(first.data || '');

      if (total > 1) {
        let next = 1;
        let changed = false;

        async function worker() {
          while (next < total) {
            const idx = next++;
            const res = check(await jsonp({
              action,
              ...extraParams,
              chunk: String(idx)
            }));
            if (res[revisionKey] !== expectedRev) {
              changed = true;
              return;
            }
            parts[idx] = String(res.data || '');
          }
        }

        const workers = Math.min(4, total - 1);
        await Promise.all(Array.from({ length: workers }, () => worker()));

        if (changed) {
          if (attempt === 0) continue;
          throw new Error('Dữ liệu thay đổi trong lúc tải. Hãy thử lại.');
        }
      }

      return {
        first,
        text: base64ToUtf8(parts.join(''))
      };
    }

    throw new Error('Dữ liệu thay đổi trong lúc tải. Hãy thử lại.');
  }

  async function loadIndex() {
    const { first, text } = await readChunked('index', {}, 'indexRevision');
    const parsed = text ? JSON.parse(text) : { folders: [], notes: [] };

    if (!parsed || !Array.isArray(parsed.folders) || !Array.isArray(parsed.notes)) {
      throw new Error('Dữ liệu Index trên Google Sheets không hợp lệ.');
    }

    return {
      indexRevision: Number(first.indexRevision) || 0,
      structureRevision: Number(first.structureRevision) || 0,
      folders: parsed.folders,
      notes: parsed.notes
    };
  }

  async function loadDict() {
    const { first, text } = await readChunked('dict', {}, 'dictRevision');
    const parsed = text ? JSON.parse(text) : [];

    if (!Array.isArray(parsed)) {
      throw new Error('Dữ liệu Dictionary trên Google Sheets không hợp lệ.');
    }

    return {
      dictRevision: Number(first.dictRevision) || 0,
      dictionary: parsed
    };
  }

  async function loadNote(noteId) {
    const { first, text } = await readChunked(
      'note',
      { id: String(noteId) },
      'noteRevision'
    );
    return {
      id: String(first.id || noteId),
      noteRevision: Number(first.noteRevision) || 1,
      html: text
    };
  }

  async function loadNotesBatch(noteIds) {
    const list = (noteIds || []).filter(Boolean).slice(0, 30);
    if (!list.length) return [];

    const response = check(await jsonp({
      action: 'notes_batch',
      ids: list.join(',')
    }));

    return (response.notes || []).map(item => ({
      id: String(item.id || ''),
      noteRevision: Number(item.noteRevision) || 1,
      html: base64ToUtf8(String(item.htmlB64 || ''))
    }));
  }

  /* =====================================================
     7. HIDDEN FORM POST + RECEIPT POLLING
     ===================================================== */

  function postForm(fields) {
    const id = 'gooddocs_post_' + Math.random().toString(36).slice(2);

    const iframe = document.createElement('iframe');
    iframe.name = id;
    iframe.hidden = true;
    iframe.tabIndex = -1;
    iframe.setAttribute('aria-hidden', 'true');

    const form = document.createElement('form');
    form.method = 'POST';
    form.action = validate();
    form.target = id;
    form.hidden = true;

    for (const [name, value] of Object.entries(fields)) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = String(value);
      form.appendChild(input);
    }

    document.body.append(iframe, form);

    try {
      form.submit();
    } catch (error) {
      form.remove();
      iframe.remove();
      throw error;
    }

    return () => {
      form.remove();
      iframe.remove();
    };
  }

  async function postAndPoll(fields) {
    const requestId = 'req_' + Date.now() + '_' +
      Math.random().toString(36).slice(2);

    const cleanup = postForm({
      ...fields,
      requestId
    });

    const start = Date.now();

    try {
      while (Date.now() - start < RECEIPT_TIMEOUT) {
        await new Promise(resolve => setTimeout(resolve, 1100));

        let result;
        try {
          result = await jsonp({
            action: 'receipt',
            id: requestId
          });
        } catch {
          continue;
        }

        if (result?.pending) continue;
        return check(result);
      }

      const head = await meta();
      if (head.lastRequestId === requestId) {
        return head;
      }

      throw new Error(
        'Không xác nhận được kết quả lưu. Hãy kiểm tra dữ liệu Google Sheets trước khi tiếp tục chỉnh sửa.'
      );
    } finally {
      cleanup();
    }
  }

  /* =====================================================
     8. SAVE NOTE / INDEX / DICTIONARY
     ===================================================== */

  async function saveNote(noteId, html, expectedNoteRevision) {
    const payload = utf8ToBase64(String(html || ''));
    if (payload.length > MAX_NOTE_B64) {
      const err = new Error(
        `Ghi chú vượt giới hạn lưu trữ của Good Docs v7.1 (${payload.length.toLocaleString('vi-VN')} / ${MAX_NOTE_B64.toLocaleString('vi-VN')} ký tự Base64).`
      );
      err.payloadTooLarge = true;
      throw err;
    }

    return postAndPoll({
      action: 'saveNote',
      noteId: String(noteId),
      expectedNoteRevision: String(expectedNoteRevision),
      payload
    });
  }

  async function saveIndex(folders, notesIndex, expectedStructureRevision) {
    const slim = {
      folders: (folders || []).map(f => ({
        id: String(f.id || ''),
        name: String(f.name || '')
      })),
      notes: (notesIndex || []).map(n => ({
        id: String(n.id || ''),
        folderId: n.folderId ? String(n.folderId) : null,
        title: String(n.title || ''),
        fontSize: Number(n.fontSize) || 16
      }))
    };

    const payload = utf8ToBase64(JSON.stringify(slim));
    if (payload.length > MAX_INDEX_B64) {
      const err = new Error(
        `Danh sách tab/folder vượt giới hạn lưu trữ (${payload.length.toLocaleString('vi-VN')} / ${MAX_INDEX_B64.toLocaleString('vi-VN')} ký tự Base64).`
      );
      err.payloadTooLarge = true;
      throw err;
    }

    return postAndPoll({
      action: 'saveIndex',
      expectedStructureRevision: String(expectedStructureRevision),
      payload
    });
  }

  async function saveDict(dictionary, expectedDictRevision) {
    const payload = utf8ToBase64(JSON.stringify(dictionary || []));
    if (payload.length > MAX_DICT_B64) {
      const err = new Error(
        `Dictionary vượt giới hạn lưu trữ (${payload.length.toLocaleString('vi-VN')} / ${MAX_DICT_B64.toLocaleString('vi-VN')} ký tự Base64).`
      );
      err.payloadTooLarge = true;
      throw err;
    }

    return postAndPoll({
      action: 'saveDict',
      expectedDictRevision: String(expectedDictRevision),
      payload
    });
  }

  /* =====================================================
     9. PUBLIC API
     ===================================================== */

  return {
    connect,
    meta,
    loadIndex,
    loadDict,
    loadNote,
    loadNotesBatch,
    saveNote,
    saveIndex,
    saveDict,
    hasToken: () => true
  };
})();
