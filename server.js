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

// --------------------------------------------------
// Configuration
// --------------------------------------------------

const WIDTH = 900;
const HEIGHT = 500;
const GOAL_TOP = 174;
const GOAL_BOTTOM = 326;
const MAX_ARROW = 130;

const MAX_VISITORS = 100;
const MAX_ROOMS = 20;
const RECONNECT_GRACE = 20000;

const visitors = new Map();
const sessions = new Map();
const rooms = new Map();
const generalChat = [];

const posts = [
  { id: 'post-1', x: 0, y: GOAL_TOP, r: 10 },
  { id: 'post-2', x: 0, y: GOAL_BOTTOM, r: 10 },
  { id: 'post-3', x: WIDTH, y: GOAL_TOP, r: 10 },
  { id: 'post-4', x: WIDTH, y: GOAL_BOTTOM, r: 10 }
];

function clean(value, maximum) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, maximum)
    : '';
}

function online(visitor) {
  return Boolean(
    visitor &&
    visitor.ws &&
    visitor.ws.readyState === WebSocket.OPEN
  );
}

function send(visitor, data) {
  if (
    online(visitor) &&
    visitor.ws.bufferedAmount < 250000
  ) {
    visitor.ws.send(JSON.stringify(data));
  }
}

function sendError(visitor, text) {
  send(visitor, { type: 'error', text });
}

function entry(name, text) {
  return {
    id: randomUUID(),
    name,
    text,
    time: Date.now()
  };
}

function addChat(list, name, text) {
  list.push(entry(name, text));
  while (list.length > 80) list.shift();
}

// --------------------------------------------------
// Accueil
// --------------------------------------------------

function lobbyState() {
  return {
    type: 'lobby',

    visitors: [...visitors.values()].map(v => ({
      name: v.name,
      online: online(v),
      playing: Boolean(v.roomId)
    })),

    rooms: [...rooms.values()].map(room => ({
      id: room.id,
      name: room.name,
      host: room.red ? room.red.name : 'Participant parti',
      guest: room.blue ? room.blue.name : null,
      bo: room.bo,
      seconds: room.seconds,
      phase: room.phase,
      available: Boolean(
        room.phase === 'waiting' &&
        room.red &&
        online(room.red) &&
        !room.blue
      )
    })),

    chat: generalChat
  };
}

function broadcastLobby() {
  const data = lobbyState();
  for (const visitor of visitors.values()) send(visitor, data);
}

// --------------------------------------------------
// Partie indépendante
// --------------------------------------------------

class Room {
  constructor(host, data) {
    this.id = randomUUID();
    this.name = clean(data.name, 40) || `Partie de ${host.name}`;

    this.bo = [3, 5, 7].includes(Number(data.bo))
      ? Number(data.bo)
      : 7;

    this.target = (this.bo + 1) / 2;

    this.seconds = [5, 10, 15, 20, 30].includes(Number(data.seconds))
      ? Number(data.seconds)
      : 10;

    this.red = host;
    this.blue = null;

    this.phase = 'waiting';
    this.ready = { red: false, blue: false };
    this.scores = { red: 0, blue: 0 };

    this.round = 0;
    this.deadline = 0;
    this.moveStarted = 0;
    this.settledSince = 0;

    this.message = 'Partie créée : en attente d’un adversaire.';
    this.winner = null;

    this.chat = [];
    this.effects = [];
    this.effectId = 0;
    this.impactTimes = new Map();

    this.resetPositions();
  }

  members() {
    return [this.red, this.blue].filter(Boolean);
  }

  bothOnline() {
    return online(this.red) && online(this.blue);
  }

  resetPositions() {
    this.bodies = [];

    for (const team of ['red', 'blue']) {
      const positions = team === 'red'
        ? [[315, 250], [165, 145], [165, 355]]
        : [[585, 250], [735, 145], [735, 355]];

      positions.forEach(([x, y], index) => {
        this.bodies.push({
          id: `${team}-${index}`,
          team,
          x,
          y,
          vx: 0,
          vy: 0,
          r: 26,
          inv: 0.25,
          alive: true,
          arrow: { x: 0, y: 0 }
        });
      });
    }

    this.ball = {
      id: 'ball',
      x: WIDTH / 2,
      y: HEIGHT / 2,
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
      nx,
      ny,
      x,
      y,
      strength: Math.min(1, speed / 420)
    });
  }

  prepare() {
    this.phase = 'preparing';
    this.round++;
    this.deadline = Date.now() + this.seconds * 1000;

    this.ready.red = this.ready.blue = false;
    this.message = 'Réglez vos trois flèches.';

    for (const body of this.bodies) {
      body.vx = body.vy = 0;
      body.arrow = { x: 0, y: 0 };
    }

    this.ball.vx = this.ball.vy = 0;
  }

  start() {
    if (
      this.phase !== 'waiting' ||
      !this.bothOnline() ||
      !this.ready.red ||
      !this.ready.blue
    ) return;

    this.resetPositions();
    this.prepare();
    broadcastLobby();
  }

  launch() {
    if (this.phase !== 'preparing') return;

    this.phase = 'moving';
    this.moveStarted = Date.now();
    this.settledSince = 0;
    this.message = 'C’est parti !';

    for (const body of this.bodies) {
      if (!body.alive) continue;
      body.vx = body.arrow.x * 4.2;
      body.vy = body.arrow.y * 4.2;
    }

    this.emit('launch');
  }

  finish(team, text) {
    if (this.phase === 'finished') return;

    this.phase = 'finished';
    this.winner = team;
    this.message = text;
    this.deadline = Date.now() + 6500;

    this.ready.red = this.ready.blue = false;
    this.bodies.forEach(body => {
      body.vx = body.vy = 0;
    });

    this.ball.vx = this.ball.vy = 0;

    broadcastLobby();
  }

  point(team, text) {
    if (this.phase !== 'moving') return;

    this.scores[team]++;
    this.message = text;

    this.bodies.forEach(body => {
      body.vx = body.vy = 0;
    });

    this.ball.vx = this.ball.vy = 0;
    this.emit('goal', { team });

    if (this.scores[team] >= this.target) {
      const player = this[team];
      this.finish(
        team,
        `${player ? player.name : team} gagne le match !`
      );
    } else {
      this.phase = 'goal';
      this.deadline = Date.now() + 2200;
    }
  }

  collide(a, b) {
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

    const impulse = -(1 + 0.97) * relative / mass;

    // Les impulsions s'ajoutent : possibilité de pinch.
    a.vx -= impulse * nx * a.inv;
    a.vy -= impulse * ny * a.inv;
    b.vx += impulse * nx * b.inv;
    b.vy += impulse * ny * b.inv;

    this.impact(
      a,
      b,
      nx,
      ny,
      -relative,
      a.x + nx * a.r,
      a.y + ny * a.r
    );
  }

  collidePost(object, post) {
    let dx = object.x - post.x;
    let dy = object.y - post.y;
    let distance = Math.hypot(dx, dy);

    const minimum = object.r + post.r;
    if (distance >= minimum) return;

    if (distance < 0.0001) {
      dx = post.x === 0 ? 1 : -1;
      dy = 0;
      distance = 1;
    }

    const nx = dx / distance;
    const ny = dy / distance;

    object.x = post.x + nx * minimum;
    object.y = post.y + ny * minimum;

    const velocity = object.vx * nx + object.vy * ny;

    if (velocity < 0) {
      object.vx -= 1.94 * velocity * nx;
      object.vy -= 1.94 * velocity * ny;

      this.impact(
        object, post, nx, ny, -velocity, post.x, post.y
      );
    }
  }

  wall(object, nx, ny, penetration, id) {
    if (penetration <= 0) return;

    object.x += nx * penetration;
    object.y += ny * penetration;

    const velocity = object.vx * nx + object.vy * ny;

    if (velocity < 0) {
      object.vx -= 1.88 * velocity * nx;
      object.vy -= 1.88 * velocity * ny;

      this.impact(
        object,
        { id },
        nx,
        ny,
        -velocity,
        object.x - nx * object.r,
        object.y - ny * object.r
      );
    }
  }

  bounds(object) {
    this.wall(object, 0, 1, object.r - object.y, 'wall-top');
    this.wall(
      object, 0, -1,
      object.y + object.r - HEIGHT,
      'wall-bottom'
    );

    if (
      object.x < -object.r ||
      object.x > WIDTH + object.r
    ) return;

    const opening =
      object.y > GOAL_TOP &&
      object.y < GOAL_BOTTOM;

    if (!opening) {
      this.wall(
        object, 1, 0,
        object.r - object.x,
        'wall-left'
      );

      this.wall(
        object, -1, 0,
        object.x + object.r - WIDTH,
        'wall-right'
      );
    }

    const s = Math.SQRT1_2;
    const diagonal = 58;

    if (object.x < 100 && object.y < 100) {
      this.wall(
        object, s, s,
        object.r - (object.x + object.y - diagonal) * s,
        'corner-1'
      );
    }

    if (object.x > WIDTH - 100 && object.y < 100) {
      this.wall(
        object, -s, s,
        object.r -
          (WIDTH - object.x + object.y - diagonal) * s,
        'corner-2'
      );
    }

    if (object.x < 100 && object.y > HEIGHT - 100) {
      this.wall(
        object, s, -s,
        object.r -
          (object.x + HEIGHT - object.y - diagonal) * s,
        'corner-3'
      );
    }

    if (
      object.x > WIDTH - 100 &&
      object.y > HEIGHT - 100
    ) {
      this.wall(
        object, -s, -s,
        object.r -
          (WIDTH - object.x + HEIGHT - object.y - diagonal) * s,
        'corner-4'
      );
    }
  }

  move(object, dt) {
    const isBall = object === this.ball;
    const friction = isBall ? 0.65 : 0.85;
    const drag = Math.exp(-friction * dt);

    object.vx *= drag;
    object.vy *= drag;

    const speed = Math.hypot(object.vx, object.vy);
    const maximum = isBall ? 1250 : 850;

    if (speed > maximum) {
      object.vx *= maximum / speed;
      object.vy *= maximum / speed;
    }

    object.x += object.vx * dt;
    object.y += object.vy * dt;
  }

  fell(object) {
    return (
      object.x + object.r < 0 ||
      object.x - object.r > WIDTH
    );
  }

  physics(dt) {
    const active = this.bodies.filter(body => body.alive);

    active.forEach(body => this.move(body, dt));
    this.move(this.ball, dt);

    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < active.length; i++) {
        this.collide(active[i], this.ball);

        for (let j = i + 1; j < active.length; j++) {
          this.collide(active[i], active[j]);
        }
      }

      for (const object of [...active, this.ball]) {
        this.bounds(object);
        posts.forEach(post => this.collidePost(object, post));
      }
    }

    for (const body of active) {
      if (!this.fell(body)) continue;

      const left = body.x < 0;

      const number = this.bodies.filter(other =>
        other !== body &&
        !other.alive &&
        (left ? other.x < 0 : other.x > WIDTH)
      ).length;

      body.alive = false;
      body.vx = body.vy = 0;
      body.arrow = { x: 0, y: 0 };

      body.x = left ? -30 : WIDTH + 30;
      body.y = 202 + (number % 3) * 43;

      this.emit('fall', {
        body: body.id,
        x: body.x,
        y: body.y
      });
    }

    // Priorité au but si deux événements sont simultanés.
    if (this.fell(this.ball)) {
      const team = this.ball.x < 0 ? 'blue' : 'red';
      const player = this[team];

      this.point(
        team,
        `But de ${player ? player.name : team} !`
      );
      return;
    }

    const redAlive = this.bodies.some(
      body => body.team === 'red' && body.alive
    );

    const blueAlive = this.bodies.some(
      body => body.team === 'blue' && body.alive
    );

    if (!redAlive && !blueAlive) {
      this.phase = 'goal';
      this.deadline = Date.now() + 2200;
      this.message = 'Élimination simultanée : remise en jeu sans point.';
      return;
    }

    if (!redAlive || !blueAlive) {
      const team = redAlive ? 'red' : 'blue';
      const player = this[team];

      this.point(
        team,
        `Trois billes éliminées : point à ${player ? player.name : team} !`
      );
      return;
    }

    const still = [
      ...this.bodies.filter(body => body.alive),
      this.ball
    ].every(object => Math.hypot(object.vx, object.vy) < 5);

    const now = Date.now();

    if (still) {
      if (!this.settledSince) this.settledSince = now;
    } else {
      this.settledSince = 0;
    }

    if (
      (this.settledSince && now - this.settledSince > 350) ||
      now - this.moveStarted > 12000
    ) {
      this.prepare();
    }
  }

  stateFor(visitor) {
    const team = visitor === this.red ? 'red' : 'blue';

    const appearance = side => {
      const player = this[side];

      return {
        name: player ? player.name : 'En attente',
        online: online(player),
        color: player
          ? player.color
          : side === 'red' ? '#e8794f' : '#42b8d5',
        skin: player ? player.skin : 'classic'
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
      round: this.round,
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
      effects: this.effects.filter(
        item => Date.now() - item.time < 1500
      ),
      bodies: this.bodies.map(body => ({
        id: body.id,
        team: body.team,
        x: body.x,
        y: body.y,
        r: body.r,
        alive: body.alive,
        arrow:
          this.phase === 'preparing' && body.team !== team
            ? null
            : body.arrow
      })),
      ball: {
        x: this.ball.x,
        y: this.ball.y,
        r: this.ball.r
      }
    };
  }

  broadcast() {
    for (const visitor of this.members()) {
      send(visitor, this.stateFor(visitor));
    }
  }
}

// --------------------------------------------------
// Quitter, annuler, déconnecter
// --------------------------------------------------

function closeRoom(room, text) {
  if (!rooms.has(room.id)) return;

  rooms.delete(room.id);

  for (const visitor of room.members()) {
    if (visitor.roomId === room.id) visitor.roomId = null;
    send(visitor, { type: 'returned', text });
  }

  broadcastLobby();
}

function leaveRoom(visitor) {
  const room = rooms.get(visitor.roomId);
  visitor.roomId = null;

  if (!room) return;

  const team = room.red === visitor ? 'red' : 'blue';
  const otherTeam = team === 'red' ? 'blue' : 'red';
  const other = room[otherTeam];

  send(visitor, {
    type: 'returned',
    text: 'Tu as quitté la partie.'
  });

  if (room.phase === 'waiting') {
    if (team === 'red') {
      closeRoom(room, 'Le créateur a annulé la partie.');
    } else {
      room.blue = null;
      room.ready.red = room.ready.blue = false;
      room.message = 'En attente d’un nouvel adversaire.';

      addChat(
        room.chat,
        'Système',
        `${visitor.name} a quitté le salon.`
      );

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
      `${visitor.name} a quitté : victoire de ${other.name} par abandon.`
    );
  }

  room.broadcast();
  broadcastLobby();
}

function removeVisitor(visitor) {
  if (!visitors.has(visitor.id)) return;

  clearTimeout(visitor.cleanupTimer);
  leaveRoom(visitor);

  visitors.delete(visitor.id);
  sessions.delete(visitor.token);

  broadcastLobby();
}

// --------------------------------------------------
// Connexions et récupération de session
// --------------------------------------------------

wss.on('connection', ws => {
  let visitor = null;
  let alive = true;
  let count = 0;
  let windowStart = Date.now();

  const helloTimer = setTimeout(() => {
    if (!visitor) ws.close(1000, 'Connexion non identifiée');
  }, 20000);

  ws.on('pong', () => {
    alive = true;
  });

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
      if (visitor) {
        send(visitor, {
          type: 'welcome',
          name: visitor.name,
          token: visitor.token
        });
        return;
      }

      const token = typeof data.token === 'string'
        ? data.token
        : '';

      const existing = sessions.get(token);

      if (existing && visitors.has(existing.id)) {
        visitor = existing;
        clearTimeout(visitor.cleanupTimer);

        const oldSocket = visitor.ws;
        visitor.ws = ws;

        // L'ancien onglet est remplacé sans supprimer le pseudo.
        if (oldSocket && oldSocket !== ws) {
          oldSocket.close(4001, 'Session reprise dans une autre connexion');
        }
      } else {
        const name = clean(data.name, 20);

        if (!name) {
          ws.send(JSON.stringify({
            type: 'error',
            text: 'Choisis un pseudo.'
          }));
          return;
        }

        const taken = [...visitors.values()].some(v =>
          v.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        );

        if (taken) {
          ws.send(JSON.stringify({
            type: 'error',
            text: 'Ce pseudo est déjà connecté. Utilise Déconnexion dans l’autre onglet, ou attends la fin du délai de reconnexion.'
          }));
          return;
        }

        if (visitors.size >= MAX_VISITORS) {
          ws.send(JSON.stringify({
            type: 'error',
            text: 'Le salon est complet.'
          }));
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
            : '#e8794f',
          skin: [
            'classic', 'robot', 'alien', 'crown', 'ninja'
          ].includes(data.skin)
            ? data.skin
            : 'classic',
          lastChat: 0,
          lastCreate: 0,
          cleanupTimer: null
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
      ws.close(1000, 'Déconnexion volontaire');
      return;
    }

    if (data.type === 'create') {
      if (visitor.roomId) return;

      if (rooms.size >= MAX_ROOMS) {
        return sendError(visitor, 'Trop de parties ouvertes.');
      }

      if (now - visitor.lastCreate < 3000) return;
      visitor.lastCreate = now;

      const room = new Room(visitor, data);
      rooms.set(room.id, room);
      visitor.roomId = room.id;

      addChat(
        room.chat,
        'Système',
        `${visitor.name} a créé la partie.`
      );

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
      ) {
        return sendError(visitor, 'Cette partie n’est plus disponible.');
      }

      room.blue = visitor;
      visitor.roomId = room.id;
      room.ready.red = room.ready.blue = false;
      room.message = 'Cliquez tous les deux sur Prêt pour commencer.';

      addChat(
        room.chat,
        'Système',
        `${visitor.name} a rejoint la partie.`
      );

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

    if (
      room.phase === 'preparing' &&
      now >= room.deadline
    ) {
      room.launch();
    }

    if (data.type === 'ready') {
      if (room.phase === 'waiting') {
        room.ready[team] = data.value === true;
        room.start();
      } else if (
        room.phase === 'preparing' &&
        data.round === room.round
      ) {
        room.ready[team] = data.value === true;

        if (
          room.ready.red &&
          room.ready.blue &&
          room.bothOnline()
        ) {
          room.launch();
        }
      }

      room.broadcast();
      return;
    }

    if (data.type === 'arrow') {
      if (
        room.phase !== 'preparing' ||
        room.ready[team] ||
        data.round !== room.round
      ) return;

      const body = room.bodies.find(b =>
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

    // Le pseudo reste réservé brièvement pour une actualisation
    // ou une reconnexion avec le jeton du même navigateur.
    visitor.cleanupTimer = setTimeout(() => {
      if (!online(visitor)) removeVisitor(visitor);
    }, RECONNECT_GRACE);

    broadcastLobby();

    const room = rooms.get(visitor.roomId);
    if (room) room.broadcast();
  });
});

// --------------------------------------------------
// Boucles de jeu
// --------------------------------------------------

const STEP = 1 / 120;
let lastTime = performance.now();
let accumulator = 0;

setInterval(() => {
  const clock = performance.now();

  accumulator += Math.min(
    (clock - lastTime) / 1000,
    0.1
  );

  lastTime = clock;
  const now = Date.now();

  for (const room of [...rooms.values()]) {
    if (
      room.phase === 'preparing' &&
      now >= room.deadline
    ) {
      room.launch();
    }

    if (
      room.phase === 'goal' &&
      now >= room.deadline
    ) {
      room.resetPositions();
      room.prepare();
    }

    if (
      room.phase === 'finished' &&
      now >= room.deadline
    ) {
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

server.listen(process.env.PORT || 3000, '0.0.0.0', () => {
  console.log('Bufalo Foot démarré');
});
