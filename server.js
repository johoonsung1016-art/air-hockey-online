const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const TICK_RATE = 60;
const WIN_SCORE = 5;
const PUCK_R = 0.042;
const MALLET_R = 0.068;
const GOAL_HALF = 0.21;

const rooms = new Map();
let waitingSocket = null;

function makeCode() {
  let code;
  do {
    code = String(Math.floor(1000 + Math.random() * 9000));
  } while (rooms.has(code));
  return code;
}

function createRoom(code) {
  const room = {
    code,
    players: [], // [p1 (bottom), p2 (top)]
    names: {},
    scores: [0, 0],
    mallets: [
      { x: 0.5, y: 0.82, vx: 0, vy: 0 },
      { x: 0.5, y: 0.18, vx: 0, vy: 0 },
    ],
    puck: { x: 0.5, y: 0.5, vx: 0, vy: 0 },
    status: 'waiting', // waiting | playing | finished
    goalTimer: 0,
    flashMsg: '',
    winner: null,
  };
  rooms.set(code, room);
  return room;
}

function servePuck(room, dir = Math.random() < 0.5 ? 1 : -1) {
  room.puck.x = 0.5;
  room.puck.y = 0.5;
  room.puck.vx = (Math.random() - 0.5) * 0.45;
  room.puck.vy = dir * 0.62;
}

function startMatch(room) {
  room.scores = [0, 0];
  room.mallets[0] = { x: 0.5, y: 0.82, vx: 0, vy: 0 };
  room.mallets[1] = { x: 0.5, y: 0.18, vx: 0, vy: 0 };
  room.goalTimer = 0;
  room.flashMsg = 'START!';
  room.winner = null;
  room.status = 'playing';
  servePuck(room);

  room.players.forEach((sock, idx) => {
    sock.emit('match_start', {
      code: room.code,
      side: idx, // 0 = bottom (p1), 1 = top (p2)
      opponentName: room.names[room.players[1 - idx]?.id] || '상대방',
    });
  });
}

function joinRoom(socket, room, name) {
  if (room.players.length >= 2) {
    socket.emit('error_msg', '이미 가득 찬 방이에요.');
    return false;
  }
  room.players.push(socket);
  room.names[socket.id] = (name || '플레이어').slice(0, 12);
  socket.join(room.code);
  socket.data.roomCode = room.code;
  socket.data.side = room.players.length - 1;

  if (room.players.length === 1) {
    socket.emit('room_waiting', { code: room.code });
  } else {
    startMatch(room);
  }
  return true;
}

function leaveCurrentRoom(socket) {
  if (waitingSocket && waitingSocket.id === socket.id) {
    waitingSocket = null;
  }
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.leave(code);
  delete socket.data.roomCode;
  delete socket.data.side;
  if (!room) return;

  room.players = room.players.filter((s) => s.id !== socket.id);
  delete room.names[socket.id];
  if (room.players.length === 0) {
    rooms.delete(code);
  } else {
    room.status = 'waiting';
    room.players[0].emit('opponent_left');
  }
}

io.on('connection', (socket) => {
  socket.on('quick_match', ({ name } = {}) => {
    leaveCurrentRoom(socket);
    if (waitingSocket && waitingSocket.connected && waitingSocket.id !== socket.id) {
      const other = waitingSocket;
      waitingSocket = null;
      const room = createRoom(makeCode());
      joinRoom(other, room, other.data.pendingName);
      joinRoom(socket, room, name);
    } else {
      waitingSocket = socket;
      socket.data.pendingName = (name || '플레이어').slice(0, 12);
      socket.emit('queue_waiting');
    }
  });

  socket.on('create_room', ({ name } = {}) => {
    leaveCurrentRoom(socket);
    const room = createRoom(makeCode());
    joinRoom(socket, room, name);
  });

  socket.on('join_room', ({ code, name } = {}) => {
    leaveCurrentRoom(socket);
    const clean = String(code || '').trim();
    const room = rooms.get(clean);
    if (!room) {
      socket.emit('error_msg', '없는 방 번호예요.');
      return;
    }
    joinRoom(socket, room, name);
  });

  socket.on('move', ({ x, y }) => {
    const code = socket.data.roomCode;
    const side = socket.data.side;
    if (!code || side === undefined) return;
    const room = rooms.get(code);
    if (!room || room.status !== 'playing') return;

    // Clients always play from bottom half; flip coords for Player 2 (top)
    const cx = Math.max(0.1, Math.min(0.9, Number(x) || 0.5));
    const cy = Math.max(0.54, Math.min(0.92, Number(y) || 0.82));
    const wx = side === 1 ? 1 - cx : cx;
    const wy = side === 1 ? 1 - cy : cy;

    const m = room.mallets[side];
    m.vx = (wx - m.x) * 20;
    m.vy = (wy - m.y) * 20;
    m.x = wx;
    m.y = wy;
  });

  socket.on('rematch', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.players.length < 2) return;
    startMatch(room);
  });

  socket.on('leave_room', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

// Authoritative 60Hz Physics Loop
setInterval(() => {
  const dt = 1 / TICK_RATE;
  for (const room of rooms.values()) {
    if (room.status !== 'playing') continue;

    if (room.goalTimer > 0) {
      room.goalTimer -= dt;
      if (room.goalTimer <= 0) {
        room.flashMsg = '';
        servePuck(room);
      }
    } else {
      const p = room.puck;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= Math.pow(0.94, dt);
      p.vy *= Math.pow(0.94, dt);

      const spd = Math.hypot(p.vx, p.vy);
      if (spd > 1.9) {
        p.vx = (p.vx / spd) * 1.9;
        p.vy = (p.vy / spd) * 1.9;
      }

      if (p.x < PUCK_R) { p.x = PUCK_R; p.vx = Math.abs(p.vx) * 0.96; }
      if (p.x > 1 - PUCK_R) { p.x = 1 - PUCK_R; p.vx = -Math.abs(p.vx) * 0.96; }

      if (p.y < PUCK_R) {
        if (Math.abs(p.x - 0.5) < GOAL_HALF) {
          room.scores[0] += 1;
          room.goalTimer = 1.0;
          room.flashMsg = 'GOAL!';
          io.to(room.code).emit('goal', { scorer: 0, scores: room.scores });
          if (room.scores[0] >= WIN_SCORE) {
            room.status = 'finished';
            room.winner = 0;
            io.to(room.code).emit('match_end', { winner: 0, scores: room.scores });
          }
        } else {
          p.y = PUCK_R; p.vy = Math.abs(p.vy) * 0.96;
        }
      }

      if (p.y > 1 - PUCK_R) {
        if (Math.abs(p.x - 0.5) < GOAL_HALF) {
          room.scores[1] += 1;
          room.goalTimer = 1.0;
          room.flashMsg = 'GOAL!';
          io.to(room.code).emit('goal', { scorer: 1, scores: room.scores });
          if (room.scores[1] >= WIN_SCORE) {
            room.status = 'finished';
            room.winner = 1;
            io.to(room.code).emit('match_end', { winner: 1, scores: room.scores });
          }
        } else {
          p.y = 1 - PUCK_R; p.vy = -Math.abs(p.vy) * 0.96;
        }
      }

      const minD = PUCK_R + MALLET_R;
      for (const m of room.mallets) {
        const dx = p.x - m.x;
        const dy = p.y - m.y;
        const dist = Math.hypot(dx, dy);
        if (dist < minD && dist > 0.0001) {
          const nx = dx / dist;
          const ny = dy / dist;
          p.x = m.x + nx * minD;
          p.y = m.y + ny * minD;
          const kick = 0.95;
          p.vx = nx * kick + m.vx * 0.45;
          p.vy = ny * kick + m.vy * 0.45;
        }
        m.vx *= 0.55;
        m.vy *= 0.55;
      }
    }

    // Broadcast authoritative snapshot (unflipped; client flips if side === 1)
    io.to(room.code).emit('state', {
      p: { x: room.puck.x, y: room.puck.y },
      m: [
        { x: room.mallets[0].x, y: room.mallets[0].y },
        { x: room.mallets[1].x, y: room.mallets[1].y },
      ],
      s: room.scores,
      f: room.goalTimer > 0 ? room.flashMsg : '',
    });
  }
}, 1000 / TICK_RATE);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Air Hockey server running at http://localhost:${PORT}`);
});
