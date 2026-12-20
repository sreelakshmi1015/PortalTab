# PortalTab

A ball that travels between two browser windows placed side by side. Built with plain HTML, CSS and JavaScript. Windows talk through the `BroadcastChannel` API and share one coordinate system: the desktop screen.

**Live site:** https://YOUR-USERNAME.github.io/YOUR-REPO/

![PortalTab screenshot](screenshots/two-windows.png)

Screen recording: `screenshots/demo.gif`

## How to run it

1. Open the live site (or `index.html` served locally) in a browser window.
2. Open the **same URL** in a second window, in the **same browser and profile**. Incognito windows and different browsers cannot talk to each other.
3. Put the two windows side by side so their edges touch:
   - Windows: `Win + ←` on one window and `Win + →` on the other
   - macOS: hold the green button and choose Tile Window to Left/Right of Screen
   - Linux: drag each window to a screen edge to snap it
4. Keep both windows at the same browser zoom (100% is best) and both visible on screen.
5. The facing edges glow mint. Grab the ball, flick it toward the glowing edge, and release.

If the ball gets lost, press **Reset / Spawn ball** (or the `R` key).

Run locally with any static server, for example:

```bash
python3 -m http.server 8000
```

## Features

- Ball with delta-time motion on `requestAnimationFrame`, bouncing off the viewport walls
- Click and flick: grab the ball, drag, release. Launch speed comes from the pointer's last 100 ms of movement
- Peer discovery over `BroadcastChannel`, with a HUD showing window ID, peer status, edge state, ball location and bounds
- Left and right portals when windows are side by side, glowing only along the stretch where the two windows overlap vertically
- Ball keeps its vertical screen position, velocity and angle across the handoff
- The ball is drawn in both windows while it straddles the edge (see "Ghost ball" below)
- Heartbeat: a closed window is dropped within 1.5 s and its edge turns back into a solid wall
- Works with 3 or more windows in a row, since each edge can hold several portals
- Clean teardown on `beforeunload` / `pagehide`: sends `bye`, stops the loop and timers, closes the channel

## Files

| File | Purpose |
| --- | --- |
| `index.html` | Canvas, portal layer, HUD |
| `style.css` | Full-viewport layout, portal glow, HUD |
| `script.js` | Geometry, messaging, physics, flick input, heartbeat |

## Coordinates

Every window measures itself with `getWindowBounds()`:

```js
x: window.screenX,
y: window.screenY + (window.outerHeight - window.innerHeight),  // skip the browser toolbar
width: window.innerWidth,
height: window.innerHeight
```

A local point becomes a shared screen point by adding `x` and `y`. A shared point becomes local by subtracting them.

## Messages

All messages go over one channel, `portaltab-sync`.

| Type | When | Main fields |
| --- | --- | --- |
| `hello` | On load | `from` |
| `state` | Every 500 ms, on resize, on window move, on discovery | `from`, `bounds`, `hasBall` |
| `handoff` | Ball crosses a portal | see Question 01 |
| `ack` | Receiver accepted the ball | `to`, `handoffId` |
| `reset` | Someone spawned a new ball | `from` |
| `bye` | Window closing | `from` |

## README questions

### Question 01

> What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's y position so it lines up.

`handoff()` in `script.js` sends this message:

```js
{
  type: 'handoff',
  from: myId,            // sender window
  to: seg.id,            // the one target window
  handoffId: makeId(),   // unique id, used for de-duplication
  side: 'right',         // or 'left'
  screenX, screenY,      // ball center in shared screen space
  vx, vy,                // velocity in px/s
  speed,                 // Math.hypot(vx, vy)
  angle,                 // Math.atan2(vy, vx)
  radius,
  sentAt: Date.now()
}
```

The ball is sent in **screen** coordinates, not local ones. The sender converts local to screen with its own bounds:

```js
const sx = me.x + ball.x;
const sy = me.y + ball.y;
```

The y adjustment happens on the **receiver**, in `onHandoff()`. It subtracts its own current bounds:

```js
const me = getWindowBounds();
ball = {
  x: msg.screenX - me.x,
  y: clamp(msg.screenY - me.y, r, Math.max(r, me.height - r)),
  vx: msg.vx,
  vy: msg.vy,
  r
};
```

Example: Window A's content starts at screen y = 100 and Window B's at y = 160, so B is 60 px lower. The ball leaves A at local y = 300, which is screen y = 400. B computes 400 - 160 = 240, so the ball appears at local y = 240 in B. It is at the same height on the monitor, so it lines up.

Because of this, the portal only exists where the windows overlap. `computePortals()` takes `max(top)` and `min(bottom)` of the two windows in screen space. `step()` only opens the edge if the ball's screen y (`me.y + ball.y`) falls inside that range. Outside it, the edge acts as a wall and the ball bounces.

### Question 02

> Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?

Take a ball moving right toward an open portal. In `step()`:

1. The ball moves: `ball.x += ball.vx * dt`.
2. The check `ball.vx > 0 && ball.x + r > W` becomes true as the ball touches the edge. `findSegment(portals.right, me.y + ball.y)` finds an open portal at this height, so the ball is **not** bounced. It keeps going, half in the window and half out.
3. On the first frame where `ball.x >= W` (center on the edge), `step()` calls `handoff('right', seg, me)`.
4. `handoff()` builds the message, stores a copy in `inFlight`, and then runs `ball = null` before it posts the message. All of this runs in one synchronous call.

That `ball = null` is the main guard. The loop only calls `step()` when `ball` exists (`if (ball && !grab) step(...)`), so the next frame has nothing to send. A second handoff cannot be produced. Extra guards:

- **`inFlight`** remembers the handoff until the receiver sends back an `ack`. While it is set, this window reports `hasBall: true`, so it never respawns a ball. If the receiver disappears first, `reclaimBall()` returns the ball to this window.
- **Receiver de-duplication.** `onHandoff()` checks `seenHandoffs` for the `handoffId`. A repeated message is only re-acknowledged and never creates a second ball. It also ignores any message whose `to` is not its own id.
- **Cooldown.** After receiving a ball, the receiver ignores portals for 150 ms (`cooldownUntil`), so the ball cannot bounce straight back.
- **Single owner.** `reset` makes every other window drop its ball when a new one is spawned. If two windows respawn at the same moment, the lower window id keeps its ball.

### Ghost ball

At the instant of handoff the ball is half in each window. The sender keeps a **ghost**: a drawing-only copy that moves in a straight line until it is fully outside the viewport. It has no physics and sends no messages, so it cannot count as a second ball. This keeps the crossing visually continuous.

## Heartbeat

Each window sends `state` every 500 ms. `sweep()` runs every 250 ms and removes any peer not heard from in 1.5 s. That removes the peer's portal segment on the next frame, so the glow disappears and the edge is solid again. A window that closes normally sends `bye` and is removed straight away.

## Known limits

- `window.screenX` and `outerHeight` are approximations of the visible area. On some setups the numbers are a few pixels off, so alignment can be slightly out. The 100 px adjacency tolerance (`ADJACENCY_TOL`) absorbs this.
- Browsers can slow down timers and animation in windows that are hidden or fully covered. Keep both windows visible.
- Browser side panels (for example a sidebar or DevTools docked to the side) change the measured sizes and are not accounted for.

## Checklist

- [x] Peer discovery over BroadcastChannel
- [x] Delta-time ball motion on requestAnimationFrame
- [x] Click and flick
- [x] Local to screen coordinate mapping with chrome offset
- [x] Horizontal handoff keeping velocity and vertical alignment
- [x] Glowing portal edges
- [x] Heartbeat timeout (1.5 s) restoring solid walls
- [x] Reset / Spawn ball button
- [x] Optional: 3+ windows in a row
- [x] Teardown on `beforeunload`
- [ ] Zero console errors (check in DevTools in both windows)
- [ ] Screenshots added, live site deployed
