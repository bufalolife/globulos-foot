
'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.send('OK'));

const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 2048
});

const W = 780;
const H = 430;
const GOAL_TOP = 150;
const GOAL_BOTTOM = 280;
const CORNER_CUT = 58;
const MAX_ARROW = 130;
let preparationMs = 10000;

const BALL_RADIUS = 20;
const BALL_IMPULSE_SCALE = 0.62;
const BALL_RESTITUTION = 0.90;

const posts = [
  { id: 'post-1', x: 0, y: GOAL_TOP, r: 10 },
  { id: 'post-2', x: 0, y: GOAL_BOTTOM, r: 10 },
  { id: 'post-3', x: W, y: GOAL_TOP, r: 10 },
  { id: 'post-4', x: W, y: GOAL_BOTTOM, r: 10 }
];

const seats = { red: null, blue: null };
const scores = { red: 0, blue: 0 };
const ready = { red: false, blue: false };

let bodies = [];
let ball;
let phase = 'waiting';
let deadline = 0;
let movingSince = 0;
let settledSince = 0;
let message = 'En attente de deux participants';
let winner = null;

let effectId = 0;
const effects = [];
const lastImpact = new Map();

function connected() {
  return Boolean(seats.red && seats.blue);
}

function effect(type, data = {}) {
  effects.push({
    id: ++effectId,
    time: Date.now(),
    type,
    ...data
  });

  while (effects.length > 100) effects.shift();
}

function impact(a, b, nx, ny, speed, x, y) {
  if (speed < 18) return;

  const key = [a.id, b.id].sort().join(':');
  const now = Date.now();

  if (now - (lastImpact.get(key) || 0) < 110) return;
  lastImpact.set(key, now);

  effect('impact', {
    a: a.id,
    b: b.id,
    nx,
    ny,
    strength: Math.min(1, speed / 420),
    x,
    y
  });
}

function resetPositions() {
  bodies = [];

  for (const team of ['red', 'blue']) {
    const positions = team === 'red'
      ? [[285, 215], [205, 155], [205, 275]]
      : [[495, 215], [575, 155], [575, 275]];

    positions.forEach(([x, y], i) => {
      bodies.push({
        id: `${team}-${i}`,
        team,
        x,
        y,
        vx: 0,
        vy: 0,
        r: 26,
        inv: 0.25,
        alive: true,
        arrow: { x: 0, y: 0 },
        color: team === 'red' ? '#e8794f' : '#42b8d5',
        skin: 'classic'
      });
    });
  }

  ball = {
    id: 'ball',
    x: W / 2,
    y: H / 2,
    vx: 0,
    vy: 0,
    r: BALL_RADIUS,
    inv: 1,
    scaleX: 1,
    scaleY: 1,
    scaleVX: 0,
    scaleVY: 0
  };
}

function prepare() {
  if (!connected()) {
    phase = 'waiting';
    return;
  }

  phase = 'preparing';
  deadline = Date.now() + preparationMs;
  ready.red = ready.blue = false;
  message = 'Réglez vos flèches';

  for (const b of bodies) {
    b.vx = b.vy = 0;
    b.arrow = { x: 0, y: 0 };
  }

  ball.vx = ball.vy = 0;
}

function startMatch() {
  scores.red = scores.blue = 0;
  winner = null;
  resetPositions();
  prepare();
}

function launch() {
  if (phase !== 'preparing' || !connected()) return;

  phase = 'moving';
  movingSince = Date.now();
  settledSince = 0;
  message = 'C’est parti !';

  for (const b of bodies) {
    if (!b.alive) continue;

    b.vx = b.arrow.x * 4.2;
    b.vy = b.arrow.y * 4.2;
  }

  effect('launch');
}

function point(team, text) {
  if (phase !== 'moving') return;

  scores[team]++;
  message = text;
  bodies.forEach(b => { b.vx = b.vy = 0; });
  ball.vx = ball.vy = 0;

  effect('goal', { team });

  if (scores[team] >= 4) {
    phase = 'finished';
    winner = team;
    ready.red = ready.blue = false;
    message = `Victoire des ${team === 'red' ? 'rouges' : 'bleus'} !`;
  } else {
    phase = 'goal';
    deadline = Date.now() + 2200;
  }
}

function send(ws, data) {
  if (
    ws.readyState === WebSocket.OPEN &&
    ws.bufferedAmount < 150000
  ) {
    ws.send(JSON.stringify(data));
  }
}

function stateFor(team) {
  return {
    type: 'state',
    phase,
    remaining: phase === 'preparing'
      ? Math.max(0, deadline - Date.now())
      : 0,
    scores,
    ready,
    message,
    winner,
    effects: effects.filter(e => Date.now() - e.time < 1500),
    bodies: bodies.map(b => ({
      id: b.id,
      team: b.team,
      x: b.x,
      y: b.y,
      r: b.r,
      alive: b.alive,
      color: b.color,
      skin: b.skin,
      arrow: phase === 'preparing' && b.team !== team
        ? null
        : b.arrow
    })),
    ball: {
      x: ball.x,
      y: ball.y,
      r: ball.r,
      scaleX: ball.scaleX,
      scaleY: ball.scaleY
    }
  };
}

resetPositions();

wss.on('connection', ws => {
  const team = !seats.red ? 'red' : !seats.blue ? 'blue' : null;

  ws.team = team;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});

  if (team) seats[team] = ws;

  send(ws, { type: 'init', team });

  if (connected() && phase === 'waiting') startMatch();

  send(ws, stateFor(team));

  let count = 0;
  let windowStart = Date.now();

  ws.on('message', (raw, binary) => {
    if (binary || !team) return;

    const now = Date.now();

    if (now - windowStart >= 1000) {
      count = 0;
      windowStart = now;
    }

    if (++count > 100) return;

    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (!data || typeof data !== 'object') return;

    if (phase === 'preparing' && now >= deadline) launch();

    // Le joueur rouge choisit le temps avant le début de la partie.
    if (data.type === 'settings' && team === 'red' && phase === 'waiting') {
      const seconds = Number(data.preparationSeconds);
      if ([5, 10, 15, 20, 30].includes(seconds)) {
        preparationMs = seconds * 1000;
      }
    }

    // Apparence personnalisée de chaque équipe.
    if (data.type === 'customize') {
      const color =
        typeof data.color === 'string' &&
        /^#[0-9a-fA-F]{6}$/.test(data.color)
          ? data.color
          : null;

      const skins = ['classic', 'spikes', 'robot', 'alien'];
      const skin = skins.includes(data.skin) ? data.skin : 'classic';

      for (const b of bodies) {
        if (b.team === team) {
          if (color) b.color = color;
          b.skin = skin;
        }
      }
    }

    if (data.type === 'arrow') {
      if (phase !== 'preparing' || ready[team]) return;

      const b = bodies.find(b =>
        b.id === data.id && b.team === team && b.alive
      );

      if (
        !b ||
        !Number.isFinite(data.x) ||
        !Number.isFinite(data.y)
      ) return;

      let x = data.x;
      let y = data.y;
      const length = Math.hypot(x, y);

      if (length > MAX_ARROW) {
        x *= MAX_ARROW / length;
        y *= MAX_ARROW / length;
      }

      b.arrow = { x, y };
    }

    if (data.type === 'ready' && phase === 'preparing') {
      ready[team] = data.value === true;
      if (ready.red && ready.blue) launch();
    }

    if (data.type === 'restart' && phase === 'finished') {
      startMatch();
    }
  });

  ws.on('close', () => {
    if (!team || seats[team] !== ws) return;

    seats[team] = null;
    phase = 'waiting';
    winner = null;
    ready.red = ready.blue = false;
    message = 'Un participant est parti. En attente d’un adversaire.';
    resetPositions();
  });
});

function deformBall(nx, ny, impactSpeed) {
  const amount = Math.min(0.22, Math.max(0.045, impactSpeed / 1500));
  const compressionX = amount * Math.abs(nx);
  const compressionY = amount * Math.abs(ny);

  ball.scaleX = Math.min(ball.scaleX, 1 - compressionX);
  ball.scaleY = Math.min(ball.scaleY, 1 - compressionY);

  if (compressionX > compressionY) {
    ball.scaleY = Math.max(ball.scaleY, 1 + compressionX * 0.42);
  } else {
    ball.scaleX = Math.max(ball.scaleX, 1 + compressionY * 0.42);
  }
}

function updateBallDeformation(dt) {
  const stiffness = 115;
  const damping = 13;

  for (const axis of ['scaleX', 'scaleY']) {
    const velocityKey = axis === 'scaleX' ? 'scaleVX' : 'scaleVY';
    const acceleration = (1 - ball[axis]) * stiffness;

    ball[velocityKey] = (ball[velocityKey] + acceleration * dt) *
      Math.exp(-damping * dt);

    ball[axis] += ball[velocityKey] * dt;
    ball[axis] = Math.max(0.78, Math.min(1.16, ball[axis]));
  }
}

function collide(a, b) {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  let distance = Math.hypot(dx, dy);

  const minimum = a.r + b.r;
  if (distance >= minimum) return;

  if (distance < 0.0001) {
    dx = 1;
    dy = 0;
    distance = 1;
  }

  const nx = dx / distance;
  const ny = dy / distance;
  const mass = a.inv + b.inv;
  const overlap = minimum - distance;

  a.x -= nx * overlap * a.inv / mass;
  a.y -= ny * overlap * a.inv / mass;
  b.x += nx * overlap * b.inv / mass;
  b.y += ny * overlap * b.inv / mass;

  const relative =
    (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;

  if (relative >= 0) return;

  const ballContact = a === ball || b === ball;
  const restitution = ballContact ? BALL_RESTITUTION : 0.97;
  const transfer = ballContact ? BALL_IMPULSE_SCALE : 1;
  const impulse = -(1 + restitution) * relative / mass * transfer;

  // Les impulsions de plusieurs globz se cumulent : le pinch est conservé.
  a.vx -= impulse * nx * a.inv;
  a.vy -= impulse * ny * a.inv;
  b.vx += impulse * nx * b.inv;
  b.vy += impulse * ny * b.inv;

  if (ballContact) deformBall(nx, ny, -relative);

  impact(
    a, b, nx, ny, -relative,
    a.x + nx * a.r,
    a.y + ny * a.r
  );
}

function collidePost(o, post) {
  let dx = o.x - post.x;
  let dy = o.y - post.y;
  let distance = Math.hypot(dx, dy);
  const minimum = o.r + post.r;

  if (distance >= minimum) return;

  if (distance < 0.0001) {
    dx = post.x === 0 ? 1 : -1;
    dy = 0;
    distance = 1;
  }

  const nx = dx / distance;
  const ny = dy / distance;

  o.x = post.x + nx * minimum;
  o.y = post.y + ny * minimum;

  const velocity = o.vx * nx + o.vy * ny;

  if (velocity < 0) {
    o.vx -= 1.94 * velocity * nx;
    o.vy -= 1.94 * velocity * ny;

    impact(o, post, nx, ny, -velocity, post.x, post.y);
  }
}

function wallImpact(o, nx, ny, speed) {
  impact(
    o,
    { id: `wall-${nx}-${ny}` },
    nx, ny, speed,
    o.x - nx * o.r,
    o.y - ny * o.r
  );
}

function bounds(o) {
  if (o.y < o.r) {
    o.y = o.r;

    if (o.vy < 0) {
      wallImpact(o, 0, 1, -o.vy);
      o.vy *= -0.88;
    }
  }

  if (o.y > H - o.r) {
    o.y = H - o.r;

    if (o.vy > 0) {
      wallImpact(o, 0, -1, o.vy);
      o.vy *= -0.88;
    }
  }

  const opening = o.y > GOAL_TOP && o.y < GOAL_BOTTOM;

  if (o.x < -o.r || o.x > W + o.r) return;

  if (!opening) {
    if (o.x < o.r) {
      o.x = o.r;
      if (o.vx < 0) {
        wallImpact(o, 1, 0, -o.vx);
        o.vx *= -0.88;
      }
    }

    if (o.x > W - o.r) {
      o.x = W - o.r;
      if (o.vx > 0) {
        wallImpact(o, -1, 0, o.vx);
        o.vx *= -0.88;
      }
    }
  }

  // Coins biseautés.
  const diagonal = (nx, ny, distance) => {
    if (distance >= o.r) return;

    const push = o.r - distance;
    o.x += nx * push;
    o.y += ny * push;

    const vn = o.vx * nx + o.vy * ny;

    if (vn < 0) {
      wallImpact(o, nx, ny, -vn);
      o.vx -= 1.76 * vn * nx;
      o.vy -= 1.76 * vn * ny;
    }
  };

  const q = CORNER_CUT / Math.SQRT2;

  if (o.x < CORNER_CUT && o.y < CORNER_CUT) {
    diagonal(1 / Math.SQRT2, 1 / Math.SQRT2,
      (o.x + o.y) / Math.SQRT2 - q);
  }

  if (W - o.x < CORNER_CUT && o.y < CORNER_CUT) {
    diagonal(-1 / Math.SQRT2, 1 / Math.SQRT2,
      (W - o.x + o.y) / Math.SQRT2 - q);
  }

  if (o.x < CORNER_CUT && H - o.y < CORNER_CUT) {
    diagonal(1 / Math.SQRT2, -1 / Math.SQRT2,
      (o.x + H - o.y) / Math.SQRT2 - q);
  }

  if (W - o.x < CORNER_CUT && H - o.y < CORNER_CUT) {
    diagonal(-1 / Math.SQRT2, -1 / Math.SQRT2,
      (W - o.x + H - o.y) / Math.SQRT2 - q);
  }
}

function fell(o) {
  return o.x + o.r < 0 || o.x - o.r > W;
}

function move(o, dt) {
  const isBall = o === ball;
  const friction = isBall ? 0.65 : 0.85;
  const drag = Math.exp(-friction * dt);

  o.vx *= drag;
  o.vy *= drag;

  const speed = Math.hypot(o.vx, o.vy);
  const maximum = isBall ? 1250 : 850;

  if (speed > maximum) {
    o.vx *= maximum / speed;
    o.vy *= maximum / speed;
  }

  o.x += o.vx * dt;
  o.y += o.vy * dt;
}

function physics(dt) {
  const active = bodies.filter(b => b.alive);

  active.forEach(b => move(b, dt));
  move(ball, dt);
  updateBallDeformation(dt);

  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < active.length; i++) {
      collide(active[i], ball);

      for (let j = i + 1; j < active.length; j++) {
        collide(active[i], active[j]);
      }
    }

    for (const o of [...active, ball]) {
      bounds(o);
      for (const post of posts) collidePost(o, post);
    }
  }

  for (const b of active) {
    if (!fell(b)) continue;

    b.alive = false;
    b.vx = b.vy = 0;
    b.arrow = { x: 0, y: 0 };

    const left = b.x < 0;
    const number = bodies.filter(other =>
      other !== b &&
      !other.alive &&
      (left ? other.x < 0 : other.x > W)
    ).length;

    b.x = left ? -30 : W + 30;
    b.y = 202 + (number % 3) * 43;

    effect('fall', { body: b.id, x: b.x, y: b.y });
  }

  // Le but du ballon est prioritaire au même instant.
  if (fell(ball)) {
    const team = ball.x < 0 ? 'blue' : 'red';
    point(team, `But des ${team === 'red' ? 'rouges' : 'bleus'} !`);
    return;
  }

  const redAlive = bodies.some(b => b.team === 'red' && b.alive);
  const blueAlive = bodies.some(b => b.team === 'blue' && b.alive);

  if (!redAlive && !blueAlive) {
    phase = 'goal';
    deadline = Date.now() + 2200;
    message = 'Les deux équipes sont tombées : remise en jeu sans point.';
    return;
  }

  if (!redAlive) {
    point('blue', 'Les trois rouges sont tombés : point aux bleus !');
    return;
  }

  if (!blueAlive) {
    point('red', 'Les trois bleus sont tombés : point aux rouges !');
    return;
  }

  const still = [...bodies.filter(b => b.alive), ball].every(
    o => Math.hypot(o.vx, o.vy) < 5
  );

  const now = Date.now();

  if (still) {
    if (!settledSince) settledSince = now;
  } else {
    settledSince = 0;
  }

  if (
    (settledSince && now - settledSince > 350) ||
    now - movingSince > 12000
  ) {
    prepare();
  }
}

const STEP = 1 / 120;
let lastTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const clock = performance.now();
  accumulator += Math.min((clock - lastTime) / 1000, 0.1);
  lastTime = clock;

  const now = Date.now();

  if (phase === 'preparing' && now >= deadline) launch();

  if (phase === 'goal' && now >= deadline) {
    resetPositions();
    prepare();
  }

  while (accumulator >= STEP) {
    if (phase === 'moving') physics(STEP);
    accumulator -= STEP;
  }
}, 8);

setInterval(() => {
  for (const ws of wss.clients) send(ws, stateFor(ws.team));
}, 50);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) {
      ws.terminate();
      continue;
    }

    ws.alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }
}, 30000);

const port = process.env.PORT || 3000;

server.listen(port, '0.0.0.0', () => {
  console.log(`Billes Foot lancé sur le port ${port}`);
});
