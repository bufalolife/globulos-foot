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
const wss = new WebSocket.Server({ server, path: '/ws', maxPayload: 1024 });
const W = 900, H = 500, top = 180, bottom = 320;
const players = new Map();
const scores = { red: 0, blue: 0 };
const ball = { x: W/2, y: H/2, vx: 0, vy: 0, r: 11, inv: 1 };
let pauseUntil = 0;
let announcement = 'En attente de joueurs';
function resetPositions() {
  for (const p of players.values()) {
    p.x = p.team === 'red' ? 180 : 720;
    p.y = p.slot < 2 ? 200 : 300;
    p.vx = p.vy = 0;
    p.input = { x: 0, y: 0 };
  }
  Object.assign(ball, { x: W/2, y: H/2, vx: 0, vy: 0 });
}
function ready() {
  return [...players.values()].some(p => p.team === 'red') && [...players.values()].some(p => p.team === 'blue');
}
function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 100000) ws.send(JSON.stringify(data));
}
wss.on('connection', ws => {
  const used = new Set([...players.values()].map(p => p.slot));
  const slot = [0,1,2,3].find(s => !used.has(s));
  const id = randomUUID();
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  if (slot !== undefined) {
    players.set(id, { id, slot, team: slot % 2 === 0 ? 'red' : 'blue', x: 0, y: 0, vx: 0, vy: 0, r: 21, inv: 0.25, input: { x: 0, y: 0 }, lastInput: Date.now() });
    resetPositions();
    pauseUntil = Date.now() + 1500;
    announcement = 'Mise en jeu';
  }
  send(ws, { type: 'init', id: slot === undefined ? null : id, spectator: slot === undefined });
  let windowStart = Date.now(), count = 0;
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    const now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; count = 0; }
    if (++count > 80) return;
    let data;
    try { data = JSON.parse(raw.toString()); } catch { return; }
    if (!data || data.type !== 'input') return;
    const p = players.get(id);
    if (!p || !Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
    let x = Math.max(-1, Math.min(1, data.x)), y = Math.max(-1, Math.min(1, data.y));
    const length = Math.hypot(x, y);
    if (length > 1) { x /= length; y /= length; }
    p.input = { x, y };
    p.lastInput = now;
  });
  ws.on('close', () => {
    if (players.delete(id)) {
      resetPositions();
      pauseUntil = Date.now() + 1500;
      announcement = 'Un joueur est parti';
      if (!players.size) scores.red = scores.blue = 0;
    }
  });
});
function collide(a, b) {
  let dx = b.x - a.x, dy = b.y - a.y;
  let d = Math.hypot(dx,dy), min = a.r+b.r;
  if (d >= min) return;
  if (d < 0.0001) { dx = 1; dy = 0; d = 1; }
  const nx = dx/d, ny = dy/d, mass = a.inv+b.inv;
  const overlap = min-d;
  a.x -= nx*overlap*a.inv/mass; a.y -= ny*overlap*a.inv/mass;
  b.x += nx*overlap*b.inv/mass; b.y += ny*overlap*b.inv/mass;
  const v = (b.vx-a.vx)*nx+(b.vy-a.vy)*ny;
  if (v >= 0) return;
  const impulse = -(1+0.78)*v/mass;
  a.vx -= impulse*nx*a.inv; a.vy -= impulse*ny*a.inv;
  b.vx += impulse*nx*b.inv; b.vy += impulse*ny*b.inv;
}
function bounds(o, isBall) {
  if (o.y < o.r) { o.y = o.r; if (o.vy < 0) o.vy *= -0.82; }
  if (o.y > H-o.r) { o.y = H-o.r; if (o.vy > 0) o.vy *= -0.82; }
  const opening = isBall && o.y-o.r > top && o.y+o.r < bottom;
  if (!opening) {
    if (o.x < o.r) { o.x = o.r; if (o.vx < 0) o.vx *= -0.82; }
    if (o.x > W-o.r) { o.x = W-o.r; if (o.vx > 0) o.vx *= -0.82; }
  }
}
function goal(team) {
  scores[team]++;
  announcement = team === 'red' ? 'BUT des rouges !' : 'BUT des bleus !';
  resetPositions();
  pauseUntil = Date.now()+2000;
}
const dt = 1/120;
function step() {
  const now = Date.now();
  if (!ready() || now < pauseUntil) return;
  const ps = [...players.values()];
  for (const p of ps) {
    if (now-p.lastInput > 400) p.input = { x: 0, y: 0 };
    p.vx = (p.vx+p.input.x*950*dt)*Math.exp(-4*dt);
    p.vy = (p.vy+p.input.y*950*dt)*Math.exp(-4*dt);
    const speed = Math.hypot(p.vx,p.vy);
    if (speed > 260) { p.vx *= 260/speed; p.vy *= 260/speed; }
    p.x += p.vx*dt; p.y += p.vy*dt;
    bounds(p,false);
  }
  ball.vx *= Math.exp(-0.55*dt); ball.vy *= Math.exp(-0.55*dt);
  const speed = Math.hypot(ball.vx,ball.vy);
  if (speed > 700) { ball.vx *= 700/speed; ball.vy *= 700/speed; }
  ball.x += ball.vx*dt; ball.y += ball.vy*dt;
  for (let pass=0; pass<2; pass++) {
    for (let i=0; i<ps.length; i++) {
      collide(ps[i],ball);
      for (let j=i+1; j<ps.length; j++) collide(ps[i],ps[j]);
    }
    ps.forEach(p => bounds(p,false));
    bounds(ball,true);
  }
  if (ball.x+ball.r < 0) goal('blue');
  else if (ball.x-ball.r > W) goal('red');
}
// Pas de temps fixe avec rattrapage limite en cas de surcharge.
let last = performance.now(), accumulator = 0;
setInterval(() => {
  const now = performance.now();
  accumulator += Math.min((now-last)/1000,0.1); last = now;
  while (accumulator >= dt) { step(); accumulator -= dt; }
},8);
setInterval(() => {
  const state = { type: 'state', players: [...players.values()].map(({id,slot,team,x,y,r}) => ({id,slot,team,x,y,r})), ball: { x: ball.x, y: ball.y, r: ball.r }, scores, waiting: !ready(), paused: Date.now() < pauseUntil, announcement };
  for (const ws of wss.clients) send(ws,state);
},50);
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }
},30000);
server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Jeu lance : http://localhost:'+(process.env.PORT || 3000)));
