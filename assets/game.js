'use strict';
/* Participant game page. This page is the single source of truth: it runs the game, the speed schedule,
   and the event log. The experimenter's control page only sends commands and receives copies of events. */
(function () {
  const cv = document.getElementById('cv'), ctx = cv.getContext('2d');
  const popup = document.getElementById('popup'), popupBtn = document.getElementById('popupBtn');
  const markerEl = document.getElementById('marker');

  const WIN_ID = Math.random().toString(36).slice(2, 8);
  const CODE_KEY = 'flowtetris_game_code_v2', BACKUP_KEY = 'flowtetris_game_backup_v2';
  const COLS = 10, ROWS = 20, HID = 2, H = ROWS + HID;
  const DAS = 167, ARR = 33, SOFT_MS = 33, LOCK_DELAY = 500, MAX_RESETS = 15, COUNTDOWN_MS = 3000;
  const NAMES = ['I', 'O', 'T', 'S', 'Z', 'J', 'L'];
  // Seven distinct greys, no hue.
  const SHADES = ['#e8e8e8', '#cbcbcb', '#afafaf', '#949494', '#7b7b7b', '#646464', '#505050'];
  const BASE = {
    I: [[0,0,0,0],[1,1,1,1],[0,0,0,0],[0,0,0,0]],
    O: [[1,1],[1,1]],
    T: [[0,1,0],[1,1,1],[0,0,0]],
    S: [[0,1,1],[1,1,0],[0,0,0]],
    Z: [[1,1,0],[0,1,1],[0,0,0]],
    J: [[1,0,0],[1,1,1],[0,0,0]],
    L: [[0,0,1],[1,1,1],[0,0,0]],
  };
  const rotCW = m => m.map((row, r) => row.map((_, c) => m[m.length - 1 - c][r]));
  const SHAPES = NAMES.map(n => { const s = [BASE[n]]; for (let i = 1; i < 4; i++) s.push(rotCW(s[i - 1])); return s; });
  // SRS clockwise wall kicks, indexed by FROM rotation state. (dx, dy) with +dy = up.
  const KICK_JLSTZ = [
    [[0,0],[-1,0],[-1,1],[0,-2],[-1,-2]],
    [[0,0],[1,0],[1,-1],[0,2],[1,2]],
    [[0,0],[1,0],[1,1],[0,-2],[1,-2]],
    [[0,0],[-1,0],[-1,-1],[0,2],[-1,2]],
  ];
  const KICK_I = [
    [[0,0],[-2,0],[1,0],[-2,-1],[1,2]],
    [[0,0],[-1,0],[2,0],[-1,2],[2,-1]],
    [[0,0],[2,0],[-1,0],[2,1],[-1,-2]],
    [[0,0],[1,0],[-2,0],[1,-2],[-2,1]],
  ];
  const KEYMAP = { ArrowLeft: 'left', ArrowRight: 'right', ArrowDown: 'soft_drop', ArrowUp: 'rotate', Space: 'hard_drop', Enter: 'enter' };

  let settings = { autoSpeedUp: false, linesPerLevel: 10, gameOverMode: 'continue', resetScoreOnGameOver: false, nextPosition: 'above', marker: false };
  let participantId = '';
  const emptyBoard = () => Array.from({ length: H }, () => Array(COLS).fill(0));
  let board = emptyBoard(), cur = null, bag = [], rng = FT.mulberry32(1), seqIndex = 0;
  let score = 0, lines = 0, level = 1, baseLevel = 1, linesSinceBase = 0, gameOvers = 0;
  let phase = 'idle', paused = false, goWait = false, goShownAt = 0, countdown = 0, pendingSchedule = null;
  let playMs = 0, phaseLimitMs = 0, boardStartPlay = 0, piecesThisBoard = 0, message = '';
  let gravAcc = 0, lockT = 0, lockResets = 0;
  const held = { left: false, right: false, down: false };
  let lastDir = 0, dasT = 0, arrT = 0;
  const sched = { segments: [], loop: false, active: false, idx: 0, segT: 0, source: '' };
  let logRows = []; let evIdx = 0; let logDirty = false;
  const geo = { cell: 20, bx: 0, by: 0 };

  /* ================= networking (PeerJS) ================= */
  let code = FT.normCode(safeGet(CODE_KEY)) || FT.newCode();
  safeSet(CODE_KEY, code);
  let peer = null, idFails = 0, netState = 'connecting';
  const conns = new Set();
  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }

  function startPeer() {
    netState = 'connecting';
    peer = new Peer(FT.PEER_PREFIX + code, FT.peerOptions());
    peer.on('open', () => { netState = 'ready'; idFails = 0; log('network_ready', { session_code: code }); });
    peer.on('connection', c => {
      c.on('open', () => { conns.add(c); log('control_connected', { control_peer: c.peer }); });
      c.on('data', d => onMessage(d));
      c.on('close', () => { if (conns.delete(c)) log('control_disconnected'); });
      c.on('error', () => { conns.delete(c); });
    });
    peer.on('disconnected', () => { if (!peer.destroyed) netState = 'reconnecting'; });
    peer.on('error', err => {
      log('network_error', { type: err.type });
      if (err.type === 'unavailable-id') {
        // Our code is still held by a previous copy of this page (e.g. after a reload). Wait for it to expire.
        idFails++; peer.destroy();
        if (idFails >= 4) { code = FT.newCode(); safeSet(CODE_KEY, code); log('session_code_changed', { session_code: code }); }
        netState = 'connecting'; setTimeout(startPeer, 5000);
      }
    });
  }
  // Keep the connection to the broker alive. Existing game<->control links keep working without it,
  // but the control page needs it to (re)connect.
  setInterval(() => { if (peer && peer.disconnected && !peer.destroyed) { netState = 'reconnecting'; try { peer.reconnect(); } catch (e) {} } }, 5000);

  function post(msg) { for (const c of conns) { try { if (c.open) c.send(msg); } catch (e) {} } }
  const controlConnected = () => [...conns].some(c => c.open);

  /* ================= logging ================= */
  const fmt = d => Object.entries(d).map(([k, v]) => `${k}=${v}`).join('; ');
  function log(event, d = {}) {
    const row = { pid: participantId, i: ++evIdx, win: WIN_ID, epoch: FT.epochNow(), wall: Date.now(), perf: performance.now(),
      phase, event, play_ms: Math.round(playMs), level, grav: FT.gravityMs(level), score, lines, game_overs: gameOvers, details: fmt(d) };
    logRows.push(row); logDirty = true; post({ type: 'event', row });
  }
  // Restore rows from an earlier load of this page (e.g. if the browser was reloaded mid-session).
  try { const old = JSON.parse(safeGet(BACKUP_KEY) || '[]'); if (Array.isArray(old)) logRows = old; } catch (e) {}
  setInterval(() => {
    if (!logDirty) return; logDirty = false;
    if (!safeSet(BACKUP_KEY, JSON.stringify(logRows))) console.warn('Local backup failed (storage full).');
  }, 3000);
  function exportLocal() { if (logRows.length) FT.download(FT.toCSV(logRows), FT.csvFilename(logRows, participantId, 'participant-machine')); }

  const isRunningPhase = () => phase === 'practice' || phase === 'main';
  const active = () => isRunningPhase() && countdown <= 0 && !paused && !goWait && cur;

  /* ================= piece mechanics ================= */
  function collides(t, r, x, y) {
    const m = SHAPES[t][r];
    for (let rr = 0; rr < m.length; rr++) for (let c = 0; c < m.length; c++) {
      if (!m[rr][c]) continue;
      const bx = x + c, by = y + rr;
      if (bx < 0 || bx >= COLS || by >= H) return true;
      if (by >= 0 && board[by][bx]) return true;
    }
    return false;
  }
  function refill() {
    const b = [0, 1, 2, 3, 4, 5, 6];
    for (let i = 6; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; }
    bag.push(...b);
  }
  function takePiece() { if (bag.length < 2) refill(); return bag.shift(); }
  function spawn() {
    const t = takePiece(); seqIndex++;
    const m = SHAPES[t][0]; const top = m.findIndex(r => r.some(v => v));
    cur = { t, r: 0, x: t === 1 ? 4 : 3, y: HID - top, seq: seqIndex, spawnPlay: playMs };
    gravAcc = 0; lockT = 0; lockResets = 0;
    log('piece_spawn', { piece: NAMES[t], seq: seqIndex, next: NAMES[bag[0]] });
    if (collides(cur.t, cur.r, cur.x, cur.y)) gameOver('block_out');
  }
  function resetLock() { if (lockT > 0 && lockResets < MAX_RESETS) { lockT = 0; lockResets++; } }
  function tryMove(dx, dy) {
    if (!cur || collides(cur.t, cur.r, cur.x + dx, cur.y + dy)) return false;
    cur.x += dx; cur.y += dy; if (dx !== 0) resetLock(); return true;
  }
  function rotate() {
    if (!cur || cur.t === 1) return false;
    const nr = (cur.r + 1) % 4; const kicks = (cur.t === 0 ? KICK_I : KICK_JLSTZ)[cur.r];
    for (const [dx, dy] of kicks) {
      if (!collides(cur.t, nr, cur.x + dx, cur.y - dy)) { cur.x += dx; cur.y -= dy; cur.r = nr; resetLock(); return true; }
    }
    return false;
  }
  function hardDrop() { let n = 0; while (tryMove(0, 1)) n++; score += 2 * n; lockPiece(true, n); }
  function stackHeight() { for (let y = 0; y < H; y++) if (board[y].some(v => v)) return H - y; return 0; }
  function lockPiece(hard, dropRows = 0) {
    const m = SHAPES[cur.t][cur.r]; let maxY = -1;
    for (let rr = 0; rr < m.length; rr++) for (let c = 0; c < m.length; c++) {
      if (!m[rr][c]) continue; const by = cur.y + rr;
      if (by >= 0) board[by][cur.x + c] = cur.t + 1; maxY = Math.max(maxY, by);
    }
    piecesThisBoard++;
    log('piece_lock', { piece: NAMES[cur.t], seq: cur.seq, x: cur.x, y: cur.y - HID, rot: cur.r, hard_drop: hard ? 1 : 0,
      hard_drop_rows: dropRows, ms_since_spawn: Math.round(playMs - cur.spawnPlay), stack_height: stackHeight() });
    const lockOut = maxY < HID;
    cur = null;
    clearLines();
    if (lockOut) { gameOver('lock_out'); return; }
    spawn();
  }
  function clearLines() {
    const full = [];
    for (let y = 0; y < H; y++) if (board[y].every(v => v)) full.push(y);
    if (!full.length) return;
    for (const y of full) { board.splice(y, 1); board.unshift(Array(COLS).fill(0)); }
    const n = full.length, pts = [0, 100, 300, 500, 800][n] * level;
    score += pts; lines += n; linesSinceBase += n;
    log('line_clear', { count: n, points: pts, total_lines: lines, stack_height: stackHeight() });
    if (settings.autoSpeedUp) {
      const target = Math.min(FT.MAX_LEVEL, baseLevel + Math.floor(linesSinceBase / Math.max(1, settings.linesPerLevel)));
      if (target !== level) setLevel(target, 'auto_level_up', false);
    }
  }
  function setLevel(l, source, resetBase = true) {
    l = FT.clampLevel(l); const from = level; level = l;
    if (resetBase) { baseLevel = l; linesSinceBase = 0; }
    log('speed_change', { from, to: l, gravity_ms: FT.gravityMs(l), source });
    flash();
  }
  function gameOver(reason) {
    gameOvers++; releaseHeld();
    log('game_over', { reason, board_number: gameOvers, pieces_this_board: piecesThisBoard, play_ms_this_board: Math.round(playMs - boardStartPlay) });
    cur = null;
    if (settings.gameOverMode === 'popup') { goWait = true; goShownAt = FT.epochNow(); showPopup(); log('game_over_popup_shown'); }
    else restartBoard('auto');
  }
  function restartBoard(how) {
    board = emptyBoard(); if (settings.resetScoreOnGameOver) score = 0;
    piecesThisBoard = 0; boardStartPlay = playMs; goWait = false; hidePopup(); gravAcc = 0;
    log('board_restart', { how, score_reset: settings.resetScoreOnGameOver ? 1 : 0 });
    spawn();
  }
  function continueAfterGameOver(via) {
    if (!goWait) return;
    log('continue_clicked', { via, wait_ms: Math.round(FT.epochNow() - goShownAt) });
    restartBoard('popup_' + via);
  }

  /* ================= schedule ================= */
  function startSchedule(source) {
    if (!sched.segments.length) return;
    sched.active = true; sched.idx = 0; sched.segT = 0; sched.source = source || 'manual_entry';
    log('schedule_start', { schedule: FT.schedStr(sched), source: sched.source });
    applySegment();
  }
  function applySegment() {
    const s = sched.segments[sched.idx];
    log('schedule_segment', { index: sched.idx + 1, of: sched.segments.length, level: s.level, duration_s: s.dur });
    setLevel(s.level, 'schedule');
  }
  function advanceSchedule(dt) {
    sched.segT += dt;
    const s = sched.segments[sched.idx];
    if (sched.segT >= s.dur * 1000) {
      sched.segT -= s.dur * 1000; sched.idx++;
      if (sched.idx >= sched.segments.length) {
        if (sched.loop) { sched.idx = 0; log('schedule_loop'); }
        else { sched.active = false; log('schedule_complete', { holding_level: level }); return; }
      }
      applySegment();
    }
  }

  /* ================= phases ================= */
  function beginPhase(p, m) {
    if (m.participantId !== undefined) participantId = m.participantId;
    if (m.settings) applySettings(m.settings, true);
    phase = p; paused = false; goWait = false; hidePopup(); releaseHeld();
    board = emptyBoard(); cur = null; rng = FT.mulberry32((m.seed >>> 0) || 1); bag = []; refill(); seqIndex = 0;
    score = 0; lines = 0; gameOvers = 0; playMs = 0; boardStartPlay = 0; piecesThisBoard = 0;
    level = FT.clampLevel(m.level); baseLevel = level; linesSinceBase = 0;
    phaseLimitMs = (m.durationSec || 0) * 1000;
    sched.active = false;
    pendingSchedule = (p === 'main' && m.useSchedule && m.schedule && m.schedule.segments.length) ? m.schedule : null;
    countdown = COUNTDOWN_MS; message = '';
    log('phase_prepare', Object.assign({ phase: p, seed: m.seed, start_level: level, start_gravity_ms: FT.gravityMs(level),
      duration_s: m.durationSec || 0, speed_mode: pendingSchedule ? 'schedule' : 'manual',
      schedule: pendingSchedule ? FT.schedStr(pendingSchedule) : '', schedule_source: pendingSchedule ? (pendingSchedule.source || '') : '',
      app_version: FT.VERSION }, settings));
    logGeometry();
    log('countdown_start', { ms: COUNTDOWN_MS });
  }
  function endPhase(reason) {
    log('phase_end', { reason, play_ms: Math.round(playMs), score, lines, game_overs: gameOvers, pieces: seqIndex });
    sched.active = false; cur = null; goWait = false; hidePopup(); paused = false; countdown = 0; releaseHeld();
    board = emptyBoard();
    if (phase === 'practice') { phase = 'idle'; message = 'Practice complete'; }
    else { phase = 'ended'; message = 'Session complete. Thank you!'; }
    log('phase_now', { phase });
  }

  /* ================= settings ================= */
  function applySettings(s, quiet) {
    const prevNext = settings.nextPosition, prevAuto = settings.autoSpeedUp;
    settings = Object.assign({}, settings, s);
    settings.linesPerLevel = Math.max(1, parseInt(settings.linesPerLevel, 10) || 10);
    markerEl.style.display = settings.marker ? 'block' : 'none';
    if (!prevAuto && settings.autoSpeedUp) { baseLevel = level; linesSinceBase = 0; }
    if (!quiet) log('settings_change', settings);
    if (prevNext !== settings.nextPosition) { layout(); if (!quiet) logGeometry(); }
  }
  function flash() {
    if (!settings.marker) return;
    markerEl.style.background = '#fff';
    setTimeout(() => { markerEl.style.background = '#000'; }, 100);
  }

  /* ================= input ================= */
  function releaseHeld() { held.left = held.right = held.down = false; lastDir = 0; dasT = arrT = 0; }
  function keyDown(code, repeat) {
    const a = KEYMAP[code]; if (!a) return;
    if (repeat) return;   // own auto-repeat (DAS/ARR) is used instead of the OS key repeat
    log('key_down', { key: code, action: a });
    if (goWait && a === 'enter') { continueAfterGameOver('enter_key'); return; }
    if (a === 'left') held.left = true; if (a === 'right') held.right = true; if (a === 'soft_drop') held.down = true;
    if (!active()) return;
    switch (a) {
      case 'left': lastDir = -1; dasT = arrT = 0; tryMove(-1, 0); break;
      case 'right': lastDir = 1; dasT = arrT = 0; tryMove(1, 0); break;
      case 'soft_drop': if (tryMove(0, 1)) { score += 1; gravAcc = 0; } break;
      case 'rotate': rotate(); break;
      case 'hard_drop': hardDrop(); break;
    }
  }
  function keyUp(code) {
    const a = KEYMAP[code]; if (!a) return;
    log('key_up', { key: code, action: a });
    if (a === 'left') { held.left = false; if (lastDir === -1) { lastDir = held.right ? 1 : 0; dasT = arrT = 0; } }
    if (a === 'right') { held.right = false; if (lastDir === 1) { lastDir = held.left ? -1 : 0; dasT = arrT = 0; } }
    if (a === 'soft_drop') held.down = false;
  }
  window.addEventListener('keydown', e => {
    // Hidden backup export on the participant machine: Cmd/Ctrl + Shift + E
    if (e.code === 'KeyE' && e.shiftKey && (e.metaKey || e.ctrlKey)) { e.preventDefault(); exportLocal(); return; }
    if (KEYMAP[e.code]) { e.preventDefault(); keyDown(e.code, e.repeat); }
  });
  window.addEventListener('keyup', e => { if (KEYMAP[e.code]) { e.preventDefault(); keyUp(e.code); } });
  popupBtn.addEventListener('click', () => continueAfterGameOver('button'));
  cv.addEventListener('click', () => { if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {}); });
  window.addEventListener('focus', () => log('window_focus'));
  window.addEventListener('blur', () => { releaseHeld(); log('window_blur'); });
  document.addEventListener('visibilitychange', () => log('visibility_change', { state: document.visibilityState }));
  document.addEventListener('fullscreenchange', () => { log('fullscreen_change', { fullscreen: document.fullscreenElement ? 1 : 0 }); });
  let resizeTimer = null;
  window.addEventListener('resize', () => { layout(); clearTimeout(resizeTimer); resizeTimer = setTimeout(logGeometry, 300); });

  /* ================= messages from control ================= */
  function sendBulk(after) {
    const rows = logRows.filter(r => !(after && after[r.win] >= r.i));
    for (let k = 0; k < rows.length; k += 300) post({ type: 'bulk', rows: rows.slice(k, k + 300) });
    post({ type: 'bulk_done', total: logRows.length });
  }
  function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ping') { post({ type: 'pong', t: m.t, g: FT.epochNow(), s: statusObj() }); return; }
    if (m.type !== 'cmd') return;
    switch (m.cmd) {
      case 'sync': sendBulk(m.after || {}); break;
      case 'settings': applySettings(m.settings, false); break;
      case 'startPractice': beginPhase('practice', m); break;
      case 'endPractice': if (phase === 'practice') endPhase('experimenter'); break;
      case 'startSession': beginPhase('main', m); break;
      case 'pause': if (isRunningPhase() && !paused) { paused = true; releaseHeld(); log('pause'); } break;
      case 'resume': if (isRunningPhase() && paused) { paused = false; log('resume'); } break;
      case 'stop': if (isRunningPhase()) endPhase('experimenter'); break;
      case 'setLevel':
        if (isRunningPhase()) {
          if (sched.active) { sched.active = false; log('schedule_stopped', { reason: 'manual_override' }); }
          setLevel(m.level, 'manual');
        }
        break;
      case 'runSchedule':
        if (phase === 'main' && m.schedule && m.schedule.segments.length) {
          sched.segments = m.schedule.segments; sched.loop = !!m.schedule.loop; startSchedule(m.schedule.source);
        }
        break;
      case 'syncMarker': log('sync_marker', { label: m.label, control_click_epoch_ms: (m.t || 0).toFixed(3) }); flash(); break;
      case 'linkReport': log('link_check', { rtt_ms: m.rtt, clock_offset_ms: m.offset, route: m.route }); break;
      case 'clearLog':
        if (!isRunningPhase()) {
          logRows = []; safeSet(BACKUP_KEY, '[]'); participantId = ''; message = '';
          if (phase === 'ended') phase = 'idle';
          log('log_cleared');
        }
        break;
      case 'exportLocal': exportLocal(); break;
    }
  }

  /* ================= update ================= */
  function update(dt) {
    if (!isRunningPhase() || paused || goWait) return;
    if (countdown > 0) {
      countdown -= dt;
      if (countdown <= 0) {
        countdown = 0; log('phase_start'); flash();
        if (pendingSchedule) {
          sched.segments = pendingSchedule.segments; sched.loop = !!pendingSchedule.loop;
          startSchedule(pendingSchedule.source); pendingSchedule = null;
        } else log('speed_change', { from: '', to: level, gravity_ms: FT.gravityMs(level), source: 'initial' });
        spawn();
      }
      return;
    }
    playMs += dt;
    if (phase === 'practice' && phaseLimitMs > 0 && playMs >= phaseLimitMs) { endPhase('time_limit'); return; }
    if (phase === 'main' && sched.active) advanceSchedule(dt);
    if (!cur) return;
    if (lastDir !== 0) {
      dasT += dt;
      if (dasT >= DAS) { arrT += dt; while (arrT >= ARR) { arrT -= ARR; if (!tryMove(lastDir, 0)) { arrT = 0; break; } } }
    }
    const g = FT.gravityMs(level), interval = held.down ? Math.min(g, SOFT_MS) : g;
    gravAcc += dt; let steps = 0;
    while (cur && gravAcc >= interval && steps < H) {
      gravAcc -= interval; steps++;
      if (tryMove(0, 1)) { if (held.down) score += 1; } else { gravAcc = 0; break; }
    }
    if (cur && collides(cur.t, cur.r, cur.x, cur.y + 1)) { lockT += dt; if (lockT >= LOCK_DELAY) lockPiece(false); }
    else lockT = 0;
  }

  /* ================= rendering ================= */
  const HEADER = 2.4;
  const FONT = 'ui-monospace, Menlo, Consolas, monospace';
  function layout() {
    const dpr = window.devicePixelRatio || 1, W = innerWidth, Hh = innerHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(Hh * dpr);
    cv.style.width = W + 'px'; cv.style.height = Hh + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const wCells = settings.nextPosition === 'right' ? 21 : 10;
    const c = Math.max(8, Math.floor(Math.min((Hh * 0.94) / (ROWS + HEADER), (W * 0.94) / wCells)));
    geo.cell = c;
    geo.bx = Math.round((W - 10 * c) / 2);
    geo.by = Math.round((Hh - (ROWS + HEADER) * c) / 2 + HEADER * c);
    popup.style.left = (geo.bx + 5 * c) + 'px'; popup.style.top = (geo.by + 10 * c) + 'px';
  }
  function logGeometry() {
    const c = geo.cell;
    log('board_geometry', { board_left_px: geo.bx, board_top_px: geo.by, board_w_px: 10 * c, board_h_px: 20 * c, cell_px: c,
      viewport_w: innerWidth, viewport_h: innerHeight, window_screen_x: window.screenX, window_screen_y: window.screenY,
      screen_w: screen.width, screen_h: screen.height, dpr: window.devicePixelRatio, fullscreen: document.fullscreenElement ? 1 : 0 });
  }
  function drawCell(px, py, s, col) { ctx.fillStyle = col; ctx.fillRect(px + 1, py + 1, s - 2, s - 2); }
  function drawMini(t, x, top, pc, alignRight) {
    const m = SHAPES[t][0]; let r0 = 9, r1 = -1, c0 = 9, c1 = -1;
    m.forEach((row, r) => row.forEach((v, c) => { if (v) { r0 = Math.min(r0, r); r1 = Math.max(r1, r); c0 = Math.min(c0, c); c1 = Math.max(c1, c); } }));
    const w = (c1 - c0 + 1) * pc, h = (r1 - r0 + 1) * pc;
    const x0 = alignRight ? x - w : x, y0 = top + (2 * pc - h) / 2;
    m.forEach((row, r) => row.forEach((v, c) => { if (v) drawCell(x0 + (c - c0) * pc, y0 + (r - r0) * pc, pc, SHADES[t]); }));
  }
  function centerText(txt, size, y, col) {
    ctx.font = `${size}px ${FONT}`; ctx.textAlign = 'center';
    ctx.fillStyle = col || '#9a9a9a'; ctx.fillText(txt, geo.bx + 5 * geo.cell, y);
  }
  function draw() {
    const c = geo.cell, bx = geo.bx, by = geo.by;
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, innerWidth, innerHeight);
    ctx.strokeStyle = '#151515'; ctx.lineWidth = 1; ctx.beginPath();
    for (let x = 1; x < COLS; x++) { ctx.moveTo(bx + x * c + 0.5, by); ctx.lineTo(bx + x * c + 0.5, by + ROWS * c); }
    for (let y = 1; y < ROWS; y++) { ctx.moveTo(bx, by + y * c + 0.5); ctx.lineTo(bx + COLS * c, by + y * c + 0.5); }
    ctx.stroke();
    ctx.strokeStyle = '#3c3c3c'; ctx.strokeRect(bx - 0.5, by - 0.5, COLS * c + 1, ROWS * c + 1);
    for (let y = HID; y < H; y++) for (let x = 0; x < COLS; x++) {
      const v = board[y][x]; if (v) drawCell(bx + x * c, by + (y - HID) * c, c, SHADES[v - 1]);
    }
    if (cur) {
      const m = SHAPES[cur.t][cur.r];
      for (let r = 0; r < m.length; r++) for (let k = 0; k < m.length; k++) {
        const yy = cur.y + r; if (m[r][k] && yy >= HID) drawCell(bx + (cur.x + k) * c, by + (yy - HID) * c, c, SHADES[cur.t]);
      }
    }
    // score
    ctx.textAlign = 'left'; ctx.fillStyle = '#7a7a7a'; ctx.font = `${Math.round(c * 0.42)}px ${FONT}`;
    ctx.fillText('SCORE', bx, by - 1.75 * c);
    ctx.fillStyle = '#b0b0b0'; ctx.font = `${Math.round(c * 0.8)}px ${FONT}`;
    ctx.fillText(String(score), bx, by - 0.45 * c);
    // next piece
    const showNext = isRunningPhase() && countdown <= 0 && bag.length;
    ctx.fillStyle = '#7a7a7a'; ctx.font = `${Math.round(c * 0.42)}px ${FONT}`;
    if (settings.nextPosition === 'right') {
      const nx = bx + COLS * c + c;
      ctx.textAlign = 'left'; ctx.fillText('NEXT', nx, by + 0.45 * c);
      if (showNext) drawMini(bag[0], nx, by + 0.8 * c, Math.round(c * 0.8), false);
    } else {
      ctx.textAlign = 'right'; ctx.fillText('NEXT', bx + COLS * c, by - 1.75 * c);
      if (showNext) drawMini(bag[0], bx + COLS * c, by - 1.5 * c, Math.round(c * 0.6), true);
    }
    // centre messages
    if (isRunningPhase() && countdown > 0) centerText(String(Math.ceil(countdown / 1000)), Math.round(c * 2.4), by + 10.8 * c);
    else if (isRunningPhase() && paused) centerText('Paused', Math.round(c * 0.9), by + 10.3 * c);
    else if (!isRunningPhase()) {
      if (!controlConnected()) {
        // Setup screen: only shown before the experimenter has connected.
        centerText('SESSION CODE', Math.round(c * 0.4), by + 8.4 * c, '#6a6a6a');
        centerText(code, Math.round(c * 1.1), by + 9.9 * c, '#c8c8c8');
        const net = netState === 'ready' ? 'waiting for experimenter to connect'
          : netState === 'reconnecting' ? 'network lost, reconnecting…' : 'connecting to network…';
        centerText(net, Math.round(c * 0.36), by + 11 * c, '#6a6a6a');
      } else {
        centerText(message || 'Waiting to start', Math.round(c * 0.55), by + 10 * c);
      }
      if (!document.fullscreenElement) centerText('click to enter full screen', Math.round(c * 0.34), by + 12.2 * c, '#555');
    }
  }
  function showPopup() { popup.style.display = 'block'; }
  function hidePopup() { popup.style.display = 'none'; }

  /* ================= start ================= */
  layout();
  let lastT = performance.now();
  function frame(t) { const dt = Math.min(Math.max(t - lastT, 0), 250); lastT = t; update(dt); draw(); requestAnimationFrame(frame); }
  requestAnimationFrame(frame);
  function statusObj() { return {
    phase, paused, goWait, countdown: Math.round(countdown), level, grav: FT.gravityMs(level), score, lines, gameOvers,
    playMs: Math.round(playMs), focused: document.hasFocus(), fullscreen: !!document.fullscreenElement, logCount: logRows.length,
    sched: { active: sched.active, idx: sched.idx, n: sched.segments.length, left: sched.active ? Math.max(0, Math.round((sched.segments[sched.idx].dur * 1000 - sched.segT) / 1000)) : 0, loop: sched.loop },
    autoSpeedUp: settings.autoSpeedUp, code, version: FT.VERSION, visibility: document.visibilityState }; }
  setInterval(() => post({ type: 'status', s: statusObj() }), 250);
  log('window_loaded', { window_id: WIN_ID, app_version: FT.VERSION, restored_rows: logRows.length, user_agent: navigator.userAgent.replace(/[;=]/g, ' ') });
  logGeometry();
  startPeer();
})();
