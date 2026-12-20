(() => {
  'use strict';

  /* ================================================================
     Config
     ================================================================ */
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_MS = 500;        // how often each window announces its bounds
  const PEER_TIMEOUT_MS = 1500;    // no heartbeat for this long = peer is gone
  const SWEEP_MS = 250;            // how often we check for dead peers
  const ADJACENCY_TOL = 100;       // max gap (px) between facing edges to count as side by side
  const MIN_OVERLAP = 40;          // min shared vertical overlap (px) for a portal
  const BALL_RADIUS = 22;
  const START_SPEED = 520;         // px/s
  const MAX_SPEED = 2600;          // px/s
  const RESTITUTION = 1;           // 1 = no energy lost on wall bounces
  const HANDOFF_COOLDOWN_MS = 150; // after receiving a ball, ignore portals briefly
  const RESPAWN_MS = 1000;         // nobody has a ball for this long = spawn a new one
  const GHOST_MAX_MS = 1500;
  const FLICK_WINDOW_MS = 100;     // pointer samples used to measure flick velocity

  /* ================================================================
     Setup
     ================================================================ */
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const portalLayer = document.getElementById('portals');
  const hudEl = {
    id: document.getElementById('hudId'),
    dot: document.getElementById('hudDot'),
    peers: document.getElementById('hudPeers'),
    left: document.getElementById('hudLeft'),
    right: document.getElementById('hudRight'),
    ball: document.getElementById('hudBall'),
    bounds: document.getElementById('hudBounds')
  };
  const spawnBtn = document.getElementById('spawnBtn');
  const hintEl = document.getElementById('hint');

  function makeId() {
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const a = new Uint32Array(4);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (let i = 0; i < 4; i++) a[i] = Math.random() * 4294967296;
    return Array.from(a, (n) => n.toString(16).padStart(8, '0')).join('-');
  }

  const myId = makeId();
  const shortId = (id) => id.slice(0, 8);
  hudEl.id.textContent = shortId(myId);

  if (!('BroadcastChannel' in window)) {
    hintEl.textContent = 'This browser has no BroadcastChannel support, so windows cannot talk to each other.';
    return;
  }
  const channel = new BroadcastChannel(CHANNEL_NAME);

  /* ================================================================
     State
     ================================================================
     ball      : the ball THIS window owns, in local viewport px, or null.
                 Exactly one window owns the ball at any time.
     ghost     : visual-only copy that keeps drawing in the window the ball
                 just left, until it is fully out of view. No physics, no
                 messages, so it can never become a duplicate.
     inFlight  : the handoff we sent and have not yet seen acknowledged.
     peers     : id -> { bounds, lastSeen, hasBall }
     ================================================================ */
  let ball = null;
  let ghost = null;
  let inFlight = null;
  let grab = null;
  const peers = new Map();

  const seenHandoffs = new Set();   // ids of handoffs we already accepted
  let cooldownUntil = 0;
  let lastBallSeen = performance.now();
  let spawnedAt = 0;

  let dpr = 1;
  let rafId = 0;
  let lastFrame = performance.now();
  let hbTimer = 0;
  let sweepTimer = 0;
  let lastSentKey = '';
  let lastSentAt = 0;
  let portals = { left: [], right: [] };
  let tornDown = false;

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  /* ================================================================
     Geometry: local viewport <-> shared screen space
     ================================================================ */
  function getWindowBounds() {
    const chromeOffsetY = window.outerHeight - window.innerHeight;
    return {
      id: myId,
      x: window.screenX,
      y: window.screenY + chromeOffsetY,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now()
    };
  }

  const boundsKey = (b) => b.x + '|' + b.y + '|' + b.width + '|' + b.height;

  function validBounds(b) {
    return !!b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0;
  }

  // Which peers are side by side with me, and over which stretch of screen-y
  function computePortals(me) {
    const left = [];
    const right = [];
    for (const [id, p] of peers) {
      const b = p.bounds;
      const top = Math.max(me.y, b.y);
      const bottom = Math.min(me.y + me.height, b.y + b.height);
      if (bottom - top < MIN_OVERLAP) continue;

      const gapRight = b.x - (me.x + me.width);
      const gapLeft = me.x - (b.x + b.width);
      if (Math.abs(gapRight) <= ADJACENCY_TOL) right.push({ id, top, bottom });
      else if (Math.abs(gapLeft) <= ADJACENCY_TOL) left.push({ id, top, bottom });
    }
    return { left, right };
  }

  const findSegment = (segs, screenY) => segs.find((s) => screenY >= s.top && screenY <= s.bottom) || null;

  /* ================================================================
     Messaging
     ================================================================
     state   { type, from, bounds, hasBall }          heartbeat + on resize/move
     hello   { type, from }                           "who is out there?"
     handoff { type, from, to, handoffId, side,
               screenX, screenY, vx, vy, speed, angle,
               radius, sentAt }                       ball crossing over
     ack     { type, from, to, handoffId }            receiver got it
     reset   { type, from }                           someone spawned a new ball
     bye     { type, from }                           window is closing
     ================================================================ */
  function send(msg) {
    try { channel.postMessage(msg); } catch (err) { /* channel closed */ }
  }

  function broadcastState() {
    const b = getWindowBounds();
    lastSentKey = boundsKey(b);
    lastSentAt = performance.now();
    send({ type: 'state', from: myId, bounds: b, hasBall: !!(ball || inFlight) });
  }

  channel.onmessage = (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object' || msg.from === myId) return;

    switch (msg.type) {
      case 'hello':
        broadcastState();
        break;

      case 'state': {
        if (!validBounds(msg.bounds)) return;
        const isNew = !peers.has(msg.from);
        peers.set(msg.from, {
          bounds: msg.bounds,
          lastSeen: performance.now(),
          hasBall: !!msg.hasBall
        });
        if (isNew) broadcastState();   // introduce ourselves right away
        break;
      }

      case 'handoff':
        onHandoff(msg);
        break;

      case 'ack':
        if (msg.to === myId && inFlight && inFlight.handoffId === msg.handoffId) {
          inFlight = null;
          const p = peers.get(msg.from);
          if (p) p.hasBall = true;
          lastBallSeen = performance.now();
        }
        break;

      case 'reset': {
        // Two windows may respawn at the same moment. The lower id keeps its ball.
        const justSpawned = performance.now() - spawnedAt < 800;
        if (ball && justSpawned && myId < msg.from) return;
        ball = null;
        ghost = null;
        inFlight = null;
        grab = null;
        lastBallSeen = performance.now();
        break;
      }

      case 'bye':
        peers.delete(msg.from);
        break;
    }
  };

  /* ================================================================
     Ball lifecycle
     ================================================================ */
  function spawnBall() {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const angle = (Math.random() - 0.5) * 1.0 + (Math.random() < 0.5 ? 0 : Math.PI);
    ball = {
      x: W / 2,
      y: H / 2,
      vx: Math.cos(angle) * START_SPEED,
      vy: Math.sin(angle) * START_SPEED,
      r: BALL_RADIUS
    };
    ghost = null;
    inFlight = null;
    grab = null;
    spawnedAt = performance.now();
    lastBallSeen = spawnedAt;
    send({ type: 'reset', from: myId });
    broadcastState();
  }

  // Called the moment the ball's center crosses a portal edge.
  function handoff(side, seg, me) {
    const sx = me.x + ball.x;          // local -> shared screen space
    const sy = me.y + ball.y;
    const speed = Math.hypot(ball.vx, ball.vy);

    const msg = {
      type: 'handoff',
      from: myId,
      to: seg.id,
      handoffId: makeId(),
      side,
      screenX: sx,
      screenY: sy,
      vx: ball.vx,
      vy: ball.vy,
      speed,
      angle: Math.atan2(ball.vy, ball.vx),
      radius: ball.r,
      sentAt: Date.now()
    };

    inFlight = { handoffId: msg.handoffId, to: seg.id, side, ball: { ...ball } };
    ghost = { ...ball, side, expires: performance.now() + GHOST_MAX_MS };

    // Give up ownership in the same tick we send. From here on this window
    // has no ball, so no later frame can send a second handoff.
    ball = null;
    lastBallSeen = performance.now();
    send(msg);
  }

  function onHandoff(msg) {
    if (msg.to !== myId) return;

    // Duplicate delivery: do not spawn a second ball, just re-acknowledge.
    if (seenHandoffs.has(msg.handoffId)) {
      send({ type: 'ack', from: myId, to: msg.from, handoffId: msg.handoffId });
      return;
    }
    seenHandoffs.add(msg.handoffId);
    if (seenHandoffs.size > 50) seenHandoffs.delete(seenHandoffs.values().next().value);

    if (![msg.screenX, msg.screenY, msg.vx, msg.vy, msg.radius].every(Number.isFinite)) return;

    // Screen space -> MY local space, using MY bounds right now.
    // This is where a vertical offset between the two windows gets corrected.
    const me = getWindowBounds();
    const r = msg.radius;
    ball = {
      x: msg.screenX - me.x,
      y: clamp(msg.screenY - me.y, r, Math.max(r, me.height - r)),
      vx: msg.vx,
      vy: msg.vy,
      r
    };
    ghost = null;
    inFlight = null;
    grab = null;
    cooldownUntil = performance.now() + HANDOFF_COOLDOWN_MS;
    lastBallSeen = performance.now();

    send({ type: 'ack', from: myId, to: msg.from, handoffId: msg.handoffId });
    broadcastState();
  }

  // The peer we handed the ball to disappeared before acknowledging: take it back.
  function reclaimBall() {
    const me = getWindowBounds();
    const b = inFlight.ball;
    const right = inFlight.side === 'right';
    ball = {
      x: right ? me.width - b.r : b.r,
      y: clamp(b.y, b.r, Math.max(b.r, me.height - b.r)),
      vx: right ? -Math.abs(b.vx) : Math.abs(b.vx),
      vy: b.vy,
      r: b.r
    };
    inFlight = null;
    ghost = null;
  }

  /* ================================================================
     Physics
     ================================================================ */
  function step(dt, me, now) {
    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;

    const W = me.width;
    const H = me.height;
    const r = ball.r;

    // Top and bottom are always walls
    if (ball.y - r < 0 && ball.vy < 0) { ball.y = r; ball.vy = -ball.vy * RESTITUTION; }
    else if (ball.y + r > H && ball.vy > 0) { ball.y = H - r; ball.vy = -ball.vy * RESTITUTION; }

    // Left and right are walls unless a portal is open at the ball's height
    if (ball.vx > 0 && ball.x + r > W) {
      const seg = findSegment(portals.right, me.y + ball.y);
      if (seg && now >= cooldownUntil) {
        if (ball.x >= W) handoff('right', seg, me);   // center crossed the edge
      } else {
        ball.x = W - r;
        ball.vx = -ball.vx * RESTITUTION;
      }
    } else if (ball.vx < 0 && ball.x - r < 0) {
      const seg = findSegment(portals.left, me.y + ball.y);
      if (seg && now >= cooldownUntil) {
        if (ball.x <= 0) handoff('left', seg, me);
      } else {
        ball.x = r;
        ball.vx = -ball.vx * RESTITUTION;
      }
    }
  }

  function stepGhost(dt, me, now) {
    ghost.x += ghost.vx * dt;
    ghost.y += ghost.vy * dt;
    const gone =
      (ghost.side === 'right' && ghost.x - ghost.r > me.width) ||
      (ghost.side === 'left' && ghost.x + ghost.r < 0) ||
      now > ghost.expires;
    if (gone) ghost = null;
  }

  /* ================================================================
     Click and flick
     ================================================================ */
  canvas.addEventListener('pointerdown', (e) => {
    if (!ball || grab) return;
    if (Math.hypot(e.clientX - ball.x, e.clientY - ball.y) > ball.r + 14) return;
    canvas.setPointerCapture(e.pointerId);
    grab = {
      pointerId: e.pointerId,
      ox: ball.x - e.clientX,
      oy: ball.y - e.clientY,
      samples: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }]
    };
    ball.vx = 0;
    ball.vy = 0;
    canvas.classList.add('is-grabbing');
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!grab) {
      const near = ball && Math.hypot(e.clientX - ball.x, e.clientY - ball.y) <= ball.r + 14;
      canvas.style.cursor = near ? 'grab' : 'default';
      return;
    }
    if (e.pointerId !== grab.pointerId || !ball) return;
    ball.x = clamp(e.clientX + grab.ox, ball.r, window.innerWidth - ball.r);
    ball.y = clamp(e.clientY + grab.oy, ball.r, window.innerHeight - ball.r);
    grab.samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    while (grab.samples.length > 2 && e.timeStamp - grab.samples[0].t > FLICK_WINDOW_MS) grab.samples.shift();
  });

  function releaseGrab(e) {
    if (!grab) return;
    if (e && e.pointerId !== undefined && e.pointerId !== grab.pointerId) return;

    const s = grab.samples;
    const first = s[0];
    const last = s[s.length - 1];
    const stillFor = (e && e.timeStamp ? e.timeStamp : performance.now()) - last.t;
    const dtSec = (last.t - first.t) / 1000;

    if (ball && dtSec > 0.008 && stillFor < 80) {
      let vx = (last.x - first.x) / dtSec;
      let vy = (last.y - first.y) / dtSec;
      const speed = Math.hypot(vx, vy);
      if (speed > MAX_SPEED) { vx = (vx / speed) * MAX_SPEED; vy = (vy / speed) * MAX_SPEED; }
      if (speed > 40) { ball.vx = vx; ball.vy = vy; }
    }
    grab = null;
    canvas.classList.remove('is-grabbing');
  }

  canvas.addEventListener('pointerup', releaseGrab);
  canvas.addEventListener('pointercancel', releaseGrab);
  canvas.addEventListener('lostpointercapture', releaseGrab);
  window.addEventListener('blur', () => releaseGrab(null));

  spawnBtn.addEventListener('click', spawnBall);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'r' || e.key === 'R') spawnBall();
  });

  /* ================================================================
     Rendering
     ================================================================ */
  function resize() {
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    if (ball) {
      ball.x = clamp(ball.x, ball.r, Math.max(ball.r, window.innerWidth - ball.r));
      ball.y = clamp(ball.y, ball.r, Math.max(ball.r, window.innerHeight - ball.r));
    }
    broadcastState();
  }

  function drawBall(b) {
    const g = ctx.createRadialGradient(b.x - b.r * 0.35, b.y - b.r * 0.35, b.r * 0.1, b.x, b.y, b.r);
    g.addColorStop(0, '#fffdf4');
    g.addColorStop(1, '#d6d1bb');
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 6;
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    if (ghost) drawBall(ghost);
    if (ball) drawBall(ball);
  }

  // Glow strips are DOM elements (styled in CSS), one per open portal segment
  const portalEls = { left: [], right: [] };
  let portalKey = '';

  function syncPortalEls(me) {
    const key = ['left', 'right']
      .map((side) => portals[side]
        .map((s) => s.id + ':' + Math.round(s.top - me.y) + ':' + Math.round(s.bottom - me.y))
        .join(','))
      .join('|');
    if (key === portalKey) return;
    portalKey = key;

    for (const side of ['left', 'right']) {
      const segs = portals[side];
      const els = portalEls[side];
      while (els.length < segs.length) {
        const el = document.createElement('div');
        el.className = 'portal portal-' + side;
        portalLayer.appendChild(el);
        els.push(el);
      }
      els.forEach((el, i) => {
        const s = segs[i];
        if (!s) { el.hidden = true; return; }
        el.hidden = false;
        el.style.top = (s.top - me.y) + 'px';
        el.style.height = (s.bottom - s.top) + 'px';
      });
    }
  }

  /* ================================================================
     HUD
     ================================================================ */
  const anyPeerHasBall = () => {
    for (const p of peers.values()) if (p.hasBall) return true;
    return false;
  };

  function edgeLabel(segs) {
    return segs.length === 0 ? 'Wall' : segs.length === 1 ? 'Portal' : 'Portal x' + segs.length;
  }

  function renderHUD() {
    const me = getWindowBounds();
    const n = peers.size;
    hudEl.dot.classList.toggle('is-on', n > 0);
    hudEl.peers.textContent = n === 0 ? 'Searching' : n === 1 ? 'Connected' : 'Connected (' + n + ')';
    hudEl.left.textContent = edgeLabel(portals.left);
    hudEl.right.textContent = edgeLabel(portals.right);
    hudEl.ball.textContent = ball ? (grab ? 'Held' : 'In this window')
      : inFlight ? 'In transit'
      : anyPeerHasBall() ? 'In another window'
      : 'None';
    hudEl.bounds.textContent = Math.round(me.x) + ',' + Math.round(me.y) + ' ' + me.width + 'x' + me.height;

    const linked = portals.left.length + portals.right.length > 0;
    if (n === 0) {
      hintEl.textContent = 'Looking for another window. Open this page in a second window and tile the two side by side.';
    } else if (!linked) {
      hintEl.textContent = 'Window found, but the edges are not lined up. Snap the two windows next to each other, touching.';
    } else if (ball && !grab && Math.hypot(ball.vx, ball.vy) < 40) {
      hintEl.textContent = 'Flick the ball toward the glowing edge.';
    } else {
      hintEl.textContent = '';
    }
  }

  /* ================================================================
     Loops
     ================================================================ */
  function frame() {
    rafId = requestAnimationFrame(frame);

    const now = performance.now();
    const dt = Math.min((now - lastFrame) / 1000, 0.05);   // clamp after tab stalls
    lastFrame = now;

    const me = getWindowBounds();

    // Window moved or resized: tell peers (throttled)
    if (boundsKey(me) !== lastSentKey && now - lastSentAt > 40) broadcastState();

    portals = computePortals(me);
    syncPortalEls(me);

    if (ball && !grab) step(dt, me, now);
    if (ghost) stepGhost(dt, me, now);
    draw();
  }

  function sweep() {
    const now = performance.now();
    for (const [id, p] of peers) {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) peers.delete(id);
    }
    if (inFlight && !peers.has(inFlight.to)) reclaimBall();

    if (ball || inFlight || anyPeerHasBall()) lastBallSeen = now;
    else if (now - lastBallSeen > RESPAWN_MS) spawnBall();

    renderHUD();
  }

  /* ================================================================
     Teardown
     ================================================================ */
  function teardown() {
    if (tornDown) return;
    tornDown = true;
    send({ type: 'bye', from: myId });
    cancelAnimationFrame(rafId);
    clearInterval(hbTimer);
    clearInterval(sweepTimer);
    channel.onmessage = null;
    channel.close();
  }

  window.addEventListener('beforeunload', teardown);
  window.addEventListener('pagehide', (e) => { if (!e.persisted) teardown(); });
  window.addEventListener('resize', resize);

  /* ================================================================
     Init
     ================================================================ */
  resize();
  send({ type: 'hello', from: myId });
  hbTimer = setInterval(broadcastState, HEARTBEAT_MS);
  sweepTimer = setInterval(sweep, SWEEP_MS);

  // Give existing windows a moment to answer "hello" before deciding to spawn
  setTimeout(() => {
    if (!ball && !inFlight && !anyPeerHasBall()) spawnBall();
  }, 400);

  rafId = requestAnimationFrame(frame);
})();
