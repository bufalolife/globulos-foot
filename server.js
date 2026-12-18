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

const WIDTH = 900;
const HEIGHT = 500;
const GOAL_TOP = 180;
const GOAL_BOTTOM = 320;
const MAX_ARROW = 130;
const PREPARATION_MS = 10000;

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

function connected() {
  return Boolean(seats.red && seats.blue);
}

function makeBody(id, team, x, y) {
  return {
    id, team, x, y,
    vx: 0, vy: 0,
    r: 21,
    inv: 0.25,
    alive: true,
    arrow: { x: 0, y: 0 }
  };
}

function resetPositions() {
  bodies = [];

  for (const team of ['red', 'blue']) {
    const x = team === 'red' ? 180 : 720;

    [130, 250, 370].forEach((y, i) => {
      bodies.push(makeBody(`${team}-${i}`, team, x, y));
    });
  }

  ball = {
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
  message = 'Les personnages se déplacent !';

  for (const b of bodies) {
    if (!b.alive) continue;

    // La longueur de la flèche détermine l'impulsion.
    b.vx = b.arrow.x * 4.2;
    b.vy = b.arrow.y * 4.2;
  }
}

function point(team, reason) {
  // Un seul point peut être attribué par manche.
  if (phase !== 'moving') return;

  scores[team]++;
  message = reason;
  bodies.forEach(b => { b.vx = b.vy = 0; });
  ball.vx = ball.vy = 0;

  if (scores[team] >= 4) {
    winner = team;
    phase = 'finished';
    ready.red = ready.blue = false;
    message = `Victoire des ${team === 'red' ? 'rouges' : 'bleus'} !`;
  } else {
    phase = 'goal';
    deadline = Date.now() + 2000;
  }
}

function send(ws, data) {
  if (
    ws.readyState === WebSocket.OPEN &&
    ws.bufferedAmount < 100000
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
    bodies: bodies.map(b => ({
      id: b.id,
      team: b.team,
      x: b.x,
      y: b.y,
      r: b.r,
      alive: b.alive,

      // Flèches adverses cachées pendant la préparation.
      arrow: phase === 'preparing' && b.team !== team
        ? null
        : b.arrow
    })),
    ball: { x: ball.x, y: ball.y, r: ball.r }
  };
}

wss.on('connection', ws => {
  const team = !seats.red ? 'red' : !seats.blue ? 'blue' : null;

  ws.team = team;
  ws.alive = true;

  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});

  if (team) seats[team] = ws;

  send(ws, { type: 'init', team });

  if (connected() && phase === 'waiting') startMatch();

  send(ws, publicState(team));

  let windowStart = Date.now();
  let count = 0;

  ws.on('message', (raw, binary) => {
    if (binary) return;
