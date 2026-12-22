'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { randomUUID, randomBytes } = require('crypto');
const WebSocket = require('ws');

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.send('OK'));

const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 4096
});

const W = 900;
const H = 500;
const TOP = 150;
const BOTTOM = 350;
const MAX_ARROW = 130;

const visitors = new Map();
const sessions = new Map();
const rooms = new Map();
const generalChat = [];

const posts = [
  { id: 'post-1', x: 0, y: TOP, r: 12 },
  { id: 'post-2', x: 0, y: BOTTOM, r: 12 },
  { id: 'post-3', x: W, y: TOP, r: 12 },
  { id: 'post-4', x: W, y: BOTTOM, r: 12 }
];

function clean(value, maximum) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim().slice(0, maximum)
    : '';
}

function online(v) {
  return Boolean(v && v.ws &&
    v.ws.readyState === WebSocket.OPEN);
}

function send(v, data) {
  if (online(v) && v.ws.bufferedAmount < 250000) {
    v.ws.send(JSON.stringify(data));
  }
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
    parseInt(hex.slice(i, i + 2), 16));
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
    '#ed7649', '#299ed1', '#9953d0',
    '#ebc443', '#46b961', '#ed79b6'
  ].sort((a, b) =>
    colorDistance(b, opponent) - colorDistance(a, opponent)
  )[0];
}

function broadcastLobby() {
  const data = {
    type: 'lobby',
    visitors: [...visitors.values()].map(v => ({
      name: v.name,
      online: online(v),
      playing: Boolean(v.roomId)
    })),
    rooms: [...rooms.values()].map(r => ({
      id: r.id,
      name: r.name,
      mode: r.mode,
      bo: r.bo,
      seconds: r.seconds,
      host: r.red ? r.red.name : 'Participant parti',
      guest: r.blue ? r.blue.name : null,
      phase: r.phase,
      available: Boolean(
        r.phase === 'waiting' &&
        online(r.red) && !r.blue
      )
    })),
    chat: generalChat
  };

  for (const v of visitors.values()) send(v, data);
}

// --------------------------------------------------
// Partie : Foot ou Sumo
// --------------------------------------------------

class Room {
  constructor(host, data) {
    this.id = randomUUID();
    this.name = clean(data.name, 40) || `Partie de ${host.name}`;
    this.mode = data.mode === 'sumo' ? 'sumo' : 'foot';

    this.bo = [3, 5, 7].includes(Number(data.bo))
      ? Number(data.bo) : 7;
    this.target = (this.bo + 1) / 2;

    this.seconds = [5, 10, 15, 20, 30].includes(Number(data.seconds))
      ? Number(data.seconds) : 10;

    this.red = host;
    this.blue = null;
    this.colors = { red: host.color, blue: '#299ed1' };
    this.ready = { red: false, blue: false };
    this.scores = { red: 0, blue: 0 };
    this.phase = 'waiting';
    this.round = 0;
    this.deadline = 0;
    this.moveStarted = 0;
    this.settled = 0;
    this.winner = null;
    this.message = 'En attente d’un adversaire.';
    this.chat = [];
    this.effects = [];
    this.effectId = 0;
    this.impactTimes = new Map();
    this.reset();
  }

  members() {
    return [this.red, this.blue].filter(Boolean);
  }

  bothOnline() {
    return online(this.red) && online(this.blue);
  }

  reset() {
    this.bodies = [];
    for (const team of ['red', 'blue']) {
      const positions = team === 'red'
        ? [[315, 250], [165, 145], [165, 355]]
        : [[585, 250], [735, 145], [735, 355]];

      positions.forEach(([x, y], i) => {
        this.bodies.push({
          id: `${team}-${i}`,
          team, x, y,
          vx: 0, vy: 0,
          r: 28,
          inv: 0.25,
          alive: true,
          arrow: { x: 0, y: 0 }
        });
      });
    }

    this.ball = this.mode === 'foot' ? {
      id: 'ball',
      x: W / 2, y: H / 2,
      vx: 0, vy: 0,
      r: 17,
      inv: 1
    } : null;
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
    if (speed < 18) return;
    const key = [a.id, b.id].sort().join(':');
    const now = Date.now();

    if (now - (this.impactTimes.get(key) || 0) < 110) return;
    this.impactTimes.set(key, now);

    this.emit('impact', {
      a: a.id, b: b.id,
      nx, ny, x, y,
      strength: Math.min(1, speed / 420)
    });
  }

  prepare() {
    this.phase = 'preparing';
    this.round++;
    this.deadline = Date.now() + this.seconds * 1000;
    this.ready.red = this.ready.blue = false;
    this.message = 'Réglez vos trois flèches.';

    for (const b of this.bodies) {
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };
    }
    if (this.ball) this.ball.vx = this.ball.vy = 0;
  }

  start() {
    if (this.phase !== 'waiting' ||
        !this.bothOnline() ||
        !this.ready.red || !this.ready.blue) return;

    this.reset();
    this.prepare();
    broadcastLobby();
  }

  launch() {
    if (this.phase !== 'preparing') return;
    this.phase = 'moving';
    this.moveStarted = Date.now();
    this.settled = 0;
    this.message = 'C’est parti !';

    for (const b of this.bodies) {
      if (!b.alive) continue;
      b.vx = b.arrow.x * 4.2;
      b.vy = b.arrow.y * 4.2;
    }
    this.emit('launch');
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
    this.deadline = Date.now() + 6500;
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
      this.finish(team, `${this[team].name} gagne le match !`);
    } else {
      this.phase = 'goal';
      this.deadline = Date.now() + 2200;
    }
  }

  collide(a, b) {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let d = Math.hypot(dx, dy);
    const minimum = a.r + b.r;

    if (d >= minimum) return;
    if (d < 0.0001) { dx = 1; dy = 0; d = 1; }

    const nx = dx / d;
    const ny = dy / d;
    const mass = a.inv + b.inv;
    const overlap = minimum - d;

    a.x -= nx * overlap * a.inv / mass;
    a.y -= ny * overlap * a.inv / mass;
    b.x += nx * overlap * b.inv / mass;
    b.y += ny * overlap * b.inv / mass;

    const relative = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
    if (relative >= 0) return;

    const impulse = -(1 + 0.97) * relative / mass;
    a.vx -= impulse * nx * a.inv;
    a.vy -= impulse * ny * a.inv;
    b.vx += impulse * nx * b.inv;
    b.vy += impulse * ny * b.inv;

    this.impact(a, b, nx, ny, -relative,
      a.x + nx * a.r, a.y + ny * a.r);
  }

  post(o, p) {
    let dx = o.x - p.x;
    let dy = o.y - p.y;
    let d = Math.hypot(dx, dy);
    const minimum = o.r + p.r;

    if (d >= minimum) return;
    if (d < 0.0001) {
      dx = p.x === 0 ? 1 : -1; dy = 0; d = 1;
    }

    const nx = dx / d;
    const ny = dy / d;
    o.x = p.x + nx * minimum;
    o.y = p.y + ny * minimum;

    const v = o.vx * nx + o.vy * ny;
    if (v < 0) {
      // Poteaux arrondis et amortis.
      o.vx -= 1.72 * v * nx;
      o.vy -= 1.72 * v * ny;
      this.impact(o, p, nx, ny, -v, p.x, p.y);
    }
  }

  wall(o, nx, ny, penetration, id) {
    if (penetration <= 0) return;
    o.x += nx * penetration;
    o.y += ny * penetration;

    const v = o.vx * nx + o.vy * ny;
    if (v < 0) {
      o.vx -= 1.88 * v * nx;
      o.vy -= 1.88 * v * ny;
      this.impact(o, { id }, nx, ny, -v,
        o.x - nx * o.r, o.y - ny * o.r);
    }
  }

  bounds(o) {
    if (this.mode === 'sumo') return;

    this.wall(o, 0, 1, o.r - o.y, 'wall-top');
    this.wall(o, 0, -1, o.y + o.r - H, 'wall-bottom');

    if (o.x < -o.r || o.x > W + o.r) return;

    const opening = o.y > TOP && o.y < BOTTOM;
    if (!opening) {
      this.wall(o, 1, 0, o.r - o.x, 'wall-left');
      this.wall(o, -1, 0, o.x + o.r - W, 'wall-right');
    }

    const s = Math.SQRT1_2;
    if (o.x < 100 && o.y < 100) {
      this.wall(o, s, s, o.r - (o.x + o.y - 58) * s, 'corner-1');
    }
    if (o.x > W - 100 && o.y < 100) {
      this.wall(o, -s, s,
        o.r - (W - o.x + o.y - 58) * s, 'corner-2');
    }
    if (o.x < 100 && o.y > H - 100) {
      this.wall(o, s, -s,
        o.r - (o.x + H - o.y - 58) * s, 'corner-3');
    }
    if (o.x > W - 100 && o.y > H - 100) {
      this.wall(o, -s, -s,
        o.r - (W - o.x + H - o.y - 58) * s, 'corner-4');
    }
  }

  move(o, dt) {
    const isBall = o === this.ball;
    const drag = Math.exp(-(isBall ? 0.65 : 0.85) * dt);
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

  fell(o) {
    if (this.mode === 'sumo') {
      // En sumo, le centre franchissant le bord suffit.
      return o.x < 0 || o.x > W || o.y < 0 || o.y > H;
    }
    return o.x + o.r < 0 || o.x - o.r > W;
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
        if (this.mode === 'foot') posts.forEach(p => this.post(o, p));
      }
    }

    for (const b of active) {
      if (!this.fell(b)) continue;
      b.alive = false;
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };

      if (this.mode === 'foot') {
        const left = b.x < 0;
        const n = this.bodies.filter(other =>
          other !== b && !other.alive &&
          (left ? other.x < 0 : other.x > W)
        ).length;
        b.x = left ? -31 : W + 31;
        b.y = TOP + 34 + (n % 3) * 65;
      } else {
        b.x = Math.max(-30, Math.min(W + 30, b.x));
        b.y = Math.max(-30, Math.min(H + 30, b.y));
      }
      this.emit('fall', { body: b.id, x: b.x, y: b.y });
    }

    if (this.ball && this.fell(this.ball)) {
      const team = this.ball.x < 0 ? 'blue' : 'red';
      this.point(team, `But de ${this[team].name} !`);
      return;
    }

    const redAlive = this.bodies.some(b => b.team === 'red' && b.alive);
    const blueAlive = this.bodies.some(b => b.team === 'blue' && b.alive);

    if (!redAlive && !blueAlive) {
      this.stop();
      this.phase = 'goal';
      this.deadline = Date.now() + 2200;
      this.message = 'Élimination simultanée : remise en jeu sans point.';
      return;
    }

    if (!redAlive || !blueAlive) {
      const team = redAlive ? 'red' : 'blue';
      this.point(team, `Trois billes éliminées : point à ${this[team].name} !`);
      return;
    }

    const objects = this.ball
      ? [...this.bodies.filter(b => b.alive), this.ball]
      : this.bodies.filter(b => b.alive);

    const still = objects.every(o => Math.hypot(o.vx, o.vy) < 5);
    const now = Date.now();

    if (still) {
      if (!this.settled) this.settled = now;
    } else {
      this.settled = 0;
    }

    if ((this.settled && now - this.settled > 350) ||
        now - this.moveStarted > 12000) {
      this.prepare();
    }
  }

  stateFor(v) {
    const appearance = side => {
      const player = this[side];
      return {
        name: player ? player.name : 'En attente',
        online: online(player),
        color: this.colors[side],
        skin: player ? player.skin : 'classic'
      };
    };

    return {
      type: 'room',
      id: this.id,
      name: this.name,
      mode: this.mode,
      team: v === this.red ? 'red' : 'blue',
      bo: this.bo,
      target: this.target,
      seconds: this.seconds,
      round: this.round,
      phase: this.phase,
      paused: this.phase !== 'waiting' &&
        this.phase !== 'finished' && !this.bothOnline(),
      message: this.message,
      remaining: ['preparing', 'goal', 'finished'].includes(this.phase)
        ? Math.max(0, this.deadline - Date.now()) : 0,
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
        x: b.x, y: b.y, r: b.r,
        alive: b.alive,
        arrow: this.phase === 'preparing' &&
          b.team !== (v === this.red ? 'red' : 'blue')
          ? null : b.arrow
      })),
      ball: this.ball ? {
        x: this.ball.x, y: this.ball.y, r: this.ball.r
      } : null
    };
  }

  broadcast() {
    for (const v of this.members()) send(v, this.stateFor(v));
  }
}

// --------------------------------------------------
// Sortie d'une partie et suppression d'une session
// --------------------------------------------------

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
      addChat(room.chat, 'Système', `${v.name} a quitté le salon.`);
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
    room.finish(otherTeam,
      `${v.name} a quitté : victoire de ${other.name} par abandon.`);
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

// --------------------------------------------------
// WebSocket, pseudo et reconnexion
// --------------------------------------------------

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
    try { data = JSON.parse(raw.toString()); }
    catch { return; }
    if (!data || typeof data !== 'object') return;

    if (data.type === 'hello') {
      if (visitor) return;

      const existing = typeof data.token === 'string'
        ? sessions.get(data.token) : null;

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

        const problem = !name ? 'Choisis un pseudo.'
          : taken ? 'Ce pseudo est déjà connecté. Déconnecte l’autre session ou attends son expiration.'
          : visitors.size >= 100 ? 'Salon complet.' : '';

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
            ? data.color : '#ed7649',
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
      if (rooms.size >= 20) return error(visitor, 'Trop de parties ouvertes.');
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

      if (!room || room.phase !== 'waiting' ||
          room.blue || !online(room.red)) {
        return error(visitor, 'Cette partie n’est plus disponible.');
      }

      room.blue = visitor;
      room.colors.blue = distinctColor(visitor.color, room.colors.red);
      visitor.roomId = room.id;
      room.ready.red = room.ready.blue = false;
      room.message = 'Cliquez tous les deux sur Prêt pour commencer.';

      if (room.colors.blue !== visitor.color) {
        addChat(room.chat, 'Système',
          `La couleur de ${visitor.name} a été adaptée pour distinguer les équipes.`);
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
      if (room.phase === 'waiting') {
        room.ready[team] = data.value === true;
        room.start();
      } else if (room.phase === 'preparing' &&
                 data.round === room.round &&
                 Date.now() < room.deadline) {
        room.ready[team] = data.value === true;
        if (room.ready.red && room.ready.blue && room.bothOnline()) {
          room.launch();
        }
      }
      room.broadcast();
      return;
    }

    if (data.type === 'arrow') {
      if (room.phase !== 'preparing' ||
          room.ready[team] ||
          data.round !== room.round ||
          Date.now() >= room.deadline) return;

      const b = room.bodies.find(b =>
        b.id === data.id && b.team === team && b.alive
      );

      if (!b || !Number.isFinite(data.x) ||
          !Number.isFinite(data.y)) return;

      let x = data.x;
      let y = data.y;
      const length = Math.hypot(x, y);
      if (length > MAX_ARROW) {
        x *= MAX_ARROW / length;
        y *= MAX_ARROW / length;
      }
      b.arrow = { x, y };
    }
  });

  const heartbeat = setInterval(() => {
    if (!alive) { ws.terminate(); return; }
    alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 15000);

  ws.on('close', () => {
    clearTimeout(helloTimer);
    clearInterval(heartbeat);

    if (!visitor || visitor.ws !== ws ||
        !visitors.has(visitor.id)) return;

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
// Simulation et envoi des états
// --------------------------------------------------

const STEP = 1 / 120;
let lastTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const clock = performance.now();
  accumulator += Math.min((clock - lastTime) / 1000, 0.1);
  lastTime = clock;

  while (accumulator >= STEP) {
    const now = Date.now();

    for (const room of [...rooms.values()]) {
      if (room.phase === 'finished') {
        if (now >= room.deadline) {
          closeRoom(room, 'Match terminé. Retour au salon général.');
        }
        continue;
      }

      if (room.phase === 'waiting') continue;

      // Pause pendant une brève déconnexion.
      if (!room.bothOnline()) {
        room.deadline += STEP * 1000;
        room.moveStarted += STEP * 1000;
        if (room.settled) room.settled += STEP * 1000;
        continue;
      }

      if (room.phase === 'preparing' && now >= room.deadline) {
        room.launch();
      }

      if (room.phase === 'goal' && now >= room.deadline) {
        room.reset();
        room.prepare();
      }

      if (room.phase === 'moving') room.physics(STEP);
    }
    accumulator -= STEP;
  }
}, 8);

setInterval(() => {
  for (const room of rooms.values()) room.broadcast();
}, 50);

server.listen(process.env.PORT || 3000, '0.0.0.0', () => {
  console.log('Bufalo Foot : serveur démarré');
});
