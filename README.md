# Flow Tetris

A minimal, greyscale Tetris built for a flow-state study (UX & Biometrics, Loyola University Chicago).
The participant plays on one computer; the experimenter controls speed and logs data from a second computer.

- **Participant page:** `game.html`. Only the game is on screen: greyscale pieces, score and next piece above the board, no sound.
- **Experimenter page:** `control.html`. Live speed control, schedules (manual or randomized), practice round, settings, sync markers, live status, and CSV export.

Hosted with GitHub Pages: `https://<github-user>.github.io/tetris-flow/`

---

## Running a session

1. **Participant Mac:** open `…/game.html` in Chrome. A 6-character **session code** appears on the board.
   Click the board once to go full screen, or use kiosk mode (below).
2. **Experimenter Mac:** open `…/control.html`, type the code, and click **Connect**.
   The header turns green, and the connection panel shows the route (direct or relayed) and the round-trip time.
3. Enter the **participant ID**, then click **Start practice**. Practice uses a different piece seed than the real session.
4. Start your EEG, GSR and eye-tracker recordings, then press **Send sync marker** (see *Timing* below).
5. Click **Start session**. Speed follows either your manual clicks or the schedule.
6. Click **Stop & export** to download the CSV. Use **Also save a copy on participant computer** for a second copy.
7. Before the next person, click **Clear log for new participant**.

The game stops showing the session code once the experimenter connects, and the participant never sees any controls.

### Kiosk mode (recommended for the participant Mac)
Kiosk mode locks Chrome into full screen with no tabs, address bar or menus. Quit Chrome completely (⌘Q), then run this in Terminal:

```bash
open -a "Google Chrome" --args --kiosk "https://<github-user>.github.io/tetris-flow/game.html"
```
To exit, press ⌘Q.

---

## How the two computers connect

The two pages connect directly to each other over an encrypted WebRTC link, using [PeerJS](https://peerjs.com).
The free public PeerJS server is used only for the initial handshake. **Game data never passes through or is stored on any server.**
If a network blocks direct connections, PeerJS falls back to its free relay (TURN) servers, and the control panel then shows `route: relayed (TURN)`.

The **participant page is the source of truth.** It runs the game, the speed schedule and the event log. If the link drops:
- the game keeps running, the schedule keeps its timing, and every event is still logged;
- the participant computer keeps a backup copy of the log in browser storage, so it survives a page reload;
- the control page reconnects automatically and downloads any events it missed.

Hidden backup export on the participant computer: **⌘ + Shift + E**.

**Self-hosted broker (optional):** if the free PeerJS server is ever unreliable, run your own [PeerServer](https://github.com/peers/peerjs-server).
Then add `?broker=host:port&brokerpath=/path` to **both** page URLs.

---

## Timing and synchronization with biometrics

- All timestamps come from the **participant computer's clock.**
- `epoch_ms` is a high-resolution timestamp (performance.timeOrigin + performance.now(), monotonic within the page).
  `wall_clock_ms` is the regular system clock (Date.now()).
- If your EEG, GSR or eye-tracking software records on a *different* computer, align the data using `sync_marker` events.
  Press the button and add a marker in the other system at the same moment. For millisecond-level alignment, enable the **photodiode marker**:
  a 50px square in the bottom-left corner flashes white for 100 ms on sync markers, speed changes and phase starts. Place a light sensor over it.
- `link_check` events (every 30 s) record the network round trip and the estimated clock offset between the two computers.
- Eye tracking: `board_geometry` events record the board's exact pixel position on screen at the start of each phase and on any resize.

---

## Speed levels

Speed follows the standard Tetris Guideline gravity curve: milliseconds per row = `(0.8 − (L−1)·0.007)^(L−1) · 1000`.

| Level | ms/row | Level | ms/row | Level | ms/row |
|---|---|---|---|---|---|
| 1 | 1000 | 6 | 262 | 11 | 43 |
| 2 | 793 | 7 | 189.7 | 12 | 28.2 |
| 3 | 617.8 | 8 | 134.7 | 13 | 18.2 |
| 4 | 472.7 | 9 | 93.9 | 14 | 11.4 |
| 5 | 355.2 | 10 | 64.2 | 15 | 7.1 |

Standard Tetris speed-up (one level per N lines cleared) is **off by default**. You can turn it on in the control panel.

## Gameplay details
- Controls: ← → move, ↓ soft drop, ↑ rotate clockwise, Space hard drop, Enter continues after a game-over pop-up.
- Pieces: seeded "7-bag" randomizer. **The same seed gives every participant the identical piece sequence.**
- Super Rotation System wall kicks, 500 ms lock delay (max 15 resets), 167 ms auto-repeat delay and 33 ms auto-repeat rate for held left/right.
- No ghost piece and no hold.
- Scoring: 100 / 300 / 500 / 800 × level for 1–4 lines, +1 per soft-drop row, +2 per hard-drop row.
  **Because points scale with level, compare conditions using `lines`, not `score`.**
- Game over: either clear the board and continue instantly (default), or pause with a pop-up and a Continue button (`wait_ms` is logged).

---

## CSV data dictionary

| Column | Meaning |
|---|---|
| participant_id | ID entered in the control panel |
| event_index | Sequential number within one load of the game page |
| window_id | Random ID for each load of the game page (changes if the page is reloaded) |
| epoch_ms | High-resolution timestamp in Unix ms, from the participant computer |
| wall_clock_ms | System clock (Date.now()) when the event was logged |
| iso_utc | `epoch_ms` as an ISO date-time in UTC |
| perf_ms | Milliseconds since the game page loaded |
| phase | `idle`, `practice`, `main` or `ended` |
| event | Event name (see below) |
| play_ms | Active play time in the current phase (excludes countdown, pauses and pop-ups) |
| level / gravity_ms | Speed level and its ms per row when the event occurred |
| score / lines / game_overs | Running totals for the current phase |
| details | Event-specific `key=value` pairs, separated by `;` |

**Events**

| Event | Details |
|---|---|
| `phase_prepare` | Seed, starting level, speed mode, the full schedule and how it was generated, all settings |
| `countdown_start` / `phase_start` / `phase_end` | End reason, play time, score, lines, game overs, pieces |
| `speed_change` | from, to, gravity_ms, source (`initial`, `manual`, `schedule`, `auto_level_up`) |
| `schedule_start` / `schedule_segment` / `schedule_loop` / `schedule_complete` / `schedule_stopped` | Schedule progress |
| `key_down` / `key_up` | Key and action (OS key-repeat events are ignored) |
| `piece_spawn` | piece (I, O, T, S, Z, J, L; note `O` is the letter), sequence number, next piece |
| `piece_lock` | piece, x, y, rotation, hard drop, ms_since_spawn, stack_height (0–22) |
| `line_clear` | count, points, total_lines, stack_height |
| `game_over` / `game_over_popup_shown` / `continue_clicked` / `board_restart` | Reason, board number, wait_ms |
| `pause` / `resume` | Experimenter pause |
| `sync_marker` | Label, plus the click time on the experimenter computer's clock |
| `link_check` | Round trip, estimated clock offset (participant minus experimenter), route |
| `board_geometry` | Board position and size in px, viewport, screen, devicePixelRatio, full-screen state |
| `window_focus` / `window_blur` / `visibility_change` / `fullscreen_change` | Whether the participant left the game |
| `control_connected` / `control_disconnected` / `network_*` | Connection events |
| `settings_change` | All current settings |

---

## Files
```
index.html          landing page with links to both pages
game.html           participant page
control.html        experimenter page
assets/common.js    shared helpers (speed curve, seeded random, CSV export)
assets/game.js      game engine, schedule, logging, networking (participant side)
assets/control.js   control panel logic (experimenter side)
assets/vendor/      PeerJS 1.5.5 (MIT license)
```
