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

// Dimensions physiques du terrain.
const WIDTH = 900;
const HEIGHT = 500;

const GOAL_TOP = 180;
const GOAL_BOTTOM = 320;

const MAX_ARROW = 130;
const PREPARATION_MS = 10000;
const WINNING_SCORE = 4;

const posts = [
  { id: 'post-left-top', x: 0, y: GOAL_TOP, r: 10 },
  { id: 'post-left-bottom', x: 0, y: GOAL_BOTTOM, r: 10 },
  { id: 'post-right-top', x: WIDTH, y: GOAL_TOP, r: 10 },
  { id: 'post-right-bottom', x: WIDTH, y: GOAL_BOTTOM, r: 10 }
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

function emitEffect(type, data = {}) {
  effects.push({
    id: ++effectId,
    time: Date.now(),
    type,
    ...data
  });

  while (effects.length > 80) effects.shift();
}

function impactEffect(a, b, nx, ny, strength, x, y) {
  if (strength < 35) return;

  const key = [a.id, b.id].sort().join(':');
  const now = Date.now();

  if (now - (lastImpact.get(key) || 0) < 100) return;
  lastImpact.set(key, now);

  emitEffect('impact', {
    a: a.id,
    b: b.id,
    nx,
    ny,
    strength: Math.min(1, strength / 600),
    x,
    y
  });
}

function makeBody(id, team, x, y) {
  return {
    id,
    team,
    x,
    y,
    vx: 0,
    vy: 0,
    r: 21,
    inv: 0.25,
    alive: true,
    arrow: { x: 0, y: 0 }
  };
}

function resetPositions() {
  bodies = [];

  for (const team of ['red', 'blue']) {
    const positions = team === 'red'
      ? [
          [315, 250],
          [165, 145],
          [165, 355]
        ]
      : [
          [585, 250],
          [735, 145],
          [735, 355]
        ];

    positions.forEach(([x, y], i) => {
      bodies.push(makeBody(`${team}-${i}`, team, x, y));
    });
  }

  ball = {
    id: 'ball',
    x: WIDTH / 2,
    y: HEIGHT / 2,
    vx: 0,
    vy: 0,
    r: 11,
    inv: 1
  };
}

resetPositions();

function beginPreparation() {
  if (!connected()) {
    phase = 'waiting';
    return;
  }

  phase = 'preparing';
  deadline = Date.now() + PREPARATION_MS;

  ready.red = ready.blue = false;
  message = 'Réglez vos flèches';

  for (const b of bodies) {
    b.arrow = { x: 0, y: 0 };
    b.vx = b.vy = 0;
  }

  ball.vx = ball.vy = 0;
}

function startMatch() {
  scores.red = scores.blue = 0;
  winner = null;

  resetPositions();
  beginPreparation();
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

  emitEffect('launch');
}

function point(team, reason) {
  if (phase !== 'moving') return;

  scores[team]++;
  message = reason;

  bodies.forEach(b => {
    b.vx = b.vy = 0;
  });

  ball.vx = ball.vy = 0;

  emitEffect('goal', { team });

  if (scores[team] >= WINNING_SCORE) {
    winner = team;
    phase = 'finished';
    ready.red = ready.blue = false;

    message =
      `Victoire des ${team === 'red' ? 'rouges' : 'bleus'} !`;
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

function publicState(team) {
  return {
    type: 'state',
    phase,
    remaining: phase === 'preparing'
      ? Math.max(0, deadline - Date.now())
      : 0,
    message,
    winner,
    scores,
    ready,
    connected: {
      red: Boolean(seats.red),
      blue: Boolean(seats.blue)
    },
    effects: effects.filter(e => Date.now() - e.time < 1500),
    bodies: bodies.map(b => ({
      id: b.id,
      team: b.team,
      x: b.x,
      y: b.y,
      r: b.r,
      alive: b.alive,
      arrow: phase === 'preparing' && b.team !== team
        ? null
        : b.arrow
    })),
    ball: {
      x: ball.x,
      y: ball.y,
      r: ball.r
    }
  };
}

wss.on('connection', ws => {
  const team = !seats.red
    ? 'red'
    : !seats.blue
      ? 'blue'
      : null;

  ws.team = team;
  ws.alive = true;

  ws.on('pong', () => {
    ws.alive = true;
  });

  ws.on('error', () => {});

  if (team) seats[team] = ws;

  send(ws, { type: 'init', team });

  if (connected() && phase === 'waiting') startMatch();

  send(ws, publicState(team));

  let windowStart = Date.now();
  let count = 0;

  ws.on('message', (raw, binary) => {
    if (binary || !team) return;

    const now = Date.now();

    if (now - windowStart >= 1000) {
      windowStart = now;
      count = 0;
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

    if (data.type === 'arrow') {
      if (phase !== 'preparing' || ready[team]) return;

      const body = bodies.find(b =>
        b.id === data.id &&
        b.team === team &&
        b.alive
      );

      if (
        !body ||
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

      body.arrow = { x, y };
    }

    if (data.type === 'ready') {
      if (phase !== 'preparing') return;

      ready[team] = data.value === true;

      if (ready.red && ready.blue) launch();
    }

    if (data.type === 'restart' && phase === 'finished') {
      startMatch();
    }
  });

  ws.on('close', () => {
    if (team && seats[team] === ws) {
      seats[team] = null;
      ready.red = ready.blue = false;

      phase = 'waiting';
      winner = null;
      message = 'Un participant est parti. En attente d’un adversaire.';

      resetPositions();
    }
  });
});

function collision(a, b) {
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
    (b.vx - a.vx) * nx +
    (b.vy - a.vy) * ny;

  if (relative >= 0) return;

  const restitution = 0.94;
  const impulse = -(1 + restitution) * relative / mass;

  // Les impulsions s'ajoutent :
  // deux impacts rapprochés peuvent produire un pinch.
  a.vx -= impulse * nx * a.inv;
  a.vy -= impulse * ny * a.inv;

  b.vx += impulse * nx * b.inv;
  b.vy += impulse * ny * b.inv;

  impactEffect(
    a,
    b,
    nx,
    ny,
    -relative,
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

    impactEffect(
      o,
      post,
      nx,
      ny,
      -velocity,
      post.x,
      post.y
    );
  }
}

function boundaries(o) {
  if (o.y < o.r) {
    o.y = o.r;
    if (o.vy < 0) o.vy *= -0.88;
  }

  if (o.y > HEIGHT - o.r) {
    o.y = HEIGHT - o.r;
    if (o.vy > 0) o.vy *= -0.88;
  }

  const inOpening =
    o.y > GOAL_TOP &&
    o.y < GOAL_BOTTOM;

  if (o.x < -o.r || o.x > WIDTH + o.r) return;

  if (!inOpening) {
    if (o.x < o.r) {
      o.x = o.r;
      if (o.vx < 0) o.vx *= -0.88;
    }

    if (o.x > WIDTH - o.r) {
      o.x = WIDTH - o.r;
      if (o.vx > 0) o.vx *= -0.88;
    }
  }
}

function fell(o) {
  return o.x + o.r < 0 || o.x - o.r > WIDTH;
}

function move(o, dt) {
  const isBall = o === ball;

  const friction = isBall ? 0.78 : 1.05;
  const drag = Math.exp(-friction * dt);

  o.vx *= drag;
  o.vy *= drag;

  const maximum = isBall ? 1250 : 850;
  const speed = Math.hypot(o.vx, o.vy);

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

  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < active.length; i++) {
      collision(active[i], ball);

      for (let j = i + 1; j < active.length; j++) {
        collision(active[i], active[j]);
      }
    }

    for (const o of [...active, ball]) {
      boundaries(o);

      for (const post of posts) {
        collidePost(o, post);
      }
    }
  }

  for (const b of active) {
    if (!fell(b)) continue;

    b.alive = false;
    b.vx = b.vy = 0;
    b.arrow = { x: 0, y: 0 };

    const side = b.x < 0 ? 'left' : 'right';

    // Répartit les personnages écrasés dans le fond du trou.
    const alreadyThere = bodies.filter(other =>
      other !== b &&
      !other.alive &&
      (side === 'left' ? other.x < 0 : other.x > WIDTH)
    ).length;

    b.x = side === 'left' ? -30 : WIDTH + 30;
    b.y = 205 + (alreadyThere % 3) * 42;

    emitEffect('fall', {
      body: b.id,
      x: b.x,
      y: b.y
    });
  }

  // Un seul point par manche.
  // Le but du ballon est prioritaire en cas de simultanéité.
  if (fell(ball)) {
    const team = ball.x < 0 ? 'blue' : 'red';

    point(
      team,
      `But des ${team === 'red' ? 'rouges' : 'bleus'} !`
    );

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
    beginPreparation();
  }
}

// Simulation physique à pas fixe.
const STEP = 1 / 120;

let previousTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const clock = performance.now();

  accumulator += Math.min(
    (clock - previousTime) / 1000,
    0.1
  );

  previousTime = clock;

  const now = Date.now();

  if (phase === 'preparing' && now >= deadline) launch();

  if (phase === 'goal' && now >= deadline) {
    resetPositions();
    beginPreparation();
  }

  while (accumulator >= STEP) {
    if (phase === 'moving') physics(STEP);
    accumulator -= STEP;
  }
}, 8);

// Envoi de l'état à 20 Hz.
setInterval(() => {
  for (const ws of wss.clients) {
    send(ws, publicState(ws.team));
  }
}, 50);

// Surveillance des connexions.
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
