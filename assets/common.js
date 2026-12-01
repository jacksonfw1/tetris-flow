'use strict';
/* Shared helpers for the participant game page and the experimenter control page. */

const FT = {
  VERSION: '2.0.1',
  MAX_LEVEL: 15,
  // Prefix for PeerJS IDs on the shared public broker, so our session codes can't collide with other apps.
  PEER_PREFIX: 'luc-flowtetris-v2-',
  CODE_ALPHABET: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', // no 0/O/1/I to avoid misreading

  // Tetris Guideline gravity curve: seconds per row = (0.8 - (L-1)*0.007)^(L-1)
  gravityMs(level) {
    const l = Math.max(1, Math.min(FT.MAX_LEVEL, level | 0));
    return Math.round(Math.pow(0.8 - (l - 1) * 0.007, l - 1) * 10000) / 10;
  },
  clampLevel(l) { l = parseInt(l, 10); if (isNaN(l)) l = 1; return Math.max(1, Math.min(FT.MAX_LEVEL, l)); },
  // High-resolution epoch ms, monotonic within this page.
  epochNow() { return performance.timeOrigin + performance.now(); },
  mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  },
  schedStr(s) { return (s.segments || []).map(g => `L${g.level}x${g.dur}s`).join(' > ') + (s.loop ? ' (loop)' : ''); },
  newCode() {
    const a = new Uint32Array(6); crypto.getRandomValues(a);
    return [...a].map(v => FT.CODE_ALPHABET[v % FT.CODE_ALPHABET.length]).join('');
  },
  normCode(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); },

  // PeerJS options. By default uses the free public PeerJS broker (0.peerjs.com) and its default STUN/TURN servers.
  // To use a self-hosted broker, add ?broker=host:port (optionally &brokerpath=/myapp&brokersecure=0) to BOTH page URLs.
  peerOptions() {
    const q = new URLSearchParams(location.search), b = q.get('broker');
    const o = { debug: 1 };
    if (b) {
      const [host, port] = b.split(':');
      o.host = host; if (port) o.port = parseInt(port, 10);
      o.path = q.get('brokerpath') || '/';
      o.secure = q.get('brokersecure') ? q.get('brokersecure') === '1' : location.protocol === 'https:';
    }
    return o;
  },

  CSV_COLS: ['participant_id', 'event_index', 'window_id', 'epoch_ms', 'wall_clock_ms', 'iso_utc', 'perf_ms', 'phase', 'event',
    'play_ms', 'level', 'gravity_ms', 'score', 'lines', 'game_overs', 'details'],
  toCSV(rows) {
    const q = v => { const s = String(v ?? ''); return /[",\n;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const sorted = rows.slice().sort((a, b) => a.epoch - b.epoch || (a.win === b.win ? a.i - b.i : 0));
    return [FT.CSV_COLS.join(',')].concat(sorted.map(r => [r.pid, r.i, r.win, r.epoch.toFixed(3), r.wall, new Date(r.epoch).toISOString(),
      r.perf.toFixed(3), r.phase, r.event, r.play_ms, r.level, r.grav, r.score, r.lines, r.game_overs, r.details].map(q).join(','))).join('\n');
  },
  download(text, filename) {
    const blob = new Blob([text], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  },
  csvFilename(rows, fallbackPid, tag) {
    const last = rows.length ? rows[rows.length - 1] : null;
    const pid = String((last && last.pid) || fallbackPid || 'unknown').replace(/[^\w-]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    return `flowtetris_${pid}_${stamp}${tag ? '_' + tag : ''}.csv`;
  },
};
