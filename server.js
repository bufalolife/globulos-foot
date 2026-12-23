'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('crypto');
const WebSocket = require('ws');

const BUILD = 'bufalo-6.0';

const G = {
  width: 900,
  height: 600,
  center: { x: 450, y: 300 },
  radius: 270,
  goalTop: 185,
  goalBottom: 415,
  postRadius: 15,
  maxArrow: 130
};

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/health', (_, res) => {
  res.json({ ok: true, build: BUILD });
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  maxAge: 0
}));

const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 8192
});

const visitors = new Map();
const sessions = new Map();
const rooms = new Map();
const generalChat = [];

const posts = [
  { id: 'post-1', x: 0, y: G.goalTop, r: G.postRadius },
  { id: 'post-2', x: 0, y: G.goalBottom, r: G.postRadius },
  { id: 'post-3', x: G.width, y: G.goalTop, r: G.postRadius },
  { id: 'post-4', x: G.width, y: G.goalBottom, r: G.postRadius }
];

function clean(value, maximum) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim().slice(0, maximum)
    : '';
}

function online(v) {
  return Boolean(
    v && v.ws && v.ws.readyState === WebSocket.OPEN
  );
}

function send(v, data) {
  if (!online(v) || v.ws.bufferedAmount > 250000) return;

  try {
    v.ws.send(JSON.stringify(data));
  } catch {}
}

function error(v, text) {
  send(v, { type: 'error', text });
}

function addChat(list, name, text) {
  list.push({
    id: randomUUID(),
    name,
    text,
    time: Date.now()
  });

  while (list.length > 70) list.shift();
}

function colorDistance(a, b) {
  const rgb = hex => [1, 3, 5].map(i =>
    parseInt(hex.slice(i, i + 2), 16)
  );

  const x = rgb(a);
  const y = rgb(b);
  const mean = (x[0] + y[0]) / 2;

  return Math.sqrt(
    (2 + mean / 256) * (x[0] - y[0]) ** 2 +
    4 * (x[1] - y[1]) ** 2 +
    (2 + (255 - mean) / 256) * (x[2] - y[2]) ** 2
  );
}

function distinctColor(requested, opponent) {
  if (colorDistance(requested, opponent) >= 190) {
    return requested;
  }

  return [
    '#ef784b', '#299ed1', '#9953d0',
    '#ebc443', '#46b961', '#ed79b6'
  ].sort((a, b) =>
    colorDistance(b, opponent) - colorDistance(a, opponent)
  )[0];
}

function broadcastLobby() {
  const data = {
    type: 'lobby',
    build: BUILD,
    visitors: [...visitors.values()].map(v => ({
      name: v.name,
      online: online(v),
      playing: Boolean(v.roomId)
    })),
    rooms: [...rooms.values()].map(r => ({
      id: r.id,
      name: r.name,
      mode: r.mode,
      arena: r.arena,
      bo: r.bo,
      seconds: r.seconds,
      host: r.red ? r.red.name : 'Participant parti',
      guest: r.blue ? r.blue.name : null,
      phase: r.phase,
      available: Boolean(
        r.phase === 'waiting' &&
        online(r.red) &&
        !r.blue
      )
    })),
    chat: generalChat
  };

  for (const v of visitors.values()) send(v, data);
}

class Room {
  constructor(host, data = {}) {
    this.id = randomUUID();
    this.name = clean(data.name, 40) || `Partie de ${host.name}`;

    this.mode = ['king', 'sumo'].includes(data.mode)
      ? 'king'
      : 'foot';

    this.arena = ['island', 'crater', 'triple'].includes(data.arena)
      ? data.arena
      : 'crater';

    this.bo = [3, 5, 7].includes(Number(data.bo))
      ? Number(data.bo)
      : 7;

    this.target = (this.bo + 1) / 2;

    this.seconds = [5, 10, 15, 20, 30].includes(Number(data.seconds))
      ? Number(data.seconds)
      : 10;

    this.red = host;
    this.blue = null;
    this.colors = { red: host.color, blue: '#299ed1' };
    this.ready = { red: false, blue: false };
    this.scores = { red: 0, blue: 0 };

    this.phase = 'waiting';
    this.round = 0;
    this.remaining = 0;
    this.moveAge = 0;
    this.stillAge = 0;
    this.winner = null;
    this.message = 'En attente d’un adversaire.';
    this.chat = [];
    this.effects = [];
    this.effectId = 0;
    this.impactTimes = new Map();

    this.holes = this.mode !== 'king' || this.arena === 'island'
      ? []
      : this.arena === 'crater'
        ? [{ x: 450, y: 300, r: 74 }]
        : [
            { x: 450, y: 180, r: 45 },
            { x: 380, y: 375, r: 45 },
            { x: 520, y: 375, r: 45 }
          ];

    this.reset();
  }

  members() {
    return [this.red, this.blue].filter(Boolean);
  }

  bothOnline() {
    return online(this.red) && online(this.blue);
  }

  makeBody(id, team, x, y, king = false) {
    return {
      id,
      team,
      king,
      x,
      y,
      vx: 0,
      vy: 0,
      r: king ? 33 : 27,
      inv: king ? 0.16 : 0.25,
      alive: true,
      fallKind: null,
      arrow: { x: 0, y: 0 }
    };
  }

  reset() {
    this.bodies = [];

    for (const team of ['red', 'blue']) {
      const left = team === 'red';

      const positions = this.mode === 'foot'
        ? left
          ? [[310, 300], [165, 190], [165, 410]]
          : [[590, 300], [735, 190], [735, 410]]
        : left
          ? [[350, 300], [300, 215], [300, 385]]
          : [[550, 300], [600, 215], [600, 385]];

      positions.forEach(([x, y], index) => {
        this.bodies.push(
          this.makeBody(`${team}-${index}`, team, x, y)
        );
      });

      if (this.mode === 'king') {
        // Le Roi est derrière les trois gardes.
        this.bodies.push(
          this.makeBody(
            `${team}-king`,
            team,
            left ? 230 : 670,
            300,
            true
          )
        );
      }
    }

    this.ball = this.mode === 'foot'
      ? {
          id: 'ball',
          x: 450,
          y: 300,
          vx: 0,
          vy: 0,
          r: 18,
          inv: 1
        }
      : null;
  }

  emit(type, data = {}) {
    this.effects.push({
      id: ++this.effectId,
      time: Date.now(),
      type,
      ...data
    });

    while (this.effects.length > 100) this.effects.shift();
  }

  impact(a, b, nx, ny, speed, x, y) {
    if (speed < 15) return;

    const key = [a.id, b.id].sort().join(':');
    const now = Date.now();

    if (now - (this.impactTimes.get(key) || 0) < 120) return;
    this.impactTimes.set(key, now);

    this.emit('impact', {
      a: a.id,
      b: b.id,
      nx,
      ny,
      x,
      y,
      strength: Math.min(1, speed / 350)
    });
  }

  prepare() {
    this.phase = 'preparing';
    this.round++;
    this.remaining = this.seconds * 1000;
    this.ready.red = this.ready.blue = false;
    this.message = 'Réglez vos trois flèches.';

    for (const b of this.bodies) {
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };
    }

    if (this.ball) this.ball.vx = this.ball.vy = 0;
  }

  start() {
    if (
      this.phase !== 'waiting' ||
      !this.bothOnline() ||
      !this.ready.red ||
      !this.ready.blue
    ) return;

    this.reset();
    this.prepare();
    broadcastLobby();
  }

  setArrow(team, data) {
    if (
      this.phase !== 'preparing' ||
      this.ready[team] ||
      data.round !== this.round ||
      this.remaining <= 0
    ) return;

    const body = this.bodies.find(b =>
      b.id === data.id &&
      b.team === team &&
      b.alive &&
      !b.king
    );

    if (
      !body ||
      !Number.isFinite(data.x) ||
      !Number.isFinite(data.y)
    ) return;

    let x = data.x;
    let y = data.y;
    const length = Math.hypot(x, y);

    if (length > G.maxArrow) {
      x *= G.maxArrow / length;
      y *= G.maxArrow / length;
    }

    body.arrow = { x, y };
  }

  setReady(team, data) {
    if (this.phase === 'waiting') {
      this.ready[team] = data.value === true;
      this.start();
      return;
    }

    if (
      this.phase !== 'preparing' ||
      data.round !== this.round
    ) return;

    // Reçoit aussi les dernières flèches dans le message Prêt.
    if (
      !this.ready[team] &&
      Array.isArray(data.arrows)
    ) {
      for (const arrow of data.arrows.slice(0, 3)) {
        if (!arrow || typeof arrow !== 'object') continue;
        this.setArrow(team, {
          ...arrow,
          round: this.round
        });
      }
    }

    this.ready[team] = data.value === true;

    if (
      this.ready.red &&
      this.ready.blue &&
      this.bothOnline()
    ) {
      this.launch();
    }
  }

  launch() {
    if (
      this.phase !== 'preparing' ||
      !this.bothOnline()
    ) return;

    this.phase = 'moving';
    this.remaining = 0;
    this.moveAge = 0;
    this.stillAge = 0;
    this.message = 'GO ! Les personnages se déplacent.';

    for (const b of this.bodies) {
      if (!b.alive) continue;

      if (b.king) {
        b.vx = b.vy = 0;
      } else {
        b.vx = b.arrow.x * 3.6;
        b.vy = b.arrow.y * 3.6;
      }
    }

    this.emit('launch');

    console.log(
      `[${BUILD}] Lancement ${this.name}, mode=${this.mode}, tour=${this.round}`
    );
  }

  stop() {
    this.bodies.forEach(b => { b.vx = b.vy = 0; });
    if (this.ball) this.ball.vx = this.ball.vy = 0;
  }

  finish(team, text) {
    if (this.phase === 'finished') return;

    this.phase = 'finished';
    this.winner = team;
    this.message = text;
    this.remaining = 6500;
    this.ready.red = this.ready.blue = false;
    this.stop();
    broadcastLobby();
  }

  point(team, text) {
    if (this.phase !== 'moving') return;

    this.scores[team]++;
    this.message = text;
    this.stop();
    this.emit('goal', { team });

    if (this.scores[team] >= this.target) {
      this.finish(
        team,
        `${this[team] ? this[team].name : team} gagne le match !`
      );
    } else {
      this.phase = 'goal';
      this.remaining = 2300;
    }
  }

  drawRound(text) {
    this.stop();
    this.phase = 'goal';
    this.remaining = 2300;
    this.message = text;
  }

  collide(a, b) {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let d = Math.hypot(dx, dy);
    const minimum = a.r + b.r;

    if (d >= minimum) return;

    if (d < 0.0001) {
      dx = 1;
      dy = 0;
      d = 1;
    }

    const nx = dx / d;
    const ny = dy / d;
    const mass = a.inv + b.inv;
    const overlap = minimum - d;

    a.x -= nx * overlap * a.inv / mass;
    a.y -= ny * overlap * a.inv / mass;
    b.x += nx * overlap * b.inv / mass;
    b.y += ny * overlap * b.inv / mass;

    const relative =
      (b.vx - a.vx) * nx +
      (b.vy - a.vy) * ny;

    if (relative >= 0) return;

    const restitution =
      a.id === 'ball' || b.id === 'ball' ? 0.90 : 0.86;

    const impulse = -(1 + restitution) * relative / mass;

    a.vx -= impulse * nx * a.inv;
    a.vy -= impulse * ny * a.inv;
    b.vx += impulse * nx * b.inv;
    b.vy += impulse * ny * b.inv;

    this.impact(
      a, b, nx, ny, -relative,
      a.x + nx * a.r,
      a.y + ny * a.r
    );
  }

  post(o, p) {
    let dx = o.x - p.x;
    let dy = o.y - p.y;
    let d = Math.hypot(dx, dy);
    const minimum = o.r + p.r;

    if (d >= minimum) return;

    if (d < 0.0001) {
      dx = p.x === 0 ? 1 : -1;
      dy = 0;
      d = 1;
    }

    const nx = dx / d;
    const ny = dy / d;

    o.x = p.x + nx * minimum;
    o.y = p.y + ny * minimum;

    const v = o.vx * nx + o.vy * ny;

    if (v < 0) {
      o.vx -= 1.58 * v * nx;
      o.vy -= 1.58 * v * ny;
      this.impact(o, p, nx, ny, -v, p.x, p.y);
    }
  }

  wall(o, nx, ny, penetration, id, restitution = 0.78) {
    if (penetration <= 0) return;

    o.x += nx * penetration;
    o.y += ny * penetration;

    const v = o.vx * nx + o.vy * ny;

    if (v < 0) {
      o.vx -= (1 + restitution) * v * nx;
      o.vy -= (1 + restitution) * v * ny;

      this.impact(
        o, { id }, nx, ny, -v,
        o.x - nx * o.r,
        o.y - ny * o.r
      );
    }
  }

  bounds(o) {
    if (this.mode === 'king') {
      if (this.arena === 'island') return;

      const dx = G.center.x - o.x;
      const dy = G.center.y - o.y;
      const d = Math.hypot(dx, dy);

      if (d > 0) {
        this.wall(
          o,
          dx / d,
          dy / d,
          d + o.r - G.radius,
          'round-wall',
          0.76
        );
      }
      return;
    }

    this.wall(o, 0, 1, o.r - o.y, 'wall-top');
    this.wall(o, 0, -1, o.y + o.r - G.height, 'wall-bottom');

    if (o.x < -o.r || o.x > G.width + o.r) return;

    const opening =
      o.y > G.goalTop &&
      o.y < G.goalBottom;

    if (!opening) {
      this.wall(o, 1, 0, o.r - o.x, 'wall-left');
      this.wall(o, -1, 0, o.x + o.r - G.width, 'wall-right');
    }

    const s = Math.SQRT1_2;

    if (o.x < 100 && o.y < 100) {
      this.wall(
        o, s, s,
        o.r - (o.x + o.y - 58) * s,
        'corner-1'
      );
    }

    if (o.x > G.width - 100 && o.y < 100) {
      this.wall(
        o, -s, s,
        o.r - (G.width - o.x + o.y - 58) * s,
        'corner-2'
      );
    }

    if (o.x < 100 && o.y > G.height - 100) {
      this.wall(
        o, s, -s,
        o.r - (o.x + G.height - o.y - 58) * s,
        'corner-3'
      );
    }

    if (o.x > G.width - 100 && o.y > G.height - 100) {
      this.wall(
        o, -s, -s,
        o.r - (G.width - o.x + G.height - o.y - 58) * s,
        'corner-4'
      );
    }
  }

  move(o, dt) {
    const isBall = o === this.ball;
    const friction = isBall ? 1.25 : o.king ? 1.2 : 1.02;
    const drag = Math.exp(-friction * dt);

    o.vx *= drag;
    o.vy *= drag;

    const speed = Math.hypot(o.vx, o.vy);
    const maximum = isBall ? 1150 : 780;

    if (speed > maximum) {
      o.vx *= maximum / speed;
      o.vy *= maximum / speed;
    }

    o.x += o.vx * dt;
    o.y += o.vy * dt;
  }

  fallInfo(o) {
    if (this.mode === 'foot') {
      return o.x + o.r < 0 || o.x - o.r > G.width
        ? { kind: 'goal' }
        : null;
    }

    if (this.arena === 'island') {
      return Math.hypot(
        o.x - G.center.x,
        o.y - G.center.y
      ) > G.radius - o.r * 0.15
        ? { kind: 'edge' }
        : null;
    }

    for (const hole of this.holes) {
      if (
        Math.hypot(o.x - hole.x, o.y - hole.y) <
        hole.r - o.r * 0.22
      ) {
        return { kind: 'hole' };
      }
    }

    return null;
  }

  physics(dt) {
    const active = this.bodies.filter(b => b.alive);

    active.forEach(b => this.move(b, dt));
    if (this.ball) this.move(this.ball, dt);

    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < active.length; i++) {
        if (this.ball) this.collide(active[i], this.ball);

        for (let j = i + 1; j < active.length; j++) {
          this.collide(active[i], active[j]);
        }
      }

      const objects = this.ball ? [...active, this.ball] : active;

      for (const o of objects) {
        this.bounds(o);

        if (this.mode === 'foot') {
          posts.forEach(p => this.post(o, p));
        }
      }
    }

    for (const b of active) {
      const info = this.fallInfo(b);
      if (!info) continue;

      b.alive = false;
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };
      b.fallKind = info.kind;

      if (this.mode === 'foot') {
        const left = b.x < 0;
        const n = this.bodies.filter(other =>
          other !== b &&
          !other.alive &&
          (left ? other.x < 0 : other.x > G.width)
        ).length;

        b.x = left ? -31 : G.width + 31;
        b.y = G.goalTop + 40 + (n % 3) * 65;
      }

      this.emit('fall', {
        body: b.id,
        x: b.x,
        y: b.y,
        kind: info.kind,
        king: b.king
      });
    }

    if (this.mode === 'king') {
      const redKing = this.bodies.find(b => b.id === 'red-king');
      const blueKing = this.bodies.find(b => b.id === 'blue-king');

      if (!redKing.alive && !blueKing.alive) {
        this.drawRound('Les deux Rois sont tombés : aucun point.');
        return;
      }

      if (!redKing.alive || !blueKing.alive) {
        const team = redKing.alive ? 'red' : 'blue';
        this.point(
          team,
          `Le Roi adverse est tombé : point à ${this[team].name} !`
        );
        return;
      }
    } else {
      if (this.ball && this.fallInfo(this.ball)) {
        const team = this.ball.x < 0 ? 'blue' : 'red';
        this.point(team, `But de ${this[team].name} !`);
        return;
      }

      const redAlive = this.bodies.some(b =>
        b.team === 'red' && b.alive
      );
      const blueAlive = this.bodies.some(b =>
        b.team === 'blue' && b.alive
      );

      if (!redAlive && !blueAlive) {
        this.drawRound('Élimination simultanée : aucun point.');
        return;
      }

      if (!redAlive || !blueAlive) {
        const team = redAlive ? 'red' : 'blue';
        this.point(
          team,
          `Trois personnages éliminés : point à ${this[team].name} !`
        );
        return;
      }
    }

    const objects = this.ball
      ? [...this.bodies.filter(b => b.alive), this.ball]
      : this.bodies.filter(b => b.alive);

    const still = objects.every(o => Math.hypot(o.vx, o.vy) < 5);
    this.stillAge = still ? this.stillAge + dt * 1000 : 0;

    if (this.stillAge > 350 || this.moveAge > 12000) {
      this.prepare();
    }
  }

  tick(dt) {
    if (this.phase === 'waiting') return;

    if (this.phase === 'finished') {
      this.remaining -= dt * 1000;
      return;
    }

    if (!this.bothOnline()) return;

    if (this.phase === 'preparing') {
      this.remaining = Math.max(0, this.remaining - dt * 1000);

      if (
        this.remaining <= 0 ||
        (this.ready.red && this.ready.blue)
      ) this.launch();

      return;
    }

    if (this.phase === 'goal') {
      this.remaining -= dt * 1000;

      if (this.remaining <= 0) {
        this.reset();
        this.prepare();
      }
      return;
    }

    if (this.phase === 'moving') {
      this.moveAge += dt * 1000;
      this.physics(dt);
    }
  }

  stateFor(v) {
    const team = v === this.red ? 'red' : 'blue';

    const appearance = side => ({
      name: this[side] ? this[side].name : 'En attente',
      online: online(this[side]),
      color: this.colors[side],
      skin: this[side] ? this[side].skin : 'classic'
    });

    return {
      type: 'room',
      build: BUILD,
      id: this.id,
      name: this.name,
      mode: this.mode,
      arena: this.arena,
      geometry: { ...G, holes: this.holes },
      team,
      bo: this.bo,
      target: this.target,
      seconds: this.seconds,
      round: this.round,
      phase: this.phase,
      paused:
        this.phase !== 'waiting' &&
        this.phase !== 'finished' &&
        !this.bothOnline(),
      message: this.message,
      remaining: Math.max(0, this.remaining),
      ready: this.ready,
      scores: this.scores,
      winner: this.winner,
      players: {
        red: appearance('red'),
        blue: appearance('blue')
      },
      chat: this.chat,
      effects: this.effects.filter(e => Date.now() - e.time < 1500),
      bodies: this.bodies.map(b => ({
        id: b.id,
        team: b.team,
        king: b.king,
        x: b.x,
        y: b.y,
        r: b.r,
        alive: b.alive,
        fallKind: b.fallKind,
        arrow:
          this.phase === 'preparing' && b.team !== team
            ? null
            : b.arrow
      })),
      ball: this.ball
        ? { x: this.ball.x, y: this.ball.y, r: this.ball.r }
        : null
    };
  }

  broadcast() {
    for (const v of this.members()) send(v, this.stateFor(v));
  }
}

function closeRoom(room, text) {
  if (!rooms.has(room.id)) return;

  rooms.delete(room.id);

  for (const v of room.members()) {
    if (v.roomId === room.id) v.roomId = null;
    send(v, { type: 'returned', text });
  }

  broadcastLobby();
}

function leaveRoom(v) {
  const room = rooms.get(v.roomId);
  v.roomId = null;

  if (!room) return;

  const team = room.red === v ? 'red' : 'blue';
  const otherTeam = team === 'red' ? 'blue' : 'red';
  const other = room[otherTeam];

  send(v, { type: 'returned', text: 'Tu as quitté la partie.' });

  if (room.phase === 'waiting') {
    if (team === 'red') {
      closeRoom(room, 'Le créateur a annulé la partie.');
    } else {
      room.blue = null;
      room.ready.red = room.ready.blue = false;
      room.message = 'En attente d’un nouvel adversaire.';
      addChat(room.chat, 'Système', `${v.name} a quitté.`);
      room.broadcast();
      broadcastLobby();
    }
    return;
  }

  room[team] = null;

  if (!other) {
    rooms.delete(room.id);
    broadcastLobby();
    return;
  }

  if (room.phase !== 'finished') {
    room.finish(
      otherTeam,
      `${v.name} a quitté : victoire de ${other.name} par abandon.`
    );
  }

  room.broadcast();
  broadcastLobby();
}

function removeVisitor(v) {
  if (!visitors.has(v.id)) return;

  clearTimeout(v.cleanup);
  leaveRoom(v);
  visitors.delete(v.id);
  sessions.delete(v.token);
  broadcastLobby();
}

wss.on('connection', ws => {
  if (wss.clients.size > 120) {
    ws.close(1013, 'Serveur complet');
    return;
  }

  let visitor = null;
  let alive = true;
  let count = 0;
  let windowStart = Date.now();

  const helloTimer = setTimeout(() => {
    if (!visitor) ws.close(1000, 'Connexion non identifiée');
  }, 20000);

  ws.on('pong', () => { alive = true; });
  ws.on('error', () => {});

  ws.on('message', (raw, binary) => {
    if (binary) return;

    alive = true;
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

    if (data.type === 'hello') {
      if (data.build !== BUILD) {
        ws.send(JSON.stringify({
          type: 'error',
          text: 'Page et serveur différents : actualise la page.'
        }));
        return;
      }

      if (visitor) return;

      const existing = typeof data.token === 'string'
        ? sessions.get(data.token)
        : null;

      if (existing && visitors.has(existing.id)) {
        visitor = existing;
        clearTimeout(visitor.cleanup);

        const oldSocket = visitor.ws;
        visitor.ws = ws;

        if (oldSocket && oldSocket !== ws) {
          oldSocket.close(4001, 'Session reprise ailleurs');
        }
      } else {
        const name = clean(data.name, 20);
        const taken = [...visitors.values()].some(v =>
          v.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        );

        const problem = !name
          ? 'Choisis un pseudo.'
          : taken
            ? 'Pseudo déjà connecté. Déconnecte l’autre session ou attends son expiration.'
            : visitors.size >= 100
              ? 'Salon complet.'
              : '';

        if (problem) {
          ws.send(JSON.stringify({ type: 'error', text: problem }));
          return;
        }

        visitor = {
          id: randomUUID(),
          token: randomBytes(32).toString('hex'),
          name,
          ws,
          roomId: null,
          color: /^#[0-9a-f]{6}$/i.test(data.color || '')
            ? data.color
            : '#ed7649',
          skin: ['classic', 'robot', 'alien', 'crown', 'ninja']
            .includes(data.skin) ? data.skin : 'classic',
          lastChat: 0,
          lastCreate: 0,
          cleanup: null
        };

        visitors.set(visitor.id, visitor);
        sessions.set(visitor.token, visitor);
      }

      clearTimeout(helloTimer);

      send(visitor, {
        type: 'welcome',
        build: BUILD,
        name: visitor.name,
        token: visitor.token
      });

      broadcastLobby();

      const room = rooms.get(visitor.roomId);
      if (room) room.broadcast();

      return;
    }

    if (!visitor || visitor.ws !== ws) return;

    if (data.type === 'logout') {
      removeVisitor(visitor);
      ws.send(JSON.stringify({ type: 'loggedOut' }));
      ws.close(1000, 'Déconnexion');
      return;
    }

    if (data.type === 'create') {
      if (visitor.roomId) return;
      if (rooms.size >= 20) return error(visitor, 'Trop de parties.');
      if (now - visitor.lastCreate < 3000) return;

      visitor.lastCreate = now;

      const room = new Room(visitor, data);
      rooms.set(room.id, room);
      visitor.roomId = room.id;

      addChat(room.chat, 'Système', `${visitor.name} a créé la partie.`);
      room.broadcast();
      broadcastLobby();
      return;
    }

    if (data.type === 'join') {
      if (visitor.roomId) return;

      const room = rooms.get(data.id);

      if (
        !room ||
        room.phase !== 'waiting' ||
        room.blue ||
        !online(room.red)
      ) return error(visitor, 'Partie indisponible.');

      room.blue = visitor;
      room.colors.blue = distinctColor(visitor.color, room.colors.red);
      visitor.roomId = room.id;
      room.ready.red = room.ready.blue = false;
      room.message = 'Cliquez tous les deux sur Prêt pour commencer.';

      if (room.colors.blue !== visitor.color) {
        addChat(
          room.chat,
          'Système',
          `Couleur de ${visitor.name} adaptée pour distinguer les équipes.`
        );
      }

      addChat(room.chat, 'Système', `${visitor.name} a rejoint.`);
      room.broadcast();
      broadcastLobby();
      return;
    }

    if (data.type === 'leave') {
      leaveRoom(visitor);
      return;
    }

    if (data.type === 'chat') {
      if (now - visitor.lastChat < 700) return;

      const text = clean(data.text, 240);
      if (!text) return;

      visitor.lastChat = now;
      const room = rooms.get(visitor.roomId);

      if (data.scope === 'room') {
        if (!room) return;
        addChat(room.chat, visitor.name, text);
        room.broadcast();
      } else {
        addChat(generalChat, visitor.name, text);
        broadcastLobby();
      }
      return;
    }

    const room = rooms.get(visitor.roomId);
    if (!room) return;

    const team = room.red === visitor ? 'red' : 'blue';

    if (data.type === 'ready') {
      room.setReady(team, data);
      room.broadcast();
      return;
    }

    if (data.type === 'arrow') {
      room.setArrow(team, data);
    }
  });

  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }

    alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 15000);

  ws.on('close', () => {
    clearTimeout(helloTimer);
    clearInterval(heartbeat);

    if (
      !visitor ||
      visitor.ws !== ws ||
      !visitors.has(visitor.id)
    ) return;

    visitor.ws = null;

    visitor.cleanup = setTimeout(() => {
      if (!online(visitor)) removeVisitor(visitor);
    }, 20000);

    broadcastLobby();

    const room = rooms.get(visitor.roomId);
    if (room) room.broadcast();
  });
});

// --------------------------------------------------
// Tests intégrés : npm test
// --------------------------------------------------

function selfTest() {
  const fake = name => ({
    name,
    color: '#ed7649',
    skin: 'classic',
    ws: {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send() {}
    }
  });

  for (const arena of ['island', 'crater', 'triple']) {
    const r = new Room(fake('Rouge'), {
      mode: 'king',
      arena,
      bo: 3,
      seconds: 10
    });

    r.blue = fake('Bleu');

    assert.equal(r.bodies.length, 8);
    assert.equal(r.bodies.filter(b => b.king).length, 2);
    assert.equal(r.ball, null);

    for (const b of r.bodies) {
      assert.equal(r.fallInfo(b), null, `${arena}: position dangereuse`);
      assert.ok(
        Math.hypot(b.x - G.center.x, b.y - G.center.y) + b.r < G.radius,
        `${arena}: personnage hors plateforme`
      );
    }

    for (let i = 0; i < r.bodies.length; i++) {
      for (let j = i + 1; j < r.bodies.length; j++) {
        const a = r.bodies[i];
        const b = r.bodies[j];
        assert.ok(
          Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r,
          'Chevauchement au départ'
        );
      }
    }

    r.setReady('red', { value: true });
    r.setReady('blue', { value: true });
    assert.equal(r.phase, 'preparing');

    r.setArrow('red', {
      round: r.round,
      id: 'red-king',
      x: 130,
      y: 0
    });

    assert.equal(r.bodies.find(b => b.king).arrow.x, 0);

    r.setReady('red', {
      round: r.round,
      value: true,
      arrows: [{ id: 'red-0', x: 100, y: 0 }]
    });

    r.setReady('blue', {
      round: r.round,
      value: true
    });

    assert.equal(r.phase, 'moving');
    assert.equal(r.bodies.find(b => b.id === 'red-0').vx, 360);
    assert.equal(r.bodies.find(b => b.id === 'red-king').vx, 0);

    const timed = new Room(fake('A'), {
      mode: 'king',
      arena,
      seconds: 10
    });

    timed.blue = fake('B');
    timed.prepare();
    timed.tick(10.1);
    assert.equal(timed.phase, 'moving', 'Échec du lancement automatique');
  }

  const r = new Room(fake('A'), {
    mode: 'king',
    arena: 'crater',
    bo: 3
  });

  r.blue = fake('B');
  r.prepare();
  r.launch();

  const king = r.bodies.find(b => b.id === 'red-king');
  king.x = 450;
  king.y = 300;

  r.physics(1 / 120);

  assert.equal(r.scores.blue, 1);
  assert.equal(r.phase, 'goal');

  const f = new Room(fake('A'), { mode: 'foot' });
  f.blue = fake('B');
  assert.ok(f.ball);
  f.prepare();
  f.tick(10.1);
  assert.equal(f.phase, 'moving');

  assert.notEqual(
    distinctColor('#ed7649', '#ed7649'),
    '#ed7649'
  );

  console.log('Tests serveur terminés avec succès.');
}

if (process.argv.includes('--self-test')) {
  try {
    selfTest();
    process.exit(0);
  } catch (err) {
    console.error('ÉCHEC DES TESTS :', err);
    process.exit(1);
  }
} else {
  const STEP = 1 / 120;
  let lastTime = performance.now();
  let accumulator = 0;

  setInterval(() => {
    const clock = performance.now();
    accumulator += Math.min((clock - lastTime) / 1000, 0.1);
    lastTime = clock;

    while (accumulator >= STEP) {
      for (const room of [...rooms.values()]) {
        room.tick(STEP);

        if (room.phase === 'finished' && room.remaining <= 0) {
          closeRoom(room, 'Match terminé. Retour au salon général.');
        }
      }

      accumulator -= STEP;
    }
  }, 8);

  setInterval(() => {
    for (const room of rooms.values()) room.broadcast();
  }, 50);

  server.listen(process.env.PORT || 3000, '0.0.0.0', () => {
    console.log(`${BUILD} : serveur démarré`);
  });
}
