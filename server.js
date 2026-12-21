'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { randomUUID } = require('crypto');
const WebSocket = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_, res) => res.send('OK'));

const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  path: '/ws',
  maxPayload: 4096
});

const clients = new Map();
const rooms = new Map();
const generalChat = [];

const W = 900;
const H = 500;
const TOP = 174;
const BOTTOM = 326;
const MAX_ARROW = 130;
const MAX_ROOMS = 20;

const posts = [
  { id: 'post-1', x: 0, y: TOP, r: 10 },
  { id: 'post-2', x: 0, y: BOTTOM, r: 10 },
  { id: 'post-3', x: W, y: TOP, r: 10 },
  { id: 'post-4', x: W, y: BOTTOM, r: 10 }
];

function clean(value, limit) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit)
    : '';
}

function send(client, data) {
  if (
    client.ws.readyState === WebSocket.OPEN &&
    client.ws.bufferedAmount < 250000
  ) {
    client.ws.send(JSON.stringify(data));
  }
}

function error(client, text) {
  send(client, { type: 'error', text });
}

function chatEntry(name, text) {
  return {
    id: randomUUID(),
    name,
    text,
    time: Date.now()
  };
}

function lobbyFor(client) {
  send(client, {
    type: 'lobby',
    visitors: [...clients.values()]
      .filter(c => c.name)
      .map(c => ({ name: c.name, playing: Boolean(c.roomId) })),
    rooms: [...rooms.values()].map(r => ({
      id: r.id,
      name: r.name,
      host: r.red.name,
      guest: r.blue ? r.blue.name : null,
      bo: r.bo,
      seconds: r.seconds,
      phase: r.phase
    })),
    chat: generalChat
  });
}

function broadcastLobby() {
  for (const client of clients.values()) {
    if (client.name) lobbyFor(client);
  }
}

function addRoomChat(room, name, text) {
  room.chat.push(chatEntry(name, text));
  while (room.chat.length > 80) room.chat.shift();
}

class Room {
  constructor(host, data) {
    this.id = randomUUID().slice(0, 8);
    this.name = clean(data.name, 40) || `Partie de ${host.name}`;
    this.bo = [3, 5, 7].includes(Number(data.bo)) ? Number(data.bo) : 7;
    this.target = (this.bo + 1) / 2;
    this.seconds = [5, 10, 15, 20, 30].includes(Number(data.seconds))
      ? Number(data.seconds)
      : 10;

    this.red = host;
    this.blue = null;
    this.phase = 'waiting';
    this.ready = { red: false, blue: false };
    this.scores = { red: 0, blue: 0 };
    this.deadline = 0;
    this.moveStarted = 0;
    this.settled = 0;
    this.message = 'En attente d’un adversaire';
    this.winner = null;
    this.chat = [];
    this.effects = [];
    this.effectId = 0;
    this.impactTimes = new Map();

    this.reset();
  }

  members() {
    return [this.red, this.blue].filter(Boolean);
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
          team,
          x, y,
          vx: 0, vy: 0,
          r: 26,
          inv: 0.25,
          alive: true,
          arrow: { x: 0, y: 0 }
        });
      });
    }

    this.ball = {
      id: 'ball',
      x: W / 2,
      y: H / 2,
      vx: 0,
      vy: 0,
      r: 16,
      inv: 1
    };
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
      a: a.id,
      b: b.id,
      nx, ny, x, y,
      strength: Math.min(1, speed / 420)
    });
  }

  prepare() {
    this.phase = 'preparing';
    this.deadline = Date.now() + this.seconds * 1000;
    this.ready.red = this.ready.blue = false;
    this.message = 'Réglez vos trois flèches';

    for (const b of this.bodies) {
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };
    }

    this.ball.vx = this.ball.vy = 0;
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

  finish(team, text) {
    this.phase = 'finished';
    this.winner = team;
    this.message = text;
    this.deadline = Date.now() + 6000;
    this.bodies.forEach(b => { b.vx = b.vy = 0; });
    this.ball.vx = this.ball.vy = 0;
    this.ready.red = this.ready.blue = false;
    broadcastLobby();
  }

  point(team, text) {
    if (this.phase !== 'moving') return;

    this.scores[team]++;
    this.message = text;
    this.bodies.forEach(b => { b.vx = b.vy = 0; });
    this.ball.vx = this.ball.vy = 0;
    this.emit('goal', { team });

    if (this.scores[team] >= this.target) {
      const player = this[team];
      this.finish(team, `${player ? player.name : team} gagne le match !`);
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

    const relative = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
    if (relative >= 0) return;

    const impulse = -(1 + 0.97) * relative / mass;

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
      o.vx -= 1.94 * v * nx;
      o.vy -= 1.94 * v * ny;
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

      this.impact(
        o, { id }, nx, ny, -v,
        o.x - nx * o.r,
        o.y - ny * o.r
      );
    }
  }

  bounds(o) {
    this.wall(o, 0, 1, o.r - o.y, 'wall-top');
    this.wall(o, 0, -1, o.y + o.r - H, 'wall-bottom');

    // Un objet ayant franchi entièrement la ligne tombe.
    if (o.x < -o.r || o.x > W + o.r) return;

    const opening = o.y > TOP && o.y < BOTTOM;

    if (!opening) {
      this.wall(o, 1, 0, o.r - o.x, 'wall-left');
      this.wall(o, -1, 0, o.x + o.r - W, 'wall-right');
    }

    // Coins biseautés : mêmes dimensions que le dessin.
    const s = Math.SQRT1_2;
    const diagonal = 58;

    if (o.x < 100 && o.y < 100) {
      this.wall(
        o, s, s,
        o.r - (o.x + o.y - diagonal) * s,
        'corner-top-left'
      );
    }

    if (o.x > W - 100 && o.y < 100) {
      this.wall(
        o, -s, s,
        o.r - (W - o.x + o.y - diagonal) * s,
        'corner-top-right'
      );
    }

    if (o.x < 100 && o.y > H - 100) {
      this.wall(
        o, s, -s,
        o.r - (o.x + H - o.y - diagonal) * s,
        'corner-bottom-left'
      );
    }

    if (o.x > W - 100 && o.y > H - 100) {
      this.wall(
        o, -s, -s,
        o.r - (W - o.x + H - o.y - diagonal) * s,
        'corner-bottom-right'
      );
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
    return o.x + o.r < 0 || o.x - o.r > W;
  }

  physics(dt) {
    const active = this.bodies.filter(b => b.alive);

    active.forEach(b => this.move(b, dt));
    this.move(this.ball, dt);

    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < active.length; i++) {
        this.collide(active[i], this.ball);

        for (let j = i + 1; j < active.length; j++) {
          this.collide(active[i], active[j]);
        }
      }

      for (const o of [...active, this.ball]) {
        this.bounds(o);
        posts.forEach(p => this.post(o, p));
      }
    }

    for (const b of active) {
      if (!this.fell(b)) continue;

      const left = b.x < 0;
      const n = this.bodies.filter(other =>
        other !== b &&
        !other.alive &&
        (left ? other.x < 0 : other.x > W)
      ).length;

      b.alive = false;
      b.vx = b.vy = 0;
      b.arrow = { x: 0, y: 0 };
      b.x = left ? -30 : W + 30;
      b.y = 202 + (n % 3) * 43;

      this.emit('fall', { body: b.id, x: b.x, y: b.y });
    }

    if (this.fell(this.ball)) {
      const team = this.ball.x < 0 ? 'blue' : 'red';
      this.point(team, `But de ${this[team].name} !`);
      return;
    }

    const redAlive = this.bodies.some(b => b.team === 'red' && b.alive);
    const blueAlive = this.bodies.some(b => b.team === 'blue' && b.alive);

    if (!redAlive && !blueAlive) {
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

    const still = [...this.bodies.filter(b => b.alive), this.ball]
      .every(o => Math.hypot(o.vx, o.vy) < 5);

    const now = Date.now();

    if (still) {
      if (!this.settled) this.settled = now;
    } else {
      this.settled = 0;
    }

    if (
      (this.settled && now - this.settled > 350) ||
      now - this.moveStarted > 12000
    ) {
      this.prepare();
    }
  }

  stateFor(client) {
    const team = client === this.red ? 'red' : 'blue';

    const appearance = side => {
      const c = this[side];

      return {
        name: c ? c.name : 'En attente',
        color: c ? c.color : side === 'red' ? '#e8794f' : '#42b8d5',
        skin: c ? c.skin : 'classic'
      };
    };

    return {
      type: 'room',
      id: this.id,
      name: this.name,
      team,
      bo: this.bo,
      target: this.target,
      seconds: this.seconds,
      phase: this.phase,
      message: this.message,
      remaining: ['preparing', 'goal', 'finished'].includes(this.phase)
        ? Math.max(0, this.deadline - Date.now())
        : 0,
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
        x: b.x,
        y: b.y,
        r: b.r,
        alive: b.alive,
        arrow: this.phase === 'preparing' && b.team !== team
          ? null
          : b.arrow
      })),
      ball: {
        x: this.ball.x,
        y: this.ball.y,
        r: this.ball.r
      }
    };
  }

  broadcast() {
    for (const client of this.members()) {
      send(client, this.stateFor(client));
    }
  }
}

function closeRoom(room, reason) {
  if (!rooms.has(room.id)) return;

  rooms.delete(room.id);

  for (const client of room.members()) {
    client.roomId = null;
    send(client, { type: 'returned', text: reason });
  }

  broadcastLobby();
}

function leaveRoom(client) {
  const room = rooms.get(client.roomId);
  client.roomId = null;

  if (!room) return;

  const team = room.red === client ? 'red' : 'blue';
  const otherTeam = team === 'red' ? 'blue' : 'red';
  const other = room[otherTeam];

  send(client, { type: 'returned', text: 'Tu as quitté la partie.' });

  if (room.phase === 'waiting') {
    if (team === 'red') {
      closeRoom(room, 'Le créateur a annulé la partie.');
    } else {
      room.blue = null;
      room.ready.red = room.ready.blue = false;
      room.message = 'En attente d’un nouvel adversaire';
      addRoomChat(room, 'Système', `${client.name} a quitté le salon.`);
      room.broadcast();
      broadcastLobby();
    }
    return;
  }

  // Un départ après la fin ne change pas le résultat.
  if (room.phase === 'finished') {
    if (team === 'red') room.red = null;
    else room.blue = null;

    if (!other) rooms.delete(room.id);
    broadcastLobby();
    return;
  }

  if (team === 'red') room.red = null;
  else room.blue = null;

  if (other) {
    room.finish(otherTeam, `${client.name} a quitté : victoire par abandon.`);
    room.broadcast();
  } else {
    rooms.delete(room.id);
    broadcastLobby();
  }
}

wss.on('connection', ws => {
  if (clients.size >= 100) {
    ws.close(1013, 'Serveur complet');
    return;
  }

  const client = {
    id: randomUUID(),
    ws,
    name: '',
    roomId: null,
    color: '#e8794f',
    skin: 'classic',
    alive: true,
    lastChat: 0,
    lastCreate: 0
  };

  clients.set(client.id, client);

  ws.on('pong', () => { client.alive = true; });
  ws.on('error', () => {});

  let windowStart = Date.now();
  let count = 0;

  ws.on('message', (raw, binary) => {
    if (binary) return;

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
      if (client.name) return;

      const name = clean(data.name, 20);
      if (!name) return error(client, 'Choisis un pseudo.');

      const taken = [...clients.values()].some(c =>
        c !== client &&
        c.name.toLocaleLowerCase() === name.toLocaleLowerCase()
      );

      if (taken) return error(client, 'Ce pseudo est déjà connecté.');

      client.name = name;

      if (/^#[0-9a-f]{6}$/i.test(data.color || '')) {
        client.color = data.color;
      }

      if (['classic', 'robot', 'alien', 'crown', 'ninja'].includes(data.skin)) {
        client.skin = data.skin;
      }

      send(client, { type: 'welcome', name });
      broadcastLobby();
      return;
    }

    if (!client.name) return;

    if (data.type === 'create') {
      if (client.roomId) return;
      if (rooms.size >= MAX_ROOMS) return error(client, 'Trop de parties ouvertes.');
      if (now - client.lastCreate < 3000) return;

      client.lastCreate = now;

      const room = new Room(client, data);
      rooms.set(room.id, room);
      client.roomId = room.id;

      addRoomChat(room, 'Système', `${client.name} a créé la partie.`);
      room.broadcast();
      broadcastLobby();
      return;
    }

    if (data.type === 'join') {
      if (client.roomId) return;

      const room = rooms.get(data.id);

      if (!room || room.phase !== 'waiting' || room.blue || !room.red) {
        return error(client, 'Cette partie n’est plus disponible.');
      }

      room.blue = client;
      client.roomId = room.id;
      room.ready.red = room.ready.blue = false;
      room.message = 'Les deux participants doivent cliquer sur Prêt.';
      addRoomChat(room, 'Système', `${client.name} a rejoint la partie.`);

      room.broadcast();
      broadcastLobby();
      return;
    }

    if (data.type === 'leave') {
      leaveRoom(client);
      return;
    }

    if (data.type === 'chat') {
      if (now - client.lastChat < 800) return;

      const text = clean(data.text, 240);
      if (!text) return;

      client.lastChat = now;

      const room = rooms.get(client.roomId);

      if (room) {
        addRoomChat(room, client.name, text);
        room.broadcast();
      } else {
        generalChat.push(chatEntry(client.name, text));
        while (generalChat.length > 80) generalChat.shift();
        broadcastLobby();
      }
      return;
    }

    const room = rooms.get(client.roomId);
    if (!room) return;

    const team = room.red === client ? 'red' : 'blue';

    if (room.phase === 'preparing' && now >= room.deadline) {
      room.launch();
    }

    if (data.type === 'ready') {
      if (room.phase === 'waiting') {
        room.ready[team] = data.value === true;

        if (room.red && room.blue && room.ready.red && room.ready.blue) {
          room.reset();
          room.prepare();
          broadcastLobby();
        }
      } else if (room.phase === 'preparing') {
        room.ready[team] = data.value === true;
        if (room.ready.red && room.ready.blue) room.launch();
      }

      room.broadcast();
    }

    if (data.type === 'arrow') {
      if (room.phase !== 'preparing' || room.ready[team]) return;

      const b = room.bodies.find(b =>
        b.id === data.id && b.team === team && b.alive
      );

      if (!b || !Number.isFinite(data.x) || !Number.isFinite(data.y)) return;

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

  ws.on('close', () => {
    leaveRoom(client);
    clients.delete(client.id);
    broadcastLobby();
  });
});

const STEP = 1 / 120;
let lastTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const clock = performance.now();
  accumulator += Math.min((clock - lastTime) / 1000, 0.1);
  lastTime = clock;

  const now = Date.now();

  for (const room of [...rooms.values()]) {
    if (room.phase === 'preparing' && now >= room.deadline) room.launch();

    if (room.phase === 'goal' && now >= room.deadline) {
      room.reset();
      room.prepare();
    }

    if (room.phase === 'finished' && now >= room.deadline) {
      closeRoom(room, 'Match terminé. Retour au salon général.');
    }
  }

  while (accumulator >= STEP) {
    for (const room of rooms.values()) {
      if (room.phase === 'moving') room.physics(STEP);
    }

    accumulator -= STEP;
  }
}, 8);

setInterval(() => {
  for (const room of rooms.values()) room.broadcast();
}, 50);

setInterval(() => {
  for (const client of clients.values()) {
    if (!client.alive) {
      client.ws.terminate();
      continue;
    }

    client.alive = false;
    if (client.ws.readyState === WebSocket.OPEN) client.ws.ping();
  }
}, 30000);

server.listen(process.env.PORT || 3000, '0.0.0.0', () => {
  console.log('MOLTES Arena démarré');
});
