'use strict';
/* Experimenter control page. Connects to the participant's game page over a direct, encrypted WebRTC link
   (PeerJS). The public PeerJS broker is only used for the initial handshake; game data does not pass through it. */
(function () {
  const $ = id => document.getElementById(id);
  const BACKUP_KEY = 'flowtetris_control_backup_v2', UI_KEY = 'flowtetris_ui_v2';
  let rows = []; const keys = new Set(); const contig = {}; let dirty = false;
  let status = null, statusAt = 0, randomMeta = '';

  /* ================= networking ================= */
  let peer = null, conn = null, wantCode = '', connStartedAt = 0, connOpenedAt = 0, lastErr = '', lastSeen = 0, reconnects = 0;
  const rtts = []; let offset = null, route = 'unknown', lastReport = 0;

  // Link is 'up' if ANY message (status, event or ping reply) arrived recently.
  function linkUp() { return !!(conn && conn.open && Date.now() - lastSeen < 6000); }
  function send(msg) { if (!conn || !conn.open) return false; try { conn.send(msg); return true; } catch (e) { return false; } }
  const cmd = (name, extra = {}) => {
    if (!send(Object.assign({ type: 'cmd', cmd: name }, extra))) { alert('Not connected to the game. The command was not sent.'); return false; }
    return true;
  };

  function tick() {
    if (!wantCode) return;
    if (!peer || peer.destroyed) {
      peer = new Peer(FT.peerOptions());
      peer.on('error', e => { lastErr = e.type; });
      return;
    }
    if (peer.disconnected) { try { peer.reconnect(); } catch (e) {} return; }
    if (!peer.open) return;
    // Only rebuild the link after 20s of total silence; short gaps are normal (e.g. a busy or backgrounded tab).
    if (conn && conn.open && Date.now() - lastSeen > 20000 && Date.now() - connOpenedAt > 20000) { try { conn.close(); } catch (e) {} conn = null; }
    if (!conn || (!conn.open && Date.now() - connStartedAt > 10000)) connect();
  }
  function connect() {
    if (conn) { try { conn.close(); } catch (e) {} }
    connStartedAt = Date.now();
    const c = peer.connect(FT.PEER_PREFIX + wantCode, { reliable: true, serialization: 'json' });
    conn = c;
    c.on('open', () => {
      if (conn !== c) return;
      if (connOpenedAt) reconnects++;
      connOpenedAt = Date.now(); lastSeen = Date.now(); lastErr = '';
      send({ type: 'cmd', cmd: 'settings', settings: currentSettings() });
      send({ type: 'cmd', cmd: 'sync', after: Object.assign({}, contig) });
      setTimeout(() => detectRoute(c), 1500);
    });
    c.on('data', d => { if (conn === c) onMessage(d); });
    c.on('close', () => { if (conn === c) conn = null; });
    c.on('error', () => { if (conn === c) conn = null; });
  }
  setInterval(tick, 2000);
  setInterval(() => { if (conn && conn.open) send({ type: 'ping', t: FT.epochNow() }); }, 1000);
  setInterval(() => { if (conn && conn.open) detectRoute(conn); }, 15000);
  async function detectRoute(c) {
    try {
      const st = await c.peerConnection.getStats(); let pair = null;
      st.forEach(r => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r; });
      if (!pair) return;
      const lc = st.get(pair.localCandidateId), rc = st.get(pair.remoteCandidateId);
      route = ((lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay')) ? 'relayed (TURN)' : 'direct';
    } catch (e) {}
  }
  const median = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

  function addRow(r) {
    const k = r.win + ':' + r.i; if (keys.has(k)) return; keys.add(k); rows.push(r); dirty = true;
    let n = contig[r.win] || 0; while (keys.has(r.win + ':' + (n + 1))) n++; contig[r.win] = n;
  }
  function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    lastSeen = Date.now();
    if (m.type === 'event') addRow(m.row);
    else if (m.type === 'bulk') m.rows.forEach(addRow);
    else if (m.type === 'status') { status = m.s; statusAt = Date.now(); }
    else if (m.type === 'pong') {
      if (m.s) { status = m.s; statusAt = Date.now(); }
      const now = FT.epochNow(), rtt = now - m.t; rtts.push(rtt); if (rtts.length > 15) rtts.shift();
      offset = m.g - (m.t + rtt / 2);
      if (Date.now() - lastReport > 30000) {
        lastReport = Date.now();
        send({ type: 'cmd', cmd: 'linkReport', rtt: median(rtts).toFixed(1), offset: offset.toFixed(1), route });
      }
    }
  }

  /* ================= backup / recovery ================= */
  try {
    const b = JSON.parse(localStorage.getItem(BACKUP_KEY) || '[]');
    if (b.length) {
      b.forEach(addRow); dirty = false;
      const box = $('recover'); box.style.display = 'block';
      box.innerHTML = `Restored <b>${b.length}</b> logged events from a previous run of this page (participant "${b[b.length - 1].pid || 'n/a'}"). ` +
        `Export them, or use "Clear log for new participant" before starting someone new.`;
    }
  } catch (e) {}
  setInterval(() => {
    if (!dirty) return; dirty = false;
    try { localStorage.setItem(BACKUP_KEY, JSON.stringify(rows)); $('logInfo').textContent = `${rows.length} events received (backed up in this browser)`; }
    catch (e) { $('logInfo').textContent = `${rows.length} events received. Browser backup full, so export regularly`; }
  }, 3000);

  /* ================= UI persistence ================= */
  const persistIds = ['code','pid','seed','pLevel','pDur','pSeed','speedMode','startLevel','loop','rMinL','rMaxL','rMinS','rMaxS','rCount','rSeed','rNoRep','autoSpeed','lpl','goMode','resetScore','nextPos','markerOpt','syncLabel'];
  function saveUI() {
    const o = {}; persistIds.forEach(id => { const el = $(id); o[id] = el.type === 'checkbox' ? el.checked : el.value; });
    o.schedule = readSchedule().segments; o.randomMeta = randomMeta; o.connected = !!wantCode;
    try { localStorage.setItem(UI_KEY, JSON.stringify(o)); } catch (e) {}
  }
  function loadUI() {
    let o = null; try { o = JSON.parse(localStorage.getItem(UI_KEY) || 'null'); } catch (e) {}
    if (!o) { setSchedule([{ level: 3, dur: 120 }, { level: 7, dur: 120 }, { level: 12, dur: 120 }]); return; }
    persistIds.forEach(id => { if (o[id] === undefined) return; const el = $(id); if (el.type === 'checkbox') el.checked = o[id]; else el.value = o[id]; });
    setSchedule(o.schedule || []); randomMeta = o.randomMeta || '';
    if (o.connected && FT.normCode(o.code).length === 6) wantCode = FT.normCode(o.code); // auto-reconnect after a page reload
  }

  /* ================= schedule table ================= */
  function setSchedule(segs) { $('schedTable').querySelector('tbody').innerHTML = ''; segs.forEach(s => addSegRow(s.level, s.dur)); renumber(); }
  function addSegRow(level = 5, dur = 60) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="n"></td><td><input type="number" min="1" max="15" value="${level}" class="sl"></td>` +
      `<td><input type="number" min="1" value="${dur}" class="sd"></td><td><button class="rm">Remove</button></td>`;
    tr.querySelector('.rm').onclick = () => { tr.remove(); randomMeta = ''; renumber(); saveUI(); };
    tr.querySelectorAll('input').forEach(i => i.addEventListener('change', () => { randomMeta = ''; renumber(); saveUI(); }));
    $('schedTable').querySelector('tbody').appendChild(tr);
  }
  function renumber() {
    [...$('schedTable').querySelectorAll('tbody tr')].forEach((tr, i) => tr.querySelector('.n').textContent = i + 1);
    const s = readSchedule(), tot = s.segments.reduce((a, g) => a + g.dur, 0);
    $('schedTotal').textContent = s.segments.length ? `Total: ${Math.floor(tot / 60)}m ${tot % 60}s${randomMeta ? ' · randomized' : ''}` : '';
  }
  function readSchedule() {
    const segs = [...$('schedTable').querySelectorAll('tbody tr')].map(tr => ({
      level: FT.clampLevel(tr.querySelector('.sl').value), dur: Math.max(1, parseInt(tr.querySelector('.sd').value, 10) || 0) }));
    return { segments: segs, loop: $('loop').checked, source: randomMeta || 'manual_entry' };
  }
  $('addSeg').onclick = () => { addSegRow(); randomMeta = ''; renumber(); saveUI(); };
  $('genRand').onclick = () => {
    let minL = FT.clampLevel($('rMinL').value), maxL = FT.clampLevel($('rMaxL').value);
    if (minL > maxL) [minL, maxL] = [maxL, minL];
    let minS = Math.max(1, parseInt($('rMinS').value, 10) || 60), maxS = Math.max(1, parseInt($('rMaxS').value, 10) || 60);
    if (minS > maxS) [minS, maxS] = [maxS, minS];
    const n = Math.max(1, parseInt($('rCount').value, 10) || 1), seed = parseInt($('rSeed').value, 10) || 0, noRep = $('rNoRep').checked;
    const r = FT.mulberry32(seed >>> 0); const segs = []; let prev = null;
    for (let i = 0; i < n; i++) {
      let lv, guard = 0;
      do { lv = minL + Math.floor(r() * (maxL - minL + 1)); } while (noRep && maxL > minL && lv === prev && ++guard < 50);
      segs.push({ level: lv, dur: minS + Math.floor(r() * (maxS - minS + 1)) }); prev = lv;
    }
    setSchedule(segs);
    randomMeta = `random(seed=${seed} levels=${minL}-${maxL} secs=${minS}-${maxS} n=${n} norepeat=${noRep ? 1 : 0})`;
    $('speedMode').value = 'schedule'; renumber(); saveUI();
  };
  $('runSched').onclick = () => {
    const s = readSchedule(); if (!s.segments.length) return alert('Schedule is empty.');
    if (!status || status.phase !== 'main') return alert('Start the session first. (Or set "Speed control at start" to "Run schedule" so it begins with the session.)');
    cmd('runSchedule', { schedule: s });
  };

  /* ================= level buttons ================= */
  for (let l = 1; l <= FT.MAX_LEVEL; l++) {
    const b = document.createElement('button'); b.textContent = `L${l} · ${FT.gravityMs(l)}ms`; b.dataset.level = l;
    b.onclick = () => { if (!status || (status.phase !== 'main' && status.phase !== 'practice')) return alert('No round is running.'); cmd('setLevel', { level: l }); };
    $('levelBtns').appendChild(b);
  }

  /* ================= settings ================= */
  function currentSettings() {
    return { autoSpeedUp: $('autoSpeed').checked, linesPerLevel: parseInt($('lpl').value, 10) || 10, gameOverMode: $('goMode').value,
      resetScoreOnGameOver: $('resetScore').checked, nextPosition: $('nextPos').value, marker: $('markerOpt').checked };
  }
  ['autoSpeed', 'lpl', 'goMode', 'resetScore', 'nextPos', 'markerOpt'].forEach(id => $(id).addEventListener('change', () => send({ type: 'cmd', cmd: 'settings', settings: currentSettings() })));
  persistIds.forEach(id => $(id).addEventListener('change', saveUI));

  /* ================= buttons ================= */
  $('connectBtn').onclick = () => {
    const c = FT.normCode($('code').value); $('code').value = c;
    if (c.length !== 6) return alert('Enter the 6-character code shown on the game screen.');
    if (wantCode !== c && conn) { try { conn.close(); } catch (e) {} conn = null; }
    wantCode = c; lastErr = ''; status = null; saveUI(); tick();
  };
  $('disconnectBtn').onclick = () => { wantCode = ''; if (conn) { try { conn.close(); } catch (e) {} } conn = null; status = null; saveUI(); };
  $('startPractice').onclick = () => {
    if (!linkUp()) return alert('Connect to the game first.');
    cmd('startPractice', { participantId: $('pid').value.trim(), seed: parseInt($('pSeed').value, 10) || 0,
      level: FT.clampLevel($('pLevel').value), durationSec: Math.max(0, parseInt($('pDur').value, 10) || 0), settings: currentSettings() });
  };
  $('endPractice').onclick = () => cmd('endPractice');
  $('startSession').onclick = () => {
    if (!linkUp()) return alert('Connect to the game first.');
    if (!$('pid').value.trim() && !confirm('No participant ID entered. Start anyway?')) return;
    if (status && status.phase === 'main' && !confirm('A session is already running. Restart it from scratch?')) return;
    const useSchedule = $('speedMode').value === 'schedule', s = readSchedule();
    if (useSchedule && !s.segments.length) return alert('Speed control is set to "Run schedule" but the schedule is empty.');
    cmd('startSession', { participantId: $('pid').value.trim(), seed: parseInt($('seed').value, 10) || 0,
      level: useSchedule ? s.segments[0].level : FT.clampLevel($('startLevel').value), useSchedule, schedule: s, settings: currentSettings() });
  };
  $('pause').onclick = () => cmd('pause');
  $('resume').onclick = () => cmd('resume');
  $('stop').onclick = () => {
    if (!confirm('Stop the session and export the data?')) return;
    if (linkUp()) cmd('stop');
    // Wait for the final events, then make sure nothing is missing before exporting.
    setTimeout(() => { send({ type: 'cmd', cmd: 'sync', after: Object.assign({}, contig) }); setTimeout(exportCSV, 1200); }, 600);
  };
  $('syncBtn').onclick = () => cmd('syncMarker', { label: $('syncLabel').value.replace(/[;=]/g, ' '), t: FT.epochNow() });
  $('exportBtn').onclick = exportCSV;
  $('exportRemote').onclick = () => {
    if (status && (status.phase === 'main' || status.phase === 'practice')) return alert('Do this after the session. A download on the participant computer may show a browser pop-up.');
    cmd('exportLocal');
  };
  $('newPid').onclick = () => {
    if (status && (status.phase === 'main' || status.phase === 'practice')) return alert('Stop the current round first.');
    if (!confirm('Clear all logged events here AND on the participant computer? Export first if you have not.')) return;
    rows = []; keys.clear(); for (const k in contig) delete contig[k];
    try { localStorage.removeItem(BACKUP_KEY); } catch (e) {}
    send({ type: 'cmd', cmd: 'clearLog' });
    $('recover').style.display = 'none'; $('pid').value = ''; saveUI(); $('logInfo').textContent = '0 events';
  };

  /* ================= status rendering ================= */
  const mmss = ms => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  function renderStatus() {
    const up = linkUp(), badge = $('connBadge');
    if (!wantCode) { badge.textContent = 'Not connected'; badge.className = ''; }
    else if (up) { badge.textContent = `Connected · ${wantCode}`; badge.className = 'ok'; }
    else { badge.textContent = `Connecting to ${wantCode}…`; badge.className = 'bad'; }

    const r = median(rtts);
    $('link').innerHTML = !wantCode ? 'Not connected.'
      : up ? `<span class="good">Connected</span> · route: ${route} · round trip: ${r == null ? '…' : r.toFixed(0) + ' ms'} · reconnects: ${reconnects}`
      : `<span class="warn">Not connected</span>. Retrying every few seconds…` +
        (lastErr === 'peer-unavailable' ? '<br>No game found with that code. Check the code, and that the game page is open.' :
         lastErr ? `<br>Last error: ${lastErr}` : '');

    document.querySelectorAll('#levelBtns button').forEach(b => b.classList.toggle('active', !!(up && status && +b.dataset.level === status.level)));
    if (!up || !status) { $('status').innerHTML = wantCode && status ? '<span class="warn">Link lost. The game keeps running and logging; events will catch up on reconnect.</span>' : 'No game connected.'; }
    else {
      const s = status;
      let st = s.phase; if (s.countdown > 0) st += ' (countdown)'; else if (s.paused) st += ' (PAUSED)'; else if (s.goWait) st += ' (game-over pop-up)'; else if (s.phase === 'main' || s.phase === 'practice') st += ' (playing)';
      const sc = s.sched.active ? `segment ${s.sched.idx + 1}/${s.sched.n}, ${s.sched.left}s left${s.sched.loop ? ' (loop)' : ''}` : 'not running';
      const missing = s.logCount - rows.length;
      $('status').innerHTML =
        `Phase: <b>${st}</b> &nbsp; Play time: ${mmss(s.playMs)}<br>` +
        `Speed: <b>Level ${s.level}</b> (${s.grav} ms/row)${s.autoSpeedUp ? ' · standard speed-up ON' : ''} &nbsp; Schedule: ${sc}<br>` +
        `Score: ${s.score} &nbsp; Lines: ${s.lines} &nbsp; Game overs: ${s.gameOvers}<br>` +
        `Participant keyboard: ${s.focused ? '<span class="good">game has focus ✓</span>' : '<span class="warn">⚠ game window does NOT have keyboard focus</span>'}<br>` +
        `Full screen: ${s.fullscreen ? '<span class="good">yes</span>' : '<span class="warn">no</span> (click inside the game, or use kiosk mode)'}<br>` +
        (s.visibility === 'hidden' ? `<span class="warn">⚠ Game page is hidden (background tab or minimized). The browser pauses the game while it's hidden.</span><br>` : '') +
        `Events on participant computer: ${s.logCount} · received here: ${rows.length}${missing > 0 ? ' (catching up…)' : ''}`;
    }
    const tail = rows.slice(-40).map(x => `${new Date(x.wall).toLocaleTimeString()}  ${x.phase.padEnd(8)} ${x.event.padEnd(20)} ${x.details}`).join('\n');
    const el = $('tail'); const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 5;
    if (el.textContent !== tail) { el.textContent = tail; if (atBottom) el.scrollTop = el.scrollHeight; }
  }
  setInterval(renderStatus, 250);

  function exportCSV() {
    if (!rows.length) return alert('Nothing logged yet.');
    if (status && status.logCount > rows.length && !confirm(`The participant computer has ${status.logCount} events but only ${rows.length} have arrived here. Export anyway?`)) return;
    FT.download(FT.toCSV(rows), FT.csvFilename(rows, $('pid').value));
  }

  loadUI(); renumber();
})();
